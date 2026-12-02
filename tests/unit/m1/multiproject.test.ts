import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { AdapterRegistry } from '../../../src/adapters/index.ts';
import { createBotMcpServer } from '../../../src/mcp/server.ts';
import { resolveProjectPath } from '../../../src/shared/project-path.ts';
import { ALL_PROJECTS, UNATTRIBUTED_PROJECT, projectLabels, type RunProjectSummary } from '../../../src/shared/run-projects.ts';
import type { BotRunRecord } from '../../../src/shared/types.ts';
import { BotStore } from '../../../src/store/bot-store.ts';

function run(runId: string, patch: Partial<BotRunRecord> = {}): BotRunRecord {
  return {
    runId, botId: 'shared', botName: '共享 Bot', agent: 'pi', permissionMode: 'agent', cwd: '/workspace/web',
    commandPreview: 'pi', output: '', task: '', startedAt: '2026-11-29T02:00:00Z',
    status: 'completed', exitCode: 0, ...patch,
  };
}

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(tmpdir(), 'zerogrok-multiproject-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('resolves symlinked Git subdirectories and worktrees and creates minimal distinct labels', async (t) => {
  const dir = await fixture(t);
  const a = path.join(dir, 'a/web');
  const b = path.join(dir, 'b/web');
  await mkdir(path.join(a, '.git'), { recursive: true });
  await mkdir(path.join(a, 'src'), { recursive: true });
  await mkdir(path.join(b, 'src'), { recursive: true });
  await writeFile(path.join(b, '.git'), 'gitdir: /some/worktree');
  await symlink(path.join(a, 'src'), path.join(dir, 'alias'));
  assert.equal(resolveProjectPath(path.join(dir, 'alias')), await realpath(a));
  assert.equal(resolveProjectPath(path.join(b, 'src')), await realpath(b));
  const labels = projectLabels(['/here/a/web', '/b/web', '/there/a/web', '/x/api', '/web']);
  assert.deepEqual([...labels.values()], ['here/a/web', 'b/web', 'there/a/web', 'api', '/web']);
});

test('dispatches roots and peers with root attribution while preserving execution cwd', async (t) => {
  const dir = await fixture(t);
  const a = path.join(dir, 'web');
  const b = path.join(dir, 'other');
  await mkdir(path.join(a, 'src'), { recursive: true });
  await mkdir(path.join(a, '.git'));
  await mkdir(b);
  const store = new BotStore({ dataDir: path.join(dir, 'data') });
  const registry = new AdapterRegistry();
  registry.register({
    agent: 'pi', async checkHealth() { throw new Error('unused'); },
    buildInvocation(_bot, req) { return { cmd: 'pi', args: [], cwd: req.cwd, enforcementNote: 'test' }; },
    async execute() {
      return { exitCode: 0, output: 'ok', stderr: '', status: 'completed', commandPreview: 'pi', enforcementNote: 'test' };
    },
  });
  const { router } = createBotMcpServer({ store, registry });
  t.after(() => router.shutdown());
  for (const id of ['root', 'child']) {
    await store.createBot({ id, name: id, agent: 'pi', permissionMode: 'agent', routingPrompt: 'test' });
  }
  const explicit = await router.dispatchBot({ botId: 'root', cwd: path.join(a, 'src'), task: 'root' });
  const implicit = await router.dispatchBot({ botId: 'root', task: 'implicit' });
  for (const [parent, projectId] of [[explicit, await realpath(a)], [implicit, undefined]] as const) {
    const child = await router.dispatchBot({
      botId: 'child', task: 'child', cwd: b, parentRunId: parent.result.runId,
      rootRunId: parent.result.runId, callerBotId: 'root', callDepth: 1,
    });
    const storedRoot = await store.getRun(parent.result.runId);
    const storedChild = await store.getRun(child.result.runId);
    assert.equal(storedRoot?.projectId, projectId);
    assert.equal(storedChild?.projectId, projectId);
    assert.equal(storedChild?.cwd, b);
    assert.equal(storedChild?.projectUnattributed, projectId ? undefined : true);
  }
});

test('keeps every active node past 200 and returns complete rootRunId even with limit 1', async (t) => {
  const dir = await fixture(t);
  const store = new BotStore({ dataDir: dir, maxRuns: 200 });
  const activeNodes = Array.from({ length: 202 }, (_, index) => run(`peer-${index}`, {
    rootRunId: 'active', parentRunId: 'active', cwd: '/other',
  }));
  await writeFile(path.join(dir, 'runs.json'), JSON.stringify({ runs: [
    ...activeNodes,
    run('old-leaf', { parentRunId: 'old', rootRunId: 'old' }), run('old'),
    run('active', { cwd: '/workspace/web', status: 'running', startedAt: new Date().toISOString(), pid: process.pid }),
    run('unassigned', { cwd: '', projectUnattributed: true }),
  ] }));
  await store.appendRun(run('new', { projectId: '/latest', cwd: '/latest', status: 'running', pid: process.pid }));
  const remaining = await store.listRuns();
  assert.equal(remaining.length, 204);
  assert.ok(!remaining.some((node) => node.runId === 'old' || node.runId === 'old-leaf'));
  assert.ok(!remaining.some((node) => node.runId === 'unassigned'));
  assert.equal(remaining.filter((node) => node.rootRunId === 'active').length, 202);

  const { server } = createBotMcpServer({ store });
  const client = new Client({ name: 'multiproject-verifier', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });
  for (const name of ['bots_run_history', 'get_bot_runs']) {
    const complete = await client.callTool({ name, arguments: { projectId: '/workspace/web', rootRunId: 'active', limit: 1 } });
    const response = complete.structuredContent as { runs: BotRunRecord[]; projects: RunProjectSummary[] };
    assert.equal(response.runs.length, 203);
    assert.ok(response.runs.every((node) => node.projectId === '/workspace/web'));
    assert.equal(response.projects.find((project) => project.projectId === '/latest')?.runningCount, 1);
    assert.equal(response.projects.find((project) => project.projectId === '/workspace/web')?.activeTreeCount, 1);
    const other = await client.callTool({ name, arguments: { projectId: '/latest', rootRunId: 'active' } });
    assert.deepEqual((other.structuredContent as { runs: BotRunRecord[] }).runs, []);
  }
  await store.appendRun(run('no-project', { cwd: '/implicit', projectUnattributed: true, status: 'running', pid: process.pid }));
  const unattributed = await client.callTool({
    name: 'bots_run_history', arguments: { projectId: UNATTRIBUTED_PROJECT, limit: 50 },
  });
  assert.deepEqual(((unattributed.structuredContent as { runs: BotRunRecord[] }).runs).map((node) => node.runId), ['no-project']);
  const overview = await client.callTool({ name: 'bots_run_history', arguments: { projectId: ALL_PROJECTS } });
  assert.equal(((overview.structuredContent as { projects: RunProjectSummary[] }).projects).length, 3);
});

test('serializes takeover of a dead lock holder and preserves terminal state when a stale observer writes', async (t) => {
  const dir = await fixture(t);
  const lock = path.join(dir, '.store.lock');
  const holder = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)']);
  const exited = once(holder, 'exit');
  t.after(() => holder.kill());
  const owner = { pid: holder.pid!, token: 'original', createdAt: Date.now() - 30_000 };
  await writeFile(lock, JSON.stringify(owner));
  const stores = Array.from({ length: 12 }, () => new BotStore({ dataDir: dir }));
  let settled = false;
  const writes = Promise.all(stores.map((store, index) => store.appendRun(run(`run-${index}`))))
    .finally(() => { settled = true; });
  await delay(100);
  assert.equal(settled, false);
  assert.deepEqual(JSON.parse(await readFile(lock, 'utf8')), owner);

  holder.kill();
  await exited;
  await writes;
  assert.equal((await stores[0].listRuns()).length, stores.length);
  await assert.rejects(readFile(lock), { code: 'ENOENT' });

  const store = stores[0];
  const stale = await store.appendRun(run('racing', { status: 'running', exitCode: null, pid: owner.pid }));
  const saved = await store.updateRun(stale.runId, { status: 'cancelled', error: 'User requested cancel', finishedAt: 'end' });
  assert.equal((await stores[1].updateRun(stale.runId, { status: 'running' }))?.status, 'cancelled');
  const { router } = createBotMcpServer({ store: stores[1] });
  assert.deepEqual(await router.enrichRun(stale), saved);
  assert.deepEqual(await store.getRun(stale.runId), saved);
});

test('preserves an ownerless legacy lock and identifies it on timeout', async (t) => {
  const dir = await fixture(t);
  const lock = path.join(dir, '.store.lock');
  await writeFile(lock, '');
  const now = Date.now();
  let ticks = 0;
  t.mock.method(Date, 'now', () => now + 16_000 * ticks++);
  const store = new BotStore({ dataDir: dir });
  await assert.rejects(store.appendRun(run('new')), /legacy or unreadable lock; owner cannot be verified/);
  assert.equal(await readFile(lock, 'utf8'), '');
  assert.deepEqual(await store.listRuns(), []);
});

test('reads an exact project tree while unrelated stale telemetry cannot get the write lock', async (t) => {
  const dir = await fixture(t);
  const store = new BotStore({ dataDir: dir });
  const child = spawn(process.execPath, ['-e', '']);
  const pid = child.pid!;
  await once(child, 'exit');
  await store.appendRun(run('a', { projectId: '/project-a', output: 'finished A' }));
  await store.appendRun(run('b', { projectId: '/project-b', status: 'running', exitCode: null, pid }));
  const lock = path.join(dir, '.store.lock');
  await writeFile(lock, JSON.stringify({ pid: process.pid, token: 'busy', createdAt: Date.now() }));
  t.after(() => unlink(lock).catch(() => {}));

  const { server } = createBotMcpServer({ store });
  const client = new Client({ name: 'isolated-scope-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const exact = await client.callTool({ name: 'get_bot_runs', arguments: { runId: 'a' } }, undefined, { timeout: 1_000 });
    const tree = await client.callTool({
      name: 'bots_run_history', arguments: { projectId: '/project-a', rootRunId: 'a' },
    }, undefined, { timeout: 1_000 });
    assert.deepEqual(exact.structuredContent, tree.structuredContent);
    const payload = tree.structuredContent as { runs: BotRunRecord[]; projects: RunProjectSummary[] };
    assert.equal(payload.runs[0].runId, 'a');
    assert.equal(payload.projects.find((project) => project.projectId === '/project-b')?.abnormalCount, 1);
    assert.equal((await store.getRun('b'))?.status, 'running');
  } finally {
    await unlink(lock);
    await client.close();
    await server.close();
  }
});

test('persists conversationId across dispatch/peer/events and groups multi-root trees while preserving UUID rootRunId compatibility', async (t) => {
  const dir = await fixture(t);
  const projMain = path.join(dir, 'main');
  const projOther = path.join(dir, 'scratch');
  await mkdir(path.join(projMain, '.git'), { recursive: true });
  await mkdir(path.join(projOther, '.git'), { recursive: true });
  const realMain = await realpath(projMain);

  const store = new BotStore({ dataDir: path.join(dir, 'data') });
  const registry = new AdapterRegistry();
  registry.register({
    agent: 'pi',
    async checkHealth() { throw new Error('unused'); },
    buildInvocation(_bot, req) { return { cmd: 'pi', args: [], cwd: req.cwd, enforcementNote: 'test' }; },
    async execute() {
      return { exitCode: 0, output: 'done', stderr: '', status: 'completed', commandPreview: 'pi', enforcementNote: 'test' };
    },
  });

  const { server, router } = createBotMcpServer({ store, registry, conversationIndex: false });
  t.after(() => router.shutdown());
  for (const id of ['lead', 'peer']) {
    await store.createBot({ id, name: id, agent: 'pi', permissionMode: 'agent', routingPrompt: 'test' });
  }

  const client = new Client({ name: 'conv-group-verifier', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });

  const convId = 'conv-shared-42';
  const d1 = await client.callTool({
    name: 'dispatch_bot',
    arguments: { botId: 'lead', cwd: projMain, task: 'first', conversationId: convId },
  });
  const r1Id = (d1.structuredContent as { runId: string }).runId;
  const child1 = await router.dispatchBot({
    botId: 'peer',
    task: 'child-1',
    cwd: projMain,
    parentRunId: r1Id,
    rootRunId: r1Id,
    callerBotId: 'lead',
    callDepth: 1,
  });
  assert.equal((await store.getRun(child1.result.runId))?.conversationId, convId);

  const d2 = await client.callTool({
    name: 'dispatch_bot',
    arguments: { botId: 'peer', cwd: projOther, task: 'second', conversationId: convId },
  });
  const r2Id = (d2.structuredContent as { runId: string }).runId;

  const history = await client.callTool({ name: 'bots_run_history', arguments: { projectId: ALL_PROJECTS } });
  const hPayload = history.structuredContent as {
    trees: Array<{ rootRunId: string; conversationId?: string; nodeCount: number; projectId: string; rootRunIds?: string[] }>;
  };
  assert.equal(hPayload.trees.length, 1);
  assert.equal(hPayload.trees[0].rootRunId, 'conv:conv-shared-42');
  assert.equal(hPayload.trees[0].conversationId, convId);
  assert.equal(hPayload.trees[0].projectId, realMain, 'Main project gets majority of nodes');
  assert.equal(hPayload.trees[0].nodeCount, 3);
  assert.deepEqual(hPayload.trees[0].rootRunIds, [r1Id, r2Id]);

  const convRuns = await client.callTool({
    name: 'bots_run_history',
    arguments: { projectId: realMain, rootRunId: 'conv:conv-shared-42' },
  });
  assert.equal((convRuns.structuredContent as { runs: BotRunRecord[] }).runs.length, 3);

  const uuidOnly = await client.callTool({
    name: 'get_bot_runs',
    arguments: { rootRunId: r1Id },
  });
  assert.equal((uuidOnly.structuredContent as { runs: BotRunRecord[] }).runs.length, 2, 'UUID rootRunId keeps exact physical subtree');

  const convEvents = await client.callTool({
    name: 'bots_run_events',
    arguments: { projectId: realMain, rootRunId: 'conv:conv-shared-42' },
  });
  const evPayload = convEvents.structuredContent as { rootRunId: string; streams: Array<{ runId: string }> };
  assert.equal(evPayload.rootRunId, 'conv:conv-shared-42');
  assert.equal(evPayload.streams.length, 3);

  // retryRun recovers conversationId from ConversationRunIndex for legacy runs without persisted conversationId
  const legacyId = '12345678-1234-4123-8123-000000000001';
  const legacyRun = run(legacyId, { cwd: projMain, projectId: realMain, task: 'retry me' });
  await store.appendRun(legacyRun);
  const appDataDir = path.join(dir, 'app-data');
  await mkdir(path.join(appDataDir, 'brain', 'conv-legacy-hist', '.system_generated', 'logs'), { recursive: true });
  await writeFile(
    path.join(appDataDir, 'brain', 'conv-legacy-hist', '.system_generated', 'logs', 'transcript.jsonl'),
    [
      JSON.stringify({ tool_calls: [{ name: 'dispatch_bot', args: { botId: 'lead', cwd: projMain, task: 'retry me' } }] }),
      JSON.stringify({ content: JSON.stringify({ runId: legacyId, botId: 'shared', agent: 'pi', permissionMode: 'agent', executedBy: 'external_cli' }) }),
    ].join('\n'),
  );
  const { server: idxServer, router: idxRouter } = createBotMcpServer({ store, registry, antigravityAppDataDir: appDataDir });
  t.after(async () => {
    await idxRouter.shutdownAsync();
    await idxServer.close();
  });
  const retried = await idxRouter.retryRun({ runId: legacyId, botIdOverride: 'lead', waitMs: 2_000 });
  assert.equal((await store.getRun(retried.result.runId))?.conversationId, 'conv-legacy-hist');
});

test('bots_run_history resolves cross-project hostConversation and supports zero-disk afterHostConversationSeq wait', async (t) => {
  const dir = await fixture(t);
  const store = new BotStore({ dataDir: dir });
  const projA = '/workspace/proj-a';
  const projB = '/workspace/proj-b';
  await store.appendRun(run('run-a', { projectId: projA, cwd: projA, conversationId: 'conv-a', startedAt: '2026-12-02T10:00:00.000Z' }));
  await store.appendRun(run('run-b', { projectId: projB, cwd: projB, conversationId: 'conv-b', startedAt: '2026-12-02T10:01:00.000Z' }));

  let snapshot: { conversationId: string; seq: number; updatedAtMs: number } = {
    conversationId: 'conv-b',
    seq: 1,
    updatedAtMs: Date.now(),
  };
  const watchers: Array<(snap: typeof snapshot) => void> = [];

  const { server } = createBotMcpServer({
    store,
    getHostConversation: () => snapshot,
    waitForHostConversationChange: (afterSeq) => {
      if (snapshot.seq > afterSeq) return Promise.resolve(snapshot);
      return new Promise((resolve) => {
        watchers.push(resolve);
      });
    },
  });
  const client = new Client({ name: 'host-conv-verifier', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });

  // 1. Even when querying projectId=projA, hostConversation resolves cross-project conv-b -> projB
  const history = await client.callTool({
    name: 'bots_run_history',
    arguments: { projectId: projA, limit: 1 },
  });
  const hRes = history.structuredContent as {
    hostConversation?: { conversationId: string; seq: number; projectId?: string; rootRunId?: string; hasRuns: boolean };
  };
  assert.deepEqual(hRes.hostConversation, {
    conversationId: 'conv-b',
    seq: 1,
    projectId: projB,
    rootRunId: 'conv:conv-b',
    hasRuns: true,
  });

  // 2. get_bot_runs remains clean without hostConversation field
  const modelRes = await client.callTool({
    name: 'get_bot_runs',
    arguments: { projectId: projA, limit: 1 },
  });
  assert.equal((modelRes.structuredContent as Record<string, unknown>).hostConversation, undefined);

  // 3. afterHostConversationSeq waits in memory and returns immediately when conversation changes
  const watchPromise = client.callTool({
    name: 'bots_run_history',
    arguments: { afterHostConversationSeq: 1, waitMs: 5_000 },
  });
  await delay(20);
  snapshot = { conversationId: 'conv-none', seq: 2, updatedAtMs: Date.now() };
  watchers.splice(0).forEach((fn) => fn(snapshot));
  const watchRes = (await watchPromise).structuredContent as {
    runs: unknown[];
    changed: boolean;
    hostConversation?: { conversationId: string; seq: number; hasRuns: boolean };
  };
  assert.equal(watchRes.changed, true);
  assert.deepEqual(watchRes.runs, []);
  assert.equal(watchRes.hostConversation?.conversationId, 'conv-none');
  assert.equal(watchRes.hostConversation?.seq, 2);

  // 4. Unmatched conversation returns hasRuns: false
  const emptyRes = (await client.callTool({
    name: 'bots_run_history',
    arguments: { projectId: projA, limit: 1 },
  })).structuredContent as { hostConversation?: { conversationId: string; seq: number; hasRuns: boolean } };
  assert.deepEqual(emptyRes.hostConversation, {
    conversationId: 'conv-none',
    seq: 2,
    hasRuns: false,
  });
});
