import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { AdapterRegistry } from '../../../src/adapters/index.ts';
import { codexAdapter } from '../../../src/adapters/codex.ts';
import type { AdapterMcpBridgeSpec, AgentAdapter } from '../../../src/adapters/interface.ts';
import { piAdapter } from '../../../src/adapters/pi.ts';
import { BotRouter, summarizeStreamEvent } from '../../../src/mcp/router.ts';
import { createBotMcpServer } from '../../../src/mcp/server.ts';
import type { BotRunRecord } from '../../../src/shared/types.ts';
import { BotStore, MAX_CONCURRENT_RUNS_PER_BOT } from '../../../src/store/bot-store.ts';

const exec = promisify(execFile);
const success = { status: 'completed', output: 'ok', stderr: '', exitCode: 0, commandPreview: '', enforcementNote: '' } as const;

async function fixture(t: TestContext) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zerogrok-admission-'));
  const store = new BotStore({ dataDir: dir });
  const cleanups: Array<() => unknown> = [];
  t.after(async () => {
    try {
      for (const cleanup of cleanups.reverse()) await cleanup();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  return { dir, store, cleanup: (fn: () => unknown) => cleanups.push(fn) };
}

function register(registry: AdapterRegistry, agent: AgentAdapter['agent'], execute: AgentAdapter['execute']) {
  registry.register({
    agent, mcpBridgeModes: ['full', 'plan'],
    async checkHealth() { throw new Error('health not used'); },
    buildInvocation(_bot, req) { return { cmd: agent, args: [], cwd: req.cwd, enforcementNote: 'test' }; },
    execute,
  });
}

async function peerClient(spec: Pick<AdapterMcpBridgeSpec, 'url' | 'token'>) {
  const client = new Client({ name: 'admission-test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(spec.url), {
    requestInit: { headers: { Authorization: `Bearer ${spec.token}` } },
  }));
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>): Promise<CallToolResult> {
  return await client.callTool({ name, arguments: args }) as CallToolResult;
}

test('atomic BotStore quotas across independent Node processes, no waiting for occupied runs', { timeout: 8000 }, async (t) => {
  const { dir, store } = await fixture(t);
  const storeUrl = new URL('../../../src/store/bot-store.ts', import.meta.url).href;
  const attempt = async (agent: string, id: number, limits = ['10', '6'], mode = 'plan') => {
    const script = `
      import { BotStore } from ${JSON.stringify(storeUrl)};
      const [dataDir, agent, runId, permissionMode] = process.argv.slice(1);
      const store = new BotStore({ dataDir });
      const startedAt = new Date().toISOString();
      try {
        await store.appendRun({ runId, agent, status: 'running', pid: process.ppid, ownerPid: process.pid,
          botId: runId, botName: runId, cwd: dataDir, permissionMode, startedAt,
          exitCode: null, output: '', task: 'bounded write', commandPreview: '' });
        console.log(JSON.stringify({ runId, accepted: true }));
      } catch (e) {
        console.log(JSON.stringify({ runId, code: e.code, error: e.message }));
      }`;
    const { stdout } = await exec(process.execPath, ['--input-type=module', '-e', script, dir, agent, `run-${id}`, mode], {
      timeout: 2500,
      env: { ...process.env, ZEROGROK_MAX_CONCURRENT_RUNS: limits[0], ZEROGROK_MAX_CONCURRENT_RUNS_PER_ENGINE: limits[1] },
    });
    return JSON.parse(stdout) as { runId: string; accepted?: boolean; code?: string; error?: string };
  };
  const sameEngine = await Promise.all(Array.from({ length: 8 }, (_, i) => attempt('codex', i, ['invalid', '0'])));
  const codexRuns = sameEngine.filter((result) => result.accepted);
  assert.equal(codexRuns.length, 6);
  for (const busy of sameEngine.filter((result) => !result.accepted)) {
    assert.equal(busy.code, 'busy');
    assert.match(busy.error ?? '', /engine_limit.*codex.*6/i);
    for (const { runId } of codexRuns) assert.ok(busy.error?.includes(runId));
  }
  const otherEngine = await Promise.all(Array.from({ length: 5 }, (_, i) => attempt('pi', i + 8)));
  assert.equal(otherEngine.filter((result) => result.accepted).length, 4);
  const busy = otherEngine.find((result) => !result.accepted)!;
  assert.equal(busy.code, 'busy');
  assert.match(busy.error ?? '', /global_limit.*10/i);
  assert.equal((await store.listRuns()).length, 10);
  await store.updateRun(codexRuns[0].runId, { status: 'completed' });
  const override = await attempt('cursor', 20, ['9', '6']);
  assert.equal(override.code, 'busy');
  assert.match(override.error ?? '', /global_limit.*9/i);
  const writers = await Promise.all([
    attempt('cursor', 21, ['10', '6'], 'agent'), attempt('opencode', 22, ['10', '6'], 'full'),
  ]);
  assert.equal(writers.filter((result) => result.accepted).length, 1);
  assert.match(writers.find((result) => !result.accepted)?.error ?? '', /cwd_write_conflict/);
});

test('realpath cwd lock, read/write parallelism, and dead adapters do not occupy either limit', { timeout: 8000 }, async (t) => {
  const { dir, store, cleanup } = await fixture(t);
  const cwd = path.join(dir, 'project');
  const alias = path.join(dir, 'alias');
  const other = path.join(dir, 'other');
  await Promise.all([mkdir(cwd), mkdir(other)]);
  await symlink(cwd, alias);
  const { stdout } = await exec(process.execPath, ['-e', 'console.log(process.pid)']);
  const deadPid = Number(stdout.trim());
  assert.throws(() => process.kill(deadPid, 0), { code: 'ESRCH' });
  const startedAt = new Date().toISOString();
  const stale = (runId: string, ownerPid: number): BotRunRecord => ({
    runId, agent: 'codex', status: 'running', pid: deadPid, ownerPid, botId: runId, botName: runId,
    cwd, permissionMode: 'full', startedAt, exitCode: null, task: '', output: '', commandPreview: '',
  });
  await writeFile(path.join(dir, 'runs.json'), JSON.stringify({ version: 1, runs: [
    ...Array.from({ length: 6 }, (_, i) => stale(`dead-${i}`, deadPid)),
    stale('owner-saving-terminal', process.pid),
  ] }));

  const registry = new AdapterRegistry();
  const release = Promise.withResolvers<void>();
  let executions = 0;
  register(registry, 'codex', async () => { executions += 1; await release.promise; return success; });
  register(registry, 'pi', async () => { executions += 1; await release.promise; return success; });
  for (const [id, mode, agent] of [
    ['writer', 'agent', 'codex'], ['other-writer', 'full', 'codex'],
    ['reader', 'plan', 'codex'], ['chat', 'chat', 'pi'],
  ] as const) {
    await store.createBot({ id, name: id, permissionMode: mode, agent, routingPrompt: 'test' });
  }
  const { server, router } = createBotMcpServer({ store, registry });
  const client = new Client({ name: 'dispatch-test', version: '1' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  cleanup(async () => { release.resolve(); await router.cancelActiveRunsForReload(); await client.close(); });

  const dispatch = (botId: string, workingDir: string, tool = 'dispatch_bot') =>
    call(client, tool, { botId, cwd: workingDir, waitMs: 0, task: 'hold' });
  const writer = (await dispatch('writer', cwd)).structuredContent!;
  assert.equal(writer.status, 'running');
  for (const tool of ['dispatch_bot', 'bots_test_dispatch']) {
    const conflict = await dispatch('other-writer', alias + '/', tool);
    assert.equal(conflict.isError, true);
    assert.equal(conflict.structuredContent?.code, 'busy');
    assert.equal(conflict.structuredContent?.runId, undefined);
    const error = String(conflict.structuredContent?.error);
    assert.match(error, /cwd_write_conflict.*writer.*independent cwd/is);
    assert.ok(error.includes(String(writer.runId)));
  }
  const others = await Promise.all([dispatch('reader', alias), dispatch('chat', cwd), dispatch('other-writer', other)]);
  for (const res of others) assert.equal(res.structuredContent?.status, 'running');
  assert.equal(executions, 4, 'busy dispatch did not execute');
  const saved = await store.listRuns();
  assert.equal(saved.length, 11, 'busy dispatch did not create history');
  assert.equal(saved.filter((run) => run.status === 'failed' && run.runId.startsWith('dead-')).length, 6);
  assert.equal(saved.find((run) => run.runId === 'owner-saving-terminal')?.status, 'running');
  release.resolve();
  assert.equal((await router.waitForRun(String(writer.runId), 1500))?.status, 'completed');
  assert.equal((await dispatch('other-writer', alias)).structuredContent?.status, 'running', 'lock is reusable');
});

test('a live writer keeps its physical cwd lock after the requested symlink moves', { timeout: 8000 }, async (t) => {
  const { dir, store, cleanup } = await fixture(t);
  const cwd = path.join(dir, 'project');
  const other = path.join(dir, 'other');
  const alias = path.join(dir, 'alias');
  await Promise.all([mkdir(cwd), mkdir(other)]);
  await symlink(cwd, alias);
  const registry = new AdapterRegistry();
  const started = Promise.withResolvers<string>();
  let executions = 0;
  register(registry, 'codex', async (_bot, req, runner) => {
    executions += 1;
    await runner!({
      cmd: process.execPath,
      args: ['-e', 'console.log(process.cwd()); setInterval(() => {}, 1000)'],
      cwd: req.cwd,
      signal: req.signal,
      onStdout: (chunk) => started.resolve(chunk.trim()),
    });
    return success;
  });
  const router = new BotRouter({ store, registry });
  cleanup(() => router.cancelActiveRunsForReload());
  await store.createBot({ id: 'writer', name: 'writer', agent: 'codex', permissionMode: 'full', routingPrompt: 'test' });

  const { result: first } = await router.dispatchBot({ botId: 'writer', cwd: alias, task: 'hold', waitMs: 0 });
  assert.equal(first.status, 'running');
  assert.equal(await started.promise, await realpath(cwd));
  await unlink(alias);
  await symlink(other, alias);
  await assert.rejects(
    router.dispatchBot({ botId: 'writer', cwd, task: 'competing writer', waitMs: 0 }),
    { code: 'busy', message: /cwd_write_conflict/ },
  );
  assert.equal(executions, 1);
  assert.deepEqual((await store.listRuns()).map((run) => run.runId), [first.runId]);
});

test('spawn uses the admitted directory and refuses a replacement inode', { timeout: 8000 }, async (t) => {
  for (const replaceDirectory of [false, true]) {
    await t.test(replaceDirectory ? 'canonical directory replaced' : 'original symlink retargeted', async (st) => {
      const { dir, store, cleanup } = await fixture(st);
      const cwd = path.join(dir, 'project');
      const alias = path.join(dir, 'alias');
      await mkdir(cwd);
      await symlink(cwd, alias);
      const canonicalCwd = await realpath(cwd);
      const registry = new AdapterRegistry();
      let spawned = false;
      register(registry, 'codex', async (_bot, req, runner) => {
        // Force the change after appendRun but before handing a command to the runner.
        if (replaceDirectory) {
          await rename(cwd, path.join(dir, 'original'));
          await mkdir(cwd);
        } else {
          await unlink(alias);
          await symlink(dir, alias);
        }
        const result = await runner!({
          cmd: process.execPath, args: ['-p', 'process.cwd()'], cwd: req.cwd, signal: req.signal,
          onSpawn: () => { spawned = true; },
        });
        return { ...success, output: result.stdout.trim() };
      });
      const router = new BotRouter({ store, registry });
      cleanup(() => router.cancelActiveRunsForReload());
      await store.createBot({ id: 'writer', name: 'writer', agent: 'codex', permissionMode: 'full', routingPrompt: 'test' });
      const { result } = await router.dispatchBot({ botId: 'writer', cwd: alias, task: 'launch', waitMs: 2000 });
      assert.equal(spawned, !replaceDirectory);
      if (replaceDirectory) {
        assert.equal(result.status, 'failed');
        assert.match(result.error ?? '', /working directory .* changed/i);
      } else {
        assert.equal(result.status, 'completed');
        assert.equal(result.output, canonicalCwd);
      }
    });
  }
});

test('same engine parent and five peer_batch children start; competing peer calls hit bot_limit and engine_limit', { timeout: 8000 }, async (t) => {
  const { dir, store, cleanup } = await fixture(t);
  const registry = new AdapterRegistry();
  const bridge = Promise.withResolvers<AdapterMcpBridgeSpec>();
  const five = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const releaseParent = Promise.withResolvers<void>();
  let children = 0;
  register(registry, 'codex', async (_bot, req) => {
    if (req.task === 'parent') {
      bridge.resolve(req.mcpBridge!);
      await releaseParent.promise;
    } else {
      if (++children === 5) five.resolve();
      await release.promise;
    }
    return success;
  });
  for (const [id, mode] of [['parent', 'full'], ['peer', 'plan'], ['other-peer', 'plan']] as const) {
    await store.createBot({ id, name: id, agent: 'codex', permissionMode: mode, routingPrompt: 'test' });
  }
  const router = new BotRouter({ store, registry });
  cleanup(async () => { release.resolve(); releaseParent.resolve(); await router.cancelActiveRunsForReload(); });
  const { result: parent } = await router.dispatchBot({ botId: 'parent', cwd: dir, task: 'parent', waitMs: 0 });
  const client = await peerClient(await bridge.promise);
  cleanup(() => client.close());
  const batch = call(client, 'peer_batch', { calls: [1, 2, 3, 4, 5].map((i) => ({ botId: 'peer', task: `child-${i}` })) });
  await five.promise;
  for (const name of ['peer_dispatch', 'peer_call']) {
    const rejectedBot = await call(client, name, { botId: 'peer', task: 'over-bot-limit' });
    assert.equal(rejectedBot.isError, true);
    assert.equal(rejectedBot.structuredContent?.code, 'busy');
    assert.match(String(rejectedBot.structuredContent?.error), /bot_limit.*5\/5/i);

    const rejectedEngine = await call(client, name, { botId: 'other-peer', task: 'over-engine-limit' });
    assert.equal(rejectedEngine.isError, true);
    assert.equal(rejectedEngine.structuredContent?.code, 'busy');
    assert.match(String(rejectedEngine.structuredContent?.error), /engine_limit/i);
    assert.ok(String(rejectedEngine.structuredContent?.error).includes(parent.runId));
  }
  const rejectedBatch = await call(client, 'peer_batch', { calls: [{ botId: 'peer', task: 'over-limit batch item' }] });
  assert.deepEqual((rejectedBatch.structuredContent?.results as Array<{ code: string; status: string; runId: string }>)
    .map(({ code, status, runId }) => ({ code, status, runId })), [{ code: 'busy', status: 'failed', runId: '' }]);
  assert.equal((await store.listRuns()).length, 6);
  release.resolve();
  const result = await batch;
  assert.deepEqual(result.structuredContent?.summary, { total: 5, completed: 5, failed: 0, blocked: 0 });
  releaseParent.resolve();
  assert.equal((await router.waitForRun(parent.runId, 1500))?.status, 'completed');
});

test('per-bot concurrency hard cap of 5 admits 5 concurrent cow writable runs and rejects 6th even with env override', { timeout: 8000 }, async (t) => {
  const { dir, store } = await fixture(t);
  assert.equal(MAX_CONCURRENT_RUNS_PER_BOT, 5);
  const startedAt = new Date().toISOString();
  const appendCowRun = (runId: string) => store.appendRun({
    runId,
    agent: 'codex',
    status: 'running',
    pid: process.pid,
    ownerPid: process.pid,
    botId: 'cow-worker',
    botName: 'cow-worker',
    cwd: dir,
    permissionMode: 'full',
    isolationMode: 'cow',
    startedAt,
    exitCode: null,
    output: '',
    task: `task-${runId}`,
    commandPreview: 'codex exec',
  });

  for (let i = 1; i <= 5; i += 1) {
    const run = await appendCowRun(`cow-${i}`);
    assert.equal(run.status, 'running');
  }

  await assert.rejects(
    appendCowRun('cow-6'),
    (err: unknown) =>
      err instanceof Error &&
      'code' in err &&
      (err as { code?: string }).code === 'busy' &&
      /bot_limit:.*5\/5/.test(err.message),
  );

  const prevBotEnv = process.env.ZEROGROK_MAX_CONCURRENT_RUNS_PER_BOT;
  const prevGlobalEnv = process.env.ZEROGROK_MAX_CONCURRENT_RUNS;
  const prevEngineEnv = process.env.ZEROGROK_MAX_CONCURRENT_RUNS_PER_ENGINE;
  process.env.ZEROGROK_MAX_CONCURRENT_RUNS_PER_BOT = '9';
  process.env.ZEROGROK_MAX_CONCURRENT_RUNS = '12';
  process.env.ZEROGROK_MAX_CONCURRENT_RUNS_PER_ENGINE = '9';
  try {
    await assert.rejects(
      appendCowRun('cow-6-override'),
      (err: unknown) =>
        err instanceof Error &&
        'code' in err &&
        (err as { code?: string }).code === 'busy' &&
        /bot_limit:.*5\/5/.test(err.message),
    );
  } finally {
    if (prevBotEnv === undefined) delete process.env.ZEROGROK_MAX_CONCURRENT_RUNS_PER_BOT;
    else process.env.ZEROGROK_MAX_CONCURRENT_RUNS_PER_BOT = prevBotEnv;
    if (prevGlobalEnv === undefined) delete process.env.ZEROGROK_MAX_CONCURRENT_RUNS;
    else process.env.ZEROGROK_MAX_CONCURRENT_RUNS = prevGlobalEnv;
    if (prevEngineEnv === undefined) delete process.env.ZEROGROK_MAX_CONCURRENT_RUNS_PER_ENGINE;
    else process.env.ZEROGROK_MAX_CONCURRENT_RUNS_PER_ENGINE = prevEngineEnv;
  }
});

test('summarizeStreamEvent includes brief action details for tool events', () => {
  assert.equal(
    summarizeStreamEvent(JSON.stringify({ type: 'tool_execution_start', toolName: 'bash', args: { command: 'npm test' } })),
    'tool:bash: npm test',
  );
  assert.equal(
    summarizeStreamEvent(JSON.stringify({ type: 'tool_call', tool_call: { readToolCall: { args: { path: 'src/a.ts' } } } })),
    'tool:read: src/a.ts',
  );
  assert.equal(
    summarizeStreamEvent(JSON.stringify({ type: 'item.started', item: { type: 'command_execution', command: 'git status' } })),
    'tool:command_execution: git status',
  );
  assert.equal(
    summarizeStreamEvent(JSON.stringify({
      event: 'step_update',
      step_update: { step_type: 'tool', state: 'ACTIVE', tool_name: 'run_command', tool_info: { arguments: { command: 'cargo check' } } },
    })),
    'tool:run_command: cargo check',
  );
});

async function peerWriteFixture(
  t: TestContext,
  parentMode: 'full' | 'plan' = 'full',
  onChild?: (req: Parameters<AgentAdapter['execute']>[1]) => Promise<void>,
) {
  const { dir, store, cleanup } = await fixture(t);
  const cwd = path.join(dir, 'project');
  await mkdir(cwd);
  const registry = new AdapterRegistry();
  const bridge = Promise.withResolvers<AdapterMcpBridgeSpec>();
  const releaseParent = Promise.withResolvers<void>();
  register(registry, 'codex', async (_bot, req) => {
    if (req.task === 'parent') {
      bridge.resolve(req.mcpBridge!);
      await releaseParent.promise;
    } else {
      await onChild?.(req);
    }
    return success;
  });
  for (const [id, permissionMode] of [
    ['writer', 'full'], ['other-writer', 'full'], ['middle', 'plan'], ['parent', parentMode],
  ] as const) {
    await store.createBot({ id, name: id, agent: 'codex', permissionMode, routingPrompt: 'test',
      ...(permissionMode === 'plan' ? { allowedPeerIds: ['writer', 'other-writer'] } : {}) });
  }
  const router = new BotRouter({ store, registry });
  cleanup(async () => { releaseParent.resolve(); await router.cancelActiveRunsForReload(); });
  const { result: parent } = await router.dispatchBot({ botId: 'parent', cwd, task: 'parent', waitMs: 0 });
  const client = await peerClient(await bridge.promise);
  cleanup(() => client.close());
  return { cwd, dir, store, parent, client, router, cleanup, releaseParent: () => releaseParent.resolve() };
}

function assertCwdBusy(response: CallToolResult, holder: string) {
  assert.equal(response.isError, true);
  assert.equal(response.structuredContent?.code, 'busy');
  assert.ok(String(response.structuredContent?.error).startsWith(`cwd_write_conflict: ${holder} `),
    String(response.structuredContent?.error));
}

test('peer write lock allows synchronous same-cwd writes, including a symlink alias', { timeout: 8000 }, async (t) => {
  const { client, cwd, dir, parent, releaseParent, router, store } = await peerWriteFixture(t);
  const alias = path.join(dir, 'alias');
  await symlink(cwd, alias);
  for (const targetCwd of [cwd, alias]) {
    const response = await call(client, 'peer_call', { botId: 'writer', cwd: targetCwd, task: 'sync write' });
    assert.ok(!response.isError, String(response.structuredContent?.error));
    assert.equal(response.structuredContent?.status, 'completed');
    const child = await store.getRun(String(response.structuredContent?.runId));
    assert.equal(child?.parentRunId, parent.runId);
    assert.equal(child?.canonicalCwd, await realpath(cwd));
    assert.equal(child?.syncPeerCall, true);
  }
  releaseParent();
  assert.equal((await router.waitForRun(parent.runId, 1500))?.status, 'completed');
  const runs = await store.listRuns();
  assert.equal(runs.length, 3);
  assert.ok(runs.every((run) => run.status === 'completed' && run.error === undefined));
  assert.equal(runs.find((run) => run.runId === parent.runId)?.syncPeerCall, undefined);
});

for (const firstStep of ['peer_call', 'peer_dispatch'] as const) {
  test(`peer write lock checks nested synchronous delegation after ${firstStep}`, { timeout: 8000 }, async (t) => {
    let nested: CallToolResult | undefined;
    const { client, parent, releaseParent, router, store } = await peerWriteFixture(t, 'full', async (req) => {
      if (req.task !== 'middle') return;
      const middle = await peerClient(req.mcpBridge!);
      try {
        nested = await call(middle, 'peer_call', { botId: 'writer', task: 'nested write' });
      } finally {
        await middle.close();
      }
    });
    const response = await call(client, firstStep, { botId: 'middle', task: 'middle' });
    assert.ok(!response.isError, String(response.structuredContent?.error));
    const middleId = String(response.structuredContent?.runId);
    if (firstStep === 'peer_dispatch') {
      assert.equal(response.structuredContent?.status, 'running');
      const waited = await call(client, 'peer_wait', { runIds: [middleId] });
      assert.equal(waited.structuredContent?.settled, true);
    }
    const middleRun = await store.getRun(middleId);
    assert.equal(middleRun?.status, 'completed');
    assert.equal(middleRun?.parentRunId, parent.runId);
    assert.ok(nested);
    if (firstStep === 'peer_call') {
      assert.ok(!nested.isError, String(nested.structuredContent?.error));
      assert.equal(nested.structuredContent?.status, 'completed');
      assert.equal(middleRun.syncPeerCall, true);
      assert.equal((await store.getRun(String(nested.structuredContent?.runId)))?.parentRunId, middleId);
    } else {
      assert.equal(middleRun.syncPeerCall, undefined);
      assertCwdBusy(nested, `parent (${parent.runId}, codex:full)`);
      assert.ok(!(await store.listRuns()).some((run) => run.task === 'nested write'));
    }
    releaseParent();
    assert.equal((await router.waitForRun(parent.runId, 1500))?.status, 'completed');
  });
}

test('peer write lock rejects a same-cwd writable peer_dispatch', { timeout: 8000 }, async (t) => {
  const { client, parent } = await peerWriteFixture(t);
  const response = await call(client, 'peer_dispatch', { botId: 'writer', task: 'async write' });
  assertCwdBusy(response, `parent (${parent.runId}, codex:full)`);
});

test('peer write lock permits serial peer_batch but rejects a concurrent writable sibling', { timeout: 8000 }, async (t) => {
  const release = Promise.withResolvers<void>();
  const { client, parent, store, cleanup } = await peerWriteFixture(t, 'full', async (req) => {
    if (req.task.startsWith('parallel-')) await release.promise;
  });
  cleanup(() => release.resolve());
  const append = store.appendRun.bind(store);
  let parallelAdmissions = 0;
  store.appendRun = async (record, check) => {
    try {
      return await append(record, check);
    } finally {
      // Keep the accepted writer active until both parallel items have attempted admission.
      if (record.task.startsWith('parallel-') && ++parallelAdmissions === 2) release.resolve();
    }
  };
  const calls = (prefix: string) => ['writer', 'other-writer'].map((botId) => ({ botId, task: `${prefix}-${botId}` }));
  const parallel = await call(client, 'peer_batch', { calls: calls('parallel'), concurrency: 2 });
  assert.deepEqual(parallel.structuredContent?.summary, { total: 2, completed: 1, failed: 1, blocked: 0 });
  const results = parallel.structuredContent?.results as Array<{
    status: string; code?: string; error?: string; botId: string; runId: string;
  }>;
  const winner = results.find((item) => item.status === 'completed')!;
  const loser = results.find((item) => item.status === 'failed')!;
  assert.equal(loser.code, 'busy');
  assert.ok(loser.error?.startsWith(`cwd_write_conflict: ${winner.botId} (${winner.runId}, codex:full) `), loser.error);
  assert.ok(!loser.error?.includes(parent.runId));
  const serial = await call(client, 'peer_batch', { calls: calls('serial'), concurrency: 1 });
  assert.deepEqual(serial.structuredContent?.summary, { total: 2, completed: 2, failed: 0, blocked: 0 });
});

test('peer write lock still rejects a sync writer when an async sibling or unrelated writer holds the cwd', { timeout: 8000 }, async (t) => {
  const asyncExit = Promise.withResolvers<void>();
  const unrelatedExit = Promise.withResolvers<void>();
  const { client, cwd, router, store, cleanup } = await peerWriteFixture(t, 'plan', async (req) => {
    if (req.task === 'async write') await asyncExit.promise;
    if (req.task === 'unrelated write') await unrelatedExit.promise;
  });
  cleanup(() => { asyncExit.resolve(); unrelatedExit.resolve(); });
  const dispatched = await call(client, 'peer_dispatch', { botId: 'writer', task: 'async write' });
  assert.equal(dispatched.structuredContent?.status, 'running');
  const asyncId = String(dispatched.structuredContent?.runId);
  assert.equal((await store.getRun(asyncId))?.syncPeerCall, undefined);
  const syncWrite = () => call(client, 'peer_call', { botId: 'other-writer', task: 'sync write' });
  assertCwdBusy(await syncWrite(), `writer (${asyncId}, codex:full)`);
  asyncExit.resolve();
  const waited = await call(client, 'peer_wait', { runIds: [asyncId] });
  assert.equal(waited.structuredContent?.settled, true);

  const { result: other } = await router.dispatchBot({ botId: 'writer', cwd, task: 'unrelated write', waitMs: 0 });
  assert.equal(other.status, 'running');
  assertCwdBusy(await syncWrite(), `writer (${other.runId}, codex:full)`);
});

test('submit_handoff waits for lock and is durable while the real subprocess remains alive', { timeout: 8000 }, async (t) => {
  const { dir, store, cleanup } = await fixture(t);
  const lockPath = path.join(dir, '.store.lock');
  const runsPath = path.join(dir, 'runs.json');
  const releasePath = path.join(dir, 'release-child');
  const bridge = Promise.withResolvers<AdapterMcpBridgeSpec>();
  const spawned = Promise.withResolvers<number>();
  let childSignal: AbortSignal | undefined;
  const registry = new AdapterRegistry();
  register(registry, 'codex', async (_bot, req, runner) => {
    bridge.resolve(req.mcpBridge!);
    childSignal = req.signal;
    assert.ok(runner);
    await runner({
      cmd: process.execPath, cwd: dir, signal: req.signal, onSpawn: spawned.resolve,
      args: ['-e', 'const timer = setInterval(() => { if (require("node:fs").existsSync(process.argv[1])) clearInterval(timer); }, 10)', releasePath],
    });
    return success;
  });
  const router = new BotRouter({ store, registry });
  cleanup(async () => { await unlink(lockPath).catch(() => {}); await router.cancelActiveRunsForReload(); });
  await store.createBot({ id: 'writer', name: 'writer', agent: 'codex', permissionMode: 'full', routingPrompt: 'test' });
  const { result } = await router.dispatchBot({
    botId: 'writer', cwd: dir, task: 'keep running', idleTimeoutMs: 1000, waitMs: 0,
  });
  const client = await peerClient(await bridge.promise);
  cleanup(() => client.close());
  const pid = await spawned.promise;
  const before = await store.getRun(result.runId);
  assert.equal(before?.pid, pid);
  await delay(5);

  await writeFile(lockPath, JSON.stringify({ pid: process.pid, token: 'test-lock', createdAt: Date.now() }), { flag: 'wx' });
  let answered = false;
  const pending = call(client, 'submit_handoff', { status: 'partial', summary: 'first checkpoint' });
  void pending.then(() => { answered = true; }, () => { answered = true; });
  try {
    await delay(1100);
    assert.equal(answered, false, 'MCP acknowledged while disk lock was still being held');
  } finally {
    await unlink(lockPath);
  }
  assert.equal((await pending).structuredContent?.accepted, true);
  await store.listRuns();
  assert.equal(childSignal?.aborted, false, 'the expired idle callback must not abort after the checkpoint commits');
  const readBack = async () => (JSON.parse(await readFile(runsPath, 'utf8')).runs as BotRunRecord[])
    .find((run) => run.runId === result.runId)!;
  let persisted = await readBack();
  assert.equal(persisted.status, 'running');
  assert.equal(persisted.handoff?.summary, 'first checkpoint');
  assert.ok(Date.parse(persisted.lastActivityAt!) > Date.parse(before!.lastActivityAt!));
  assert.doesNotThrow(() => process.kill(pid, 0));
  const update = store.updateRun.bind(store);
  store.updateRun = async (runId, patch, ...args) => {
    if (patch.handoff?.summary === 'write failed') throw new Error('test persistence failure');
    return update(runId, patch, ...args);
  };
  try {
    const invalid = await call(client, 'submit_handoff', { status: 'done', summary: 'write failed' });
    assert.equal(invalid.isError, true);
    assert.equal(invalid.structuredContent?.accepted, undefined);
    assert.equal(invalid.structuredContent?.code, 'handoff_persist_failed');
    assert.equal((await readBack()).handoff?.summary, 'first checkpoint');
    assert.equal((await call(client, 'submit_handoff', { status: 'done', summary: 'latest valid' })).structuredContent?.accepted, true);
    assert.equal((await readBack()).handoff?.summary, 'latest valid');
    assert.doesNotThrow(() => process.kill(pid, 0));
    await writeFile(releasePath, '');
    const final = await router.waitForRun(result.runId, 1500);
    assert.equal(final?.status, 'completed');
    assert.equal(final?.handoff?.summary, 'latest valid');
    persisted = await readBack();
    assert.equal(persisted.handoff?.summary, 'latest valid');
  } finally {
    store.updateRun = update;
  }
});

for (const [mode, exitCode, handoffStatus, expected, cancel] of [
  ['plan', 0, 'partial', 'denied'],
  ['plan', 0, 'done', 'completed'],
  ['plan', 1, 'partial', 'denied'],
  ['plan', 1, 'done', 'denied'],
  ['plan', 0, 'blocked', 'denied'],
  ['plan', 0, 'failed', 'denied'],
  ['ask', 0, 'partial', 'denied'],
  ['ask', 0, 'done', 'denied'],
  ['plan', 0, 'done', 'cancelled', true],
] as const) {
  test(`MCP handoff terminal lock: ${mode}, exit ${exitCode}, ${handoffStatus}${cancel ? ', caller cancel' : ''}`, { timeout: 8000 }, async (t) => {
    const { dir, store, cleanup } = await fixture(t);
    const registry = new AdapterRegistry();
    const denial = 'Read-only file system';
    const controller = new AbortController();
    registry.register({
      ...codexAdapter,
      async execute(_bot, req) {
        assert.ok(req.mcpBridge);
        const client = await peerClient(req.mcpBridge);
        try {
          const ack = await call(client, 'submit_handoff', {
            status: handoffStatus, summary: 'review result', unblock: 'Needs follow-up',
          });
          assert.equal(ack.structuredContent?.accepted, true);
        } finally {
          await client.close();
        }
        if (cancel) controller.abort();
        return { ...success, status: 'denied', exitCode, stderr: denial };
      },
    });
    const router = new BotRouter({ store, registry });
    cleanup(() => router.cancelActiveRunsForReload());
    await store.createBot({ id: 'reviewer', name: 'reviewer', agent: 'codex', permissionMode: mode, routingPrompt: 'test' });

    const { result } = await router.dispatchBot({ botId: 'reviewer', cwd: dir, task: 'review', signal: controller.signal });
    assert.equal(result.status, expected);
    assert.equal(result.exitCode, exitCode);
    assert.equal(result.handoff?.source, 'mcp_tool');
    assert.equal(result.handoff?.status, handoffStatus);
    const saved = await store.getRun(result.runId);
    assert.equal(saved?.status, expected);
    assert.equal(saved?.error, expected === 'completed' ? undefined : denial);
    assert.deepEqual(saved?.handoff, result.handoff);
  });
}

test('Pi [EMPTY_NATIVE_RESPONSE] only recovers with successful direct children and merges their handoffs', { timeout: 8000 }, async (t) => {
  const { dir, store, cleanup } = await fixture(t);
  const registry = new AdapterRegistry();
  registry.register(piAdapter);
  register(registry, 'codex', async (_bot, req) => ({
    ...success,
    status: req.task === 'bad-child' ? 'failed' : 'completed',
    output: `\`\`\`zerogrok-handoff\n${JSON.stringify({
      status: 'done', summary: `summary from ${req.task}`,
      artifacts: [{ kind: 'file', path: `${req.task}.txt` }], evidence: [`proof from ${req.task}`],
    })}\n\`\`\``,
  }));
  for (const [id, agent, mode] of [['parent', 'pi', 'full'], ['peer', 'codex', 'plan']] as const) {
    await store.createBot({ id, name: id, agent, permissionMode: mode, routingPrompt: 'test' });
  }

  let childIds: string[] = [];
  let variant = 'all-success';
  const router = new BotRouter({ store, registry, runner: async (spec) => {
    const client = await peerClient({ url: spec.env!.ZEROGROK_BRIDGE_URL, token: spec.env!.ZEROGROK_BRIDGE_TOKEN });
    try {
      if (variant !== 'no-child') {
        const inputs = variant === 'failed-child' ? ['good-child', 'bad-child'] : ['good-child', 'other-child'];
        const dispatched = await Promise.all(inputs.map((task) => call(client, 'peer_dispatch', { botId: 'peer', task })));
        childIds = dispatched.map((receipt) => String(receipt.structuredContent?.runId));
        assert.ok(dispatched.every((receipt) => receipt.structuredContent?.status === 'running'));
        const collected = await call(client, 'peer_wait', { runIds: childIds });
        assert.equal(collected.structuredContent?.settled, true);
        if (variant === 'all-success') {
          const [first] = await store.listRuns({ runId: childIds[0] });
          // A failed grandchild must not be confused with a failed direct child.
          await store.appendRun({ ...first, runId: 'unrelated-grandchild', parentRunId: first.runId, status: 'failed' });
        }
      }
      if (variant === 'mcp-handoff') {
        assert.equal((await call(client, 'submit_handoff', { status: 'done', summary: 'parent receipt' })).structuredContent?.accepted, true);
      }
    } finally {
      await client.close();
    }
    const errorMessage = variant === 'other-error' ? 'upstream unavailable' : '[EMPTY_NATIVE_RESPONSE] provider returned no content';
    return { exitCode: 0, stderr: '', stdout: JSON.stringify({
      type: 'message_end', message: { role: 'assistant', stopReason: 'error', errorMessage, content: [] },
    }) };
  } });
  cleanup(() => router.cancelActiveRunsForReload());
  const dispatch = () => router.dispatchBot({ botId: 'parent', cwd: dir, task: variant });

  const recovered = await dispatch();
  assert.equal(recovered.isError, false);
  assert.equal(recovered.result.status, 'completed');
  assert.equal(recovered.result.error, undefined);
  assert.equal(recovered.result.handoff?.status, 'partial');
  assert.match(recovered.result.handoff?.openIssues?.join(' ') ?? '', /\[EMPTY_NATIVE_RESPONSE\]/);
  for (const id of childIds) assert.ok(recovered.result.handoff?.summary.includes(id));
  assert.match(recovered.result.handoff?.summary ?? '', /peer.*summary from good-child/s);
  assert.deepEqual(recovered.result.handoff?.artifacts.map((item) => item.path).sort(), ['good-child.txt', 'other-child.txt']);
  assert.deepEqual(recovered.result.handoff?.evidence.slice().sort(), ['proof from good-child', 'proof from other-child']);
  assert.deepEqual((await store.getRun(recovered.result.runId))?.handoff, recovered.result.handoff);

  for (variant of ['no-child', 'failed-child', 'other-error']) {
    const failed = await dispatch();
    assert.equal(failed.isError, true, variant);
    assert.equal(failed.result.status, 'failed', variant);
    assert.doesNotMatch(failed.result.handoff?.openIssues?.join(' ') ?? '', /\[EMPTY_NATIVE_RESPONSE\]/);
  }
  variant = 'mcp-handoff';
  assert.equal((await dispatch()).result.handoff?.summary, 'parent receipt');
});

test('child admission and done serialize, and a queued child cannot start after parent exit', { timeout: 8000 }, async (t) => {
  const { dir, store, cleanup } = await fixture(t);
  const lock = path.join(dir, '.store.lock');
  const holdLock = () => writeFile(lock, JSON.stringify({ pid: process.pid, token: 'race', createdAt: Date.now() }), { flag: 'wx' });
  const bridge = Promise.withResolvers<AdapterMcpBridgeSpec>();
  const parentExit = Promise.withResolvers<void>();
  const childExit = Promise.withResolvers<void>();
  const childQueued = Promise.withResolvers<void>();
  const lateChildQueued = Promise.withResolvers<void>();
  const doneQueued = Promise.withResolvers<void>();
  const terminalQueued = Promise.withResolvers<void>();
  const registry = new AdapterRegistry();
  let starts = 0;
  register(registry, 'codex', async (_bot, req) => {
    if (req.task === 'parent') {
      bridge.resolve(req.mcpBridge!);
      await parentExit.promise;
    } else {
      starts += 1;
      await childExit.promise;
    }
    return success;
  });
  for (const [id, mode] of [['parent', 'full'], ['peer', 'plan']] as const) {
    await store.createBot({ id, name: id, agent: 'codex', permissionMode: mode, routingPrompt: 'test' });
  }

  const router = new BotRouter({ store, registry });
  cleanup(async () => {
    parentExit.resolve();
    childExit.resolve();
    await unlink(lock).catch(() => {});
    await router.cancelActiveRunsForReload();
  });
  const { result: parent } = await router.dispatchBot({ botId: 'parent', cwd: dir, task: 'parent', waitMs: 0 });
  const client = await peerClient(await bridge.promise);
  cleanup(() => client.close());

  const append = store.appendRun.bind(store);
  store.appendRun = (record, check) => {
    const write = append(record, check);
    if (record.task === 'first child') childQueued.resolve();
    if (record.task === 'late child') lateChildQueued.resolve();
    return write;
  };
  const update = store.updateRun.bind(store);
  store.updateRun = (runId, patch, ...args) => {
    const write = update(runId, patch, ...args);
    if (runId === parent.runId && patch.handoff?.source === 'mcp_tool') doneQueued.resolve();
    if (runId === parent.runId && patch.status) terminalQueued.resolve();
    return write;
  };

  await holdLock();
  const first = call(client, 'peer_dispatch', { botId: 'peer', task: 'first child' });
  await childQueued.promise;
  const submission = call(client, 'submit_handoff', { status: 'done', summary: 'premature completion' });
  await doneQueued.promise;
  await unlink(lock);
  const child = await first;
  assert.equal(child.structuredContent?.status, 'running');
  const denied = await submission;
  assert.equal(denied.isError, true);
  assert.equal(denied.structuredContent?.code, 'active_children_pending');
  assert.equal((await store.getRun(parent.runId))?.handoff, undefined);
  childExit.resolve();
  assert.equal((await call(client, 'peer_wait', { runIds: [child.structuredContent?.runId] })).structuredContent?.settled, true);

  await holdLock();
  const late = call(client, 'peer_dispatch', { botId: 'peer', task: 'late child' });
  await lateChildQueued.promise;
  parentExit.resolve();
  await terminalQueued.promise;
  await unlink(lock);
  const lateResponse = await late;
  assert.equal(lateResponse.structuredContent?.code, 'parent_run_inactive');
  assert.equal((await router.waitForRun(parent.runId, 1500))?.status, 'completed');
  assert.equal(starts, 1);
  assert.ok(!(await store.listRuns()).some((run) => run.task === 'late child'));
});
