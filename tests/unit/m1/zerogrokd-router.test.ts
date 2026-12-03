import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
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
    const router = new BotRouter({ store, registry, zerogrokdBin: RELEASE_BIN });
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
      permissionMode: 'full',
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
});
