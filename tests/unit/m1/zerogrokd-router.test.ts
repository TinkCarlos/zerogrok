import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, it, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createDefaultAdapterRegistry } from '../../../src/adapters/index.ts';
import { BotRouter } from '../../../src/mcp/router.ts';
import { createBotMcpServer } from '../../../src/mcp/server.ts';
import {
  ZerogrokdClient,
  mapDaemonTelemetryToRunTelemetry,
  normalizeDaemonToolName,
  resolveZerogrokdBinary,
} from '../../../src/mcp/zerogrokd-client.ts';
import { BotStore } from '../../../src/store/bot-store.ts';

const DIST_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../dist/bin/zerogrokd');
const RELEASE_BIN =
  process.env.ZEROGROKD_BIN?.trim() ||
  path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../engine/target/release/zerogrokd');

async function makeTempFixture(t: TestContext) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'zg-router-int-'));
  const dataDir = path.join(root, 'data');
  const workspaceDir = path.join(root, 'workspace');
  const binDir = path.join(root, 'bin');
  await Promise.all([mkdir(dataDir), mkdir(workspaceDir), mkdir(binDir)]);
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return { root, dataDir, workspaceDir, binDir };
}

async function writeMockCodexBinary(binDir: string): Promise<void> {
  const codexPath = path.join(binDir, 'codex');
  const sdkClientUrl = import.meta.resolve('@modelcontextprotocol/sdk/client/index.js');
  const sdkHttpUrl = import.meta.resolve('@modelcontextprotocol/sdk/client/streamableHttp.js');
  const script = `#!/bin/sh
exec "${process.execPath}" "${codexPath}.mjs" "$@"
`;
  const js = `
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const stdin = readFileSync(0, 'utf8');
const cwd = process.cwd();

if (stdin.includes('SLOW_HANG_EPOCH1')) {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-ep1' }));
  setInterval(() => {}, 1000);
} else if (stdin.includes('PARENT_DELEGATE_AND_WAIT')) {
  const { Client } = await import(${JSON.stringify(sdkClientUrl)});
  const { StreamableHTTPClientTransport } = await import(${JSON.stringify(sdkHttpUrl)});
  let bridgeUrl = '';
  let tokenEnvVar = 'ZEROGROK_BRIDGE_TOKEN';
  for (const arg of process.argv) {
    const urlMatch = /^mcp_servers\\.zerogrok\\.url=(.+)$/.exec(arg);
    if (urlMatch) bridgeUrl = JSON.parse(urlMatch[1]);
    const tokMatch = /^mcp_servers\\.zerogrok\\.bearer_token_env_var=(.+)$/.exec(arg);
    if (tokMatch) tokenEnvVar = JSON.parse(tokMatch[1]);
  }
  const token = process.env[tokenEnvVar] || '';
  const mcpClient = new Client({ name: 'mock-parent-codex', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(bridgeUrl), {
    requestInit: { headers: { Authorization: 'Bearer ' + token } },
  });
  await mcpClient.connect(transport);
  const childTaskMatch = /CHILD_TASK:([^\\n]+)/.exec(stdin);
  const childTask = childTaskMatch ? childTaskMatch[1].trim() : 'FAIL_EPOCH1 WRITE_FILE:recovered.txt=OK_EP2';
  const dispatchRes = await mcpClient.callTool({
    name: 'peer_dispatch',
    arguments: { botId: 'child-ep1', task: childTask },
  });
  const dispatched = JSON.parse(dispatchRes.content[0].text);
  // Keep parent busy briefly while child ep.1 fails and auto-recovers to ep.2.
  await new Promise((r) => setTimeout(r, 250));
  const waitExplicitRes = await mcpClient.callTool({
    name: 'peer_wait',
    arguments: { runIds: [dispatched.runId], waitMs: 20000 },
  });
  const waitExplicit = JSON.parse(waitExplicitRes.content[0].text);
  const waitOmittedRes = await mcpClient.callTool({
    name: 'peer_wait',
    arguments: { waitMs: 5000 },
  });
  const waitOmitted = JSON.parse(waitOmittedRes.content[0].text);
  const payload = { dispatchedRunId: dispatched.runId, explicit: waitExplicit, omitted: waitOmitted };
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-parent' }));
  console.log(JSON.stringify({ type: 'item.completed', item: { id: 'msg-parent', type: 'agent_message', text: 'PEER_WAIT_RESULT:' + JSON.stringify(payload) } }));
  await mcpClient.callTool({
    name: 'submit_handoff',
    arguments: {
      status: 'done',
      summary: 'PEER_WAIT_RESULT:' + JSON.stringify(payload),
      artifacts: [],
      evidence: ['recovered via ep.2'],
    },
  });
  await mcpClient.close();
  // Stay alive briefly so coordinator get_bot_runs wakes on DeliverableReady BEFORE parent completes.
  await new Promise((r) => setTimeout(r, 1500));
  console.log(JSON.stringify({
    type: 'turn.completed',
    model: 'gpt-6.1-terra',
    usage: { input_tokens: 500, cached_input_tokens: 0, output_tokens: 100, total_tokens: 600 },
  }));
} else if (stdin.includes('FAIL_CONFIGURATION:')) {
  // Supply the diagnostic via an explicit failed handoff to isolate the router's retry policy.
  const summary = /FAIL_CONFIGURATION:([^\\n]+)/.exec(stdin)[1];
  console.log(JSON.stringify({ status: 'failed', summary }));
  process.exit(1);
} else if (stdin.includes('FAIL_EPOCH1')) {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-fail-ep1' }));
  console.error('MOCK_EPOCH1_FAILURE: transient worker error');
  process.exit(1);
} else {
  const matchWrite = /WRITE_FILE:([a-zA-Z0-9_./-]+)=([a-zA-Z0-9_.-]+)/.exec(stdin);
  if (matchWrite) {
    const outPath = path.join(cwd, matchWrite[1]);
    mkdirSync(path.dirname(outPath), { recursive: true });
    writeFileSync(outPath, matchWrite[2] + '\\n', 'utf8');
  }
  if (stdin.includes('OVERSIZED_LINE')) {
    const bigBlob = 'X'.repeat(120 * 1024);
    console.log(JSON.stringify({ type: 'item.completed', item: { id: 'big-msg', type: 'reasoning', text: bigBlob } }));
  }
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-ok' }));
  console.log(JSON.stringify({ type: 'item.started', item: { id: 'cmd-1', type: 'command_execution', command: 'echo ok' } }));
  console.log(JSON.stringify({ type: 'item.completed', item: { id: 'cmd-1', type: 'command_execution', command: 'echo ok', exit_code: 0, status: 'completed' } }));
  console.log(JSON.stringify({ type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: 'DONE_IN_SANDBOX:' + path.basename(cwd) } }));
  console.log(JSON.stringify({
    type: 'turn.completed',
    model: 'gpt-6.1-terra',
    usage: { input_tokens: 1400, cached_input_tokens: 400, output_tokens: 250, total_tokens: 1650 },
  }));
}
`;
  await writeFile(codexPath, script, { mode: 0o755 });
  await writeFile(`${codexPath}.mjs`, js, 'utf8');
}

async function writeMockPiBinary(binDir: string): Promise<void> {
  const piPath = path.join(binDir, 'pi');
  const script = `#!/bin/sh
exec "${process.execPath}" "${piPath}.mjs" "$@"
`;
  const js = `
import { writeFileSync } from 'node:fs';
import path from 'node:path';

const prompt = process.argv[process.argv.length - 1] ?? '';
const cwd = process.cwd();
const matchWrite = /WRITE_FILE:([a-zA-Z0-9_.-]+)=([a-zA-Z0-9_.-]+)/.exec(prompt);
if (matchWrite) {
  writeFileSync(path.join(cwd, matchWrite[1]), matchWrite[2] + '\\n', 'utf8');
}
console.log(JSON.stringify({ type: 'session', id: 'pi-sess-1' }));
console.log(JSON.stringify({ type: 'tool_execution_start', toolCallId: 'pi-t1', toolName: 'write' }));
console.log(JSON.stringify({ type: 'tool_execution_end', toolCallId: 'pi-t1', toolName: 'write', isError: false }));
console.log(JSON.stringify({
  type: 'message_end',
  message: {
    role: 'assistant',
    model: 'gemini-hydrogen',
    content: [{ type: 'text', text: 'PI_DONE_FROM_SWAP' }],
    usage: { input: 900, output: 180, cacheRead: 200, totalTokens: 1280 },
  },
}));
console.log(JSON.stringify({ type: 'turn_end' }));
`;
  await writeFile(piPath, script, { mode: 0o755 });
  await writeFile(`${piPath}.mjs`, js, 'utf8');
}

describe('zerogrokd UDS, CoW Sandbox, >64KiB Telemetry & TaskSlot Hot-Swap Integration', () => {
  it('verifies binary resolution, >96 byte sun_path .addr fallback, ping, resolve_codex, and shutdown', { timeout: 15000 }, async (t) => {
    assert.equal(existsSync(RELEASE_BIN), true, `Missing verified binary at ${RELEASE_BIN}`);
    const expectedResolved = process.env.ZEROGROKD_BIN?.trim()
      ? RELEASE_BIN
      : existsSync(DIST_BIN)
        ? DIST_BIN
        : RELEASE_BIN;
    assert.equal(resolveZerogrokdBinary(), expectedResolved);
    assert.equal(resolveZerogrokdBinary(RELEASE_BIN), RELEASE_BIN);

    const { root, dataDir } = await makeTempFixture(t);
    const longDir = path.join(root, 'very-long-directory-segment-for-macos-sun-path-limit-verification-exceeding-96-bytes');
    await mkdir(longDir, { recursive: true });
    const longSocket = path.join(longDir, 'zerogrokd.sock');
    assert.ok(longSocket.length > 96);

    const client = new ZerogrokdClient({
      binaryPath: RELEASE_BIN,
      dataDir,
      socketPath: longSocket,
    });
    t.after(() => client.shutdown());

    const ping = await client.ping();
    assert.equal(typeof ping.pid, 'number');
    assert.equal(ping.dbPath, client.dbPath);
    assert.equal(existsSync(`${longSocket}.addr`), true, 'Expected .addr pointer file for >96 byte sun_path');

    const resolved = await client.resolveCodex('codex');
    assert.equal(resolved.requestedCmd, 'codex');
    assert.equal(typeof resolved.isNativeBinary, 'boolean');

    await client.shutdown();
    assert.equal(client.isRunning, false);
  });

  it('captures >64KiB JSONL telemetry, isolates parallel APFS CoW writes, and wakes without 30s polling', { timeout: 25000 }, async (t) => {
    const { dataDir, workspaceDir, binDir } = await makeTempFixture(t);
    await writeMockCodexBinary(binDir);
    await writeMockPiBinary(binDir);
    await writeFile(path.join(workspaceDir, 'seed.txt'), 'base\n', 'utf8');

    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}:${prevPath ?? ''}`;
    t.after(() => {
      process.env.PATH = prevPath;
    });

    const store = new BotStore({ dataDir });
    const registry = createDefaultAdapterRegistry();
    const router = new BotRouter({ store, registry, zerogrokdBin: RELEASE_BIN });
    t.after(() => router.shutdownAsync());

    const codexA = await store.createBot({
      id: 'codex-a',
      name: 'Codex A',
      agent: 'codex',
      permissionMode: 'full',
      routingPrompt: 'Worker A',
    });
    const codexB = await store.createBot({
      id: 'codex-b',
      name: 'Codex B',
      agent: 'codex',
      permissionMode: 'agent',
      routingPrompt: 'Worker B',
    });

    // Launch two concurrent writers against the SAME workspaceDir; APFS clonefile CoW avoids cwd_write_conflict.
    const t0 = Date.now();
    const [resA, resB] = await Promise.all([
      router.dispatchBot({
        botId: codexA.id,
        task: 'OVERSIZED_LINE WRITE_FILE:file_a.txt=alpha',
        cwd: workspaceDir,
        waitMs: 15_000,
      }),
      router.dispatchBot({
        botId: codexB.id,
        task: 'WRITE_FILE:file_b.txt=beta',
        cwd: workspaceDir,
        waitMs: 15_000,
      }),
    ]);
    const elapsedMs = Date.now() - t0;

    assert.equal(resA.isError, false);
    assert.equal(resB.isError, false);
    assert.equal(resA.result.status, 'completed');
    assert.equal(resB.result.status, 'completed');
    assert.equal(resA.result.isolationMode, 'cow');
    assert.equal(resB.result.isolationMode, 'cow');
    assert.equal(resA.result.mergeStatus, 'merged');
    assert.equal(resB.result.mergeStatus, 'merged');
    assert.ok(elapsedMs < 10_000, `Expected fast UDS wakeup without 30s polling, got ${elapsedMs}ms`);

    // Both isolated CoW edits merged cleanly into real workspaceDir.
    assert.equal(await readFile(path.join(workspaceDir, 'file_a.txt'), 'utf8'), 'alpha\n');
    assert.equal(await readFile(path.join(workspaceDir, 'file_b.txt'), 'utf8'), 'beta\n');

    // Verify >120KiB JSONL line did NOT drop subsequent turn.completed token/tool/step telemetry!
    assert.equal(resA.result.telemetry?.usage?.totalTokens, 1650);
    assert.equal(resA.result.telemetry?.usage?.cacheReadTokens, 400);
    assert.equal(resA.result.telemetry?.totalToolCalls, 1);
    assert.deepEqual(resA.result.telemetry?.tools.map((tool) => tool.name), ['bash']);
    assert.ok((resA.result.telemetry?.steps?.value ?? 0) >= 2);
    assert.equal(resA.result.telemetry?.reportedModel, 'gpt-6.1-terra');
  });

  it('normalizes daemon tool aliases and deduplicates merged local/daemon tool usage', () => {
    assert.equal(normalizeDaemonToolName('command_execution'), 'bash');
    assert.equal(normalizeDaemonToolName('zerogrok:submit_handoff'), 'submit_handoff');
    assert.equal(normalizeDaemonToolName('mcp__zerogrok__submit_handoff'), 'submit_handoff');
    assert.equal(normalizeDaemonToolName('mcp__srv__sub__tool'), 'sub__tool');
    assert.equal(normalizeDaemonToolName('mcp_agy-dart_fast_read_slices'), 'mcp_agy-dart_fast_read_slices');

    const merged = mapDaemonTelemetryToRunTelemetry(
      {
        model: 'gpt-6.1-terra',
        steps: 4,
        totalToolCalls: 3,
        toolCounts: { command_execution: 2, 'zerogrok:submit_handoff': 1 },
        usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 },
      },
      'codex',
      {
        requestedModel: 'gpt-6.1-terra',
        tools: [
          { name: 'bash', count: 2, running: 1, errors: 1 },
          { name: 'submit_handoff', count: 1, running: 0, errors: 0 },
          { name: 'read_file', count: 5, running: 1, errors: 0 },
        ],
        totalToolCalls: 8,
        throughSeq: 11,
      },
    );
    assert.deepEqual(merged?.tools, [
      { name: 'read_file', count: 5, running: 1, errors: 0 },
      { name: 'bash', count: 2, running: 1, errors: 1 },
      { name: 'submit_handoff', count: 1, running: 0, errors: 0 },
    ]);
    assert.equal(merged?.totalToolCalls, 8);
  });

  it('supports bypass TaskSlot hot_swap_slot (epoch 1 -> epoch 2) via MCP tool and preserves superseded lineage', { timeout: 25000 }, async (t) => {
    const { dataDir, workspaceDir, binDir } = await makeTempFixture(t);
    await writeMockCodexBinary(binDir);
    await writeMockPiBinary(binDir);

    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}:${prevPath ?? ''}`;
    t.after(() => {
      process.env.PATH = prevPath;
    });

    const { server, store, router } = createBotMcpServer({ dataDir });
    const client = new Client({ name: 'hotswap-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    t.after(async () => {
      await client.close();
      await router.shutdownAsync();
    });

    await store.createBot({
      id: 'codex-hang',
      name: 'Codex Hang',
      agent: 'codex',
      permissionMode: 'full',
      routingPrompt: 'Slow codex',
    });
    await store.createBot({
      id: 'pi-fast',
      name: 'Pi Fast',
      agent: 'pi',
      permissionMode: 'full',
      routingPrompt: 'Fast pi',
    });

    const ep1Res = await client.callTool({
      name: 'dispatch_bot',
      arguments: {
        botId: 'codex-hang',
        task: 'SLOW_HANG_EPOCH1',
        cwd: workspaceDir,
        waitMs: 0,
      },
    });
    const ep1 = ep1Res.structuredContent as { runId: string; status: string; slotId?: string; slotEpoch?: number };
    assert.equal(ep1.status, 'running');
    assert.ok(ep1.slotId, 'Expected slotId on zerogrokd run');
    assert.equal(ep1.slotEpoch, 1);

    // Wait briefly until zerogrokd has registered the slot in SQLite.
    for (let i = 0; i < 40; i += 1) {
      const rec = await store.getRun(ep1.runId);
      if (rec?.daemonRunId) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    const swapRes = await client.callTool({
      name: 'hot_swap_slot',
      arguments: {
        slotId: ep1.slotId,
        runId: ep1.runId,
        newBotId: 'pi-fast',
        revisedTask: 'WRITE_FILE:swapped.txt=epoch2',
        reason: 'unit_test_bypass_hotswap',
        waitMs: 15_000,
      },
    });
    assert.equal(swapRes.isError, undefined, JSON.stringify(swapRes));
    const swapped = swapRes.structuredContent as {
      slotId: string;
      epoch: number;
      oldRunId: string;
      newRunId: string;
      status: string;
      botId: string;
    };
    assert.equal(swapped.slotId, ep1.slotId);
    assert.equal(swapped.epoch, 2);
    assert.equal(swapped.oldRunId, ep1.runId);
    assert.equal(swapped.botId, 'pi-fast');
    assert.equal(swapped.status, 'completed');

    const oldRec = await store.getRun(ep1.runId);
    const newRec = await store.getRun(swapped.newRunId);
    assert.equal(oldRec?.status, 'cancelled');
    assert.equal(oldRec?.supersededByRunId, swapped.newRunId);
    assert.equal(newRec?.status, 'completed');
    assert.equal(newRec?.slotEpoch, 2);
    assert.equal(newRec?.isolationMode, 'cow');
    assert.equal(newRec?.mergeStatus, 'merged');
    assert.equal(newRec?.telemetry?.usage?.totalTokens, 1280);
    assert.equal(newRec?.telemetry?.totalToolCalls, 1);
    assert.equal(await readFile(path.join(workspaceDir, 'swapped.txt'), 'utf8'), 'epoch2\n');
  });

  it('enforces dispatch_bot writeScopeGlobs/objectiveGates and supports model-visible cancel_bot_run', { timeout: 25000 }, async (t) => {
    const { dataDir, workspaceDir, binDir } = await makeTempFixture(t);
    await writeMockCodexBinary(binDir);
    await mkdir(path.join(workspaceDir, 'allowed'), { recursive: true });

    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}:${prevPath ?? ''}`;
    t.after(() => {
      process.env.PATH = prevPath;
    });

    const { server, store, router } = createBotMcpServer({ dataDir });
    const client = new Client({ name: 'contract-cancel-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    t.after(async () => {
      await client.close();
      await router.shutdownAsync();
    });

    await store.createBot({
      id: 'codex-gated',
      name: 'Codex Gated',
      agent: 'codex',
      permissionMode: 'full',
      routingPrompt: 'Scoped worker',
    });

    // 1. Out-of-scope write MUST be blocked by zerogrokd ScopeViolation / contract gate without touching workspaceDir.
    const oobRes = await client.callTool({
      name: 'dispatch_bot',
      arguments: {
        botId: 'codex-gated',
        task: 'WRITE_FILE:illegal.txt=bad',
        cwd: workspaceDir,
        writeScopeGlobs: ['allowed/**'],
        objectiveGates: [{ kind: 'file_exists', id: 'out-file', path: 'allowed/ok.txt', min_bytes: 2 }],
        supervision: 'rest_for_one',
        waitMs: 15_000,
      },
    });
    assert.equal(oobRes.isError, true);
    assert.equal(existsSync(path.join(workspaceDir, 'illegal.txt')), false);

    // 2. In-scope write passing file_exists gate MUST succeed and merge cleanly.
    const okRes = await client.callTool({
      name: 'dispatch_bot',
      arguments: {
        botId: 'codex-gated',
        task: 'WRITE_FILE:allowed/ok.txt=valid',
        cwd: workspaceDir,
        writeScopeGlobs: ['allowed/**'],
        objectiveGates: [{ kind: 'file_exists', id: 'out-file', path: 'allowed/ok.txt', min_bytes: 2 }],
        supervision: 'rest_for_one',
        waitMs: 15_000,
      },
    });
    assert.equal(okRes.isError, undefined, JSON.stringify(okRes));
    assert.equal((okRes.structuredContent as { status: string }).status, 'completed');
    assert.equal(await readFile(path.join(workspaceDir, 'allowed/ok.txt'), 'utf8'), 'valid\n');

    // 3. Model-visible cancel_bot_run cancels a running slot cleanly.
    const hangRes = await client.callTool({
      name: 'dispatch_bot',
      arguments: {
        botId: 'codex-gated',
        task: 'SLOW_HANG_EPOCH1',
        cwd: workspaceDir,
        waitMs: 0,
      },
    });
    const hangRunId = (hangRes.structuredContent as { runId: string }).runId;
    for (let i = 0; i < 40; i += 1) {
      const rec = await store.getRun(hangRunId);
      if (rec?.daemonRunId) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    const cancelRes = await client.callTool({
      name: 'cancel_bot_run',
      arguments: { runId: hangRunId, cascade: true },
    });
    assert.equal(cancelRes.isError, undefined, JSON.stringify(cancelRes));
    const cancelled = cancelRes.structuredContent as { cancelled: boolean; cancelledRunIds: string[] };
    assert.equal(cancelled.cancelled, true);
    assert.ok(cancelled.cancelledRunIds.includes(hangRunId));
    assert.equal((await store.getRun(hangRunId))?.status, 'cancelled');

    // 4. Reject camelCase ObjectiveGate typos via strict schema validation.
    const badGateRes = await client.callTool({
      name: 'dispatch_bot',
      arguments: {
        botId: 'codex-gated',
        task: 'should fail schema validation',
        cwd: workspaceDir,
        objectiveGates: [{ kind: 'file_exists', id: 'bad', path: 'allowed/ok.txt', minBytes: 5 }],
      },
    });
    assert.equal(badGateRes.isError, true);
    const badText = (badGateRes.content as Array<{ text?: string }>)?.[0]?.text ?? '';
    assert.match(badText, /minBytes|unrecognized/i);

    // 5. Hot-swapping a failed run preserves supersededByRunId, and cancelling an epoch-2 run resolves as cancelled.
    const oobRunId = (oobRes.structuredContent as { runId: string; slotId: string }).runId;
    const oobSlotId = (oobRes.structuredContent as { runId: string; slotId: string }).slotId;
    const swapFailedRes = await client.callTool({
      name: 'hot_swap_slot',
      arguments: {
        slotId: oobSlotId,
        runId: oobRunId,
        revisedTask: 'SLOW_HANG_EPOCH1',
        reason: 'recover_failed_epoch1',
        waitMs: 0,
      },
    });
    assert.equal(swapFailedRes.isError, undefined, JSON.stringify(swapFailedRes));
    const ep2HangRunId = (swapFailedRes.structuredContent as { newRunId: string }).newRunId;
    assert.equal((await store.getRun(oobRunId))?.supersededByRunId, ep2HangRunId);

    for (let i = 0; i < 40; i += 1) {
      const rec = await store.getRun(ep2HangRunId);
      if (rec?.daemonRunId) break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const cancelEp2Res = await client.callTool({
      name: 'cancel_bot_run',
      arguments: { runId: ep2HangRunId },
    });
    assert.equal(cancelEp2Res.isError, undefined, JSON.stringify(cancelEp2Res));
    assert.equal((await store.getRun(ep2HangRunId))?.status, 'cancelled');

    // 6. Reject explicit TaskContract guardrails when zerogrokd is disabled (never fail open or leak bridge).
    const noDaemonRouter = new BotRouter({ store, registry: createDefaultAdapterRegistry(), zerogrokd: false });
    t.after(() => noDaemonRouter.shutdownAsync());
    await assert.rejects(
      () =>
        noDaemonRouter.dispatchBot({
          botId: 'codex-gated',
          task: 'WRITE_FILE:illegal.txt=bad',
          cwd: workspaceDir,
          writeScopeGlobs: ['allowed/**'],
        }),
      (err: unknown) => (err as { code?: string })?.code === 'zerogrokd_required',
    );
  });

  it('auto-recovers failed child via fallbackBotIds while waking coordinator get_bot_runs early and returning ep.2 to upstream peer_wait', { timeout: 30000 }, async (t) => {
    const { dataDir, workspaceDir, binDir } = await makeTempFixture(t);
    await writeMockCodexBinary(binDir);
    await writeMockPiBinary(binDir);

    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}:${prevPath ?? ''}`;
    t.after(() => {
      process.env.PATH = prevPath;
    });

    const { server, store, router } = createBotMcpServer({ dataDir });
    const client = new Client({ name: 'auto-recover-dual-report-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    t.after(async () => {
      await client.close();
      await router.shutdownAsync();
    });

    await store.createBot({
      id: 'parent-lead',
      name: 'Parent Lead',
      agent: 'codex',
      permissionMode: 'full',
      allowedPeerIds: ['child-ep1', 'child-ep2'],
      routingPrompt: 'Lead delegator',
    });
    await store.createBot({
      id: 'child-ep1',
      name: 'Child Ep1',
      agent: 'codex',
      permissionMode: 'full',
      fallbackBotIds: ['child-ep2'],
      routingPrompt: 'Primary child worker',
    });
    await store.createBot({
      id: 'child-ep2',
      name: 'Child Ep2',
      agent: 'pi',
      permissionMode: 'full',
      routingPrompt: 'Fallback pi worker',
    });

    const parentDispatch = await client.callTool({
      name: 'dispatch_bot',
      arguments: {
        botId: 'parent-lead',
        task: 'PARENT_DELEGATE_AND_WAIT\nCHILD_TASK:FAIL_EPOCH1 WRITE_FILE:recovered.txt=OK_EP2',
        cwd: workspaceDir,
        waitMs: 0,
      },
    });
    assert.equal(parentDispatch.isError, undefined, JSON.stringify(parentDispatch));
    const parentRunId = (parentDispatch.structuredContent as { runId: string }).runId;

    // Coordinator monitors rootRunId via get_bot_runs with waitMs=15000.
    // It MUST wake up early on child DeliverableReady (while parent-lead is still running),
    // and incremental afterEventId queries should return subsequent milestones cleanly.
    const t0 = Date.now();
    let seenDeliverable = false;
    let cursor = 0;
    const allWakeEvents: Array<{ eventId: number; eventType: string; runId: string; handoff?: { summary?: string } }> = [];
    let lastWakePayload: {
      runs: Array<{ runId: string; status: string }>;
      childRuns?: Array<{ runId: string; botId: string; status: string; slotEpoch?: number; supersededByRunId?: string; handoff?: { summary?: string } }>;
      recentEvents?: Array<{ eventId: number; eventType: string; runId: string; handoff?: { summary?: string } }>;
      lastEventId?: number;
    } | undefined;

    while (!seenDeliverable && Date.now() - t0 < 12_000) {
      const monitorRes = await client.callTool({
        name: 'get_bot_runs',
        arguments: {
          runId: parentRunId,
          waitMs: 12_000,
          ...(cursor > 0 ? { afterEventId: cursor } : {}),
        },
      });
      assert.equal(monitorRes.isError, undefined, JSON.stringify(monitorRes));
      lastWakePayload = monitorRes.structuredContent as typeof lastWakePayload;
      if (lastWakePayload?.lastEventId) {
        cursor = lastWakePayload.lastEventId;
      }
      if (lastWakePayload?.recentEvents?.length) {
        allWakeEvents.push(...lastWakePayload.recentEvents);
      }
      if (lastWakePayload?.recentEvents?.some((ev) => ev.eventType === 'DeliverableReady')) {
        seenDeliverable = true;
      }
    }
    const elapsedToWakeMs = Date.now() - t0;
    assert.equal(seenDeliverable, true, `Expected DeliverableReady wakeup, got ${JSON.stringify(lastWakePayload)}`);
    assert.ok(elapsedToWakeMs < 10_000, `Expected early coordinator wakeup (<10s), took ${elapsedToWakeMs}ms`);
    assert.ok(
      allWakeEvents.some((ev) => ev.eventType === 'SlotAttemptFailed'),
      'Expected SlotAttemptFailed across wakeup events',
    );
    assert.ok(
      allWakeEvents.some((ev) => ev.eventType === 'SlotHotSwapped'),
      'Expected SlotHotSwapped across wakeup events',
    );
    const deliverableEv = allWakeEvents.find((ev) => ev.eventType === 'DeliverableReady');
    assert.ok(deliverableEv?.handoff?.summary, 'DeliverableReady should carry child handoff summary');

    // Wait for parent-lead to finish so we can inspect its received peer_wait result.
    const parentDoneRes = await client.callTool({
      name: 'get_bot_runs',
      arguments: { runId: parentRunId, waitMs: 10_000 },
    });
    const parentDonePayload = parentDoneRes.structuredContent as {
      runs: Array<{ runId: string; status: string; handoff?: { summary?: string } }>;
      childRuns?: Array<{ runId: string; botId: string; status: string; slotEpoch?: number; supersededByRunId?: string }>;
    };
    assert.equal(parentDonePayload.runs[0]?.status, 'completed');
    const children = parentDonePayload.childRuns ?? [];
    const ep1Child = children.find((c) => c.botId === 'child-ep1');
    const ep2Child = children.find((c) => c.botId === 'child-ep2');
    assert.ok(ep1Child && ep2Child, `Expected both ep.1 and ep.2 children, got ${JSON.stringify(children)}`);
    assert.equal(ep1Child.supersededByRunId, ep2Child.runId);
    assert.equal(ep2Child.slotEpoch, 2);
    assert.equal(ep2Child.status, 'completed');
    assert.equal(await readFile(path.join(workspaceDir, 'recovered.txt'), 'utf8'), 'OK_EP2\n');

    const parentSummary = parentDonePayload.runs[0]?.handoff?.summary ?? '';
    const prefixIdx = parentSummary.indexOf('PEER_WAIT_RESULT:');
    assert.ok(prefixIdx >= 0, `Expected PEER_WAIT_RESULT in parent handoff: ${parentSummary}`);
    const parsedParent = JSON.parse(parentSummary.slice(prefixIdx + 'PEER_WAIT_RESULT:'.length)) as {
      dispatchedRunId: string;
      explicit: {
        settled: boolean;
        summary: { completed: number; failed: number };
        results: Array<{ runId: string; botId: string; status: string; recoveredFromRunId?: string; handoff?: { summary?: string } }>;
      };
      omitted: {
        settled: boolean;
        summary: { completed: number; failed: number };
        results: Array<{ runId: string; botId: string; status: string }>;
      };
    };
    assert.equal(parsedParent.dispatchedRunId, ep1Child.runId);
    assert.equal(parsedParent.explicit.settled, true);
    assert.equal(parsedParent.explicit.summary.completed, 1);
    assert.equal(parsedParent.explicit.summary.failed, 0);
    assert.equal(parsedParent.explicit.results[0]?.runId, ep2Child.runId);
    assert.equal(parsedParent.explicit.results[0]?.botId, 'child-ep2');
    assert.equal(parsedParent.explicit.results[0]?.status, 'completed');
    assert.equal(parsedParent.explicit.results[0]?.recoveredFromRunId, ep1Child.runId);
    assert.ok(parsedParent.explicit.results[0]?.handoff?.summary?.includes('PI_DONE_FROM_SWAP'));

    assert.equal(parsedParent.omitted.settled, true);
    assert.equal(parsedParent.omitted.summary.completed, 1);
    assert.equal(parsedParent.omitted.results[0]?.runId, ep2Child.runId);
  });

  it('uses configured fallbacks for missing models without retrying the same bot or recovering denials', { timeout: 15000 }, async (t) => {
    const { dataDir, workspaceDir, binDir } = await makeTempFixture(t);
    await writeMockCodexBinary(binDir);
    await writeMockPiBinary(binDir);
    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}:${prevPath ?? ''}`;
    t.after(() => { process.env.PATH = prevPath; });

    const store = new BotStore({ dataDir });
    const router = new BotRouter({ store, registry: createDefaultAdapterRegistry(), zerogrokdBin: RELEASE_BIN });
    t.after(() => router.shutdownAsync());
    const bot = await store.createBot({
      id: 'config-failure', name: 'Config Failure', agent: 'codex', permissionMode: 'full', routingPrompt: 'Worker',
    });
    const missingModel = 'Error: Model "cursor/grok-4.7" not found. Use --list-models';
    for (const diagnostic of [missingModel, 'Error: Model "cursor/grok-4.7" not found', 'jetski: no output produced']) {
      await t.test(diagnostic, async () => {
        const { result } = await router.dispatchBot({
          botId: bot.id, task: `FAIL_CONFIGURATION:${diagnostic}`, cwd: workspaceDir, waitMs: 10_000,
        });
        assert.equal(result.status, 'failed');
        const events = router.getCoordinatorEvents(result.rootRunId ?? result.runId).events;
        assert.ok(events.some((ev) => ev.eventType === 'SlotAttemptFailed' && ev.summary.includes(diagnostic)));
        assert.equal(result.slotEpoch, 1, 'configuration failure must not start auto_recover_same_bot');
        assert.equal((await store.listRuns()).filter((run) => run.slotId === result.slotId).length, 1);
        assert.ok(!events.some((ev) => ev.eventType === 'SlotHotSwapped'));
      });
    }

    const fallback = await store.createBot({
      id: 'config-fallback', name: 'Config Fallback', agent: 'pi', permissionMode: 'full', routingPrompt: 'Fallback',
    });
    const primary = await store.createBot({
      id: 'config-primary', name: 'Config Primary', agent: 'codex', permissionMode: 'full',
      routingPrompt: 'Worker', fallbackBotIds: [fallback.id],
    });
    const { result } = await router.dispatchBot({
      botId: primary.id, task: `FAIL_CONFIGURATION:${missingModel}`, cwd: workspaceDir, waitMs: 10_000,
    });
    assert.equal(result.status, 'completed');
    assert.equal(result.botId, fallback.id);
    assert.equal(result.slotEpoch, 2);
    assert.ok(result.recoveredFromRunId);
    const events = router.getCoordinatorEvents(result.rootRunId ?? result.runId).events;
    assert.ok(events.some((ev) => ev.eventType === 'SlotAttemptFailed' && ev.summary.includes(missingModel)));
    assert.ok(events.some((ev) => ev.eventType === 'SlotHotSwapped'));
  });

  it('settles antigravity headless exit zero as denied on dispatch and hot-swap', { timeout: 15000 }, async (t) => {
    const { dataDir, workspaceDir, binDir } = await makeTempFixture(t);
    const diagnostic = 'jetski: no output produced — a tool required the "mcp" permission that headless mode cannot prompt for, so it was auto-denied';
    await writeFile(path.join(binDir, 'agy'), `#!/bin/sh
printf '%s\\n' '{"event":"result","result":{"status":"SUCCESS","response":"Partial response"}}'
printf '%s\\n' '${diagnostic}' >&2
exit 0
`, { mode: 0o755 });
    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}:${prevPath ?? ''}`;
    t.after(() => { process.env.PATH = prevPath; });

    const store = new BotStore({ dataDir });
    const daemon = new ZerogrokdClient({ binaryPath: RELEASE_BIN, dataDir });
    const router = new BotRouter({ store, registry: createDefaultAdapterRegistry(), zerogrokd: daemon });
    t.after(() => router.shutdownAsync());
    const bot = await store.createBot({
      id: 'headless-denial', name: 'Headless Denial', agent: 'antigravity', permissionMode: 'agent', routingPrompt: 'Worker',
    });
    const { result } = await router.dispatchBot({ botId: bot.id, task: 'Run a tool', cwd: workspaceDir, waitMs: 5_000 });
    assert.equal(result.exitCode, 0);
    assert.equal(result.status, 'denied');
    assert.ok(result.error?.includes(diagnostic));
    assert.equal(result.slotEpoch, 1);
    assert.equal((await store.listRuns()).filter((run) => run.slotId === result.slotId).length, 1);
    const rootRunId = result.rootRunId ?? result.runId;
    const initialEvents = router.getCoordinatorEvents(rootRunId).events;
    assert.ok(initialEvents.some((ev) => ev.eventType === 'SlotAttemptFailed' && ev.summary.includes(diagnostic)));
    assert.ok(!initialEvents.some((ev) => ev.eventType === 'DeliverableReady' || ev.eventType === 'SlotHotSwapped'));

    const swap = await router.hotSwapSlot({ runId: result.runId, waitMs: 5_000 });
    assert.equal(swap.epoch, 2);
    assert.equal(swap.status, 'denied');
    const swapped = await store.getRun(swap.newRunId);
    assert.equal(swapped?.exitCode, 0);
    assert.ok(swapped?.error?.includes(diagnostic));
    const { runs } = await daemon.inspectDag(rootRunId);
    const { events } = await daemon.waitForEvents({ rootRunId, waitMs: 0 });
    assert.equal(runs.find((run) => run.epoch === 2)?.status, 'denied');
    assert.equal(events.filter((ev) => ev.eventType === 'SlotAttemptFailed').length, 2);
    assert.ok(!events.some((ev) => ev.eventType === 'DeliverableReady'));
    assert.equal(runs.length, 2, 'denied attempts must not be retried automatically');
  });

  it('blocks auto-recovery on permission escalation or disallowed peer fallback', { timeout: 25000 }, async (t) => {
    const { dataDir, workspaceDir, binDir } = await makeTempFixture(t);
    await writeMockCodexBinary(binDir);
    await writeMockPiBinary(binDir);

    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}:${prevPath ?? ''}`;
    t.after(() => {
      process.env.PATH = prevPath;
    });

    const store = new BotStore({ dataDir });
    const registry = createDefaultAdapterRegistry();
    const router = new BotRouter({ store, registry, zerogrokdBin: RELEASE_BIN });
    t.after(() => router.shutdownAsync());

    await store.createBot({
      id: 'parent-guard',
      name: 'Parent Guard',
      agent: 'codex',
      permissionMode: 'full',
      allowedPeerIds: ['child-plan', 'child-full'], // child-blocked is omitted
      routingPrompt: 'Parent',
    });
    await store.createBot({
      id: 'child-plan',
      name: 'Child Plan',
      agent: 'codex',
      permissionMode: 'plan',
      // child-full escalates permission (full > plan); child-blocked is outside parent allowedPeerIds.
      fallbackBotIds: ['child-full', 'child-blocked'],
      routingPrompt: 'Read-only worker',
    });
    await store.createBot({
      id: 'child-full',
      name: 'Child Full',
      agent: 'pi',
      permissionMode: 'full',
      routingPrompt: 'Escalated fallback',
    });
    await store.createBot({
      id: 'child-blocked',
      name: 'Child Blocked',
      agent: 'pi',
      permissionMode: 'plan',
      routingPrompt: 'Disallowed peer',
    });

    const res = await router.dispatchBot({
      botId: 'child-plan',
      task: 'FAIL_EPOCH1 WRITE_FILE:should_not_exist.txt=bad',
      cwd: workspaceDir,
      callerBotId: 'parent-guard',
      waitMs: 15_000,
    });
    assert.equal(res.result.status, 'failed');
    assert.equal(existsSync(path.join(workspaceDir, 'should_not_exist.txt')), false);
    const runs = await store.listRuns();
    assert.equal(runs.length, 1, 'Expected no ep.2 fallback run when all candidates violate security guards');
  });

  it('attaches to an existing live zerogrokd daemon on the same dataDir without spawning a duplicate or shutting it down on detach', async (t) => {
    const { dataDir } = await makeTempFixture(t);
    const clientA = new ZerogrokdClient({ binaryPath: RELEASE_BIN, dataDir });
    const clientB = new ZerogrokdClient({ binaryPath: RELEASE_BIN, dataDir });
    t.after(async () => {
      await clientB.shutdown();
      await clientA.shutdown();
    });

    const pingA = await clientA.ping();
    assert.ok(typeof pingA.pid === 'number' && pingA.pid > 0);
    const snapA = clientA.getDiagnosticsSnapshot();
    assert.equal(snapA.running, true);
    assert.equal(snapA.pid, pingA.pid);

    const pingB = await clientB.ping();
    assert.equal(pingB.pid, pingA.pid);
    assert.equal(clientB.getDiagnosticsSnapshot().pid, snapA.pid);

    // Detaching secondary clientB must leave clientA's daemon alive.
    await clientB.shutdown();
    const pingA2 = await clientA.ping();
    assert.equal(pingA2.pid, pingA.pid);
  });

  it('rejects requireMcpHandoff on non-bridge adapters and preserves clean baseContext + peerEnv across multi-epoch hot-swaps', { timeout: 30000 }, async (t) => {
    const { dataDir, workspaceDir, binDir } = await makeTempFixture(t);
    await writeMockCodexBinary(binDir);

    const agyPath = path.join(binDir, 'agy');
    const agyScript = `#!/bin/sh
exec "${process.execPath}" "${agyPath}.mjs" "$@"
`;
    const agyJs = `
import { writeFileSync } from 'node:fs';
import path from 'node:path';
const pIdx = process.argv.indexOf('-p');
const prompt = pIdx >= 0 ? (process.argv[pIdx + 1] ?? '') : '';
const epochTag = process.env.ZEROGROK_CALLER_BOT_ID || 'none';
writeFileSync(
  path.join(${JSON.stringify(dataDir)}, 'agy-' + epochTag + '.json'),
  JSON.stringify({
    prompt,
    peerCli: process.env.ZEROGROK_PEER_CLI ?? null,
    parentRunId: process.env.ZEROGROK_PARENT_RUN_ID ?? null,
    callerBotId: process.env.ZEROGROK_CALLER_BOT_ID ?? null,
  }),
  'utf8',
);
if (prompt.includes('HOLD_FOR_EP3')) {
  console.log(JSON.stringify({ event: 'init', conversation_id: 'c-ep2', init: { model: 'gemini-4-neon-xhigh' } }));
  setInterval(() => {}, 1000);
} else {
  console.log(JSON.stringify({ event: 'init', conversation_id: 'c-ep3', init: { model: 'gemini-4-neon-high' } }));
  console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: '\\x60\\x60\\x60zerogrok-handoff\\n{"status":"done","summary":"agy swapped ok","artifacts":[],"evidence":["ok"]}\\n\\x60\\x60\\x60' } }));
}
`;
    await writeFile(agyPath, agyScript, { mode: 0o755 });
    await writeFile(`${agyPath}.mjs`, agyJs, 'utf8');

    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}:${prevPath ?? ''}`;
    t.after(() => {
      process.env.PATH = prevPath;
    });

    const store = new BotStore({ dataDir });
    const registry = createDefaultAdapterRegistry();
    const daemon = new ZerogrokdClient({ binaryPath: RELEASE_BIN, dataDir });
    const router = new BotRouter({ store, registry, zerogrokd: daemon });
    t.after(() => router.shutdownAsync());

    await store.createBot({
      id: 'codex-ep1',
      name: 'Codex Ep1',
      agent: 'codex',
      permissionMode: 'full',
      routingPrompt: 'Slow codex',
    });
    await store.createBot({
      id: 'peer-helper',
      name: 'Peer Helper',
      agent: 'codex',
      permissionMode: 'full',
      routingPrompt: 'Desktop helper',
    });
    await store.createBot({
      id: 'agy-ep2',
      name: 'Agy Ep2',
      agent: 'antigravity',
      model: 'gemini-4-neon-xhigh',
      permissionMode: 'full',
      allowedPeerIds: ['peer-helper'],
      routingPrompt: 'Agy peer-capable worker',
    });
    await store.createBot({
      id: 'agy-ep3',
      name: 'Agy Ep3',
      agent: 'antigravity',
      model: 'gemini-4-neon-high',
      permissionMode: 'agent',
      allowedPeerIds: ['peer-helper'],
      routingPrompt: 'Agy final worker',
    });

    await assert.rejects(
      () =>
        router.dispatchBot({
          botId: 'agy-ep2',
          task: 'Should reject strict MCP handoff on non-bridge agy',
          cwd: workspaceDir,
          requireMcpHandoff: true,
        }),
      (err: unknown) => (err as { code?: string })?.code === 'invalid_request',
    );

    const ep1 = await router.dispatchBot({
      botId: 'codex-ep1',
      task: 'SLOW_HANG_EPOCH1',
      context: 'USER_BASE_CTX',
      cwd: workspaceDir,
      writeScopeGlobs: ['allowed/**'],
      waitMs: 0,
    });
    assert.ok(ep1.result.slotId);
    for (let i = 0; i < 40; i += 1) {
      if ((await store.getRun(ep1.result.runId))?.daemonRunId) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    const swap2 = await router.hotSwapSlot({
      slotId: ep1.result.slotId,
      runId: ep1.result.runId,
      newBotId: 'agy-ep2',
      revisedTask: 'HOLD_FOR_EP3',
      waitMs: 0,
    });
    assert.equal(swap2.epoch, 2);
    for (let i = 0; i < 40; i += 1) {
      if (existsSync(path.join(dataDir, 'agy-agy-ep2.json'))) break;
      await new Promise((r) => setTimeout(r, 50));
    }

    const swap3 = await router.hotSwapSlot({
      slotId: ep1.result.slotId,
      runId: swap2.newRunId,
      newBotId: 'agy-ep3',
      revisedTask: 'FINISH_EP3',
      waitMs: 15_000,
    });
    assert.equal(swap3.epoch, 3);
    assert.equal(swap3.status, 'completed');
    const dag = await daemon.inspectDag(ep1.result.rootRunId ?? ep1.result.runId);
    const swappedRun = dag.runs.find((run) => run.slotId === ep1.result.slotId && run.epoch === 3);
    assert.deepEqual([swappedRun?.agent, swappedRun?.permissionMode], ['antigravity', 'agent']);

    const ep2Captured = JSON.parse(await readFile(path.join(dataDir, 'agy-agy-ep2.json'), 'utf8')) as {
      prompt: string;
      peerCli: string | null;
      parentRunId: string | null;
      callerBotId: string | null;
    };
    const ep3Captured = JSON.parse(await readFile(path.join(dataDir, 'agy-agy-ep3.json'), 'utf8')) as {
      prompt: string;
      peerCli: string | null;
      parentRunId: string | null;
      callerBotId: string | null;
    };
    assert.ok(ep2Captured.peerCli?.endsWith('peer.mjs') || ep2Captured.peerCli?.endsWith('peer.ts'));
    assert.equal(ep2Captured.parentRunId, swap2.newRunId);
    assert.equal(ep2Captured.callerBotId, 'agy-ep2');
    assert.equal(ep3Captured.parentRunId, swap3.newRunId);
    assert.equal(ep3Captured.callerBotId, 'agy-ep3');
    assert.match(ep3Captured.prompt, /USER_BASE_CTX/);
    assert.match(ep3Captured.prompt, /\[Task Contract\]/);
    assert.match(ep3Captured.prompt, /allowed\/\*\*/);
    assert.match(ep3Captured.prompt, /\[ZeroGrok Peer Bots\]/);
    assert.match(ep3Captured.prompt, /```zerogrok-handoff/);
    // Ensure ep.1 -> ep.2 -> ep.3 did NOT duplicate [ZeroGrok Child Execution] or [ZeroGrok Handoff Contract].
    assert.equal(ep3Captured.prompt.split('[ZeroGrok Child Execution]').length - 1, 1);
    assert.equal(ep3Captured.prompt.split('[ZeroGrok Handoff Contract]').length - 1, 1);

    // Post-terminal failure hot-swap (after ep.1 exited and left activeRuns) must still retain baseContext + [Task Contract]
    // and reject hot-swapping a requireMcpHandoff=true slot onto a non-bridge antigravity bot.
    const failedStrict = await router.dispatchBot({
      botId: 'codex-ep1',
      task: 'FAIL_EPOCH1',
      context: 'POST_FAIL_BASE_CTX',
      cwd: workspaceDir,
      writeScopeGlobs: ['scoped/**'],
      requireMcpHandoff: true,
      waitMs: 15_000,
    });
    assert.equal(failedStrict.result.status, 'failed');
    assert.ok(failedStrict.result.slotId);
    assert.equal(router.getActiveRunIds().includes(failedStrict.result.runId), false);

    await assert.rejects(
      () =>
        router.hotSwapSlot({
          slotId: failedStrict.result.slotId,
          runId: failedStrict.result.runId,
          newBotId: 'agy-ep3',
          revisedTask: 'SHOULD_REJECT_NON_BRIDGE_SWAP',
        }),
      (err: unknown) => (err as { code?: string })?.code === 'invalid_request',
    );

    const failedNormal = await router.dispatchBot({
      botId: 'codex-ep1',
      task: 'FAIL_EPOCH1',
      context: 'TERMINAL_SWAP_CTX',
      cwd: workspaceDir,
      writeScopeGlobs: ['after-fail/**'],
      waitMs: 15_000,
    });
    assert.equal(failedNormal.result.status, 'failed');
    assert.ok(failedNormal.result.slotId);
    assert.equal(router.getActiveRunIds().includes(failedNormal.result.runId), false);

    await store.createBot({
      id: 'agy-post-fail',
      name: 'Agy Post Fail',
      agent: 'antigravity',
      model: 'gemini-4-neon-high',
      permissionMode: 'full',
      allowedPeerIds: ['peer-helper'],
      routingPrompt: 'Post-fail recovery worker',
    });
    const recoveredPostFail = await router.hotSwapSlot({
      slotId: failedNormal.result.slotId,
      runId: failedNormal.result.runId,
      newBotId: 'agy-post-fail',
      revisedTask: 'FINISH_AFTER_TERMINAL_FAIL',
      waitMs: 15_000,
    });
    assert.equal(recoveredPostFail.status, 'completed');
    const postFailCaptured = JSON.parse(
      await readFile(path.join(dataDir, 'agy-agy-post-fail.json'), 'utf8'),
    ) as { prompt: string };
    assert.match(postFailCaptured.prompt, /TERMINAL_SWAP_CTX/);
    assert.match(postFailCaptured.prompt, /\[Task Contract\]/);
    assert.match(postFailCaptured.prompt, /after-fail\/\*\*/);
  });

  it('performs Option B 1x silent same-bot auto-retry with failureReport injection, stops on 2nd fail, supports upstream peer_hot_swap, and skips quota failures', { timeout: 35000 }, async (t) => {
    const { dataDir, workspaceDir, binDir } = await makeTempFixture(t);
    await writeMockCodexBinary(binDir);

    const retryStateFile = path.join(dataDir, 'flaky-count.txt');
    const ep2ContextFile = path.join(dataDir, 'ep2-context.txt');
    const ep3ContextFile = path.join(dataDir, 'ep3-context.txt');
    const codexPath = path.join(binDir, 'codex');
    const sdkClientUrl = import.meta.resolve('@modelcontextprotocol/sdk/client/index.js');
    const sdkHttpUrl = import.meta.resolve('@modelcontextprotocol/sdk/client/streamableHttp.js');
    const customCodexJs = `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const stdin = readFileSync(0, 'utf8');

if (stdin.includes('QUOTA_FAIL')) {
  console.error("You've hit your usage limit. Try again later.");
  process.exit(1);
} else if (stdin.includes('DOUBLE_FAIL_THEN_PEER_SWAP')) {
  const { Client } = await import(${JSON.stringify(sdkClientUrl)});
  const { StreamableHTTPClientTransport } = await import(${JSON.stringify(sdkHttpUrl)});
  let bridgeUrl = '';
  let tokenEnvVar = 'ZEROGROK_BRIDGE_TOKEN';
  for (const arg of process.argv) {
    const urlMatch = /^mcp_servers\\.zerogrok\\.url=(.+)$/.exec(arg);
    if (urlMatch) bridgeUrl = JSON.parse(urlMatch[1]);
    const tokMatch = /^mcp_servers\\.zerogrok\\.bearer_token_env_var=(.+)$/.exec(arg);
    if (tokMatch) tokenEnvVar = JSON.parse(tokMatch[1]);
  }
  const bridgeToken = process.env[tokenEnvVar] || '';
  const client = new Client({ name: 'optb-parent', version: '1.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(bridgeUrl), {
    requestInit: { headers: { Authorization: 'Bearer ' + bridgeToken } },
  }));
  const disp = JSON.parse((await client.callTool({
    name: 'peer_dispatch',
    arguments: { botId: 'child-worker', task: 'ALWAYS_FAIL_UNTIL_REVISED' },
  })).content[0].text);
  const waited = JSON.parse((await client.callTool({
    name: 'peer_wait',
    arguments: { runIds: [disp.runId], waitMs: 20000 },
  })).content[0].text);
  const failedItem = waited.results[0];

  // Attempt invalid privilege escalation via peer_hot_swap -> must error
  const badEsc = await client.callTool({
    name: 'peer_hot_swap',
    arguments: { runId: failedItem.runId, newBotId: 'child-full-forbidden', revisedTask: 'FIXED_TASK', waitMs: 5000 },
  });
  // Attempt cycle swap back to caller -> must error
  const badCycle = await client.callTool({
    name: 'peer_hot_swap',
    arguments: { runId: failedItem.runId, newBotId: 'optb-parent', revisedTask: 'FIXED_TASK', waitMs: 5000 },
  });
  // Attempt mismatched slotId + runId -> must error
  const badSlot = await client.callTool({
    name: 'peer_hot_swap',
    arguments: { runId: failedItem.runId, slotId: 'slot-wrong-id', revisedTask: 'FIXED_TASK', waitMs: 5000 },
  });
  // Valid upstream peer_hot_swap with revisedTask -> settles ep.3
  const swapped = JSON.parse((await client.callTool({
    name: 'peer_hot_swap',
    arguments: { runId: failedItem.runId, revisedTask: 'FIXED_TASK', reason: 'parent_revised', waitMs: 15000 },
  })).content[0].text);

  const summaryObj = {
    dispatchedRunId: disp.runId,
    waitedStatus: failedItem.status,
    waitedRunId: failedItem.runId,
    waitedEpoch: failedItem.slotEpoch,
    waitedCategory: failedItem.failureReport?.category,
    badEscError: Boolean(badEsc.isError),
    badCycleError: Boolean(badCycle.isError),
    badSlotError: Boolean(badSlot.isError),
    swappedEpoch: swapped.epoch,
    swappedStatus: swapped.status,
  };
  await client.callTool({
    name: 'submit_handoff',
    arguments: { status: 'done', summary: JSON.stringify(summaryObj), artifacts: [], evidence: ['peer_hot_swap_ok'] },
  });
  await client.close();
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-optb-p' }));
  console.log(JSON.stringify({ type: 'item.completed', item: { id: 'msg-p', type: 'agent_message', text: 'OK' } }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 50, total_tokens: 150 } }));
} else if (stdin.includes('FIXED_TASK')) {
  writeFileSync(${JSON.stringify(ep3ContextFile)}, stdin, 'utf8');
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-ep3' }));
  console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm3', type: 'agent_message', text: '\\x60\\x60\\x60zerogrok-handoff\\n{"status":"done","summary":"ep3 fixed ok","artifacts":[],"evidence":["fixed"]}\\n\\x60\\x60\\x60' } }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 50, output_tokens: 20, total_tokens: 70 } }));
} else if (stdin.includes('ALWAYS_FAIL_UNTIL_REVISED')) {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-af' }));
  console.log(JSON.stringify({ type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'echo step' } }));
  console.log(JSON.stringify({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'echo step', exit_code: 0, status: 'completed' } }));
  console.error('TRANSIENT_FAILURE_NEED_REVISION');
  process.exit(1);
} else if (stdin.includes('RECOVER_ON_EP2')) {
  const prev = existsSync(${JSON.stringify(retryStateFile)}) ? Number(readFileSync(${JSON.stringify(retryStateFile)}, 'utf8')) : 0;
  const attempt = prev + 1;
  writeFileSync(${JSON.stringify(retryStateFile)}, String(attempt), 'utf8');
  if (attempt === 1) {
    console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-ep1' }));
    console.log(JSON.stringify({ type: 'item.started', item: { id: 'e1', type: 'tool_call', name: 'edit_file', arguments: { Path: 'src/demo.ts' } } }));
    console.log(JSON.stringify({ type: 'item.completed', item: { id: 'e1', type: 'tool_call', name: 'edit_file', arguments: { Path: 'src/demo.ts' }, status: 'completed' } }));
    console.error('EP1_TRANSIENT_EXIT');
    process.exit(1);
  }
  writeFileSync(${JSON.stringify(ep2ContextFile)}, stdin, 'utf8');
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-ep2' }));
  console.log(JSON.stringify({ type: 'item.completed', item: { id: 'm2', type: 'agent_message', text: '\\x60\\x60\\x60zerogrok-handoff\\n{"status":"done","summary":"recovered on silent ep2","artifacts":[],"evidence":["ep2 ok"]}\\n\\x60\\x60\\x60' } }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 60, output_tokens: 20, total_tokens: 80 } }));
} else if (stdin.includes('FAIL_OOB_EP3')) {
  const args = process.argv.slice(2);
  const cdIdx = args.indexOf('--cd');
  const cdDir = cdIdx >= 0 ? args[cdIdx + 1] : process.cwd();
  writeFileSync(cdDir + '/oob.txt', 'bad\\n', 'utf8');
  console.error('STDERR_NOISE_BEFORE_SCOPE_VIOLATION');
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-oob-ep3' }));
  process.exit(1);
} else {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-other' }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } }));
}
`;
    await writeFile(`${codexPath}.mjs`, customCodexJs, 'utf8');

    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}:${prevPath ?? ''}`;
    t.after(() => {
      process.env.PATH = prevPath;
    });

    const store = new BotStore({ dataDir });
    const registry = createDefaultAdapterRegistry();
    const router = new BotRouter({ store, registry, zerogrokdBin: RELEASE_BIN });
    t.after(() => router.shutdownAsync());

    await store.createBot({
      id: 'flaky-bot',
      name: 'Flaky Bot',
      agent: 'codex',
      permissionMode: 'full',
      routingPrompt: 'Worker without fallbackBotIds',
    });
    await store.createBot({
      id: 'optb-parent',
      name: 'OptB Parent',
      agent: 'codex',
      permissionMode: 'full',
      allowedPeerIds: ['child-worker', 'child-full-forbidden'],
      routingPrompt: 'Lead orchestrator',
    });
    await store.createBot({
      id: 'child-worker',
      name: 'Child Worker',
      agent: 'codex',
      permissionMode: 'plan',
      routingPrompt: 'Plan worker',
    });
    await store.createBot({
      id: 'child-full-forbidden',
      name: 'Child Full',
      agent: 'codex',
      permissionMode: 'full',
      routingPrompt: 'Full worker',
    });

    // 1. Silent 1x same-bot auto-retry succeeds on ep.2 and returns ep.2 to dispatchBot with recoveredFromRunId
    const silentRecovered = await router.dispatchBot({
      botId: 'flaky-bot',
      task: 'RECOVER_ON_EP2',
      cwd: workspaceDir,
      waitMs: 15_000,
    });
    assert.equal(silentRecovered.result.status, 'completed');
    assert.equal(silentRecovered.result.slotEpoch, 2);
    assert.ok(silentRecovered.result.recoveredFromRunId);
    assert.notEqual(silentRecovered.result.runId, silentRecovered.result.recoveredFromRunId);
    const ep2Prompt = await readFile(ep2ContextFile, 'utf8');
    assert.match(ep2Prompt, /\[Prior Attempt Recovery Context\]/);
    assert.match(ep2Prompt, /EP1_TRANSIENT_EXIT/);
    assert.equal(ep2Prompt.split('[Prior Attempt Recovery Context]').length - 1, 1);

    // 2. Non-recoverable quota_or_rate_limit must NOT trigger silent same-bot ep.2 retry
    const runsBeforeQuota = (await store.listRuns()).length;
    const quotaFail = await router.dispatchBot({
      botId: 'flaky-bot',
      task: 'QUOTA_FAIL',
      cwd: workspaceDir,
      waitMs: 15_000,
    });
    assert.equal(quotaFail.result.status, 'failed');
    assert.equal(quotaFail.result.recoveredFromRunId, undefined);
    assert.equal(quotaFail.result.failureReport?.category, 'quota_or_rate_limit');
    assert.equal(quotaFail.result.failureReport?.recommendedAction, 'hot_swap_fallback_bot');
    assert.equal((await store.listRuns()).length - runsBeforeQuota, 1);

    // 3. Double failure stops after 1x silent retry (ep.2), delivers failureReport to upstream peer_wait,
    //    and upstream peer_hot_swap finishes ep.3 while enforcing security/cycle/slot guards.
    const parentRes = await router.dispatchBot({
      botId: 'optb-parent',
      task: 'DOUBLE_FAIL_THEN_PEER_SWAP',
      cwd: workspaceDir,
      waitMs: 25_000,
    });
    assert.equal(parentRes.result.status, 'completed');
    const summary = JSON.parse(parentRes.result.handoff!.summary) as {
      dispatchedRunId: string;
      waitedStatus: string;
      waitedRunId: string;
      waitedEpoch: number;
      waitedCategory: string;
      badEscError: boolean;
      badCycleError: boolean;
      badSlotError: boolean;
      swappedEpoch: number;
      swappedStatus: string;
    };
    assert.equal(summary.waitedStatus, 'failed');
    assert.equal(summary.waitedEpoch, 2);
    assert.notEqual(summary.waitedRunId, summary.dispatchedRunId);
    assert.equal(summary.waitedCategory, 'worker_crash');
    assert.equal(summary.badEscError, true);
    assert.equal(summary.badCycleError, true);
    assert.equal(summary.badSlotError, true);
    assert.equal(summary.swappedEpoch, 3);
    assert.equal(summary.swappedStatus, 'completed');

    const ep3Prompt = await readFile(ep3ContextFile, 'utf8');
    assert.equal(ep3Prompt.split('[Prior Attempt Recovery Context]').length - 1, 1);
    assert.match(ep3Prompt, /TRANSIENT_FAILURE_NEED_REVISION/);

    // 4. Rejects empty/whitespace slotId mismatch & preserves daemonRow.error across hotSwapSlot when stderr is non-empty
    await store.createBot({
      id: 'scope-fail-ep2',
      name: 'Scope Fail Ep2',
      agent: 'codex',
      permissionMode: 'full',
      routingPrompt: 'Worker writing OOB file after stderr noise',
    });
    const gateEp1 = await router.dispatchBot({
      botId: 'scope-fail-ep2',
      task: 'ALWAYS_FAIL_UNTIL_REVISED',
      cwd: workspaceDir,
      writeScopeGlobs: ['allowed/**'],
      waitMs: 15_000,
    });
    assert.equal(gateEp1.result.status, 'failed');
    await assert.rejects(
      () =>
        router.hotSwapSlot({
          runId: gateEp1.result.runId,
          slotId: '   ',
          newBotId: 'flaky-bot',
        }),
      (err: unknown) => (err as { code?: string })?.code === 'invalid_request',
    );
    const gateEp3 = await router.hotSwapSlot({
      runId: gateEp1.result.runId,
      newBotId: 'flaky-bot',
      revisedTask: 'FAIL_OOB_EP3',
      waitMs: 15_000,
    });
    assert.equal(gateEp3.status, 'failed');
    assert.equal(gateEp3.failureReport?.category, 'scope_violation');
  });

  it('keeps silent thinking and silent CoW code edits alive while auto-restarting true dead stalls', { timeout: 30000 }, async (t) => {
    const { root, dataDir, workspaceDir, binDir } = await makeTempFixture(t);
    const fakeHome = path.join(root, 'fake-home');
    await mkdir(fakeHome, { recursive: true });
    const prevHome = process.env.HOME;
    process.env.HOME = fakeHome;
    t.after(() => {
      process.env.HOME = prevHome;
    });

    const agyPath = path.join(binDir, 'agy');
    const agyAttemptsFile = path.join(workspaceDir, 'agy-attempts.txt');
    const agyScript = `#!/bin/sh
exec "${process.execPath}" "${agyPath}.mjs" "$@"
`;
    const agyJs = `
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const prompt = args[args.length - 1] || '';

if (prompt.includes('SILENT_THINKING_ALIVE')) {
  const cid = 'conv-think-alive-1';
  const convDir = path.join(${JSON.stringify(fakeHome)}, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(convDir, { recursive: true });
  const walPath = path.join(convDir, cid + '.db-wal');
  appendFileSync(walPath, 'init');
  console.log(JSON.stringify({ event: 'init', conversation_id: cid, init: { model: 'gemini-4-carbon-high' } }));
  let count = 0;
  const iv = setInterval(() => {
    count += 1;
    appendFileSync(walPath, 'thinking chunk ' + count + '\\n');
    if (count >= 9) {
      clearInterval(iv);
      console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', state: 'DONE', text_delta: 'THINKING_COMPLETED_EP1' } }));
      console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'THINKING_COMPLETED_EP1' } }));
    }
  }, 250);
} else {
  appendFileSync(${JSON.stringify(agyAttemptsFile)}, prompt.includes('[Prior Attempt Recovery Context]') ? 'ep2\\n' : 'ep1\\n');
  if (!prompt.includes('[Prior Attempt Recovery Context]')) {
    console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-true-stall-1', init: { model: 'gemini-4-carbon-high' } }));
    // Genuine dead stall: zero stdout/stderr AND zero DB/file writes -> MUST timeout & auto-retry.
    setInterval(() => {}, 1000);
  } else {
    console.log(JSON.stringify({ event: 'init', conversation_id: 'conv-ok-ep2', init: { model: 'gemini-4-carbon-high' } }));
    console.log(JSON.stringify({ event: 'step_update', step_update: { step_index: 1, step_type: 'agent_response', state: 'DONE', text_delta: 'RECOVERED_EP2' } }));
    console.log(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'RECOVERED_EP2' } }));
  }
}
`;
    const codexPath = path.join(binDir, 'codex');
    const codexScript = `#!/bin/sh
exec "${process.execPath}" "${codexPath}.mjs" "$@"
`;
    const codexJs = `
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';

const stdin = readFileSync(0, 'utf8');
if (stdin.includes('SILENT_CODE_EDIT_ALIVE')) {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thr-silent-edit' }));
  let count = 0;
  const iv = setInterval(() => {
    count += 1;
    appendFileSync(path.join(process.cwd(), 'silent-work.txt'), 'edit-' + count + '\\n');
    if (count >= 8) {
      clearInterval(iv);
      console.log(JSON.stringify({ type: 'item.completed', item: { id: 'msg-edit', type: 'agent_message', text: 'SILENT_EDIT_DONE' } }));
      console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 10, total_tokens: 20 } }));
    }
  }, 280);
}
`;
    await Promise.all([
      writeFile(agyPath, agyScript, { mode: 0o755 }),
      writeFile(`${agyPath}.mjs`, agyJs, 'utf8'),
      writeFile(codexPath, codexScript, { mode: 0o755 }),
      writeFile(`${codexPath}.mjs`, codexJs, 'utf8'),
    ]);

    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}:${prevPath ?? ''}`;
    t.after(() => {
      process.env.PATH = prevPath;
    });

    const store = new BotStore({ dataDir });
    await store.createBot({
      id: 'agy-reviewer',
      name: 'Agy Reviewer',
      agent: 'antigravity',
      permissionMode: 'plan',
      routingPrompt: 'Review code',
    });
    await store.createBot({
      id: 'codex-editor',
      name: 'Codex Editor',
      agent: 'codex',
      permissionMode: 'full',
      routingPrompt: 'Edit code',
    });

    const daemonBin = existsSync(DIST_BIN) ? DIST_BIN : RELEASE_BIN;
    if (!existsSync(daemonBin)) {
      t.skip('zerogrokd binary not built');
      return;
    }
    const router = new BotRouter({
      store,
      registry: createDefaultAdapterRegistry(),
      zerogrokdBin: daemonBin,
      idleWatchdogTickMs: 50,
      daemonIdleFallbackGraceMs: 4_000,
    });
    t.after(async () => {
      await router.shutdownAsync();
    });

    // 1. Silent thinking (stdout silent ~2.25s > idleTimeoutMs=1000ms) survives without being killed or restarted
    const thinkingAlive = await router.dispatchBot({
      botId: 'agy-reviewer',
      task: 'SILENT_THINKING_ALIVE',
      cwd: workspaceDir,
      idleTimeoutMs: 1_000,
      waitMs: 20_000,
    });
    assert.equal(thinkingAlive.result.status, 'completed', JSON.stringify(thinkingAlive));
    assert.equal(thinkingAlive.result.slotEpoch, 1);
    assert.equal(thinkingAlive.result.recoveredFromRunId, undefined);
    assert.match(thinkingAlive.result.output, /THINKING_COMPLETED_EP1/);

    // 2. Silent workspace code edits in CoW sandbox (stdout silent ~2.24s > idleTimeoutMs=1000ms) survive and merge
    const codingAlive = await router.dispatchBot({
      botId: 'codex-editor',
      task: 'SILENT_CODE_EDIT_ALIVE',
      cwd: workspaceDir,
      idleTimeoutMs: 1_000,
      waitMs: 20_000,
    });
    assert.equal(codingAlive.result.status, 'completed', JSON.stringify(codingAlive));
    assert.equal(codingAlive.result.slotEpoch, 1);
    assert.equal(codingAlive.result.recoveredFromRunId, undefined);
    assert.match(await readFile(path.join(workspaceDir, 'silent-work.txt'), 'utf8'), /edit-8/);

    // 3. Genuine dead stall (zero stdout + zero thinking DB + zero workspace writes) triggers TransportTimeout & ep.2 recovery
    const recovered = await router.dispatchBot({
      botId: 'agy-reviewer',
      task: 'STALL_EP1_THEN_RECOVER',
      cwd: workspaceDir,
      idleTimeoutMs: 1_000,
      waitMs: 20_000,
    });
    assert.equal(recovered.result.status, 'completed', JSON.stringify(recovered));
    assert.equal(recovered.result.slotEpoch, 2);
    assert.ok(recovered.result.recoveredFromRunId, 'Expected recoveredFromRunId pointing to timed-out ep.1');
    assert.match(recovered.result.output, /RECOVERED_EP2/);
    const attempts = (await readFile(agyAttemptsFile, 'utf8')).trim().split('\n');
    assert.deepEqual(attempts, ['ep1', 'ep2']);
  });

  it('cancels zerogrokd running bot and descendant process tree immediately via cancelConversationRuns while isolating other conversations', {
    skip: process.platform === 'win32',
    timeout: 20_000,
  }, async (t) => {
    const { dataDir, workspaceDir, binDir } = await makeTempFixture(t);
    const daemonBin = existsSync(DIST_BIN) ? DIST_BIN : RELEASE_BIN;
    if (!existsSync(daemonBin)) {
      t.skip('zerogrokd binary not built');
      return;
    }

    const childPidFile = path.join(dataDir, 'child-pid.txt');
    const convBPidFile = path.join(dataDir, 'conv-b-pid.txt');
    const mockPiPath = path.join(binDir, 'pi');
    await writeFile(
      mockPiPath,
      `#!/bin/sh
exec "${process.execPath}" "${mockPiPath}.mjs" "$@"
`,
      { mode: 0o755 },
    );
    await writeFile(
      `${mockPiPath}.mjs`,
      `import { readFileSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';

const args = process.argv.slice(2);
const prompt = args.join(' ');

if (prompt.includes('KEEP_RUNNING_CONVB')) {
  writeFileSync(${JSON.stringify(convBPidFile)}, String(process.pid));
  console.log(JSON.stringify({ type: 'agent_start' }));
  setTimeout(() => {
    console.log(JSON.stringify({
      type: 'message_end',
      message: { role: 'assistant', content: [{ type: 'text', text: 'CONVB_DONE' }] },
    }));
    process.exit(0);
  }, 1500);
} else {
  const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
    stdio: 'ignore',
  });
  writeFileSync(${JSON.stringify(childPidFile)}, String(grandchild.pid));
  console.log(JSON.stringify({ type: 'agent_start' }));
  setInterval(() => {}, 1000);
}
`,
    );

    const prevPath = process.env.PATH ?? '';
    process.env.PATH = `${binDir}:${prevPath}`;
    t.after(() => {
      process.env.PATH = prevPath;
    });

    const store = new BotStore({ dataDir });
    await store.createBot({
      id: 'pi-daemon-worker',
      name: 'Pi Daemon Worker',
      agent: 'pi',
      permissionMode: 'full',
      routingPrompt: 'Run daemon task',
    });

    const router = new BotRouter({
      store,
      registry: createDefaultAdapterRegistry(),
      zerogrokdBin: daemonBin,
    });
    t.after(async () => {
      await router.shutdownAsync();
    });

    const convA = 'conv-daemon-stop-a';
    const convB = 'conv-daemon-keep-b';
    const runA = await router.dispatchBot({
      botId: 'pi-daemon-worker',
      task: 'LONG_CONVA_TASK',
      cwd: workspaceDir,
      conversationId: convA,
      waitMs: 100,
    });
    assert.equal(runA.result.status, 'running');

    const runB = await router.dispatchBot({
      botId: 'pi-daemon-worker',
      task: 'KEEP_RUNNING_CONVB',
      cwd: workspaceDir,
      conversationId: convB,
      waitMs: 100,
    });
    assert.equal(runB.result.status, 'running');

    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && (!existsSync(childPidFile) || !existsSync(convBPidFile))) {
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(existsSync(childPidFile), true, 'Grandchild PID file must exist before cancel');
    const grandchildPid = Number((await readFile(childPidFile, 'utf8')).trim());
    assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 1);

    const t0 = Date.now();
    const cancelRes = await router.cancelConversationRuns(convA);
    const elapsedMs = Date.now() - t0;

    assert.equal(cancelRes.cancelled, true);
    assert.ok(cancelRes.cancelledRunIds.includes(runA.result.runId));
    assert.equal(cancelRes.cancelledRunIds.includes(runB.result.runId), false);
    assert.ok(elapsedMs < 3_000, `Expected immediate cancel <3000ms, got ${elapsedMs}ms`);

    const finalA = await store.getRun(runA.result.runId);
    assert.equal(finalA?.status, 'cancelled');

    const pollDeadDeadline = Date.now() + 2_000;
    let grandchildAlive = true;
    while (Date.now() < pollDeadDeadline) {
      try {
        process.kill(grandchildPid, 0);
        await new Promise((r) => setTimeout(r, 40));
      } catch {
        grandchildAlive = false;
        break;
      }
    }
    assert.equal(grandchildAlive, false, 'Descendant process tree of convA must be dead');

    const finalB = await router.waitForRun(runB.result.runId, 6_000);
    assert.equal(finalB?.status, 'completed');

    // Late hotSwapSlot against an already-cancelled conversation must be rejected without reviving epoch+1.
    await assert.rejects(
      () =>
        router.hotSwapSlot({
          slotId: runA.result.slotId,
          runId: runA.result.runId,
          reason: 'late_retry_after_cancel',
          waitMs: 0,
        }),
      /failed_terminal|aborted|cancelled|cancel/i,
    );
    const convARunsAfterSwap = (await store.listRuns()).filter(
      (r) => (r.rootRunId ?? r.runId) === runA.result.runId,
    );
    assert.equal(convARunsAfterSwap.length, 1);
    assert.equal(convARunsAfterSwap[0].status, 'cancelled');
  });

  it('carries over failed CoW sandbox, injects progressSummary, and re-links direct child runs across router.hotSwapSlot', { timeout: 25000 }, async (t) => {
    const { dataDir, workspaceDir, binDir } = await makeTempFixture(t);
    const mockCodex = path.join(binDir, 'codex');
    await writeFile(
      mockCodex,
      `#!/usr/bin/env node
const { writeFileSync, readFileSync, existsSync } = require('node:fs');
const prompt = readFileSync(0, 'utf8') + ' ' + process.argv.join(' ');
if (prompt.includes('EPOCH2_CONTINUE')) {
  if (!prompt.includes('Continue with unit tests after partial_work.txt')) {
    console.error('missing progressSummary in prompt');
    process.exit(2);
  }
  if (!prompt.includes('child-test-run')) {
    console.error('missing linked child in prompt');
    process.exit(3);
  }
  const prev = existsSync('partial_work.txt') ? readFileSync('partial_work.txt', 'utf8') : '';
  writeFileSync('partial_work.txt', prev + 'step2_done\\n');
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'th-carry' }));
  console.log(JSON.stringify({
    type: 'item.completed',
    item: { type: 'agent_message', text: '\`\`\`zerogrok-handoff\\n{"status":"done","summary":"resumed and merged","artifacts":[],"evidence":["partial_work.txt"]}\\n\`\`\`' }
  }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 50 } }));
  process.exit(0);
}
if (prompt.includes('EPOCH1_FAIL_PARTIAL')) {
  if (!existsSync('partial_work.txt')) {
    writeFileSync('partial_work.txt', 'step1_done\\n');
  }
  console.error('simulated epoch 1 crash');
  process.exit(1);
}
process.exit(0);
`,
    );
    await chmod(mockCodex, 0o755);

    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}:${prevPath ?? ''}`;
    t.after(() => {
      process.env.PATH = prevPath;
    });

    const store = new BotStore({ dataDir });
    await store.createBot({
      id: 'codex-be',
      name: 'Backend Codex',
      agent: 'codex',
      permissionMode: 'full',
      routingPrompt: 'Backend',
    });
    const router = new BotRouter({ store, registry: createDefaultAdapterRegistry() });
    t.after(async () => {
      await router.shutdownAsync();
    });

    const ep1 = await router.dispatchBot({
      botId: 'codex-be',
      task: 'EPOCH1_FAIL_PARTIAL',
      cwd: workspaceDir,
      waitMs: 15_000,
    });
    // Wait for optional 1x silent auto-retry to settle as failed.
    const latestFailed = await router.resolveLatestEpochRun(ep1.result.runId);
    const failedRun =
      latestFailed && latestFailed.status === 'running'
        ? await router.waitForRun(latestFailed.runId, 15_000)
        : latestFailed;
    assert.ok(failedRun);
    assert.equal(failedRun.status, 'failed');
    assert.equal(existsSync(path.join(workspaceDir, 'partial_work.txt')), false);

    // Seed a direct child run (`测试`) pointing to latest failed epoch so hotSwapSlot re-links it.
    await store.appendRun({
      runId: 'child-test-run',
      botId: 'bot-d02da751',
      botName: '测试',
      agent: 'pi',
      permissionMode: 'plan',
      cwd: workspaceDir,
      task: 'Verify backend',
      status: 'completed',
      ownerPid: process.pid,
      exitCode: 0,
      output: 'ok',
      commandPreview: 'pi',
      startedAt: new Date().toISOString(),
      parentRunId: failedRun.runId,
      rootRunId: ep1.result.runId,
      slotId: 'slot-child-test',
      slotEpoch: 1,
    });

    const swap = await router.hotSwapSlot({
      slotId: ep1.result.slotId,
      runId: failedRun.runId,
      revisedTask: 'EPOCH2_CONTINUE',
      progressSummary: 'Continue with unit tests after partial_work.txt',
      reason: 'resume_failed_backend',
      waitMs: 15_000,
    });
    assert.equal(swap.status, 'completed');
    assert.equal(swap.inheritedPriorSandbox, true);
    assert.deepEqual(swap.relinkedChildRunIds, ['child-test-run']);
    assert.equal(
      await readFile(path.join(workspaceDir, 'partial_work.txt'), 'utf8'),
      'step1_done\nstep2_done\n',
    );

    const newRec = await store.getRun(swap.newRunId);
    assert.deepEqual(newRec?.fromRunIds, [failedRun.runId]);
    const relinkedChild = await store.getRun('child-test-run');
    assert.equal(relinkedChild?.parentRunId, swap.newRunId);
  });

  it('runs writable multi-model fan-out via zerogrokd CoW with skipMerge=true, produces .patch files, and leaves real_cwd untouched', { timeout: 25000 }, async (t) => {
    const { dataDir, workspaceDir, binDir } = await makeTempFixture(t);
    await writeFile(path.join(workspaceDir, 'target.ts'), 'export const value = 1;\n');

    const mockCodex = path.join(binDir, 'codex');
    await writeFile(
      mockCodex,
      `#!/usr/bin/env node
const { writeFileSync } = require('node:fs');
writeFileSync('target.ts', 'export const value = "from-codex";\\n');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'th-mm-codex' }));
console.log(JSON.stringify({
  type: 'item.completed',
  item: { type: 'agent_message', text: '\`\`\`zerogrok-handoff\\n{"status":"done","summary":"codex edit ready","artifacts":[],"evidence":["target.ts"]}\\n\`\`\`' }
}));
console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 50, output_tokens: 20 } }));
`,
    );
    const mockPi = path.join(binDir, 'pi');
    await writeFile(
      mockPi,
      `#!/usr/bin/env node
const { writeFileSync } = require('node:fs');
writeFileSync('target.ts', 'export const value = "from-pi";\\n');
console.log(JSON.stringify({ type: 'session', version: 3, id: 'pi-mm-1', cwd: process.cwd() }));
console.log(JSON.stringify({
  type: 'message_end',
  message: {
    role: 'assistant',
    model: 'openai/gpt-6.2-sol',
    content: [{ type: 'text', text: '\`\`\`zerogrok-handoff\\n{"status":"done","summary":"pi edit ready","artifacts":[],"evidence":["target.ts"]}\\n\`\`\`' }],
    usage: { input: 40, output: 15, totalTokens: 55 }
  }
}));
`,
    );
    await chmod(mockCodex, 0o755);
    await chmod(mockPi, 0o755);

    const prevPath = process.env.PATH;
    process.env.PATH = `${binDir}:${prevPath ?? ''}`;
    t.after(() => {
      process.env.PATH = prevPath;
    });

    const store = new BotStore({ dataDir });
    await store.createBot({
      id: 'dual-coder',
      name: 'Dual Coder',
      agent: 'pi',
      model: 'openai/gpt-6.2-sol',
      extraModels: [{ agent: 'codex', model: 'gpt-6.1-terra' }],
      routingPrompt: 'Implement critical fixes',
      permissionMode: 'full',
    });

    const router = new BotRouter({ store, registry: createDefaultAdapterRegistry() });
    t.after(async () => {
      await router.shutdownAsync();
    });

    const res = await router.dispatchBotMultiModel({
      botId: 'dual-coder',
      task: 'update target.ts safely',
      cwd: workspaceDir,
      multiModel: true,
      waitMs: 15_000,
    });

    assert.equal(res.isError, false, JSON.stringify(res.result, null, 2));
    assert.equal(res.result.skipMerge, true);
    assert.equal(res.result.runs.length, 2);
    for (const item of res.result.runs) {
      assert.equal(item.status, 'completed');
      assert.equal(item.mergeStatus, 'skipped');
      assert.ok(item.changedFiles?.includes('target.ts'));
      assert.ok(item.diffPatchPath && existsSync(item.diffPatchPath), `missing diff patch for ${item.agent}`);
      const patchContent = await readFile(item.diffPatchPath!, 'utf8');
      assert.ok(
        patchContent.includes(item.agent === 'codex' ? 'from-codex' : 'from-pi'),
        `patch must contain ${item.agent} change`,
      );
    }
    // Workspace original file MUST remain untouched because skipMerge=true
    assert.equal(await readFile(path.join(workspaceDir, 'target.ts'), 'utf8'), 'export const value = 1;\n');

    // hotSwapSlot must validate BotStore admission BEFORE spawning daemon when another task on a different model is active
    const piSlotRun = res.result.runs.find((r) => r.agent === 'pi')!;
    const otherTaskPromise = router.dispatchBot({
      botId: 'dual-coder',
      task: 'other unrelated task',
      cwd: workspaceDir,
      waitMs: 15_000,
    });
    // Actually wait for pi-only run if fast, or inject an active running record on dual-coder with codex:gpt-6.1-terra for another task
    await otherTaskPromise;
    await store.appendRun({
      runId: 'active-other-task',
      botId: 'dual-coder',
      botName: 'Dual Coder',
      agent: 'codex',
      permissionMode: 'full',
      cwd: workspaceDir,
      task: 'other concurrent task',
      status: 'running',
      ownerPid: process.pid,
      exitCode: null,
      output: '',
      commandPreview: 'codex',
      startedAt: new Date().toISOString(),
      isolationMode: 'cow',
      modelProfileKey: 'codex:gpt-6.1-terra',
    });
    await assert.rejects(
      router.hotSwapSlot({
        runId: piSlotRun.runId,
        reason: 'retry_after_other_task',
        waitMs: 0,
      }),
      (err: unknown) => (err as { code?: string })?.code === 'multi_model_task_mismatch',
    );
    const runsAfterRejectedSwap = await store.listRuns();
    assert.equal(
      runsAfterRejectedSwap.filter((r) => r.fromRunIds?.includes(piSlotRun.runId)).length,
      0,
      'rejected hotSwapSlot must not persist an orphan run record',
    );
  });

  it('does not abort zerogrokd waitSlot via post_handoff_grace after worker PID exits during merge, while still aborting live hung workers', async (t) => {
    const store = new BotStore({ dataDir: await mkdtemp(path.join(os.tmpdir(), 'agb-zg-grace-store-')) });
    t.after(async () => rm(store.dataDir, { recursive: true, force: true }));

    const workspaceDir = await mkdtemp(path.join(os.tmpdir(), 'agb-zg-grace-work-'));
    t.after(async () => rm(workspaceDir, { recursive: true, force: true }));

    await store.createBot({
      id: 'pi-grace-bot',
      name: 'Pi Grace Bot',
      agent: 'pi',
      permissionMode: 'full',
      routingPrompt: 'Grace test',
    });

    const registry = createDefaultAdapterRegistry();

    let cancelCalls = 0;
    let mode: 'dead' | 'alive' = 'dead';
    let fakeDagStatus: 'running' | 'completed' = 'running';
    let fakeDagPid: number | undefined;
    let resolveWaitSlot!: (val: {
      slotId: string;
      state: string;
      epoch: number;
      runId: string;
      handoff: {
        status: string;
        summary: string;
        artifacts: unknown[];
        evidence: unknown[];
        source: string;
      };
      mergeOutcome: {
        status: 'merged';
        writeSet: { added: string[]; modified: string[]; deleted: string[] };
        conflictFiles: string[];
        detail: string;
      };
    }) => void;

    // Case 1: worker submitted MCP handoff and exited (dead PID) while zerogrokd CoW merge outlasts postHandoffExitGraceMs.
    const deadChild = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    await new Promise<void>((resolve) => deadChild.once('exit', () => resolve()));
    fakeDagPid = deadChild.pid;

    const fakeDaemon = Object.assign(
      Object.create(ZerogrokdClient.prototype) as Record<string, unknown>,
      {
        binaryPath: RELEASE_BIN,
        ensureStarted: async () => {},
        resolveCodex: async () => undefined,
        createAndRunSlot: async (spec: { slotId?: string; rootRunId: string }) => {
          const slotId = spec.slotId ?? (mode === 'dead' ? 'slot-grace-dead' : 'slot-grace-alive');
          return {
            slotId,
            runId: mode === 'dead' ? 'daemon-run-dead' : 'daemon-run-alive',
            fencing: { slotId, epoch: 1 },
            contractVersion: 1,
          };
        },
        waitSlot: async (_slotId: string, signal?: AbortSignal) => {
          if (mode === 'alive') {
            return await new Promise((_resolve, reject) => {
              signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
            });
          }
          return await new Promise((resolve, reject) => {
            resolveWaitSlot = resolve;
            signal?.addEventListener('abort', () => reject(new Error('aborted_by_grace')), { once: true });
          });
        },
        inspectDag: async () => ({
          runs: [
            {
              runId: mode === 'dead' ? 'daemon-run-dead' : 'daemon-run-alive',
              status: fakeDagStatus,
              pid: fakeDagPid,
              epoch: 1,
              mergeStatus: 'merged' as const,
              exitCode: 0,
            },
          ],
        }),
        cancelRun: async () => {
          cancelCalls += 1;
          return { ok: true };
        },
        waitForEvents: (_o: unknown, sig?: AbortSignal) =>
          new Promise((resolve) => {
            if (sig?.aborted) return resolve(undefined);
            sig?.addEventListener('abort', () => resolve(undefined), { once: true });
          }),
        shutdown: async () => {},
      },
    );

    const router = new BotRouter({
      store,
      registry,
      zerogrokd: fakeDaemon as never,
      postHandoffExitGraceMs: 40,
    });
    t.after(async () => {
      await router.shutdownAsync();
    });

    const bridgeRegisterSpy = t.mock.method(
      (router as unknown as { bridge: { registerRun: (opts: unknown) => unknown } }).bridge,
      'registerRun',
    );

    const p1 = router.dispatchBot({
      botId: 'pi-grace-bot',
      task: 'Merge takes longer than 40ms after worker exits',
      cwd: workspaceDir,
      waitMs: 5_000,
    });

    const deadline1 = Date.now() + 2_000;
    let bridgeRunId1: string | undefined;
    while (Date.now() < deadline1) {
      const runs = await store.listRuns();
      bridgeRunId1 = runs.find((r) => r.botId === 'pi-grace-bot' && r.status === 'running')?.runId;
      if (bridgeRunId1) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(bridgeRunId1, 'run1 must enter running state');
    const reg1 = (router as unknown as {
      activeRuns: Map<string, { daemonRunId?: string }>;
    }).activeRuns.get(bridgeRunId1!);
    while (!reg1?.daemonRunId || bridgeRegisterSpy.mock.calls.length < 1) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const regOpts1 = bridgeRegisterSpy.mock.calls[0]?.arguments[0] as {
      onSubmitHandoff: (h: unknown) => Promise<void>;
    };
    await regOpts1.onSubmitHandoff({
      status: 'done',
      summary: 'worker finished cleanly',
      artifacts: [],
      evidence: [],
      source: 'mcp_tool',
    });

    // Wait well past postHandoffExitGraceMs (40ms), then complete merge cleanly.
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(cancelCalls, 0, 'post_handoff_grace must NOT cancel zerogrokd run when worker PID already exited');
    fakeDagStatus = 'completed';
    resolveWaitSlot({
      slotId: 'slot-grace-dead',
      state: 'completed',
      epoch: 1,
      runId: 'daemon-run-dead',
      handoff: {
        status: 'done',
        summary: 'worker finished cleanly',
        artifacts: [],
        evidence: [],
        source: 'mcp_tool',
      },
      mergeOutcome: {
        status: 'merged',
        writeSet: { added: [], modified: ['a.ts'], deleted: [] },
        conflictFiles: [],
        detail: 'merged',
      },
    });
    const res1 = await p1;
    assert.equal(res1.result.status, 'completed');
    assert.equal(res1.result.exitCode, 0);
    assert.equal(res1.result.mergeStatus, 'merged');
    assert.equal(cancelCalls, 0);

    // Case 2: worker PID is genuinely still alive past postHandoffExitGraceMs -> grace MUST still trigger abort/cancel.
    const liveChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    t.after(() => {
      try {
        liveChild.kill('SIGKILL');
      } catch {
        // Process already exited.
      }
    });
    mode = 'alive';
    fakeDagStatus = 'running';
    fakeDagPid = liveChild.pid;

    const p2 = router.dispatchBot({
      botId: 'pi-grace-bot',
      task: 'Hung live worker after handoff',
      cwd: workspaceDir,
      waitMs: 5_000,
    });
    const deadline2 = Date.now() + 2_000;
    let bridgeRunId2: string | undefined;
    while (Date.now() < deadline2) {
      const runs = await store.listRuns();
      bridgeRunId2 = runs.find(
        (r) => r.botId === 'pi-grace-bot' && r.status === 'running' && r.runId !== bridgeRunId1,
      )?.runId;
      if (bridgeRunId2) break;
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(bridgeRunId2, 'run2 must enter running state');
    const reg2 = (router as unknown as {
      activeRuns: Map<string, { daemonRunId?: string }>;
    }).activeRuns.get(bridgeRunId2!);
    while (!reg2?.daemonRunId || bridgeRegisterSpy.mock.calls.length < 2) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const regOpts2 = bridgeRegisterSpy.mock.calls[1]?.arguments[0] as {
      onSubmitHandoff: (h: unknown) => Promise<void>;
    };
    await regOpts2.onSubmitHandoff({
      status: 'done',
      summary: 'hung after handoff',
      artifacts: [],
      evidence: [],
      source: 'mcp_tool',
    });

    const res2 = await p2;
    assert.equal(res2.result.status, 'completed');
    assert.equal(cancelCalls, 1, 'post_handoff_grace MUST cancel when daemon worker PID is still alive');
  });
});
