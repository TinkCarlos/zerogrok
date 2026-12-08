import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AdapterRegistry } from '../../../src/adapters/index.ts';
import type { AgentAdapter } from '../../../src/adapters/interface.ts';
import {
  UI_RESOURCE_URI,
  capDispatchResultForMcp,
  capRunsForMcpResult,
  createBotMcpServer,
} from '../../../src/mcp/server.ts';
import { capMultiModelDispatchResultForMcp } from '../../../src/mcp/tool-results.ts';
import {
  PERMISSION_MODES,
  type BotDispatchResult,
  type BotRunRecord,
  type PermissionMode,
} from '../../../src/shared/types.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function makeHugeMockAdapter(outputBytes = 256 * 1024): AgentAdapter {
  const capabilities = Object.fromEntries(
    PERMISSION_MODES.map((m) => [m, { supported: true, enforcement: `mock-${m}` }]),
  ) as Record<PermissionMode, { supported: boolean; enforcement: string }>;

  return {
    agent: 'pi',
    async checkHealth() {
      return {
        agent: 'pi',
        installed: true,
        binaryPath: '/usr/local/bin/pi',
        version: '1.6.0-mock',
        authenticated: true,
        authDetail: 'OK',
        capabilities,
      };
    },
    buildInvocation(bot, req) {
      return {
        cmd: 'pi',
        args: ['-p', req.task],
        cwd: req.cwd,
        enforcementNote: `pi:${bot.permissionMode}`,
      };
    },
    async execute(bot, req) {
      return {
        status: 'completed',
        output: 'x'.repeat(outputBytes),
        stderr: '',
        exitCode: 0,
        commandPreview: `pi -p ${req.task}`,
        enforcementNote: `pi:${bot.permissionMode}`,
      };
    },
  };
}

describe('M3 MCP UI Resource, Symlink Resolution & Run Payload Cap', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agb-m3-mcp-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('capRunsForMcpResult leaves normal runs untouched and caps 4x 256 KiB runs under budget', () => {
    const normalRun: BotRunRecord = {
      runId: 'r-normal',
      botId: 'pi-bot',
      botName: 'Pi Bot',
      agent: 'pi',
      permissionMode: 'chat',
      cwd: '/tmp',
      task: 'hello',
      status: 'completed',
      exitCode: 0,
      output: 'short output',
      commandPreview: 'pi -p hello',
      startedAt: '2026-11-27T00:00:00.000Z',
    };
    assert.deepEqual(capRunsForMcpResult([normalRun]), [normalRun]);

    const hugeRuns: BotRunRecord[] = Array.from({ length: 4 }, (_, i) => ({
      ...normalRun,
      runId: `r-huge-${i}`,
      output: 'A'.repeat(256 * 1024),
    }));
    const capped = capRunsForMcpResult(hugeRuns);
    assert.equal(capped.length, 4);
    assert.ok(Buffer.byteLength(JSON.stringify({ runs: capped }), 'utf8') <= 420 * 1024);

    const quoteHeavyRuns: BotRunRecord[] = Array.from({ length: 4 }, (_, i) => ({
      ...normalRun,
      runId: `r-quote-${i}`,
      output: '"'.repeat(256 * 1024),
      error: '\\'.repeat(256 * 1024),
    }));
    const cappedQuotes = capRunsForMcpResult(quoteHeavyRuns);
    assert.equal(cappedQuotes.length, 4);
    const quoteWireBytes = Buffer.byteLength(
      JSON.stringify({
        content: [{ type: 'text', text: JSON.stringify({ runs: cappedQuotes }) }],
        structuredContent: { runs: cappedQuotes },
      }),
      'utf8',
    );
    assert.ok(quoteWireBytes <= 900 * 1024, `Quote-heavy wire payload exceeded 900 KiB: ${quoteWireBytes}`);

    const tightCapped = capRunsForMcpResult(
      [
        {
          ...normalRun,
          runId: 'r-tight-telemetry',
          output: 'A'.repeat(4096),
          lastProgress: 'P'.repeat(4096),
          recentStderr: 'E'.repeat(4096),
        },
      ],
      2048,
    );
    const tightBytes = Buffer.byteLength(
      JSON.stringify({
        content: [{ type: 'text', text: JSON.stringify({ runs: tightCapped }) }],
        structuredContent: { runs: tightCapped },
      }),
      'utf8',
    );
    assert.ok(tightBytes <= 2048, `Expected fallback cap <= 2048 bytes, got ${tightBytes}`);

    // preserveNodes=true with large handoff/failureReport/telemetry must still obey strict <= maxWireBytes.
    const preserveInput = Array.from({ length: 6 }, (_, i) => ({
      ...normalRun,
      runId: `r-preserve-${i}`,
      output: 'O'.repeat(2048),
      handoff: {
        status: 'done' as const,
        summary: 'S'.repeat(2048),
        artifacts: [{ path: 'a.ts', kind: 'file' as const }],
        evidence: ['E'.repeat(1024)],
        source: 'mcp_tool' as const,
      },
      failureReport: {
        category: 'worker_crash' as const,
        reason: 'R'.repeat(1024),
        attemptEpoch: 1,
        recoverable: true,
        recommendedAction: 'hot_swap_same_bot' as const,
        stepsCompleted: 1,
        toolCallsTotal: 1,
        recentActions: ['A'.repeat(512)],
        touchedFiles: ['F'.repeat(256)],
      },
    }));
    const preserveCapped = capRunsForMcpResult(preserveInput, 4096, true);
    assert.equal(preserveCapped.length, 6, 'preserveNodes=true must keep all 6 run nodes');
    const preserveBytes = Buffer.byteLength(
      JSON.stringify({
        content: [{ type: 'text', text: JSON.stringify({ runs: preserveCapped }) }],
        structuredContent: { runs: preserveCapped },
      }),
      'utf8',
    );
    assert.ok(preserveBytes <= 4096, `preserveNodes=true exceeded 4096B: ${preserveBytes}`);

    // capMultiModelDispatchResultForMcp with large handoff/failureReport/changedFiles must obey <= maxWireBytes.
    const mmCapped = capMultiModelDispatchResultForMcp(
      {
        multiModel: true,
        multiModelGroupId: 'mm-1',
        multiModelTaskHash: 'hash-1',
        botId: 'dual',
        botName: 'Dual',
        permissionMode: 'plan',
        status: 'failed',
        skipMerge: false,
        runIds: ['mm-r-0', 'mm-r-1', 'mm-r-2', 'mm-r-3'],
        summary: { total: 4, running: 0, completed: 0, failed: 4, denied: 0 },
        output: 'M'.repeat(4096),
        runs: Array.from({ length: 4 }, (_, i) => ({
          runId: `mm-r-${i}`,
          botId: 'dual',
          agent: 'codex' as const,
          modelProfileKey: `codex:m${i}`,
          permissionMode: 'plan' as const,
          status: 'failed' as const,
          exitCode: 1,
          durationMs: 10,
          output: 'X'.repeat(2048),
          changedFiles: Array.from({ length: 20 }, (__, j) => `src/long/file/path/${j}.ts`),
          handoff: {
            status: 'failed' as const,
            summary: 'H'.repeat(2048),
            artifacts: [],
            evidence: ['V'.repeat(1024)],
            source: 'mcp_tool' as const,
          },
          failureReport: {
            category: 'worker_crash' as const,
            reason: 'F'.repeat(1024),
            attemptEpoch: 1,
            recoverable: true,
            recommendedAction: 'hot_swap_same_bot' as const,
            stepsCompleted: 1,
            toolCallsTotal: 1,
            recentActions: ['A'.repeat(512)],
            touchedFiles: ['T'.repeat(256)],
          },
        })),
      },
      false,
      4096,
    );
    const mmBytes = Buffer.byteLength(
      JSON.stringify({
        content: [{ type: 'text', text: JSON.stringify(mmCapped) }],
        structuredContent: mmCapped,
      }),
      'utf8',
    );
    assert.ok(mmBytes <= 4096, `capMultiModelDispatchResultForMcp exceeded 4096B: ${mmBytes}`);
  });

  it('keeps bots_run_history and get_bot_runs MCP payloads < 1 MiB for 4x 256 KiB runs', async () => {
    const registry = new AdapterRegistry();
    registry.register(makeHugeMockAdapter(256 * 1024));

    const { server } = createBotMcpServer({
      dataDir: tmpDir,
      registry,
      htmlPath: path.join(REPO_ROOT, 'dist/ui/manager.html'),
    });

    const client = new Client({ name: 'm3-cap-test', version: '1.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      await client.callTool({
        name: 'bots_create',
        arguments: {
          name: 'Huge Output Bot',
          agent: 'pi',
          routingPrompt: 'Huge output test',
          permissionMode: 'chat',
        },
      });

      for (let i = 0; i < 4; i += 1) {
        await client.callTool({
          name: 'dispatch_bot',
          arguments: { botId: 'huge-output-bot', task: `Run ${i}`, cwd: tmpDir },
        });
      }

      const histRes = await client.callTool({ name: 'bots_run_history', arguments: { limit: 5 } });
      const runsRes = await client.callTool({ name: 'get_bot_runs', arguments: { limit: 5 } });

      const histBytes = Buffer.byteLength(JSON.stringify(histRes), 'utf8');
      const runsBytes = Buffer.byteLength(JSON.stringify(runsRes), 'utf8');
      assert.ok(histBytes < 1_048_576, `bots_run_history exceeded 1 MiB: ${histBytes}`);
      assert.ok(runsBytes < 1_048_576, `get_bot_runs exceeded 1 MiB: ${runsBytes}`);

      assert.equal((histRes.structuredContent as { runs: unknown[] }).runs.length, 4);

      const missingUpdate = await client.callTool({
        name: 'bots_update',
        arguments: { id: 'does-not-exist', name: 'Nope' },
      });
      assert.equal(missingUpdate.isError, true);

      const missingDelete = await client.callTool({
        name: 'bots_delete',
        arguments: { id: 'does-not-exist' },
      });
      assert.equal(missingDelete.isError, true);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('serves built dist/ui/manager.html (not fallback) even when dist/mcp/server.mjs is invoked via symlink', async () => {
    const symlinkPath = path.join(tmpDir, 'symlinked-server.mjs');
    await symlink(path.join(REPO_ROOT, 'dist/mcp/server.mjs'), symlinkPath);

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [symlinkPath],
      cwd: tmpDir,
      env: {
        ...process.env,
        AGENT_BOTS_DATA_DIR: tmpDir,
      } as Record<string, string>,
    });

    const client = new Client({ name: 'm3-symlink-ui', version: '1.0.0' });
    await client.connect(transport);
    try {
      const expectedHtml = await readFile(path.join(REPO_ROOT, 'dist/ui/manager.html'), 'utf8');
      const res = await client.readResource({ uri: UI_RESOURCE_URI });
      const item = res.contents[0];
      assert.ok(item && 'text' in item);
      assert.equal(item.mimeType, 'text/html;profile=mcp-app');
      assert.equal(item.text, expectedHtml);
      assert.ok(!item.text.includes('UI bundle unavailable'));
      const resources = (await client.listResources()).resources;
      const uiBuild = item.text.match(/<meta name="zerogrok-ui-build" content="([a-f0-9]{64})">/)?.[1];
      assert.ok(uiBuild, 'Manager must advertise its iframe version');
      const inlineUri = resources.find(({ uri }) => uri.endsWith('/inline-card.html'))?.uri;
      assert.ok(inlineUri);
      const inline = (await client.readResource({ uri: inlineUri })).contents[0];
      assert.ok('text' in inline && inline.text.includes(`content="${uiBuild}"`));
      const { tools } = await client.listTools();
      assert.equal(tools.length, 30);
      assert.ok(tools.some((entry) => entry.name === 'hot_swap_slot'));
      assert.ok(tools.some((entry) => entry.name === 'cancel_bot_run'));
      const cancelModelTool = tools.find((entry) => entry.name === 'cancel_bot_run');
      assert.equal((cancelModelTool?._meta as { ui?: { visibility?: string[] } } | undefined)?.ui?.visibility, undefined);
      for (const name of [
        'bots_set_all_enabled', 'bots_set_plugin_enabled', 'bots_update_settings', 'bots_check_update',
        'bots_install_update', 'bots_run_events', 'bots_reload', 'bots_read_ui_chunk', 'bots_cancel_run',
        'bots_retry_run', 'bots_diagnose',
      ]) {
        const tool = tools.find((entry) => entry.name === name);
        assert.deepEqual((tool?._meta?.ui as { visibility?: string[] })?.visibility, ['app']);
      }
      const diagRes = await client.callTool({ name: 'bots_diagnose', arguments: { runGc: false } });
      assert.equal(diagRes.isError, undefined);
      const diagData = diagRes.structuredContent as { runtime?: { pid?: number }; gc?: { executed?: boolean } };
      assert.equal(typeof diagData.runtime?.pid, 'number');
      assert.equal(diagData.gc?.executed, false);
      const chunkRes = await client.callTool({ name: 'bots_read_ui_chunk', arguments: { chunkIndex: 0 } });
      assert.equal(chunkRes.isError, undefined);
      assert.ok(Buffer.byteLength(JSON.stringify(chunkRes), 'utf8') < 900 * 1024);

      const opened = await client.callTool({ name: 'open_bot_manager', arguments: {} });
      assert.equal(opened.isError, undefined);
      assert.equal((opened.structuredContent as { view: string }).view, 'bots');
      const live = await client.callTool({ name: 'open_bot_manager', arguments: { view: 'live' } });
      assert.equal(live.isError, undefined);
      assert.equal((live.structuredContent as { view: string }).view, 'live');
    } finally {
      await client.close();
    }
  });

  it('keeps real stdio JSON-RPC wire lines < 1 MiB for 4x 256 KiB quote-heavy runs on bots_run_history & get_bot_runs', async () => {
    const quoteBlob = '"'.repeat(256 * 1024);
    const runs = Array.from({ length: 4 }, (_, i) => ({
      runId: `r-stdio-quote-${i}`,
      botId: 'quote-bot',
      botName: 'Quote Bot',
      agent: 'pi',
      permissionMode: 'chat',
      cwd: tmpDir,
      task: `Quote task ${i}`,
      status: 'failed',
      exitCode: 1,
      output: quoteBlob,
      error: quoteBlob,
      commandPreview: 'pi -p quote',
      startedAt: '2026-11-27T00:00:00.000Z',
    }));
    await writeFile(path.join(tmpDir, 'runs.json'), JSON.stringify({ version: 1, runs }), 'utf8');

    const child = spawn(process.execPath, [path.join(REPO_ROOT, 'dist/mcp/server.mjs')], {
      cwd: tmpDir,
      env: { ...process.env, AGENT_BOTS_DATA_DIR: tmpDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    const lines = new Map<number, string>();
    let buffer = '';
    const waiters = new Map<number, (line: string) => void>();

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      while (true) {
        const nl = buffer.indexOf('\n');
        if (nl === -1) break;
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        const parsed = JSON.parse(line) as { id?: number };
        if (typeof parsed.id === 'number') {
          lines.set(parsed.id, line);
          const resolve = waiters.get(parsed.id);
          if (resolve) {
            waiters.delete(parsed.id);
            resolve(line);
          }
        }
      }
    });

    const sendAndWait = (id: number, method: string, params: Record<string, unknown>) =>
      new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`Timed out waiting for JSON-RPC id=${id}`)), 10_000);
        const done = (line: string) => {
          clearTimeout(timer);
          resolve(line);
        };
        const existing = lines.get(id);
        if (existing) {
          done(existing);
        } else {
          waiters.set(id, done);
        }
        child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      });

    try {
      await sendAndWait(1, 'initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'm3-stdio-quote-test', version: '1.0.0' },
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);

      for (const [id, toolName] of [
        [2, 'bots_run_history'],
        [3, 'get_bot_runs'],
      ] as const) {
        const rawLine = await sendAndWait(id, 'tools/call', {
          name: toolName,
          arguments: { limit: 5 },
        });
        const wireBytes = Buffer.byteLength(rawLine, 'utf8');
        assert.ok(wireBytes < 1_048_576, `${toolName} stdio JSON-RPC line exceeded 1 MiB: ${wireBytes}`);
        const msg = JSON.parse(rawLine) as {
          result?: { isError?: boolean; structuredContent?: { runs?: unknown[] } };
        };
        assert.notEqual(msg.result?.isError, true);
        assert.equal(msg.result?.structuredContent?.runs?.length, 4);
      }
    } finally {
      child.stdin.end();
      child.kill('SIGTERM');
    }
  });

  it('capDispatchResultForMcp enforces <= 900 KiB wire cap for ASCII, escaping worst-cases, and 4-byte UTF-8', () => {
    const base: BotDispatchResult = {
      runId: 'r-dispatch-1',
      botId: 'pi-bot',
      agent: 'pi',
      permissionMode: 'chat',
      executedBy: 'external_cli',
      status: 'completed',
      exitCode: 0,
      output: 'ok',
      durationMs: 10,
      enforcementNote: 'pi:chat',
    };
    assert.equal(capDispatchResultForMcp(base), base);

    const wireBytes = (res: BotDispatchResult) =>
      Buffer.byteLength(
        JSON.stringify({
          content: [{ type: 'text', text: JSON.stringify(res) }],
          structuredContent: res,
        }),
        'utf8',
      );

    const asciiCapped = capDispatchResultForMcp({ ...base, output: 'x'.repeat(1_600_000) });
    assert.ok(Buffer.byteLength(asciiCapped.output, 'utf8') > 100_000);
    assert.ok(wireBytes(asciiCapped) <= 900 * 1024);

    for (const ch of ['"', '\\', '\x01']) {
      const capped = capDispatchResultForMcp({ ...base, output: ch.repeat(500_000) });
      assert.ok(wireBytes(capped) <= 900 * 1024, `Exceeded 900 KiB for ${JSON.stringify(ch)}`);
    }

    const emojiCapped = capDispatchResultForMcp({ ...base, output: '🚀'.repeat(400_000) });
    assert.ok(wireBytes(emojiCapped) <= 900 * 1024);
    assert.ok(!emojiCapped.output.includes('\uFFFD'));
  });

  it('keeps dispatch_bot and bots_test_dispatch CallToolResult < 1 MiB for 1.6 MiB output', async () => {
    const registry = new AdapterRegistry();
    registry.register(makeHugeMockAdapter(1_600_000));

    const { server } = createBotMcpServer({
      dataDir: tmpDir,
      registry,
      htmlPath: path.join(REPO_ROOT, 'dist/ui/manager.html'),
    });

    const client = new Client({ name: 'm3-dispatch-cap-test', version: '1.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      await client.callTool({
        name: 'bots_create',
        arguments: {
          name: 'Huge Dispatch Bot',
          agent: 'pi',
          routingPrompt: 'Huge dispatch test',
          permissionMode: 'chat',
        },
      });

      for (const toolName of ['dispatch_bot', 'bots_test_dispatch'] as const) {
        const res = await client.callTool({
          name: toolName,
          arguments: { botId: 'huge-dispatch-bot', task: 'Emit 1.6 MiB', cwd: tmpDir },
        });
        assert.notEqual(res.isError, true);
        const bytes = Buffer.byteLength(JSON.stringify(res), 'utf8');
        assert.ok(bytes < 1_048_576, `${toolName} exceeded 1 MiB: ${bytes}`);
        const sc = res.structuredContent as {
          runId: string;
          output: string;
          handoff?: { summary: string };
          outputRef?: { bytes: number };
        };
        if (toolName === 'dispatch_bot') {
          assert.ok(sc.handoff);
          assert.ok(sc.outputRef && sc.outputRef.bytes > 1_000_000);
          assert.ok(Buffer.byteLength(sc.output, 'utf8') <= 3_500);
          const fullRes = await client.callTool({
            name: 'get_bot_runs',
            arguments: { runId: sc.runId, includeFullOutput: true },
          });
          assert.ok(Buffer.byteLength(JSON.stringify(fullRes), 'utf8') < 1_048_576);
          const fullOut = (fullRes.structuredContent as { runs: Array<{ output: string }> }).runs[0].output;
          assert.ok(Buffer.byteLength(fullOut, 'utf8') > 100_000);
        } else {
          assert.ok(Buffer.byteLength(sc.output, 'utf8') > 100_000);
        }
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('supports cancel_bot_run({ all: true }) and bots_set_plugin_enabled({ enabled: false, cancelActiveRuns })', async () => {
    const registry = new AdapterRegistry();
    registry.register({
      ...makeHugeMockAdapter(16),
      async execute(_bot, req) {
        await new Promise((_resolve, reject) => {
          const onAbort = () => reject(new Error('Aborted'));
          if (req.signal?.aborted) onAbort();
          else req.signal?.addEventListener('abort', onAbort, { once: true });
        });
        return { status: 'cancelled', output: '', stderr: '', exitCode: 1, commandPreview: 'pi -p', enforcementNote: 'pi:plan' };
      },
    });

    const { server } = createBotMcpServer({
      dataDir: tmpDir,
      registry,
      runner: async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false }),
      htmlPath: path.join(REPO_ROOT, 'dist/ui/manager.html'),
    });

    const client = new Client({ name: 'm3-bulk-cancel-contract', version: '1.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      await client.callTool({
        name: 'bots_create',
        arguments: {
          name: 'Hang Bot',
          agent: 'pi',
          routingPrompt: 'Hang',
          permissionMode: 'plan',
        },
      });

      const missingRunId = await client.callTool({ name: 'cancel_bot_run', arguments: {} });
      assert.equal(missingRunId.isError, true);

      const d1 = await client.callTool({
        name: 'dispatch_bot',
        arguments: { botId: 'hang-bot', task: 'Hang 1', cwd: tmpDir, waitMs: 0 },
      });
      const r1 = (d1.structuredContent as { runId: string }).runId;

      // Default disable keeps active runs alive
      const keepAliveDisable = await client.callTool({
        name: 'bots_set_plugin_enabled',
        arguments: { enabled: false },
      });
      assert.equal(keepAliveDisable.isError, undefined);
      assert.equal((keepAliveDisable.structuredContent as { pluginEnabled: boolean }).pluginEnabled, false);
      const stillRunning = await client.callTool({ name: 'get_bot_runs', arguments: { runId: r1 } });
      assert.equal((stillRunning.structuredContent as { runs: Array<{ status: string }> }).runs[0].status, 'running');

      const cancelAllRes = await client.callTool({
        name: 'cancel_bot_run',
        arguments: { all: true },
      });
      assert.equal(cancelAllRes.isError, undefined);
      assert.deepEqual((cancelAllRes.structuredContent as { cancelledRunIds: string[] }).cancelledRunIds, [r1]);

      await client.callTool({ name: 'bots_set_plugin_enabled', arguments: { enabled: true } });
      const d2 = await client.callTool({
        name: 'dispatch_bot',
        arguments: { botId: 'hang-bot', task: 'Hang 2', cwd: tmpDir, waitMs: 0 },
      });
      const r2 = (d2.structuredContent as { runId: string }).runId;

      const disableAndCancel = await client.callTool({
        name: 'bots_set_plugin_enabled',
        arguments: { enabled: false, cancelActiveRuns: true },
      });
      assert.equal(disableAndCancel.isError, undefined);
      const sc = disableAndCancel.structuredContent as {
        pluginEnabled: boolean;
        cancelledCount: number;
        cancelledRunIds: string[];
      };
      assert.equal(sc.pluginEnabled, false);
      assert.equal(sc.cancelledCount, 1);
      assert.deepEqual(sc.cancelledRunIds, [r2]);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('returns live disk pluginEnabled on bots_run_history across external settings updates without changing get_bot_runs', async () => {
    const { store, server } = createBotMcpServer({
      dataDir: tmpDir,
      registry: new AdapterRegistry(),
      htmlPath: path.join(REPO_ROOT, 'dist/ui/manager.html'),
    });

    const client = new Client({ name: 'm3-history-plugin-sync-test', version: '1.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      const initialHistory = await client.callTool({ name: 'bots_run_history', arguments: { limit: 5 } });
      assert.equal(initialHistory.isError, undefined);
      assert.equal((initialHistory.structuredContent as { pluginEnabled?: boolean }).pluginEnabled, true);

      await store.setPluginEnabled(false);

      const updatedHistory = await client.callTool({ name: 'bots_run_history', arguments: { limit: 5 } });
      assert.equal(updatedHistory.isError, undefined);
      assert.equal((updatedHistory.structuredContent as { pluginEnabled?: boolean }).pluginEnabled, false);

      const modelRuns = await client.callTool({ name: 'get_bot_runs', arguments: { limit: 5 } });
      assert.equal(modelRuns.isError, undefined);
      assert.equal((modelRuns.structuredContent as { pluginEnabled?: unknown }).pluginEnabled, undefined);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
