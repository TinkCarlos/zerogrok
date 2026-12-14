import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  ResourceListChangedNotificationSchema,
  ResourceUpdatedNotificationSchema,
  ToolListChangedNotificationSchema,
  type CallToolResult,
} from '@modelcontextprotocol/sdk/types.js';
import { INLINE_CARD_RESOURCE_URI, UI_RESOURCE_URI, buildManifest, fingerprintUi, withUiBuildId } from '../../../src/mcp/artifacts.ts';
import { createBotRuntime } from '../../../src/mcp/runtime.ts';
import { BotStore } from '../../../src/store/bot-store.ts';

const dist = path.resolve(import.meta.dirname, '../../../dist');

function resourceText(contents: Array<{ text?: string } | { blob: string }>): string {
  const first = contents[0];
  assert.ok(first && 'text' in first && typeof first.text === 'string');
  return first.text;
}

async function waitForMarker(file: string) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    try {
      return JSON.parse(await readFile(file, 'utf8')) as { url: string; token: string; pid: number };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT' && !(err instanceof SyntaxError)) throw err;
      await delay(20);
    }
  }
  assert.fail('Codex fixture did not start');
}

test('one stdio PID gates dispatch and peers, preserves running handoffs, and validates before reload cancellation', { timeout: 30000 }, async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'zerogrok-reload-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const installedDist = path.join(root, 'dist');
  await cp(dist, installedDist, { recursive: true });
  const runtimePath = path.join(installedDist, 'mcp/runtime.mjs');
  const managerPath = path.join(installedDist, 'ui/manager.html');
  const inlinePath = path.join(installedDist, 'ui/inline-card.html');
  const publish = async () => {
    const [runtime, manager, inlineCard] = await Promise.all([
      readFile(runtimePath), readFile(managerPath, 'utf8'), readFile(inlinePath, 'utf8'),
    ]);
    await writeFile(path.join(installedDist, 'build-manifest.json'), JSON.stringify(buildManifest(runtime, { manager, inlineCard })));
  };
  const [oldRuntime, oldManager, oldInline] = await Promise.all([runtimePath, managerPath, inlinePath].map((file) => readFile(file, 'utf8')));
  const marker = path.join(root, 'running.json');
  const mockBinDir = path.join(root, 'bin');
  await mkdir(mockBinDir);
  const codex = path.join(mockBinDir, 'codex');
  await writeFile(codex, `#!/bin/sh
exec "${process.execPath}" "${codex}.mjs" "$@"
`, { mode: 0o755 });
  await writeFile(`${codex}.mjs`, `
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
const input = readFileSync(0, 'utf8');
if (!input.includes('hold for integration')) {
  console.log('peer result');
} else {
  const url = JSON.parse(process.argv.find((arg) => arg.startsWith('mcp_servers.zerogrok.url=')).slice('mcp_servers.zerogrok.url='.length));
  const marker = process.env.TEST_MARKER + (input.includes('second active run') ? '.second' : '');
  writeFileSync(marker, JSON.stringify({ url, token: process.env.ZEROGROK_BRIDGE_TOKEN, pid: process.pid }), { mode: 0o600 });
  const timer = setInterval(() => {
    if (existsSync(marker + '.release')) {
      clearInterval(timer);
      console.log('original finished normally');
    }
  }, 25);
}
`);
  const dataDir = path.join(root, 'data');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(installedDist, 'mcp/server.mjs')],
    env: {
      ...process.env, AGENT_BOTS_DATA_DIR: dataDir,
      PATH: `${mockBinDir}:${process.env.PATH ?? ''}`, TEST_MARKER: marker,
      ZEROGROKD_DISABLE: '1',
    } as Record<string, string>,
  });
  const client = new Client({ name: 'reload-regression', version: '1.0.0' });
  const notifications = { tools: 0, resources: 0, updated: [] as string[] };
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { notifications.tools += 1; });
  client.setNotificationHandler(ResourceListChangedNotificationSchema, () => { notifications.resources += 1; });
  client.setNotificationHandler(ResourceUpdatedNotificationSchema, (message) => { notifications.updated.push(message.params.uri); });
  await client.connect(transport);
  t.after(() => client.close());

  const callTool = async (connection: Client, name: string, args: Record<string, unknown>): Promise<CallToolResult> =>
    await connection.callTool({ name, arguments: args }) as CallToolResult;
  const call = (name: string, args: Record<string, unknown> = {}) => callTool(client, name, args);
  const serverPid = transport.pid;
  assert.ok(serverPid);
  const capabilities = client.getServerCapabilities();
  assert.deepEqual(capabilities?.tools, { listChanged: true });
  assert.deepEqual(capabilities?.resources, { listChanged: true, subscribe: true });
  assert.equal((await client.listTools()).tools.length, 30);
  for (const id of ['parent', 'peer']) {
    assert.equal((await call('bots_create', {
      id, name: id, agent: 'codex', routingPrompt: 'Test', permissionMode: 'full',
    })).isError, undefined);
  }
  const dispatch = { botId: 'parent', task: 'hold for integration', cwd: root, waitMs: 0 };
  const onState = (await call('open_bot_manager')).structuredContent!;
  assert.equal(onState.effectiveEnabledCount, 2);
  assert.equal(onState.pluginEnabled, true);
  const before = (await call('dispatch_bot', dispatch)).structuredContent!;
  assert.equal(before.status, 'running');
  const bridge = await waitForMarker(marker);
  const conflict = await call('dispatch_bot', { ...dispatch, task: 'same cwd write must not start' });
  assert.equal(conflict.isError, true);
  assert.equal(conflict.structuredContent?.code, 'busy');
  assert.equal(conflict.structuredContent?.status, 'failed');
  assert.ok(String(conflict.structuredContent?.error).includes(String(before.runId)));
  assert.equal(conflict.structuredContent?.runId, undefined);
  const peer = new Client({ name: 'prior-run-peer', version: '1.0.0' });
  const peerTransport = new StreamableHTTPClientTransport(new URL(bridge.url), {
    requestInit: { headers: { Authorization: `Bearer ${bridge.token}` } },
  });
  await peer.connect(peerTransport);
  t.after(() => peer.close());
  const peerCall = (name: string, args: Record<string, unknown> = {}) => callTool(peer, name, args);
  const peerCwd = path.join(root, 'peer-workspace');
  await mkdir(peerCwd);
  const cachedArgs = { botId: 'peer', task: 'child', idempotencyKey: 'earlier', cwd: peerCwd };
  const completed = (await peerCall('peer_call', cachedArgs)).structuredContent!;
  assert.equal(completed.status, 'completed');

  assert.equal((await call('bots_update', { id: 'parent', enabled: false })).isError, undefined);
  assert.equal((await peerCall('peer_call', cachedArgs)).isError, true);
  assert.equal((await peerCall('peer_call', { botId: 'peer', task: 'blocked caller' })).isError, true);
  assert.equal((await call('dispatch_bot', dispatch)).structuredContent?.code, 'bot_disabled');
  assert.equal((await call('bots_update', { id: 'parent', enabled: true })).isError, undefined);
  assert.equal((await call('bots_update', { id: 'peer', enabled: false })).isError, undefined);
  assert.equal((await peerCall('peer_call', { botId: 'peer', task: 'blocked target' })).isError, true);
  assert.equal((await call('bots_set_all_enabled', { enabled: true })).structuredContent?.changedCount, 1);
  assert.equal((await call('bots_set_plugin_enabled', { enabled: false })).structuredContent?.pluginEnabled, false);
  assert.equal((await call('bots_list')).structuredContent?.effectiveEnabledCount, 0);
  const all = (await call('list_bots')).structuredContent!;
  assert.deepEqual((all.bots as Array<{ enabled: boolean; effectiveEnabled: boolean }>).map(({ enabled, effectiveEnabled }) => [enabled, effectiveEnabled]), [[true, false], [true, false]]);
  assert.deepEqual((await call('list_bots', { includeDisabled: false })).structuredContent?.bots, []);

  for (const name of ['dispatch_bot', 'bots_test_dispatch']) {
    const rejected = await call(name, dispatch);
    assert.equal(rejected.isError, true);
    assert.equal(rejected.structuredContent?.code, 'plugin_disabled');
    assert.equal(rejected.structuredContent?.runId, undefined);
  }
  const peers = (await peerCall('peer_list')).structuredContent!;
  assert.deepEqual(peers.bots, []);
  assert.match(String(peers.reason), /disabled/);
  for (const args of [cachedArgs, { botId: 'peer', task: 'blocked new peer' }]) {
    const rejected = await peerCall('peer_call', args);
    assert.equal(rejected.isError, true);
    assert.equal(rejected.structuredContent?.code, 'plugin_disabled');
  }
  const batch = (await peerCall('peer_batch', { calls: [cachedArgs, { botId: 'peer', task: 'blocked batch' }] })).structuredContent!;
  for (const item of batch.results as Array<{ runId: string; status: string; error: string; code: string }>) {
    assert.equal(item.runId, '');
    assert.equal(item.status, 'failed');
    assert.match(item.error, /disabled/);
    assert.equal(item.code, 'plugin_disabled');
  }
  assert.match(String((await peerCall('peer_read', { runId: completed.runId })).structuredContent?.text), /peer result/);
  assert.equal((await peerCall('peer_read', { runId: 'outside-tree' })).isError, true);
  assert.equal((await peerCall('submit_handoff', { status: 'done', summary: 'Existing run handed off while disabled' })).structuredContent?.accepted, true);
  const runsOnDisk = JSON.parse(await readFile(path.join(dataDir, 'runs.json'), 'utf8')).runs;
  const stillRunning = runsOnDisk.find((run: { runId: string }) => run.runId === before.runId);
  assert.equal(stillRunning?.status, 'running');
  assert.equal(stillRunning?.handoff?.summary, 'Existing run handed off while disabled');
  assert.doesNotThrow(() => process.kill(bridge.pid, 0));
  assert.equal(((await call('get_bot_runs')).structuredContent?.runs as unknown[]).length, 2);

  const settingsPath = path.join(dataDir, 'settings.json');
  await writeFile(settingsPath, '{broken');
  assert.equal((await call('bots_test_dispatch', dispatch)).structuredContent?.code, 'settings_unavailable');
  assert.equal((await peerCall('peer_call', cachedArgs)).structuredContent?.code, 'settings_unavailable');
  assert.equal((await call('bots_set_plugin_enabled', { enabled: true })).isError, true);
  assert.equal(await readFile(settingsPath, 'utf8'), '{broken');
  assert.equal((await call('bots_list')).structuredContent?.pluginEnabled, false);
  await writeFile(settingsPath, '{"version":1,"pluginEnabled":false}');
  assert.equal((await call('bots_set_plugin_enabled', { enabled: true })).structuredContent?.pluginEnabled, true);
  await writeFile(marker + '.release', '');
  const normallyDone = (await call('get_bot_runs', { runId: before.runId, waitMs: 3000 })).structuredContent!.runs as Array<{ status: string; handoff: { summary: string } }>;
  assert.equal(normallyDone[0].status, 'completed');
  assert.equal(normallyDone[0].handoff.summary, 'Existing run handed off while disabled');

  await rm(marker + '.release');
  await rm(marker);
  const active = (await call('dispatch_bot', dispatch)).structuredContent!;
  const activeBridge = await waitForMarker(marker);
  const activePeer = new Client({ name: 'reload-run-peer', version: '1.0.0' });
  await activePeer.connect(new StreamableHTTPClientTransport(new URL(activeBridge.url), {
    requestInit: { headers: { Authorization: `Bearer ${activeBridge.token}` } },
  }));
  t.after(() => activePeer.close());
  await client.subscribeResource({ uri: UI_RESOURCE_URI });
  await client.subscribeResource({ uri: INLINE_CARD_RESOURCE_URI });
  await client.unsubscribeResource({ uri: INLINE_CARD_RESOURCE_URI });

  const assertRollback = async () => {
    const failed = await call('bots_reload');
    assert.equal(failed.isError, true);
    assert.equal(failed.structuredContent?.reloaded, false);
    assert.equal((await call('bots_list')).structuredContent?.buildId, onState.buildId);
    assert.equal(resourceText((await client.readResource({ uri: UI_RESOURCE_URI })).contents), oldManager);
    assert.equal(resourceText((await client.readResource({ uri: INLINE_CARD_RESOURCE_URI })).contents), oldInline);
    assert.ok((await callTool(activePeer, 'peer_list', {})).structuredContent?.bots);
    assert.equal(((await call('get_bot_runs', { runId: active.runId })).structuredContent?.runs as Array<{ status: string }>)[0].status, 'running');
    assert.doesNotThrow(() => process.kill(activeBridge.pid, 0));
    assert.deepEqual(notifications, { tools: 0, resources: 0, updated: [] });
  };

  await rm(runtimePath);
  await assertRollback();
  for (const broken of [
    'export const invalid =',
    "import './missing-dependency.mjs';",
    'export const RUNTIME_ABI_VERSION = 999; export function createBotRuntime() {}',
    'export const RUNTIME_ABI_VERSION = 1; export function createBotRuntime() { return { listTools: () => ({ tools: [] }), listResources: () => ({ resources: [] }) }; }',
  ]) {
    await writeFile(runtimePath, broken);
    await publish();
    await assertRollback();
  }
  await writeFile(runtimePath, oldRuntime);
  await publish();
  await rm(inlinePath);
  await assertRollback();

  assert.ok(oldRuntime.includes('List Full Bot Configs'));
  assert.ok(oldRuntime.includes('Visual management interface for external coding agent bots.'));
  const nextRuntime = oldRuntime
    .replace('List Full Bot Configs', 'List Updated Bot Configs')
    .replace('Visual management interface for external coding agent bots.', 'Updated manager resource.');
  await writeFile(runtimePath, nextRuntime);
  const removeBuildMeta = (html: string) => html.replace(/<meta name="zerogrok-ui-build" content="[^"]*">/g, '');
  const newUi = {
    manager: removeBuildMeta(oldManager).replace('</head>', '<!-- manager-v2 --></head>'),
    inlineCard: removeBuildMeta(oldInline).replace('</head>', '<!-- inline-v2 --></head>'),
  };
  const uiBuildId = fingerprintUi(newUi);
  await writeFile(managerPath, withUiBuildId(newUi.manager, uiBuildId));
  await assertRollback();
  await writeFile(inlinePath, withUiBuildId(newUi.inlineCard, uiBuildId));
  await publish();

  const secondActive = (await call('dispatch_bot', { ...dispatch, cwd: peerCwd, task: 'hold for integration: second active run' })).structuredContent!;
  assert.equal(secondActive.status, 'running');
  const secondBridge = await waitForMarker(marker + '.second');
  assert.equal(secondBridge.url, activeBridge.url);

  const waiting = call('get_bot_runs', { runId: active.runId, waitMs: 10000 });
  const [firstReload, secondReload] = await Promise.all([call('bots_reload'), call('bots_reload')]);
  assert.equal(firstReload.isError, undefined, JSON.stringify(firstReload.structuredContent));
  const result = firstReload.structuredContent!;
  assert.deepEqual(secondReload.structuredContent, result, 'Concurrent reloads must share one result');
  assert.equal(transport.pid, serverPid);
  assert.equal(result.reloaded, true);
  assert.equal(result.codeChanged, true);
  assert.equal(result.uiChanged, true);
  assert.equal(result.previousBuildId, onState.buildId);
  assert.equal(result.previousUiBuildId, onState.uiBuildId);
  assert.equal(result.uiBuildId, uiBuildId);
  assert.deepEqual(new Set(result.cancelledRunIds as string[]), new Set([active.runId, secondActive.runId]));
  assert.equal(result.cancelledRunsCount, 2);
  const after = (await waiting).structuredContent!.runs as Array<{ status: string; error: string; alive: boolean }>;
  assert.equal(after[0].status, 'cancelled');
  assert.equal(after[0].alive, false);
  assert.match(after[0].error, /runtime reload/);
  const secondTerminal = (await call('get_bot_runs', { runId: secondActive.runId })).structuredContent?.runs as Array<{ status: string }>;
  assert.equal(secondTerminal[0].status, 'cancelled');
  assert.throws(() => process.kill(activeBridge.pid, 0), { code: 'ESRCH' });
  assert.throws(() => process.kill(secondBridge.pid, 0), { code: 'ESRCH' });
  const closedPort = Number(new URL(activeBridge.url).port);
  await assert.rejects(new Promise<void>((resolve, reject) => {
    const socket = connect(closedPort, '127.0.0.1', () => { socket.destroy(); resolve(); });
    socket.once('error', reject);
  }), { code: 'ECONNREFUSED' });
  assert.match(resourceText((await client.readResource({ uri: UI_RESOURCE_URI })).contents), /manager-v2/);
  assert.match(resourceText((await client.readResource({ uri: INLINE_CARD_RESOURCE_URI })).contents), /inline-v2/);
  assert.deepEqual(notifications, { tools: 1, resources: 1, updated: [UI_RESOURCE_URI] });
  assert.equal((await call('bots_list')).structuredContent?.buildId, result.buildId);
  assert.equal((await call('bots_list')).structuredContent?.loadedAt, result.loadedAt);
  assert.equal((await client.listTools()).tools.find((tool) => tool.name === 'bots_list')?.title, 'List Updated Bot Configs');

  const same = (await call('bots_reload')).structuredContent!;
  assert.equal(same.codeChanged, false);
  assert.equal(same.uiChanged, false);
  assert.deepEqual(same.cancelledRunIds, []);
  assert.deepEqual(notifications, { tools: 1, resources: 1, updated: [UI_RESOURCE_URI] });

  await client.unsubscribeResource({ uri: UI_RESOURCE_URI });
  await client.subscribeResource({ uri: INLINE_CARD_RESOURCE_URI });
  newUi.inlineCard = newUi.inlineCard.replace('inline-v2', 'inline-v3');
  const nextUiBuildId = fingerprintUi(newUi);
  await writeFile(managerPath, withUiBuildId(newUi.manager, nextUiBuildId));
  await writeFile(inlinePath, withUiBuildId(newUi.inlineCard, nextUiBuildId));
  await publish();
  const uiOnly = (await call('bots_reload')).structuredContent!;
  assert.equal(uiOnly.codeChanged, false);
  assert.equal(uiOnly.uiChanged, true);
  assert.equal(uiOnly.uiBuildId, nextUiBuildId);
  const firstChunk = (await call('bots_read_ui_chunk', { chunkIndex: 0 })).structuredContent as {
    uiBuildId: string; chunkIndex: number; totalChunks: number; chunk: string;
  };
  assert.equal(firstChunk.uiBuildId, nextUiBuildId);
  let reassembledManager = firstChunk.chunk;
  for (let idx = 1; idx < firstChunk.totalChunks; idx += 1) {
    const nextChunk = (await call('bots_read_ui_chunk', { chunkIndex: idx })).structuredContent as {
      uiBuildId: string; chunkIndex: number; totalChunks: number; chunk: string;
    };
    assert.equal(nextChunk.uiBuildId, nextUiBuildId);
    reassembledManager += nextChunk.chunk;
  }
  assert.equal(reassembledManager, withUiBuildId(newUi.manager, nextUiBuildId));
  assert.deepEqual(notifications, { tools: 1, resources: 2, updated: [UI_RESOURCE_URI, INLINE_CARD_RESOURCE_URI] });
  assert.equal((await call('dispatch_bot', { ...dispatch, task: 'new runtime', waitMs: 5000 })).structuredContent?.status, 'completed');
});

test('retries the same runtime build after a transient ESM evaluation failure', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'zerogrok-reload-retry-'));
  const installedDist = path.join(root, 'dist');
  const client = new Client({ name: 'reload-retry', version: '1.0.0' });
  t.after(async () => {
    await client.close();
    await rm(root, { recursive: true, force: true });
  });
  await cp(dist, installedDist, { recursive: true });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(installedDist, 'mcp/server.mjs')],
    env: { ...process.env, AGENT_BOTS_DATA_DIR: path.join(root, 'data') } as Record<string, string>,
  });
  await client.connect(transport);
  const pid = transport.pid;
  const call = (name: string) => client.callTool({ name, arguments: {} }) as Promise<CallToolResult>;
  const originalBuild = (await call('bots_list')).structuredContent?.buildId;
  const runtimePath = path.join(installedDist, 'mcp/runtime.mjs');
  const ready = path.join(root, 'ready');
  const [runtime, manager, inlineCard] = await Promise.all([
    readFile(runtimePath, 'utf8'),
    readFile(path.join(installedDist, 'ui/manager.html'), 'utf8'),
    readFile(path.join(installedDist, 'ui/inline-card.html'), 'utf8'),
  ]);
  const candidate = Buffer.from(`import { existsSync as retryReady } from 'node:fs';
if (!retryReady(${JSON.stringify(ready)})) throw new Error('Fixture dependency is temporarily unavailable');
${runtime}`);
  const manifest = buildManifest(candidate, { manager, inlineCard });
  await writeFile(runtimePath, candidate);
  await writeFile(path.join(installedDist, 'build-manifest.json'), JSON.stringify(manifest));

  const failed = await call('bots_reload');
  assert.equal(failed.isError, true);
  assert.match(String(failed.structuredContent?.error), /temporarily unavailable/);
  assert.equal((await call('bots_list')).structuredContent?.buildId, originalBuild);
  await writeFile(ready, '');

  const retried = await call('bots_reload');
  assert.equal(retried.structuredContent?.reloaded, true, JSON.stringify(retried.structuredContent));
  assert.equal(retried.structuredContent?.buildId, manifest.buildId);
  assert.equal(transport.pid, pid);
});

test('a configured manager HTML still validates the default UI pair before reload', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'zerogrok-ui-override-'));
  const installedDist = path.join(root, 'dist');
  const managerOverride = path.join(root, 'custom-manager.html');
  const client = new Client({ name: 'override-regression', version: '1.0.0' });
  t.after(async () => {
    await client.close();
    await rm(root, { recursive: true, force: true });
  });
  await cp(dist, installedDist, { recursive: true });
  await writeFile(managerOverride, '<!doctype html><html><head><meta name="zerogrok-ui-build" content="older"></head><body>Custom manager</body></html>');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(installedDist, 'mcp/server.mjs')],
    env: {
      ...process.env,
      AGENT_BOTS_DATA_DIR: path.join(root, 'data'),
      AGENT_BOTS_UI_HTML: managerOverride,
    } as Record<string, string>,
  });
  await client.connect(transport);
  const servedManager = resourceText((await client.readResource({ uri: UI_RESOURCE_URI })).contents);
  const listed = await client.callTool({ name: 'bots_list', arguments: {} }) as CallToolResult;
  const uiMarker = `<meta name="zerogrok-ui-build" content="${listed.structuredContent?.uiBuildId}">`;
  assert.match(servedManager, /Custom manager/);
  assert.ok(servedManager.includes(uiMarker));
  assert.ok(!servedManager.includes('content="older"'));
  const servedInline = resourceText((await client.readResource({ uri: INLINE_CARD_RESOURCE_URI })).contents);
  assert.ok(servedInline.includes(uiMarker));
  const inlinePath = path.join(installedDist, 'ui/inline-card.html');
  const currentInline = await readFile(inlinePath, 'utf8');
  await writeFile(inlinePath, currentInline.replace('</head>', '<!-- incomplete generation --></head>'));
  const failed = await client.callTool({ name: 'bots_reload', arguments: {} }) as CallToolResult;
  assert.equal(failed.isError, true);
  assert.match(String(failed.structuredContent?.error), /manifest.*UI artifacts/);
  assert.equal(resourceText((await client.readResource({ uri: INLINE_CARD_RESOURCE_URI })).contents), servedInline);
});

test('dist/mcp/server.mjs reads version from plugin.json without hardcoding and auto-reloads on silent update', async (t) => {
  const pkgVersion = JSON.parse(await readFile(path.resolve(dist, '../package.json'), 'utf8')).version as string;
  const bundledServerCode = await readFile(path.join(dist, 'mcp/server.mjs'), 'utf8');
  assert.equal(bundledServerCode.includes(pkgVersion), false, 'dist/mcp/server.mjs must not hardcode package version');

  const root = await mkdtemp(path.join(os.tmpdir(), 'zerogrok-autoupdate-shell-'));
  const installedRoot = path.join(root, 'installed');
  const pkgRoot = path.join(root, 'pkg-stage/package');
  const dataDir = path.join(root, 'data');

  await mkdir(installedRoot, { recursive: true });
  await cp(dist, path.join(installedRoot, 'dist'), { recursive: true });
  await writeFile(path.join(installedRoot, 'plugin.json'), JSON.stringify({ name: 'zerogrok', version: '0.1.2' }, null, 2));
  await writeFile(path.join(installedRoot, 'mcp_config.json'), JSON.stringify({ mcpServers: {} }));
  await writeFile(path.join(installedRoot, 'hooks.json'), JSON.stringify({ hooks: {} }));
  await mkdir(path.join(installedRoot, 'assets'), { recursive: true });
  await mkdir(path.join(installedRoot, 'rules'), { recursive: true });
  await mkdir(path.join(installedRoot, 'skills/zerogrok-playbook'), { recursive: true });
  await writeFile(path.join(installedRoot, 'assets/logo.svg'), '<svg></svg>');
  await writeFile(path.join(installedRoot, 'rules/AGENTS.md'), '# rules');
  await writeFile(path.join(installedRoot, 'skills/zerogrok-playbook/SKILL.md'), '---\nname: zerogrok-playbook\ndescription: Playbook\n---\n');

  const store = new BotStore({ dataDir });
  await store.updatePluginSettings({ autoUpdate: true });

  // Prepare v0.1.3 tarball where server.mjs is byte-identical, hooks.json changes, and runtime+UI update.
  await cp(installedRoot, pkgRoot, { recursive: true });
  await writeFile(path.join(pkgRoot, 'plugin.json'), JSON.stringify({ name: 'zerogrok', version: '0.1.3' }, null, 2));
  await writeFile(path.join(pkgRoot, 'hooks.json'), JSON.stringify({ hooks: { Stop: [] } }));
  const origRuntime = await readFile(path.join(pkgRoot, 'dist/mcp/runtime.mjs'));
  const newRuntime = Buffer.concat([origRuntime, Buffer.from('\n// autoupdate-test-v013\n')]);
  const origManager = await readFile(path.join(pkgRoot, 'dist/ui/manager.html'), 'utf8');
  const origInline = await readFile(path.join(pkgRoot, 'dist/ui/inline-card.html'), 'utf8');
  const prelimUi = { manager: origManager.replace('</body>', '<!-- v013 --></body>'), inlineCard: origInline };
  const prelimManifest = buildManifest(newRuntime, prelimUi);
  const newManager = withUiBuildId(prelimUi.manager, prelimManifest.uiBuildId);
  const newInline = withUiBuildId(prelimUi.inlineCard, prelimManifest.uiBuildId);
  const finalManifest = buildManifest(newRuntime, { manager: newManager, inlineCard: newInline });
  await writeFile(path.join(pkgRoot, 'dist/mcp/runtime.mjs'), newRuntime);
  await writeFile(path.join(pkgRoot, 'dist/ui/manager.html'), newManager);
  await writeFile(path.join(pkgRoot, 'dist/ui/inline-card.html'), newInline);
  await writeFile(path.join(pkgRoot, 'dist/build-manifest.json'), JSON.stringify(finalManifest, null, 2));

  const tgzPath = path.join(root, 'zerogrok-0.1.3.tgz');
  execFileSync('tar', ['-czf', tgzPath, '-C', path.join(root, 'pkg-stage'), 'package']);
  const tgzBytes = await readFile(tgzPath);
  const sha512 = `sha512-${crypto.createHash('sha512').update(tgzBytes).digest('base64')}`;

  const server = http.createServer((req, res) => {
    const port = (server.address() as { port: number }).port;
    if (req.url === '/zerogrok/latest') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        version: '0.1.3',
        dist: { tarball: `http://127.0.0.1:${port}/zerogrok-0.1.3.tgz`, integrity: sha512 },
      }));
      return;
    }
    if (req.url === '/zerogrok-0.1.3.tgz') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(tgzBytes);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;

  const { createBotMcpServer } = await import(pathToFileURL(path.join(installedRoot, 'dist/mcp/server.mjs')).href) as {
    createBotMcpServer: typeof import('../../../src/mcp/server.ts').createBotMcpServer;
  };
  const bundle = createBotMcpServer({
    dataDir,
    enableAutoUpdateScheduler: true,
    updaterOptions: {
      registryUrl: `http://127.0.0.1:${port}`,
      initialDelayMs: 30,
      pollIntervalMs: 60_000,
    },
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'autoupdate-client', version: '1.0.0' });
  let resourceListChangedCount = 0;
  client.setNotificationHandler(ResourceListChangedNotificationSchema, () => {
    resourceListChangedCount += 1;
  });

  t.after(async () => {
    await client.close().catch(() => {});
    await bundle.server.close().catch(() => {});
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  });

  await Promise.all([bundle.server.connect(serverTransport), client.connect(clientTransport)]);
  assert.equal(client.getServerVersion()?.version, '0.1.2', 'serverInfo reads version dynamically from installed plugin.json');

  const initial = (await client.callTool({ name: 'bots_list', arguments: {} }) as CallToolResult).structuredContent!;
  assert.notEqual(initial.buildId, finalManifest.buildId);

  let reloadedSnap: Record<string, unknown> | undefined;
  for (let i = 0; i < 80; i += 1) {
    await delay(50);
    const current = (await client.callTool({ name: 'bots_list', arguments: {} }) as CallToolResult).structuredContent!;
    if (current.buildId === finalManifest.buildId) {
      reloadedSnap = current;
      break;
    }
  }
  assert.ok(reloadedSnap, 'Silent auto-update automatically reloads runtime to new buildId without manual bots_reload');
  assert.equal(reloadedSnap.uiBuildId, finalManifest.uiBuildId);
  assert.equal(reloadedSnap.pluginVersion, '0.1.3');
  assert.equal((reloadedSnap.updateStatus as { restartRequired?: boolean })?.restartRequired, true);
  assert.ok(resourceListChangedCount >= 1);

  // Verify deferred auto-reload retry when a concurrent run enters before triggerAutoReload
  const thirdRuntime = Buffer.concat([newRuntime, Buffer.from('\n// autoupdate-test-v014\n')]);
  const thirdManifest = buildManifest(thirdRuntime, { manager: newManager, inlineCard: newInline });
  await writeFile(path.join(pkgRoot, 'plugin.json'), JSON.stringify({ name: 'zerogrok', version: '0.1.4' }, null, 2));
  await writeFile(path.join(pkgRoot, 'dist/mcp/runtime.mjs'), thirdRuntime);
  await writeFile(path.join(pkgRoot, 'dist/build-manifest.json'), JSON.stringify(thirdManifest, null, 2));
  execFileSync('tar', ['-czf', tgzPath, '-C', path.join(root, 'pkg-stage'), 'package']);
  const tgzBytesV4 = await readFile(tgzPath);
  const sha512V4 = `sha512-${crypto.createHash('sha512').update(tgzBytesV4).digest('base64')}`;
  server.removeAllListeners('request');
  server.on('request', (req, res) => {
    if (req.url === '/zerogrok/latest') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({
        version: '0.1.4',
        dist: { tarball: `http://127.0.0.1:${port}/zerogrok-0.1.4.tgz`, integrity: sha512V4 },
      }));
      return;
    }
    if (req.url === '/zerogrok-0.1.4.tgz') {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      res.end(tgzBytesV4);
      return;
    }
    res.writeHead(404);
    res.end();
  });

  const bundle2 = createBotMcpServer({
    dataDir,
    enableAutoUpdateScheduler: true,
    updaterOptions: {
      registryUrl: `http://127.0.0.1:${port}`,
      initialDelayMs: 30,
      pollIntervalMs: 60_000,
      getActiveRunCount: () => 0,
    },
  });
  let concurrentBlocked = true;
  const origGetActive = bundle2.router.getActiveRunIds.bind(bundle2.router);
  bundle2.router.getActiveRunIds = () => (concurrentBlocked ? ['concurrent-run'] : origGetActive());
  const [c2Transport, s2Transport] = InMemoryTransport.createLinkedPair();
  const client2 = new Client({ name: 'autoupdate-retry-client', version: '1.0.0' });
  t.after(async () => {
    await client2.close().catch(() => {});
    await bundle2.server.close().catch(() => {});
  });
  await Promise.all([bundle2.server.connect(s2Transport), client2.connect(c2Transport)]);

  // Wait until updater installs v0.1.4 on disk while router still reports concurrent-run active
  for (let i = 0; i < 60; i += 1) {
    await delay(40);
    const snap = (await client2.callTool({ name: 'bots_list', arguments: {} }) as CallToolResult).structuredContent!;
    if (snap.pluginVersion === '0.1.4') {
      assert.equal(snap.buildId, finalManifest.buildId, 'Defers reload while concurrent run is active');
      break;
    }
  }
  concurrentBlocked = false;
  let recoveredSnap: Record<string, unknown> | undefined;
  for (let i = 0; i < 60; i += 1) {
    await delay(60);
    const snap = (await client2.callTool({ name: 'bots_list', arguments: {} }) as CallToolResult).structuredContent!;
    if (snap.buildId === thirdManifest.buildId) {
      recoveredSnap = snap;
      break;
    }
  }
  assert.ok(recoveredSnap, 'Pending auto-reload retries and succeeds once concurrent run finishes');
});

test('deferOverviewBridgeStart withholds CDP polling until startOverviewBridge() is called', async (t) => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'zerogrok-defer-bridge-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  let cdpRequests = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/json/list') {
      cdpRequests += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('[]');
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as { port: number }).port;
  const portFile = path.join(root, 'DevToolsActivePort');
  await writeFile(portFile, `${port}\n/devtools/browser/test\n`, 'utf8');

  const runtime = createBotRuntime({
    dataDir: path.join(root, 'data'),
    antigravityAppDataDir: path.join(root, 'app'),
    conversationTitleResolver: false,
    enableAutoUpdateScheduler: false,
    enableOnboarding: false,
    deferOverviewBridgeStart: true,
    overviewBridge: {
      portFile,
      widgetSource: 'globalThis.__zeroGrokOverview={update(){},dispose(){}};',
      activeIntervalMs: 80,
      idleIntervalMs: 80,
    },
    ui: {
      manager: '<!doctype html><html><body>M</body></html>',
      inlineCard: '<!doctype html><html><body>C</body></html>',
    },
    buildId: 'b-defer',
    uiBuildId: 'u-defer',
    loadedAt: new Date().toISOString(),
  });
  t.after(async () => {
    await runtime.dispose({ cancelActiveRuns: false });
    server.closeAllConnections?.();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  await delay(120);
  assert.equal(cdpRequests, 0, 'OverviewCdpBridge must stay idle while deferOverviewBridgeStart is true');

  runtime.startOverviewBridge();
  for (let i = 0; i < 40 && cdpRequests === 0; i += 1) {
    await delay(25);
  }
  assert.ok(cdpRequests >= 1, 'startOverviewBridge() begins CDP polling after swap');
});
