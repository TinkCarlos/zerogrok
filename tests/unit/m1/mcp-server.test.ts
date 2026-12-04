import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AdapterRegistry } from '../../../src/adapters/index.ts';
import type { AgentAdapter } from '../../../src/adapters/interface.ts';
import { createBotMcpServer, INLINE_CARD_RESOURCE_URI, UI_RESOURCE_URI } from '../../../src/mcp/server.ts';
import { PERMISSION_MODES, type PermissionMode } from '../../../src/shared/types.ts';
import { BotStore } from '../../../src/store/bot-store.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

function makeMockAdapter(): AgentAdapter {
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
        output: `pi-ran:${req.task}`,
        stderr: '',
        exitCode: 0,
        commandPreview: `pi -p ${req.task}`,
        enforcementNote: `pi:${bot.permissionMode}`,
      };
    },
  };
}

describe('MCP Server & Resource Contract', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agent-bots-mcp-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('exposes model tools, app-only tools, UI resource, and full CRUD/dispatch flow via InMemoryTransport', async () => {
    const registry = new AdapterRegistry();
    registry.register(makeMockAdapter());

    const { server } = createBotMcpServer({
      dataDir: tmpDir,
      registry,
      htmlPath: path.join(REPO_ROOT, 'dist/ui/manager.html'),
    });

    const client = new Client({ name: 'm1-test-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const { tools } = await client.listTools();
      const byName = new Map(tools.map((t) => [t.name, t]));
      const expectedTools = [
        'list_bots',
        'dispatch_bot',
        'get_bot_runs',
        'hot_swap_slot',
        'cancel_bot_run',
        'open_bot_manager',
        'bots_list',
        'bots_create',
        'bots_update',
        'bots_delete',
        'bots_check_health',
        'bots_run_history',
        'bots_test_dispatch',
        'bots_set_locale',
        'bots_update_settings',
        'bots_check_update',
        'bots_install_update',
        'bots_agent_options',
        'bots_set_all_enabled',
        'bots_set_plugin_enabled',
        'bots_run_events',
        'bots_onboarding_status',
        'bots_onboarding_detect',
        'bots_onboarding_install',
        'bots_onboarding_dismiss',
        'bots_reload',
      ];
      for (const name of expectedTools) {
        assert.ok(byName.has(name), `Missing MCP tool ${name}`);
      }

      const dispatchTool = byName.get('dispatch_bot')!;
      const dispatchMeta = dispatchTool._meta as Record<string, unknown>;
      assert.deepEqual((dispatchMeta.ui as { resourceUri: string }).resourceUri, INLINE_CARD_RESOURCE_URI);
      assert.equal(dispatchMeta['ui/resourceUri'], INLINE_CARD_RESOURCE_URI);
      assert.equal(dispatchMeta['com.google.antigravity/ui'], undefined, 'dispatch_bot must stay inline-only without sidebar entrypoints');

      const openMgr = byName.get('open_bot_manager')!;
      const openMeta = openMgr._meta as Record<string, unknown>;
      assert.deepEqual((openMeta.ui as { resourceUri: string }).resourceUri, UI_RESOURCE_URI);
      assert.equal(openMeta['ui/resourceUri'], UI_RESOURCE_URI);
      assert.deepEqual(
        (openMeta['com.google.antigravity/ui'] as { entrypoints: unknown[] }).entrypoints,
        [
          { type: 'global', title: 'ZeroGrok' },
          { type: 'aux_pane', title: 'ZeroGrok' },
        ],
      );

      for (const appToolName of expectedTools.filter((n) => n.startsWith('bots_'))) {
        const meta = byName.get(appToolName)?._meta as { ui?: { visibility?: string[] } } | undefined;
        assert.deepEqual(meta?.ui?.visibility, ['app'], `Expected app-only visibility on ${appToolName}`);
      }

      const { resources } = await client.listResources();
      assert.equal(resources.length, 2);
      const resourceUris = new Set(resources.map((r) => r.uri));
      assert.ok(resourceUris.has(UI_RESOURCE_URI));
      assert.ok(resourceUris.has(INLINE_CARD_RESOURCE_URI));
      for (const resItem of resources) {
        assert.equal(resItem.mimeType, 'text/html;profile=mcp-app');
      }

      for (const uri of [UI_RESOURCE_URI, INLINE_CARD_RESOURCE_URI]) {
        const readRes = await client.readResource({ uri });
        const content = readRes.contents[0];
        assert.equal(content.mimeType, 'text/html;profile=mcp-app');
        assert.ok('text' in content && content.text.includes('<!doctype html>'));
        assert.ok(Buffer.byteLength(content.text, 'utf8') < 10 * 1024 * 1024);
        assert.equal((content._meta as { ui?: { prefersBorder?: boolean } })?.ui?.prefersBorder, false);
      }

      // Create via app-only tool, list via model tool, open manager with {}
      const created = await client.callTool({
        name: 'bots_create',
        arguments: {
          name: 'Pi Reviewer',
          agent: 'pi',
          model: 'cursor/claude-opus-5-5',
          contextWindow: '1m',
          reasoningEffort: 'xhigh',
          routingPrompt: 'Review small code diffs',
          permissionMode: 'plan',
        },
      });
      assert.equal(created.isError, undefined);
      assert.equal((created.structuredContent as { bot: { contextWindow?: string; reasoningEffort?: string } }).bot.contextWindow, '1m');
      assert.equal((created.structuredContent as { bot: { reasoningEffort?: string } }).bot.reasoningEffort, 'xhigh');

      const listed = await client.callTool({ name: 'list_bots', arguments: {} });
      assert.equal((listed.structuredContent as { bots: unknown[] }).bots.length, 1);

      const opened = await client.callTool({ name: 'open_bot_manager', arguments: {} });
      assert.equal((opened.structuredContent as { botsCount: number }).botsCount, 1);

      const dispatched = await client.callTool({
        name: 'dispatch_bot',
        arguments: { botId: 'pi-reviewer', task: 'Check types', cwd: tmpDir },
      });
      assert.equal(dispatched.isError, undefined);
      assert.equal(
        (dispatched.structuredContent as { executedBy: string }).executedBy,
        'external_cli',
      );
      assert.equal(
        (dispatched.structuredContent as { output: string }).output,
        'pi-ran:Check types',
      );

      const runs = await client.callTool({ name: 'get_bot_runs', arguments: { botId: 'pi-reviewer' } });
      assert.equal((runs.structuredContent as { runs: unknown[] }).runs.length, 1);

      const health = await client.callTool({ name: 'bots_check_health', arguments: { agent: 'pi' } });
      assert.equal(
        ((health.structuredContent as { statuses: Array<{ installed: boolean }> }).statuses)[0].installed,
        true,
      );

      const del = await client.callTool({ name: 'bots_delete', arguments: { id: 'pi-reviewer' } });
      assert.equal((del.structuredContent as { deleted: boolean }).deleted, true);

      const savedLocale = await client.callTool({ name: 'bots_set_locale', arguments: { locale: 'zh' } });
      assert.equal(savedLocale.isError, undefined);
      assert.equal((savedLocale.structuredContent as { locale: string }).locale, 'zh');

      const listedWithLocale = await client.callTool({ name: 'bots_list', arguments: {} });
      assert.equal((listedWithLocale.structuredContent as { locale?: string }).locale, 'zh');

      const openedWithLocale = await client.callTool({ name: 'open_bot_manager', arguments: {} });
      assert.equal((openedWithLocale.structuredContent as { locale?: string }).locale, 'zh');

      const optsRes = await client.callTool({ name: 'bots_agent_options', arguments: { agent: 'pi' } });
      assert.equal(optsRes.isError, undefined);
      const catalogs = (optsRes.structuredContent as { catalogs: Array<{ agent: string }> }).catalogs;
      assert.equal(catalogs.length, 1);
      assert.equal(catalogs[0].agent, 'pi');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('returns settings_unavailable when settings become corrupt while the setter waits for the store lock', async (t) => {
    const store = new BotStore({ dataDir: tmpDir });
    const settingsPath = path.join(tmpDir, 'settings.json');
    const lockPath = path.join(tmpDir, '.store.lock');
    await store.setPluginEnabled(true);
    await writeFile(lockPath, '', { flag: 'wx' });
    const entered = Promise.withResolvers<void>();
    const setPluginEnabled = store.setPluginEnabled.bind(store);
    t.mock.method(store, 'setPluginEnabled', (enabled: boolean) => {
      const pending = setPluginEnabled(enabled);
      entered.resolve();
      return pending;
    });
    const { server } = createBotMcpServer({ store });
    const client = new Client({ name: 'settings-lock-regression', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    t.after(() => client.close());

    const call = client.callTool({ name: 'bots_set_plugin_enabled', arguments: { enabled: false } });
    await Promise.race([entered.promise, call.then(() => assert.fail('Setter did not reach the store'))]);
    await writeFile(settingsPath, '{broken');
    await unlink(lockPath);

    const rejected = await call;
    assert.equal(rejected.isError, true);
    assert.deepEqual(rejected.structuredContent, {
      code: 'settings_unavailable', error: 'settings.json contains invalid JSON.',
    });
    assert.equal(await readFile(settingsPath, 'utf8'), '{broken');
  });

  it('reports failed reload notifications without undoing the new runtime or skipping subscribers', async () => {
    const htmlPath = path.join(tmpDir, 'manager.html');
    await writeFile(htmlPath, '<!doctype html><html><head></head><body>Before reload</body></html>');
    const { server } = createBotMcpServer({ dataDir: tmpDir, htmlPath });
    server.server.sendResourceListChanged = async () => {
      throw new Error('notification transport failed');
    };
    const updates: string[] = [];
    server.server.sendResourceUpdated = async ({ uri }) => { updates.push(uri); };
    const client = new Client({ name: 'reload-warning-test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      await client.subscribeResource({ uri: UI_RESOURCE_URI });
      await writeFile(htmlPath, '<!doctype html><html><head></head><body>After reload</body></html>');
      const result = await client.callTool({ name: 'bots_reload', arguments: {} });
      const reload = result.structuredContent as {
        reloaded: boolean;
        buildId: string;
        uiBuildId: string;
        notificationWarnings: string[];
      };
      assert.equal(result.isError, undefined);
      assert.equal(reload.reloaded, true);
      assert.deepEqual(reload.notificationWarnings, ['resources/list_changed: notification transport failed']);
      assert.deepEqual(updates, [UI_RESOURCE_URI]);
      const listed = await client.callTool({ name: 'bots_list', arguments: {} });
      const state = listed.structuredContent as { buildId: string; uiBuildId: string };
      assert.equal(state.buildId, reload.buildId);
      assert.equal(state.uiBuildId, reload.uiBuildId);
      const resource = (await client.readResource({ uri: UI_RESOURCE_URI })).contents[0];
      assert.ok('text' in resource);
      assert.match(resource.text, /After reload/);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('runs bundled dist/mcp/server.mjs over StdioClientTransport', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [path.join(REPO_ROOT, 'dist/mcp/server.mjs')],
      env: {
        ...process.env,
        AGENT_BOTS_DATA_DIR: tmpDir,
      } as Record<string, string>,
    });

    const client = new Client({ name: 'stdio-smoke', version: '1.0.0' });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      assert.equal(tools.length, 30);

      await client.callTool({
        name: 'bots_create',
        arguments: {
          name: 'Stdio Bot',
          agent: 'codex',
          routingPrompt: 'Stdio test',
          permissionMode: 'chat',
        },
      });
      const listed = await client.callTool({ name: 'list_bots', arguments: {} });
      assert.equal((listed.structuredContent as { bots: Array<{ id: string }> }).bots[0].id, 'stdio-bot');
    } finally {
      await client.close();
    }
  });

  it('starts cleanly via a symlinked dist/mcp/server.mjs path over StdioClientTransport', async () => {
    const symlinkPath = path.join(tmpDir, 'linked-server.mjs');
    await symlink(path.join(REPO_ROOT, 'dist/mcp/server.mjs'), symlinkPath);

    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [symlinkPath],
      env: {
        ...process.env,
        AGENT_BOTS_DATA_DIR: tmpDir,
      } as Record<string, string>,
    });

    const client = new Client({ name: 'stdio-symlink-smoke', version: '1.0.0' });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      assert.equal(tools.length, 30);
    } finally {
      await client.close();
    }
  });

  it('hands off slow dispatch_bot calls past waitMs and resolves via get_bot_runs long-poll', async () => {
    const registry = new AdapterRegistry();
    const capabilities = Object.fromEntries(
      PERMISSION_MODES.map((m) => [m, { supported: true, enforcement: `mock-${m}` }]),
    ) as Record<PermissionMode, { supported: boolean; enforcement: string }>;

    registry.register({
      agent: 'pi',
      async checkHealth() {
        return {
          agent: 'pi',
          installed: true,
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
        await new Promise((r) => setTimeout(r, 120));
        return {
          status: 'completed',
          output: `slow-done:${req.task}`,
          stderr: '',
          exitCode: 0,
          commandPreview: `pi -p ${req.task}`,
          enforcementNote: `pi:${bot.permissionMode}`,
        };
      },
    });

    const { server } = createBotMcpServer({
      dataDir: tmpDir,
      registry,
      htmlPath: path.join(REPO_ROOT, 'dist/ui/manager.html'),
    });

    const client = new Client({ name: 'm1-bg-handoff-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      await client.callTool({
        name: 'bots_create',
        arguments: {
          name: 'Slow Web Bot',
          agent: 'pi',
          routingPrompt: 'Web code',
          permissionMode: 'full',
        },
      });

      const first = await client.callTool({
        name: 'dispatch_bot',
        arguments: {
          botId: 'slow-web-bot',
          task: 'Build blog demo',
          cwd: tmpDir,
          timeoutMs: 0,
          idleTimeoutMs: 0,
          waitMs: 30,
        },
      });
      assert.equal(first.isError, undefined);
      const firstBody = first.structuredContent as {
        runId: string;
        status: string;
        output: string;
        alive?: boolean;
        lastActivityAt?: string;
        idleMs?: number;
      };
      assert.equal(firstBody.status, 'running');
      assert.equal(firstBody.alive, true);
      assert.ok(typeof firstBody.lastActivityAt === 'string');
      assert.ok(typeof firstBody.idleMs === 'number');
      assert.ok(firstBody.output.includes(firstBody.runId));

      const waited = await client.callTool({
        name: 'get_bot_runs',
        arguments: {
          runId: firstBody.runId,
          waitMs: 2_000,
        },
      });
      const runs = (waited.structuredContent as { runs: Array<{ runId: string; status: string; output: string; enforcementNote?: string; alive?: boolean }> }).runs;
      assert.equal(runs.length, 1);
      assert.equal(runs[0].runId, firstBody.runId);
      assert.equal(runs[0].status, 'completed');
      assert.equal(runs[0].alive, false);
      assert.equal(runs[0].output, 'slow-done:Build blog demo');
      assert.equal(runs[0].enforcementNote, 'pi:full');

      // Oversized run (>8KB) returns compact summary by default and full output when includeFullOutput=true
      const bigDispatch = await client.callTool({
        name: 'dispatch_bot',
        arguments: {
          botId: 'slow-web-bot',
          task: 'BIG_PAYLOAD_' + 'Z'.repeat(12_000),
          cwd: tmpDir,
          timeoutMs: 0,
          idleTimeoutMs: 0,
          waitMs: 2_000,
        },
      });
      const bigBody = bigDispatch.structuredContent as {
        runId: string;
        output: string;
        handoff?: { summary: string };
        outputRef?: { bytes: number };
      };
      assert.ok(bigBody.handoff);
      assert.ok(bigBody.outputRef && bigBody.outputRef.bytes > 12_000);
      assert.ok(Buffer.byteLength(bigBody.output, 'utf8') <= 8_192);

      const summaryRun = await client.callTool({
        name: 'get_bot_runs',
        arguments: { runId: bigBody.runId },
      });
      const summaryOut = (summaryRun.structuredContent as { runs: Array<{ output: string }> }).runs[0].output;
      assert.ok(Buffer.byteLength(summaryOut, 'utf8') <= 8_192);

      const fullRun = await client.callTool({
        name: 'get_bot_runs',
        arguments: { runId: bigBody.runId, includeFullOutput: true },
      });
      const fullOut = (fullRun.structuredContent as { runs: Array<{ output: string }> }).runs[0].output;
      assert.ok(fullOut.includes('BIG_PAYLOAD_' + 'Z'.repeat(12_000)));
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('captures telemetry snapshots and streams incremental events via bots_run_events', async () => {
    const registry = new AdapterRegistry();
    const base = makeMockAdapter();
    registry.register({
      ...base,
      async execute(bot, req, runner) {
        const res = await runner!({ cmd: 'pi', args: ['-p', req.task], cwd: req.cwd });
        return {
          status: 'completed',
          output: 'Telemetry verified',
          stderr: res.stderr,
          exitCode: res.exitCode,
          commandPreview: `pi -p ${req.task}`,
          enforcementNote: `pi:${bot.permissionMode}`,
        };
      },
    });
    const store = new BotStore({ dataDir: tmpDir });
    const { server } = createBotMcpServer({
      dataDir: tmpDir,
      store,
      registry,
      runner: async (spec) => {
        const lines = [
          JSON.stringify({ type: 'tool_execution_start', toolCallId: 'c-1', toolName: 'read_file' }),
          JSON.stringify({ type: 'tool_execution_end', toolCallId: 'c-1', toolName: 'read_file', isError: false }),
          JSON.stringify({
            type: 'message_end',
            message: {
              id: 'm-1',
              role: 'assistant',
              model: 'gemini-neon',
              providerThinkingLevel: 'high',
              usage: { input: 1500, output: 300, totalTokens: 1800 },
              content: [{ type: 'text', text: 'Telemetry verified' }],
            },
          }),
          JSON.stringify({ type: 'turn_end' }),
        ];
        for (const line of lines) spec.onStdout?.(`${line}\n`);
        return { exitCode: 0, stdout: lines.join('\n') + '\n', stderr: '' };
      },
      htmlPath: path.join(REPO_ROOT, 'dist/ui/manager.html'),
    });
    const client = new Client({ name: 'm1-telemetry-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      await client.callTool({
        name: 'bots_create',
        arguments: {
          id: 'telemetry-bot',
          name: 'Telemetry Bot',
          agent: 'pi',
          model: 'gemini-neon',
          reasoningEffort: 'xhigh',
          routingPrompt: 'Test telemetry',
          permissionMode: 'full',
        },
      });
      await store.appendRun({
        runId: 'legacy-no-telemetry',
        botId: 'telemetry-bot',
        botName: 'Telemetry Bot',
        agent: 'pi',
        permissionMode: 'full',
        cwd: tmpDir,
        task: 'legacy task',
        status: 'completed',
        exitCode: 0,
        output: 'ok',
        commandPreview: 'pi',
        startedAt: '2026-11-29T00:00:00.000Z',
        finishedAt: '2026-11-29T00:00:01.000Z',
        durationMs: 1000,
      });

      const dispatched = await client.callTool({
        name: 'dispatch_bot',
        arguments: {
          botId: 'telemetry-bot',
          task: 'Check telemetry stream',
          cwd: tmpDir,
          waitMs: 2_000,
        },
      });
      const body = dispatched.structuredContent as {
        runId: string;
        telemetry?: {
          requestedModel?: string;
          reportedModel?: string;
          requestedReasoningEffort?: string;
          reportedReasoningEffort?: string;
          usage?: { totalTokens: number };
          steps?: { value: number; unit: string };
          tools: Array<{ name: string; count: number }>;
          throughSeq: number;
        };
      };
      assert.equal(body.telemetry?.requestedModel, 'gemini-neon');
      assert.equal(body.telemetry?.reportedModel, 'gemini-neon');
      assert.equal(body.telemetry?.requestedReasoningEffort, 'xhigh');
      assert.equal(body.telemetry?.reportedReasoningEffort, 'high');
      assert.equal(body.telemetry?.usage?.totalTokens, 1800);
      assert.equal(body.telemetry?.steps?.value, 1);
      assert.deepEqual(body.telemetry?.tools, [{ name: 'read_file', count: 1, running: 0, errors: 0 }]);

      const evRes1 = await client.callTool({
        name: 'bots_run_events',
        arguments: { rootRunId: body.runId, limit: 2 },
      });
      const p1 = evRes1.structuredContent as {
        streams: Array<{ runId: string; events: Array<{ seq: number; kind: string }>; nextSeq: number; hasMore: boolean }>;
      };
      assert.equal(p1.streams.length, 1);
      assert.equal(p1.streams[0].events.length, 2);
      assert.equal(p1.streams[0].hasMore, true);

      const evRes2 = await client.callTool({
        name: 'bots_run_events',
        arguments: {
          rootRunId: body.runId,
          afterSeqByRun: { [body.runId]: p1.streams[0].nextSeq },
          limit: 20,
        },
      });
      const p2 = evRes2.structuredContent as {
        streams: Array<{ events: Array<{ seq: number; kind: string }>; hasMore: boolean }>;
      };
      assert.equal(p2.streams[0].hasMore, false);
      assert.ok(p2.streams[0].events.some((e) => e.kind === 'message'));

      const legacyEv = await client.callTool({
        name: 'bots_run_events',
        arguments: { rootRunId: 'legacy-no-telemetry' },
      });
      const leg = legacyEv.structuredContent as { streams: Array<{ events: unknown[] }> };
      assert.equal(leg.streams[0].events.length, 0);

      // Fresh BotStore reload from disk must preserve persisted telemetry (not strip via BotRunRecordSchema)
      const reloadedStore = new BotStore({ dataDir: tmpDir });
      const reloadedRun = await reloadedStore.getRun(body.runId);
      assert.equal(reloadedRun?.telemetry?.reportedModel, 'gemini-neon');
      assert.equal(reloadedRun?.telemetry?.usage?.totalTokens, 1800);
      assert.equal(reloadedRun?.telemetry?.tools[0]?.name, 'read_file');
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('awaits runtime async dispose on server.close() so active runs persist as cancelled before close resolves', async () => {
    const registry = new AdapterRegistry();
    const base = makeMockAdapter();
    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((resolve) => {
      releaseSlow = resolve;
    });
    registry.register({
      ...base,
      async execute(_bot, req) {
        await new Promise<void>((resolve) => {
          if (req.signal?.aborted) {
            resolve();
            return;
          }
          req.signal?.addEventListener('abort', () => resolve(), { once: true });
          void slowGate.then(resolve);
        });
        // Add a brief async persistence window before returning cancelled result
        await new Promise((resolve) => setTimeout(resolve, 60));
        return {
          status: 'cancelled',
          output: 'aborted during shutdown',
          stderr: '',
          exitCode: null,
          commandPreview: `pi -p ${req.task}`,
          enforcementNote: 'pi:agent',
        };
      },
    });

    const { server } = createBotMcpServer({
      dataDir: tmpDir,
      registry,
      htmlPath: path.join(REPO_ROOT, 'dist/ui/manager.html'),
    });
    const client = new Client({ name: 'shutdown-await-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      await client.callTool({
        name: 'bots_create',
        arguments: {
          name: 'Slow Shutdown Bot',
          agent: 'pi',
          permissionMode: 'agent',
          routingPrompt: 'slow',
        },
      });
      const dispatch = await client.callTool({
        name: 'dispatch_bot',
        arguments: { botId: 'slow-shutdown-bot', task: 'hold open', cwd: tmpDir, waitMs: 0 },
      });
      const body = dispatch.structuredContent as { runId: string; status: string };
      assert.equal(body.status, 'running');

      await client.close();
      await server.close();

      // Immediately after server.close() resolves, runs.json must already record cancelled
      const freshStore = new BotStore({ dataDir: tmpDir });
      const persisted = await freshStore.getRun(body.runId);
      assert.equal(persisted?.status, 'cancelled');
    } finally {
      releaseSlow?.();
    }
  });

  it('persists theme, autoUpdate, concurrency limits, and run retention via bots_update_settings and bots_list', async () => {
    const { server } = createBotMcpServer({
      dataDir: tmpDir,
      htmlPath: path.join(REPO_ROOT, 'dist/ui/manager.html'),
      updaterOptions: {
        fetchImpl: async () => new Response('not found', { status: 404 }),
      },
    });
    const client = new Client({ name: 'settings-client', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const updated = await client.callTool({
        name: 'bots_update_settings',
        arguments: {
          theme: 'dark',
          locale: 'zh',
          autoUpdate: true,
          maxConcurrentPerBot: 3,
          maxConcurrentGlobal: 12,
          maxConcurrentPerEngine: 4,
          maxRunsRetained: 50,
        },
      });
      assert.equal(updated.isError, undefined);
      const body = updated.structuredContent as {
        theme: string;
        locale: string;
        pluginSettings: {
          autoUpdate: boolean;
          maxConcurrentPerBot: number;
          maxConcurrentGlobal: number;
          maxConcurrentPerEngine: number;
          maxRunsRetained: number;
        };
      };
      assert.equal(body.theme, 'dark');
      assert.equal(body.locale, 'zh');
      assert.equal(body.pluginSettings.autoUpdate, true);
      assert.equal(body.pluginSettings.maxConcurrentPerBot, 3);
      assert.equal(body.pluginSettings.maxConcurrentGlobal, 12);
      assert.equal(body.pluginSettings.maxConcurrentPerEngine, 4);
      assert.equal(body.pluginSettings.maxRunsRetained, 50);

      const listed = await client.callTool({ name: 'bots_list', arguments: {} });
      const listBody = listed.structuredContent as typeof body & { pluginVersion: string };
      assert.equal(listBody.theme, 'dark');
      assert.equal(listBody.locale, 'zh');
      assert.equal(listBody.pluginSettings.autoUpdate, true);
      assert.equal(listBody.pluginSettings.maxRunsRetained, 50);
      assert.ok(typeof listBody.pluginVersion === 'string' && listBody.pluginVersion.length > 0);

      const checked = await client.callTool({ name: 'bots_check_update', arguments: {} });
      const checkBody = checked.structuredContent as { phase: string; updateAvailable: boolean };
      assert.equal(checkBody.phase, 'up_to_date');
      assert.equal(checkBody.updateAvailable, false);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it('supports extraModels via bots_create/list_bots/bots_update and multiModel dispatch_bot over MCP', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    const capabilities = Object.fromEntries(
      PERMISSION_MODES.map((m) => [m, { supported: true, enforcement: `mock-${m}` }]),
    ) as Record<PermissionMode, { supported: boolean; enforcement: string }>;
    const makeAdapter = (agent: 'pi' | 'codex'): AgentAdapter => ({
      agent,
      async checkHealth() {
        return { agent, installed: true, authenticated: true, authDetail: 'OK', capabilities };
      },
      buildInvocation(bot, req) {
        return { cmd: agent, args: ['-p', req.task], cwd: req.cwd, enforcementNote: `${agent}:${bot.permissionMode}` };
      },
      async execute(bot, req) {
        return {
          status: 'completed',
          output: `${agent}/${bot.model ?? 'default'}:${req.task}`,
          stderr: '',
          exitCode: 0,
          commandPreview: `${agent}`,
          enforcementNote: `${agent}:${bot.permissionMode}`,
        };
      },
    });
    const registry = new AdapterRegistry();
    registry.register(makeAdapter('pi'));
    registry.register(makeAdapter('codex'));
    const { server } = await createBotMcpServer({ dataDir: tmpDir, store, registry });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const created = await client.callTool({
        name: 'bots_create',
        arguments: {
          id: 'rev',
          name: 'Reviewer',
          agent: 'pi',
          model: 'm1',
          extraModels: [{ agent: 'codex', model: 'm2' }],
          routingPrompt: 'Review',
          permissionMode: 'plan',
        },
      });
      assert.notEqual(created.isError, true);

      const listed = await client.callTool({ name: 'list_bots', arguments: {} });
      const listJson = listed.structuredContent as { bots: Array<{ id: string; modelCount?: number; extraModels?: unknown[] }> };
      const rev = listJson.bots.find((b) => b.id === 'rev');
      assert.equal(rev?.modelCount, 2);
      assert.equal(rev?.extraModels?.length, 1);

      const dispatched = await client.callTool({
        name: 'dispatch_bot',
        arguments: { botId: 'rev', task: 'audit critical auth', multiModel: true },
      });
      assert.notEqual(dispatched.isError, true);
      const dispJson = dispatched.structuredContent as { multiModel?: boolean; runs?: Array<{ agent: string }> };
      assert.equal(dispJson.multiModel, true);
      assert.deepEqual(dispJson.runs?.map((r) => r.agent).sort(), ['codex', 'pi']);

      const updated = await client.callTool({
        name: 'bots_update',
        arguments: { id: 'rev', extraModels: null },
      });
      assert.notEqual(updated.isError, true);
      const listedAfter = await client.callTool({ name: 'list_bots', arguments: {} });
      const revAfter = (listedAfter.structuredContent as typeof listJson).bots.find((b) => b.id === 'rev');
      assert.equal(revAfter?.extraModels, undefined);
    } finally {
      await client.close();
      await server.close();
    }
  });
});
