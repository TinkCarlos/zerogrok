import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { AdapterRegistry } from '../../../src/adapters/index.ts';
import {
  defaultCommandRunner,
  formatCommandPreview,
  type AgentAdapter,
  type CommandSpec,
  type ExecuteResult,
} from '../../../src/adapters/interface.ts';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { BotRouter, BotRouterError, MAX_MCP_OUTPUT_BYTES, isProcessAlive, summarizeStreamEvent } from '../../../src/mcp/router.ts';
import { AGENT_TYPES, PERMISSION_MODES, type AdapterMcpBridgeSpec, type AgentOptionsCatalog, type AgentType, type HealthStatus, type PermissionMode } from '../../../src/shared/types.ts';
import { BotRunRecordSchema } from '../../../src/shared/validation.ts';
import { BotStore } from '../../../src/store/bot-store.ts';

function createMockAdapter(
  agent: AgentType,
  impl: {
    exec?: (req: { task: string; cwd: string; signal?: AbortSignal }) => Promise<ExecuteResult>;
    health?: HealthStatus;
  } = {},
): AgentAdapter {
  const capabilities = Object.fromEntries(
    PERMISSION_MODES.map((m) => [m, { supported: true, enforcement: `mock-${m}` }]),
  ) as Record<PermissionMode, { supported: boolean; enforcement: string }>;

  return {
    agent,
    async checkHealth() {
      return (
        impl.health ?? {
          agent,
          installed: true,
          binaryPath: `/usr/local/bin/${agent}`,
          version: '1.0.0-mock',
          authenticated: true,
          authDetail: 'Mock authenticated',
          capabilities,
        }
      );
    },
    buildInvocation(bot, req) {
      return {
        cmd: agent,
        args: ['--mode', bot.permissionMode, '--api-key', 'secret-value', '--task', req.task],
        cwd: req.cwd,
        enforcementNote: `mock:${bot.permissionMode}`,
      };
    },
    async execute(bot, req) {
      if (impl.exec) return impl.exec(req);
      return {
        status: 'completed',
        output: `executed:${bot.id}:${req.task}`,
        stderr: '',
        exitCode: 0,
        commandPreview: `${agent} --mode ${bot.permissionMode}`,
        enforcementNote: `mock:${bot.permissionMode}`,
      };
    },
  };
}

describe('BotRouter & AdapterRegistry', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agent-bots-router-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('supports registry overrides, dispatch lifecycle, and secret redaction', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    const registry = new AdapterRegistry();
    registry.register(createMockAdapter('pi'));
    registry.registerOverride(
      'pi',
      createMockAdapter('pi', {
        exec: async (req) => ({
          status: 'completed',
          output: `overridden:${req.task}`,
          stderr: '',
          exitCode: 0,
          commandPreview: '',
          enforcementNote: 'override-note',
        }),
      }),
    );

    assert.deepEqual(registry.list(), ['pi']);
    const bot = await store.createBot({
      name: 'Pi Helper',
      agent: 'pi',
      routingPrompt: 'Quick checks',
      permissionMode: 'plan',
    });

    const router = new BotRouter({ store, registry });
    const { isError, result } = await router.dispatchBot({
      botId: bot.id,
      task: 'Inspect package.json',
      cwd: tmpDir,
    });

    assert.equal(isError, false);
    assert.equal(result.executedBy, 'external_cli');
    assert.equal(result.status, 'completed');
    assert.equal(result.output, 'overridden:Inspect package.json');
    assert.equal(result.enforcementNote, 'override-note');

    const runs = await store.listRuns({ botId: bot.id });
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, 'completed');
    assert.ok(!runs[0].commandPreview.includes('secret-value'));
    assert.ok(runs[0].commandPreview.includes('--api-key ***'));

    registry.clearOverrides();
    const res2 = await router.dispatchBot({ botId: bot.id, task: 'second', cwd: tmpDir });
    assert.equal(res2.result.output, 'executed:pi-helper:second');
  });

  it('rechecks admission after preparing a bridge and leaves no run or live token on a concurrent disable or reload', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    const otherStore = new BotStore({ dataDir: tmpDir });
    const bot = await store.createBot({ name: 'Admission race', agent: 'pi', routingPrompt: 'Test', permissionMode: 'full' });

    for (const code of ['plugin_disabled', 'runtime_reloading']) {
      const prepared = Promise.withResolvers<AdapterMcpBridgeSpec>();
      const resume = Promise.withResolvers<void>();
      let executions = 0;
      const adapter = createMockAdapter('pi');
      const registry = new AdapterRegistry();
      registry.register({
        ...adapter,
        mcpBridgeModes: ['full'],
        buildInvocation(currentBot, req) {
          assert.ok(req.mcpBridge);
          prepared.resolve(req.mcpBridge);
          return { ...adapter.buildInvocation(currentBot, req), cleanup: () => resume.promise };
        },
        execute(currentBot, req) {
          executions += 1;
          return adapter.execute(currentBot, req);
        },
      });
      const router = new BotRouter({ store, registry });
      const call = router.dispatchBot({ botId: bot.id, task: 'do not spawn', cwd: tmpDir });
      const rejected = assert.rejects(call, { code });
      const bridge = await prepared.promise;
      try {
        const reload = code === 'runtime_reloading' ? router.cancelActiveRunsForReload() : undefined;
        if (!reload) await otherStore.setPluginEnabled(false);
        resume.resolve();
        await rejected;
        assert.equal(executions, 0);
        assert.deepEqual(await store.listRuns(), []);
        if (reload) {
          assert.deepEqual(await reload, { cancelledRunsCount: 0, cancelledRunIds: [] });
          await assert.rejects(fetch(bridge.url));
        } else {
          const res = await fetch(bridge.url, { method: 'POST', headers: { Authorization: `Bearer ${bridge.token}` } });
          assert.equal(res.status, 401);
          await otherStore.setPluginEnabled(true);
        }
      } finally {
        resume.resolve();
        await router.cancelActiveRunsForReload();
      }
    }
  });

  it('handles denied, failed, timeout, cancelled, and >900 KiB output truncation', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    const registry = new AdapterRegistry();
    const router = new BotRouter({ store, registry });

    const bot = await store.createBot({
      name: 'Codex Guard',
      agent: 'codex',
      routingPrompt: 'Guarded tasks',
      permissionMode: 'ask',
    });

    registry.register(
      createMockAdapter('codex', {
        exec: async () => ({
          status: 'denied',
          output: 'Approval required for write',
          stderr: '',
          exitCode: 1,
          commandPreview: 'codex exec',
          enforcementNote: 'ask-fail-closed',
        }),
      }),
    );
    const denied = await router.dispatchBot({ botId: bot.id, task: 'edit', cwd: tmpDir });
    assert.equal(denied.isError, false);
    assert.equal(denied.result.status, 'denied');

    registry.registerOverride(
      'codex',
      createMockAdapter('codex', {
        exec: async () => ({
          status: 'completed',
          output: 'A'.repeat(MAX_MCP_OUTPUT_BYTES + 10_000),
          stderr: '',
          exitCode: 0,
          commandPreview: 'codex exec',
          enforcementNote: 'ok',
        }),
      }),
    );
    const big = await router.dispatchBot({ botId: bot.id, task: 'big', cwd: tmpDir });
    assert.ok(Buffer.byteLength(big.result.output, 'utf8') <= MAX_MCP_OUTPUT_BYTES);

    registry.registerOverride(
      'codex',
      createMockAdapter('codex', {
        exec: async (req) =>
          new Promise((resolve) => {
            req.signal?.addEventListener('abort', () => {
              resolve({
                status: 'failed',
                output: 'aborted',
                stderr: 'aborted',
                exitCode: null,
                commandPreview: 'codex exec',
                enforcementNote: 'signal',
              });
            });
          }),
      }),
    );

    const timedOut = await router.dispatchBot({
      botId: bot.id,
      task: 'slow',
      cwd: tmpDir,
      timeoutMs: 1_000,
    });
    assert.equal(timedOut.isError, true);
    assert.equal(timedOut.result.status, 'timeout');

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    const cancelled = await router.dispatchBot({
      botId: bot.id,
      task: 'cancel',
      cwd: tmpDir,
      signal: ac.signal,
    });
    assert.equal(cancelled.isError, true);
    assert.equal(cancelled.result.status, 'cancelled');
  });

  it('rejects missing/disabled bots, missing adapters, and invalid cwd', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    const registry = new AdapterRegistry();
    const router = new BotRouter({ store, registry });

    await assert.rejects(() => router.dispatchBot({ botId: 'missing', task: 'x' }), {
      code: 'bot_not_found',
    });

    const disabled = await store.createBot({
      name: 'Disabled Bot',
      agent: 'cursor',
      routingPrompt: 'Never',
      permissionMode: 'chat',
      enabled: false,
    });
    await assert.rejects(() => router.dispatchBot({ botId: disabled.id, task: 'x' }), {
      code: 'bot_disabled',
    });

    await store.updateBot({ id: disabled.id, enabled: true });
    await assert.rejects(() => router.dispatchBot({ botId: disabled.id, task: 'x' }), {
      code: 'adapter_not_found',
    });

    registry.register(createMockAdapter('cursor'));
    const filePath = path.join(tmpDir, 'not-a-dir.txt');
    await writeFile(filePath, 'hi');
    await assert.rejects(
      () => router.dispatchBot({ botId: disabled.id, task: 'x', cwd: filePath }),
      { code: 'invalid_cwd' },
    );
  });

  it('returns deterministic checkHealth fallback for unregistered adapters', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    const registry = new AdapterRegistry();
    registry.register(createMockAdapter('pi'));
    const router = new BotRouter({ store, registry });

    const all = await router.checkHealth();
    assert.equal(all.length, AGENT_TYPES.length);
    assert.deepEqual(
      all.map((s) => s.agent),
      [...AGENT_TYPES],
    );
    const pi = all.find((s) => s.agent === 'pi');
    const codex = all.find((s) => s.agent === 'codex');
    const antigravity = all.find((s) => s.agent === 'antigravity');
    assert.equal(pi?.installed, true);
    assert.equal(codex?.installed, false);
    assert.equal(codex?.authDetail, 'Adapter not registered');
    assert.equal(codex?.capabilities.chat.supported, false);
    assert.equal(antigravity?.installed, false);
    assert.equal(antigravity?.authDetail, 'Adapter not registered');
    assert.equal(antigravity?.capabilities.chat.supported, false);
  });

  it('runs real subprocesses via defaultCommandRunner with stdin and timeout', async () => {
    const ok = await defaultCommandRunner({
      cmd: process.execPath,
      args: ['-e', "const fs = require('fs'); process.stdout.write('in:' + fs.readFileSync(0, 'utf8')); process.stderr.write('err');"],
      cwd: tmpDir,
      stdin: 'hello',
    });
    assert.equal(ok.exitCode, 0);
    assert.equal(ok.stdout, 'in:hello');
    assert.equal(ok.stderr, 'err');
    assert.equal(ok.timedOut, false);

    const timed = await defaultCommandRunner({
      cmd: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 5000)'],
      cwd: tmpDir,
      timeoutMs: 60,
    });
    assert.equal(timed.timedOut, true);
    assert.equal(
      formatCommandPreview('codex', ['--token=abc', 'run task']),
      "codex --token=*** 'run task'",
    );

    const capped = await defaultCommandRunner({
      cmd: process.execPath,
      args: ['-e', "process.stdout.write('a' + '🚀'.repeat(1_050_000))"],
      cwd: tmpDir,
    });
    assert.equal(capped.exitCode, 0);
    assert.ok(Buffer.byteLength(capped.stdout, 'utf8') <= 4 * 1024 * 1024);
    assert.ok(!capped.stdout.includes('\uFFFD'), 'Expected clean UTF-8 boundary at 4 MiB cap');
  });

  it('terminates grandchild processes holding stdio open promptly on timeout', async () => {
    const start = Date.now();
    const res = await defaultCommandRunner({
      cmd: '/bin/sh',
      args: ['-c', 'sleep 5 & echo started; wait'],
      cwd: tmpDir,
      timeoutMs: 100,
    });
    const elapsedMs = Date.now() - start;
    assert.equal(res.timedOut, true);
    assert.ok(elapsedMs < 2500, `Expected defaultCommandRunner to settle <2500ms, took ${elapsedMs}ms`);
  });

  it('kills an orphan that ignores SIGTERM and does not hold the command stdio on abort', {
    skip: process.platform === 'win32',
    timeout: 5000,
  }, async () => {
    const abort = new AbortController();
    const ready = Promise.withResolvers<number>();
    let output = '';
    const grandchild = `
      process.on('SIGTERM', () => {});
      process.send('ready');
      setInterval(() => {}, 1000);
    `;
    const run = defaultCommandRunner({
      cmd: process.execPath,
      args: ['-e', `
        const { spawn } = require('node:child_process');
        const child = spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], {
          stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        });
        child.once('message', () => {
          child.disconnect();
          console.log(child.pid);
        });
        setInterval(() => {}, 1000);
      `],
      cwd: tmpDir,
      signal: abort.signal,
      timeoutMs: 3000,
      onStdout: (chunk) => {
        output += chunk;
        if (output.includes('\n')) ready.resolve(Number(output.trim()));
      },
    });
    const pid = await Promise.race([ready.promise, run.then(() => assert.fail('Grandchild did not start'))]);
    assert.ok(Number.isInteger(pid) && pid > 0);
    const isRunning = () => {
      const state = spawnSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' });
      assert.ifError(state.error);
      // A killed orphan can still be waiting for init to reap it.
      return Boolean(state.stdout.trim()) && !state.stdout.trimStart().startsWith('Z');
    };
    try {
      assert.equal(isRunning(), true);
      abort.abort();
      assert.equal((await run).timedOut, false);
      for (let attempt = 0; attempt < 40 && isRunning(); attempt += 1) await delay(10);
      assert.equal(isRunning(), false, 'Aborted process group left a running grandchild');
    } finally {
      abort.abort();
      if (isRunning()) process.kill(pid, 'SIGKILL');
      await run;
    }
  });

  it('hands off slow tasks after waitMs, survives caller signal abort, and settles via waitForRun', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    const registry = new AdapterRegistry();
    let resolveSlow!: (res: ExecuteResult) => void;
    let sawSignalAborted = false;

    registry.register(
      createMockAdapter('pi', {
        exec: (req) =>
          new Promise<ExecuteResult>((resolve) => {
            req.signal?.addEventListener('abort', () => {
              sawSignalAborted = true;
            });
            resolveSlow = resolve;
          }),
      }),
    );

    const bot = await store.createBot({
      name: 'Slow Pi Bot',
      agent: 'pi',
      routingPrompt: 'Slow web work',
      permissionMode: 'full',
    });

    const router = new BotRouter({ store, registry });
    const callerAc = new AbortController();

    const initial = await router.dispatchBot({
      botId: bot.id,
      task: 'Generate demo',
      cwd: tmpDir,
      timeoutMs: 10_000,
      waitMs: 30,
      signal: callerAc.signal,
    });

    assert.equal(initial.isError, false);
    assert.equal(initial.result.status, 'running');
    assert.equal(initial.result.enforcementNote, 'mock:full');
    assert.ok(initial.result.output.includes(initial.result.runId));

    // Aborting the original MCP request signal after background handoff must not cancel the job.
    callerAc.abort();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(sawSignalAborted, false);

    // A short waitForRun timeout returns 'running' without killing the job.
    const stillRunning = await router.waitForRun(initial.result.runId, 25);
    assert.equal(stillRunning?.status, 'running');
    assert.equal(sawSignalAborted, false);

    // Aborting a waitForRun signal stops waiting without killing the background job.
    const waitAc = new AbortController();
    setTimeout(() => waitAc.abort(), 15);
    const waitAborted = await router.waitForRun(initial.result.runId, 5_000, waitAc.signal);
    assert.equal(waitAborted?.status, 'running');
    assert.equal(sawSignalAborted, false);

    // Completing the background execution settles and persists the terminal record.
    setTimeout(() => {
      resolveSlow({
        status: 'completed',
        output: 'background-finished',
        stderr: '',
        exitCode: 0,
        commandPreview: 'pi --mode full',
        enforcementNote: 'pi:full-final',
      });
    }, 30);

    const finished = await router.waitForRun(initial.result.runId, 2_000);
    assert.equal(finished?.status, 'completed');
    assert.equal(finished?.output, 'background-finished');
    assert.equal(finished?.enforcementNote, 'pi:full-final');
  });

  it('enforces full timeoutMs and shutdown cancellation on background runs', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    const registry = new AdapterRegistry();
    registry.register(
      createMockAdapter('pi', {
        exec: (req) =>
          new Promise<ExecuteResult>((resolve) => {
            req.signal?.addEventListener('abort', () => {
              resolve({
                status: 'failed',
                output: 'killed',
                stderr: 'killed',
                exitCode: 143,
                commandPreview: 'pi',
                enforcementNote: 'mock:full',
              });
            });
          }),
      }),
    );

    const bot = await store.createBot({
      name: 'Bg Timeout Bot',
      agent: 'pi',
      routingPrompt: 'Timeout check',
      permissionMode: 'full',
    });

    const router = new BotRouter({ store, registry });
    const timed = await router.dispatchBot({
      botId: bot.id,
      task: 'Wait until timeout',
      cwd: tmpDir,
      timeoutMs: 1_000,
      waitMs: 10,
    });
    assert.equal(timed.result.status, 'running');
    const timedDone = await router.waitForRun(timed.result.runId, 3_000);
    assert.equal(timedDone?.status, 'timeout');

    const shut = await router.dispatchBot({
      botId: bot.id,
      task: 'Wait until shutdown',
      cwd: tmpDir,
      timeoutMs: 10_000,
      waitMs: 0,
    });
    assert.equal(shut.result.status, 'running');
    router.shutdown();
    const shutDone = await router.waitForRun(shut.result.runId, 2_000);
    assert.equal(shutDone?.status, 'cancelled');
  });

  it('retries reload cancellation history writes and reports persistent write failures', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    const bot = await store.createBot({ name: 'Cancel durability', agent: 'pi', routingPrompt: 'Test', permissionMode: 'full' });
    const registry = new AdapterRegistry();
    registry.register(createMockAdapter('pi', {
      exec: async ({ signal }) => {
        await new Promise<void>((resolve) => signal!.addEventListener('abort', () => resolve(), { once: true }));
        return { status: 'cancelled', output: '', stderr: '', exitCode: null, commandPreview: 'pi', enforcementNote: '' };
      },
    }));

    const update = store.updateRun.bind(store);
    const append = store.appendRun.bind(store);
    store.updateRun = async (runId, patch) => {
      if (patch.status === 'cancelled') throw new Error('simulated failed terminal update');
      return update(runId, patch);
    };

    for (const persistentFailure of [false, true]) {
      if (persistentFailure) {
        store.appendRun = async (record, checkAdmission) => {
          if (record.status === 'cancelled') throw new Error('simulated persistent write failure');
          return append(record, checkAdmission);
        };
      }
      const router = new BotRouter({ store, registry });
      const { result } = await router.dispatchBot({ botId: bot.id, task: 'hold', cwd: tmpDir, waitMs: 0 });
      assert.equal(result.status, 'running');
      const cancelled = await router.cancelActiveRunsForReload();
      assert.deepEqual(cancelled.cancelledRunIds, [result.runId]);
      const stored = await store.getRun(result.runId);
      if (persistentFailure) {
        assert.equal(stored?.status, 'running');
        assert.match(cancelled.cancellationWarnings?.[0] ?? '', /could not be saved/);
      } else {
        assert.equal(stored?.status, 'cancelled');
        assert.match(stored?.error ?? '', /runtime reload/);
        assert.equal(cancelled.cancellationWarnings, undefined);
      }
    }
  });

  it('survives store.updateRun rejection in background and honors pre-aborted signal with waitMs=0', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    const registry = new AdapterRegistry();
    registry.register(
      createMockAdapter('pi', {
        exec: async (req) => {
          if (req.signal?.aborted) {
            return {
              status: 'cancelled',
              output: 'pre-aborted',
              stderr: '',
              exitCode: null,
              commandPreview: 'pi',
              enforcementNote: 'mock:full',
            };
          }
          await new Promise((r) => setTimeout(r, 40));
          return {
            status: 'completed',
            output: 'ok-despite-update-error',
            stderr: '',
            exitCode: 0,
            commandPreview: 'pi',
            enforcementNote: 'mock:full',
          };
        },
      }),
    );

    const bot = await store.createBot({
      name: 'Resilient Bot',
      agent: 'pi',
      routingPrompt: 'Resilience',
      permissionMode: 'full',
    });

    const preAborted = new AbortController();
    preAborted.abort();
    const router = new BotRouter({ store, registry });
    const immediateCancelled = await router.dispatchBot({
      botId: bot.id,
      task: 'Pre aborted',
      cwd: tmpDir,
      waitMs: 0,
      signal: preAborted.signal,
    });
    assert.equal(immediateCancelled.isError, true);
    assert.equal(immediateCancelled.result.status, 'cancelled');

    const origUpdateRun = store.updateRun.bind(store);
    store.updateRun = async () => {
      throw new Error('simulated disk lock failure');
    };
    try {
      const bg = await router.dispatchBot({
        botId: bot.id,
        task: 'Update failure in bg',
        cwd: tmpDir,
        waitMs: 5,
      });
      assert.equal(bg.result.status, 'running');
      const resolved = await router.waitForRun(bg.result.runId, 2_000);
      assert.equal(resolved?.status, 'completed');
      assert.equal(resolved?.output, 'ok-despite-update-error');
    } finally {
      store.updateRun = origUpdateRun;
    }
  });

  it('tracks live pid/stdout/stderr telemetry, supports timeoutMs=0, detects idle stalls, and reconciles dead PIDs', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    const registry = new AdapterRegistry();

    let spawnedPid = 0;
    let aliveInsideRun = false;
    const stdoutSeen: string[] = [];
    const stderrSeen: string[] = [];
    const streamRes = await defaultCommandRunner({
      cmd: process.execPath,
      args: [
        '-e',
        'process.stdout.write("step-1\\n"); process.stderr.write("warn-1\\n"); setTimeout(() => { process.stdout.write("step-2\\n"); process.exit(0); }, 100);',
      ],
      cwd: tmpDir,
      onSpawn: (pid) => {
        spawnedPid = pid;
        aliveInsideRun = isProcessAlive(pid);
      },
      onStdout: (c) => stdoutSeen.push(c),
      onStderr: (c) => stderrSeen.push(c),
    });
    assert.ok(spawnedPid > 0);
    assert.equal(aliveInsideRun, true);
    assert.equal(isProcessAlive(spawnedPid), false);
    assert.equal(streamRes.exitCode, 0);
    assert.ok(stdoutSeen.join('').includes('step-1'));
    assert.ok(stderrSeen.join('').includes('warn-1'));

    registry.register({
      agent: 'pi',
      async checkHealth() {
        return createMockAdapter('pi').checkHealth();
      },
      buildInvocation(bot, req) {
        return { cmd: process.execPath, args: ['-e', req.task], cwd: req.cwd, enforcementNote: 'pi:full' };
      },
      async execute(bot, req, runner = defaultCommandRunner) {
        const res = await runner({
          cmd: process.execPath,
          args: ['-e', req.task],
          cwd: req.cwd,
          timeoutMs: bot.timeoutMs,
          signal: req.signal,
        });
        return {
          status: res.timedOut ? 'timeout' : req.signal?.aborted ? 'cancelled' : res.exitCode === 0 ? 'completed' : 'failed',
          output: res.stdout.trim(),
          stderr: res.stderr,
          exitCode: res.exitCode,
          commandPreview: 'node -e ...',
          enforcementNote: 'pi:full',
        };
      },
    });

    const bot = await store.createBot({
      name: 'Live Telemetry Bot',
      agent: 'pi',
      routingPrompt: 'Stream progress',
      permissionMode: 'full',
    });
    const router = new BotRouter({ store, registry });

    // 1. Active stdout keeps running even with timeoutMs: 0 and tight idleTimeoutMs, exposing live telemetry
    const activeScript = `
      let count = 0;
      const t = setInterval(() => {
        count += 1;
        console.log(JSON.stringify({ type: 'tool_execution_start', toolName: 'step-' + count }));
        if (count === 1) console.error('non-fatal-warn');
        if (count >= 4) { clearInterval(t); console.log('all-done'); process.exit(0); }
      }, 250);
    `;
    const liveInitial = await router.dispatchBot({
      botId: bot.id,
      task: activeScript,
      cwd: tmpDir,
      timeoutMs: 0,
      idleTimeoutMs: 1000,
      waitMs: 0,
    });
    assert.equal(liveInitial.isError, false);
    assert.equal(liveInitial.result.status, 'running');
    assert.ok(typeof liveInitial.result.pid === 'number' && liveInitial.result.pid > 0);
    assert.equal(liveInitial.result.alive, true);
    assert.ok(typeof liveInitial.result.lastActivityAt === 'string');
    assert.ok(typeof liveInitial.result.idleMs === 'number');
    let live = await router.waitForRun(liveInitial.result.runId);
    for (let attempt = 0; attempt < 50 && live?.status === 'running' && (!live.lastProgress || !live.recentStderr); attempt++) {
      await delay(20);
      live = await router.waitForRun(liveInitial.result.runId);
    }
    assert.equal(live?.status, 'running');
    assert.ok(live.lastProgress?.includes('step-'));
    assert.ok(live.recentStderr?.includes('non-fatal-warn'));

    const activeDone = await router.waitForRun(liveInitial.result.runId, 5_000);
    assert.equal(activeDone?.status, 'completed');
    assert.equal(activeDone?.alive, false);
    assert.ok(activeDone?.output.includes('all-done'));

    // 2. Silent hanging process triggers idleTimeoutMs even when timeoutMs=0 (unlimited)
    const silentHang = await router.dispatchBot({
      botId: bot.id,
      task: 'setTimeout(() => {}, 10000);',
      cwd: tmpDir,
      timeoutMs: 0,
      idleTimeoutMs: 1000,
      waitMs: 50,
    });
    assert.equal(silentHang.result.status, 'running');
    const silentDone = await router.waitForRun(silentHang.result.runId, 3_000);
    assert.equal(silentDone?.status, 'timeout');
    assert.ok(silentDone?.error?.includes('stalled with no stdout/stderr activity'));

    // 2b. Synchronous idle stall surfaces diagnostic text directly in dispatchBot result.output
    const syncSilentHang = await router.dispatchBot({
      botId: bot.id,
      task: 'setTimeout(() => {}, 10000);',
      cwd: tmpDir,
      timeoutMs: 0,
      idleTimeoutMs: 1000,
      waitMs: 5_000,
    });
    assert.equal(syncSilentHang.isError, true);
    assert.equal(syncSilentHang.result.status, 'timeout');
    assert.ok(
      syncSilentHang.result.output.includes('stalled with no stdout/stderr activity'),
      `Expected stall diagnostic in dispatchBot output, got: ${syncSilentHang.result.output}`,
    );

    // 3. Reconciles stale 'running' record whose PID has exited
    const exitedChild = spawn(process.execPath, ['-e', 'process.exit(0)']);
    await new Promise<void>((resolve) => exitedChild.once('exit', () => resolve()));
    const deadPid = exitedChild.pid!;
    await store.appendRun({
      runId: 'stale-dead-run',
      botId: bot.id,
      botName: bot.name,
      agent: 'pi',
      permissionMode: 'full',
      cwd: tmpDir,
      task: 'Crashed run',
      status: 'running',
      exitCode: null,
      output: '',
      commandPreview: 'pi -p crashed',
      startedAt: new Date(Date.now() - 10_000).toISOString(),
      pid: deadPid,
    });
    const reconciled = await router.waitForRun('stale-dead-run', 0);
    assert.equal(reconciled?.status, 'failed');
    assert.equal(reconciled?.alive, false);
    assert.ok(reconciled?.error?.includes(String(deadPid)));

    // 4. Stale pid-less 'running' record older than 15s reconciles to failed
    await store.appendRun({
      runId: 'stale-no-pid-run',
      botId: bot.id,
      botName: bot.name,
      agent: 'pi',
      permissionMode: 'full',
      cwd: tmpDir,
      task: 'Never spawned',
      status: 'running',
      exitCode: null,
      output: '',
      commandPreview: 'pi -p never',
      startedAt: new Date(Date.now() - 20_000).toISOString(),
    });
    const noPidReconciled = await router.waitForRun('stale-no-pid-run', 0);
    assert.equal(noPidReconciled?.status, 'failed');
    assert.equal(noPidReconciled?.alive, false);
    assert.ok(noPidReconciled?.error?.includes('never recorded a live PID'));
  });

  it('prevents oversized JSONL chunks and tiny text_delta tokens from corrupting lastProgress', () => {
    assert.equal(summarizeStreamEvent('{"type":"message_update","broken":', 'tool:bash'), undefined);
    assert.equal(
      summarizeStreamEvent(
        JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'ok' } }),
        'tool:bash',
      ),
      'tool:bash',
    );
    assert.equal(
      summarizeStreamEvent(
        JSON.stringify({
          type: 'message_update',
          assistantMessageEvent: { type: 'text_delta', content: 'Accumulated response text' },
        }),
        'tool:bash',
      ),
      'Accumulated response text',
    );
  });

  it('injects peer roster/env only for agent/full modes, blocks active cycles & depth overflow, allows sequential re-calls, and protects parent idleTimeout while child is active', async (t) => {
    const store = new BotStore({ dataDir: tmpDir });
    const seenContexts: Record<string, string | undefined> = {};
    const seenEnvs: Record<string, Record<string, string> | undefined> = {};

    const mkCapturingAdapter = (agent: AgentType): AgentAdapter => ({
      agent,
      async checkHealth() {
        return createMockAdapter(agent).checkHealth();
      },
      buildInvocation(bot, req) {
        return { cmd: agent, args: [req.task], cwd: req.cwd, enforcementNote: `${agent}:${bot.permissionMode}` };
      },
      async execute(bot, req, runner = defaultCommandRunner) {
        seenContexts[bot.id] = req.context;
        const res = await runner({
          cmd: process.execPath,
          args: ['-e', 'console.log(JSON.stringify({ peerCli: process.env.ZEROGROK_PEER_CLI || "", caller: process.env.ZEROGROK_CALLER_BOT_ID || "", childRun: process.env.ZEROGROK_CHILD_RUN || "" }))'],
          cwd: req.cwd,
          signal: req.signal,
        });
        try {
          seenEnvs[bot.id] = JSON.parse(res.stdout.trim());
        } catch {
          seenEnvs[bot.id] = undefined;
        }
        return {
          status: 'completed',
          output: `ok:${bot.id}`,
          stderr: '',
          exitCode: 0,
          commandPreview: agent,
          enforcementNote: `${agent}:${bot.permissionMode}`,
        };
      },
    });

    const registry = new AdapterRegistry();
    registry.register(mkCapturingAdapter('pi'));
    registry.register(mkCapturingAdapter('codex'));

    const devBot = await store.createBot({
      id: 'dev-bot',
      name: 'Dev Bot',
      agent: 'pi',
      routingPrompt: 'Develop code',
      permissionMode: 'full',
    });
    const qaBot = await store.createBot({
      id: 'qa-bot',
      name: 'QA Bot',
      agent: 'codex',
      routingPrompt: 'Run software tests',
      permissionMode: 'agent',
    });
    const planBot = await store.createBot({
      id: 'plan-bot',
      name: 'Plan Bot',
      agent: 'pi',
      routingPrompt: 'Read-only planner',
      permissionMode: 'plan',
    });

    const router = new BotRouter({ store, registry });
    t.after(() => router.shutdown());

    await router.dispatchBot({ botId: devBot.id, task: 'Build feature', cwd: tmpDir });
    assert.ok(seenContexts['dev-bot']?.includes('[ZeroGrok Child Execution]'));
    assert.ok(seenContexts['dev-bot']?.includes('[ZeroGrok Peer Bots]'));
    assert.ok(seenContexts['dev-bot']?.includes('qa-bot'));
    assert.ok(!seenContexts['dev-bot']?.includes('- id: dev-bot |'));
    assert.ok(Boolean(seenEnvs['dev-bot']?.peerCli));
    assert.equal(seenEnvs['dev-bot']?.caller, 'dev-bot');
    assert.equal(seenEnvs['dev-bot']?.childRun, '1');

    await router.dispatchBot({ botId: planBot.id, task: 'Plan only', cwd: tmpDir });
    assert.ok(seenContexts['plan-bot']?.includes('[ZeroGrok Child Execution]'));
    assert.ok(!seenContexts['plan-bot']?.includes('[ZeroGrok Peer Bots]'));
    assert.equal(seenEnvs['plan-bot']?.peerCli, '');
    assert.equal(seenEnvs['plan-bot']?.childRun, '1');

    // Active cycle A -> B -> A is rejected
    await assert.rejects(
      () =>
        router.dispatchBot({
          botId: devBot.id,
          task: 'Cycle back',
          cwd: tmpDir,
          callerBotId: qaBot.id,
          callDepth: 2,
          callChain: [devBot.id, qaBot.id],
        }),
      { code: 'peer_cycle_detected' },
    );

    // Depth overflow rejected
    await assert.rejects(
      () =>
        router.dispatchBot({
          botId: qaBot.id,
          task: 'Too deep',
          cwd: tmpDir,
          callerBotId: devBot.id,
          callDepth: 4,
          callChain: [devBot.id],
        }),
      { code: 'peer_depth_exceeded' },
    );

    // Sequential re-call of the same child bot succeeds (parent -> qa -> ok -> parent -> qa again)
    const seq1 = await router.dispatchBot({
      botId: qaBot.id,
      task: 'Pass 1',
      cwd: tmpDir,
      parentRunId: 'root-seq',
      rootRunId: 'root-seq',
      callerBotId: devBot.id,
      callDepth: 1,
      callChain: [devBot.id],
    });
    const seq2 = await router.dispatchBot({
      botId: qaBot.id,
      task: 'Pass 2',
      cwd: tmpDir,
      parentRunId: 'root-seq',
      rootRunId: 'root-seq',
      callerBotId: devBot.id,
      callDepth: 1,
      callChain: [devBot.id],
    });
    assert.equal(seq1.result.status, 'completed');
    assert.equal(seq2.result.status, 'completed');
    const children = await router.getChildRuns('root-seq');
    assert.equal(children.length, 2);

    // Cross-process waitForRun polls a record stored by another process until completion
    const extChild = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 600)'], {
      stdio: 'ignore',
    });
    const extRunId = 'cross-proc-run-1';
    await store.appendRun({
      runId: extRunId,
      botId: qaBot.id,
      botName: qaBot.name,
      agent: 'codex',
      permissionMode: 'agent',
      cwd: tmpDir,
      task: 'External peer',
      status: 'running',
      exitCode: null,
      output: '',
      commandPreview: 'codex',
      startedAt: new Date().toISOString(),
      pid: extChild.pid,
    });
    setTimeout(() => {
      void store.updateRun(extRunId, {
        status: 'completed',
        exitCode: 0,
        output: 'cross-proc-done',
        alive: false,
        finishedAt: new Date().toISOString(),
      });
    }, 300);
    const waited = await router.waitForRun(extRunId, 2_000);
    assert.equal(waited?.status, 'completed');
    assert.equal(waited?.output, 'cross-proc-done');
    extChild.kill('SIGTERM');

    // Parent silent idleTimer does NOT kill parent while an active child run is alive
    const childProc = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 1500)'], {
      stdio: 'ignore',
    });
    let parentAborted = false;
    let releaseParent!: (res: ExecuteResult) => void;
    registry.registerOverride('pi', {
      agent: 'pi',
      async checkHealth() {
        return createMockAdapter('pi').checkHealth();
      },
      buildInvocation(bot, req) {
        return { cmd: 'pi', args: [req.task], cwd: req.cwd, enforcementNote: 'pi:full' };
      },
      execute(_bot, req) {
        return new Promise<ExecuteResult>((resolve) => {
          releaseParent = resolve;
          req.signal?.addEventListener('abort', () => {
            parentAborted = true;
            resolve({
              status: 'cancelled',
              output: '',
              stderr: 'aborted',
              exitCode: 143,
              commandPreview: 'pi',
              enforcementNote: 'pi:full',
            });
          });
        });
      },
    });
    const parentDispatch = await router.dispatchBot({
      botId: devBot.id,
      task: 'Wait on child',
      cwd: tmpDir,
      idleTimeoutMs: 1_000,
      waitMs: 50,
    });
    assert.equal(parentDispatch.result.status, 'running');
    const childCwd = path.join(tmpDir, 'child-workspace');
    await mkdir(childCwd);
    await store.appendRun({
      runId: 'active-child-run',
      botId: qaBot.id,
      botName: qaBot.name,
      agent: 'codex',
      permissionMode: 'agent',
      cwd: childCwd,
      task: 'Child working',
      status: 'running',
      exitCode: null,
      output: '',
      commandPreview: 'codex',
      startedAt: new Date().toISOString(),
      pid: childProc.pid,
      parentRunId: parentDispatch.result.runId,
      rootRunId: parentDispatch.result.runId,
      callerBotId: devBot.id,
      callDepth: 1,
    });
    await new Promise((r) => setTimeout(r, 1_250));
    assert.equal(parentAborted, false, 'Parent should not be idle-killed while child is active');
    await store.updateRun('active-child-run', {
      status: 'completed',
      exitCode: 0,
      output: 'child-ok',
      alive: false,
      finishedAt: new Date().toISOString(),
    });
    childProc.kill('SIGTERM');
    releaseParent({
      status: 'completed',
      output: 'parent-ok',
      stderr: '',
      exitCode: 0,
      commandPreview: 'pi',
      enforcementNote: 'pi:full',
    });
    const parentDone = await router.waitForRun(parentDispatch.result.runId, 2_000);
    assert.equal(parentDone?.status, 'completed');
    assert.equal(parentDone?.output, 'parent-ok');

    // Enforce allowedPeerIds allowlist and context size cap for peer calls
    const restrictedPlanBot = await store.createBot({
      id: 'restricted-plan',
      name: 'Restricted Plan',
      agent: 'pi',
      routingPrompt: 'Read only with single peer',
      permissionMode: 'plan',
      allowedPeerIds: [qaBot.id],
    });
    await assert.rejects(
      () =>
        router.dispatchBot({
          botId: devBot.id,
          task: 'Disallowed write bot',
          cwd: tmpDir,
          parentRunId: 'root-allow',
          rootRunId: 'root-allow',
          callerBotId: restrictedPlanBot.id,
          callDepth: 1,
          callChain: [restrictedPlanBot.id],
        }),
      { code: 'peer_not_allowed' },
    );
    await assert.rejects(
      () =>
        router.dispatchBot({
          botId: qaBot.id,
          task: 'Huge context',
          cwd: tmpDir,
          context: 'Y'.repeat(8_500),
          parentRunId: 'root-allow',
          rootRunId: 'root-allow',
          callerBotId: restrictedPlanBot.id,
          callDepth: 1,
          callChain: [restrictedPlanBot.id],
        }),
      { code: 'context_too_large' },
    );
    const allowedRes = await router.dispatchBot({
      botId: qaBot.id,
      task: 'Allowed peer',
      cwd: tmpDir,
      parentRunId: 'root-allow',
      rootRunId: 'root-allow',
      callerBotId: restrictedPlanBot.id,
      callDepth: 1,
      callChain: [restrictedPlanBot.id],
    });
    assert.equal(allowedRes.result.status, 'completed');
    assert.ok(allowedRes.result.handoff);
    assert.ok(allowedRes.result.outputRef);

    // P1-2: 6,000-char context + fromRunIds referencing prior run succeeds without false context_too_large
    const withFromRun = await router.dispatchBot({
      botId: qaBot.id,
      task: 'Use prior handoff',
      cwd: tmpDir,
      context: 'C'.repeat(6_000),
      fromRunIds: [allowedRes.result.runId],
      parentRunId: 'root-allow',
      rootRunId: 'root-allow',
      callerBotId: restrictedPlanBot.id,
      callDepth: 1,
      callChain: [restrictedPlanBot.id],
    });
    assert.equal(withFromRun.result.status, 'completed');

    // P1-1 & P2-2: bridge token cleanup on appendRun throw + clamped error on child failure
    const failingStore = new BotStore({ dataDir: tmpDir });
    const origAppend = failingStore.appendRun.bind(failingStore);
    failingStore.appendRun = async () => {
      throw new Error('simulated append failure');
    };
    const bridgeRouter = new BotRouter({
      store: failingStore,
      registry: new AdapterRegistry(),
    });
    t.after(() => bridgeRouter.shutdown());
    const fakeAdapter: AgentAdapter = {
      ...createMockAdapter('pi'),
      mcpBridgeModes: ['full'],
    };
    (bridgeRouter as unknown as { registry: AdapterRegistry }).registry.register(fakeAdapter);
    let leakedToken: string | undefined;
    const origBuild = fakeAdapter.buildInvocation.bind(fakeAdapter);
    fakeAdapter.buildInvocation = (b, r) => {
      leakedToken = r.mcpBridge?.token;
      return origBuild(b, r);
    };
    await assert.rejects(
      () => bridgeRouter.dispatchBot({ botId: devBot.id, task: 'fail append', cwd: tmpDir }),
      /simulated append failure/,
    );
    assert.ok(leakedToken);
    const bridgePort = (bridgeRouter as unknown as { bridge: { listeningPort: number | null } }).bridge.listeningPort;
    assert.ok(bridgePort);
    const probeAfterThrow = await fetch(`http://127.0.0.1:${bridgePort}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${leakedToken}`, 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(probeAfterThrow.status, 401);
    failingStore.appendRun = origAppend;

    // P2-2: bridge.callPeer clamps huge error strings <= 600 bytes
    const errRegistry = new AdapterRegistry();
    const finishErrParent = Promise.withResolvers<void>();
    errRegistry.register(createMockAdapter('pi', { exec: async () => {
      await finishErrParent.promise;
      return { status: 'completed', output: 'parent done', stderr: '', exitCode: 0, commandPreview: 'pi', enforcementNote: '' };
    } }));
    errRegistry.register({
      ...createMockAdapter('codex', {
        exec: async () => ({
          status: 'failed',
          output: '',
          stderr: 'ERR_'.repeat(1_500),
          exitCode: 1,
          commandPreview: 'codex',
          enforcementNote: 'codex:agent',
        }),
      }),
    });
    const errRouter = new BotRouter({ store, registry: errRegistry });
    t.after(async () => {
      finishErrParent.resolve();
      await errRouter.cancelActiveRunsForReload();
    });
    const { result: errParent } = await errRouter.dispatchBot({ botId: devBot.id, task: 'error-test parent', cwd: tmpDir, waitMs: 0 });
    const bridgeCallPeer = (errRouter as unknown as {
      bridge: {
        deps: {
          callPeer: (
            b: { runId: string; botId: string; rootRunId: string; callDepth: number; callChain: string[]; cwd: string; canCallPeers: boolean },
            r: { botId: string; task: string },
            s: AbortSignal,
          ) => Promise<{ error?: string }>;
        };
      };
    }).bridge.deps.callPeer;
    const clampedErrRes = await bridgeCallPeer(
      { runId: errParent.runId, botId: devBot.id, rootRunId: errParent.runId, callDepth: 0, callChain: [devBot.id], cwd: childCwd, canCallPeers: true },
      { botId: qaBot.id, task: 'fail big' },
      new AbortController().signal,
    );
    assert.ok(clampedErrRes.error && Buffer.byteLength(clampedErrRes.error, 'utf8') <= 600);
    finishErrParent.resolve();
    assert.equal((await errRouter.waitForRun(errParent.runId, 2_000))?.status, 'completed');
  });

  const handoffTiming = {
    postHandoffExitGraceMs: 15,
    codexPostHandoffTelemetryGraceMs: 90,
  };

  async function startHandoffRun(t: TestContext, agent: 'codex' | 'pi') {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    const store = new BotStore({ dataDir: tmpDir });
    const registry = new AdapterRegistry();
    const started = Promise.withResolvers<CommandSpec>();
    const exit = Promise.withResolvers<void>();
    const caller = new AbortController();
    let bridge: AdapterMcpBridgeSpec | undefined;
    let seenContext: string | undefined;
    registry.register({
      ...createMockAdapter(agent),
      mcpBridgeModes: ['full'],
      async execute(_bot, req, runner = defaultCommandRunner) {
        bridge = req.mcpBridge;
        seenContext = req.context;
        const res = await runner({ cmd: agent, args: [], cwd: req.cwd, signal: req.signal });
        return {
          status: req.signal?.aborted ? 'cancelled' : 'completed',
          output: res.stdout,
          stderr: res.stderr,
          exitCode: res.exitCode,
          commandPreview: agent,
          enforcementNote: 'test',
        };
      },
    });
    const bot = await store.createBot({
      name: 'Handoff worker',
      agent,
      routingPrompt: 'Complete the task',
      permissionMode: 'full',
      model: 'requested-model',
      reasoningEffort: 'high',
    });
    const router = new BotRouter({
      store,
      registry,
      ...handoffTiming,
      runner: async (command) => {
        const signal = command.signal!;
        const onAbort = () => exit.resolve();
        if (signal.aborted) onAbort();
        else signal.addEventListener('abort', onAbort, { once: true });
        started.resolve(command);
        try {
          await exit.promise;
          return { exitCode: signal.aborted ? null : 0, stdout: 'Task summary', stderr: '' };
        } finally {
          signal.removeEventListener('abort', onAbort);
        }
      },
    });
    const client = new Client({ name: 'handoff-test', version: '1.0.0' });
    const completion = router.dispatchBot({ botId: bot.id, task: 'Complete the task', cwd: tmpDir, signal: caller.signal });
    const close = async () => {
      try {
        await client.close();
      } finally {
        await router.cancelActiveRunsForReload();
      }
    };
    const command = await started.promise;
    assert.equal(command.env?.ZEROGROK_CHILD_RUN, '1');
    assert.ok(seenContext?.includes('[ZeroGrok Child Execution]'));
    assert.ok(seenContext?.includes('Once submit_handoff returns accepted=true'));
    try {
      assert.ok(bridge);
      await client.connect(new StreamableHTTPClientTransport(new URL(bridge.url), {
        requestInit: { headers: { Authorization: `Bearer ${bridge.token}` } },
      }));
    } catch (err) {
      await close();
      throw err;
    }
    const submit = async () => {
      const ack = await client.callTool({
        name: 'submit_handoff',
        arguments: { status: 'done', summary: 'Task summary' },
      });
      assert.equal(ack.isError, undefined, JSON.stringify(ack.content));
      const data = ack.structuredContent as { accepted: boolean; runId: string };
      assert.equal(data.accepted, true);
      const persisted = await store.getRun(data.runId);
      assert.equal(persisted?.status, 'running');
      assert.equal(persisted?.handoff?.source, 'mcp_tool');
      return data.runId;
    };
    return { caller, command, completion, finish: exit.resolve, router, store, submit, [Symbol.asyncDispose]: close };
  }

  it('post-handoff acks Codex immediately and persists the new turn after the short grace', { timeout: 5_000 }, async (t) => {
    await using run = await startHandoffRun(t, 'codex');
    const { command, completion, finish, store, submit } = run;
    command.onStdout?.('{"type":"turn.completed","usage":{"input_tokens":3,"output_tokens":2}}\n');
    const runId = await submit();

    t.mock.timers.tick(handoffTiming.postHandoffExitGraceMs + 1);
    assert.equal((await store.getRun(runId))?.status, 'running');
    assert.equal(command.signal?.aborted, false);

    command.onStdout?.('{"type":"turn.completed","usage":{"input_tokens":20,"output_tokens":6}}');
    assert.equal((await store.getRun(runId))?.telemetry?.usage, undefined);
    command.onStdout?.('\n{"type":"item.completed","item":{"type":"agent_message","text":"final output"}}\n');
    const live = await store.getRun(runId);
    const usage = { inputTokens: 23, outputTokens: 8, totalTokens: 31 };
    const steps = { value: 3, unit: 'step' };
    assert.equal(live?.status, 'running');
    assert.deepEqual(live?.telemetry?.usage, usage);
    assert.deepEqual(live?.telemetry?.steps, steps);

    finish();
    const { result } = await completion;
    assert.equal(result.status, 'completed');
    assert.equal(result.exitCode, 0);
    const saved = await store.getRun(runId);
    assert.deepEqual(saved?.telemetry?.usage, usage);
    assert.deepEqual(saved?.telemetry?.steps, steps);
  });

  it('post-handoff enforces the Codex hard cutoff despite stdout and stderr noise', { timeout: 5_000 }, async (t) => {
    await using run = await startHandoffRun(t, 'codex');
    const { command, completion, store, submit } = run;
    const runId = await submit();
    for (const elapsed of [10, 20, 30, 29]) {
      t.mock.timers.tick(elapsed);
      command.onStdout?.('ordinary stdout\n');
      command.onStderr?.('ordinary stderr\n');
    }
    assert.equal((await store.getRun(runId))?.status, 'running');
    assert.equal(command.signal?.aborted, false);

    t.mock.timers.tick(1);
    await store.getRun(runId);
    assert.equal(command.signal?.aborted, true);
    const { result } = await completion;
    assert.equal(result.status, 'completed');
    assert.equal(result.error, undefined);
    assert.equal(result.telemetry?.usage, undefined);
    assert.equal(result.telemetry?.steps, undefined);
    assert.equal(result.telemetry?.requestedModel, 'requested-model');
    assert.equal(result.telemetry?.requestedReasoningEffort, 'high');
    assert.equal(result.telemetry?.reportedModel, undefined);
    assert.equal(result.telemetry?.reportedReasoningEffort, undefined);
  });

  it('post-handoff switches Codex back to short grace after a new completed turn', { timeout: 5_000 }, async (t) => {
    await using run = await startHandoffRun(t, 'codex');
    const { command, completion, store, submit } = run;
    const runId = await submit();
    t.mock.timers.tick(handoffTiming.postHandoffExitGraceMs + 1);
    command.onStdout?.('{"type":"turn.completed","usage":{}}\n');
    const live = await store.getRun(runId);
    assert.deepEqual(live?.telemetry?.steps, { value: 1, unit: 'step' });
    assert.equal(live?.telemetry?.usage, undefined);

    t.mock.timers.tick(handoffTiming.postHandoffExitGraceMs - 1);
    assert.equal(command.signal?.aborted, false);
    t.mock.timers.tick(1);
    await store.getRun(runId);
    assert.equal(command.signal?.aborted, true);
    assert.equal((await completion).result.status, 'completed');
  });

  it('post-handoff keeps the expired Codex deadline while checking for active children', { timeout: 5_000 }, async (t) => {
    for (const rollback of [false, true]) {
      await t.test(rollback ? 'with a wall-clock rollback' : 'without a wall-clock rollback', async (subtest) => {
        await using run = await startHandoffRun(subtest, 'codex');
        const { command, completion, store, submit } = run;
        const runId = await submit();
        const children = Promise.withResolvers<Awaited<ReturnType<BotStore['listRuns']>>>();
        const lookup = subtest.mock.method(store, 'listRuns', () => children.promise);

        subtest.mock.timers.tick(handoffTiming.codexPostHandoffTelemetryGraceMs);
        assert.equal(lookup.mock.callCount(), 1);
        if (rollback) subtest.mock.timers.setTime(Date.now() - 50);
        command.onStdout?.('{"type":"turn.completed","usage":{"input_tokens":20,"output_tokens":6}}\n');
        assert.equal((await store.getRun(runId))?.telemetry?.usage?.totalTokens, 26);
        children.resolve([]);

        await store.getRun(runId);
        assert.equal(command.signal?.aborted, true);
        assert.equal((await completion).result.status, 'completed');
      });
    }
  });

  it('post-handoff gives a full short grace for a turn completed after active-child deferral', { timeout: 5_000 }, async (t) => {
    await using run = await startHandoffRun(t, 'codex');
    const { command, completion, store, submit } = run;
    const runId = await submit();
    const parent = (await store.getRun(runId))!;
    const child = { ...parent, runId: 'running-child', parentRunId: runId };
    let childActive = true;
    const lookup = t.mock.method(store, 'listRuns', async () => childActive ? [child] : []);

    t.mock.timers.tick(handoffTiming.codexPostHandoffTelemetryGraceMs);
    await store.getRun(runId);
    assert.equal(lookup.mock.callCount(), 1);
    assert.equal(command.signal?.aborted, false);
    t.mock.timers.tick(handoffTiming.postHandoffExitGraceMs - 1);
    command.onStdout?.('{"type":"turn.completed","usage":{"input_tokens":20,"output_tokens":6}}\n');
    assert.equal((await store.getRun(runId))?.telemetry?.usage?.totalTokens, 26);
    childActive = false;

    t.mock.timers.tick(handoffTiming.postHandoffExitGraceMs - 1);
    await store.getRun(runId);
    assert.equal(command.signal?.aborted, false);
    t.mock.timers.tick(1);
    await store.getRun(runId);
    assert.equal(command.signal?.aborted, true);
    assert.equal((await completion).result.status, 'completed');
  });

  it('post-handoff explicit caller and reload cancellation does not wait for Codex', { timeout: 5_000 }, async (t) => {
    for (const reason of ['caller', 'reload'] as const) {
      await t.test(reason, async (subtest) => {
        await using run = await startHandoffRun(subtest, 'codex');
        const { caller, command, completion, router, store, submit } = run;
        const runId = await submit();
        subtest.mock.timers.tick(handoffTiming.postHandoffExitGraceMs + 1);
        assert.equal((await store.getRun(runId))?.status, 'running');
        assert.equal(command.signal?.aborted, false);
        if (reason === 'caller') caller.abort();
        else assert.deepEqual((await router.cancelActiveRunsForReload()).cancelledRunIds, [runId]);
        assert.equal(command.signal?.aborted, true);
        assert.equal((await completion).result.status, 'cancelled');
        assert.equal((await store.getRun(runId))?.status, 'cancelled');
      });
    }
  });

  it('post-handoff leaves Pi on the original short grace', { timeout: 5_000 }, async (t) => {
    await using run = await startHandoffRun(t, 'pi');
    const { command, completion, store, submit } = run;
    const runId = await submit();
    t.mock.timers.tick(handoffTiming.postHandoffExitGraceMs - 1);
    assert.equal(command.signal?.aborted, false);
    t.mock.timers.tick(1);
    await store.getRun(runId);
    assert.equal(command.signal?.aborted, true);
    assert.equal((await completion).result.status, 'completed');
  });

  it('defaults timeoutMs=0 with 3600s bridge timeout, extends parent timeout while child runs, locks MCP handoff on teardown timeout, preserves timeout message over startup stderr + lastProgress, and cleans up unawaited peer_dispatch children', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    const seenBridgeSpecs = new Map<string, AdapterMcpBridgeSpec | undefined>();
    let releaseOrphanChild: (() => void) | undefined;
    let orphanAborted = false;

    const registry = new AdapterRegistry();
    registry.register({
      agent: 'codex',
      mcpBridgeModes: ['full', 'plan'],
      async checkHealth() {
        return createMockAdapter('codex').checkHealth();
      },
      buildInvocation(bot, req) {
        seenBridgeSpecs.set(bot.id, req.mcpBridge);
        return {
          cmd: 'codex',
          args: [req.task],
          cwd: req.cwd,
          enforcementNote: `codex:${bot.permissionMode}`,
        };
      },
      async execute(bot, req, runner = defaultCommandRunner) {
        seenBridgeSpecs.set(bot.id, req.mcpBridge);
        if (req.task === 'handoff-then-slow-exit') {
          const bridge = req.mcpBridge!;
          const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
          const { StreamableHTTPClientTransport } = await import(
            '@modelcontextprotocol/sdk/client/streamableHttp.js'
          );
          const client = new Client({ name: 'worker', version: '1.0.0' });
          await client.connect(
            new StreamableHTTPClientTransport(new URL(bridge.url), {
              requestInit: { headers: { Authorization: `Bearer ${bridge.token}` } },
            }),
          );
          await client.callTool({
            name: 'submit_handoff',
            arguments: {
              status: 'done',
              summary: 'Standards PASS, Spec PASS.',
              evidence: ['git apply --check -> 0'],
            },
          });
          await client.close();

          // Simulate slow CLI teardown hitting wall-clock timeout with early startup stderr noise.
          await new Promise<void>((resolve) => {
            if (req.signal?.aborted) {
              resolve();
              return;
            }
            req.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          return {
            status: 'cancelled',
            output: 'All checks passed.',
            stderr: 'ERROR codex_models_manager: failed to refresh available models: request timed out\n',
            exitCode: null,
            commandPreview: 'codex exec',
            enforcementNote: 'codex:full',
          };
        }

        if (req.task === 'handoff-blocked-slow-exit') {
          const bridge = req.mcpBridge!;
          const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
          const { StreamableHTTPClientTransport } = await import(
            '@modelcontextprotocol/sdk/client/streamableHttp.js'
          );
          const client = new Client({ name: 'worker-blocked', version: '1.0.0' });
          await client.connect(
            new StreamableHTTPClientTransport(new URL(bridge.url), {
              requestInit: { headers: { Authorization: `Bearer ${bridge.token}` } },
            }),
          );
          await client.callTool({
            name: 'submit_handoff',
            arguments: {
              status: 'blocked',
              summary: 'Login required in profile 21.',
              unblock: 'Sign in and retry.',
            },
          });
          await client.close();
          await new Promise<void>((resolve) => {
            if (req.signal?.aborted) return resolve();
            req.signal?.addEventListener('abort', () => resolve(), { once: true });
          });
          return {
            status: 'cancelled',
            output: 'Blocked on login.',
            stderr: 'ERROR codex_models_manager: startup refresh timed out\n',
            exitCode: null,
            commandPreview: 'codex exec',
            enforcementNote: 'codex:full',
          };
        }

        if (req.task === 'stderr-and-progress-timeout') {
          const res = await runner({
            cmd: process.execPath,
            args: [
              '-e',
              'process.stderr.write("ERROR codex_models_manager: startup refresh timed out\\n"); process.stdout.write(JSON.stringify({ type: "tool_call", name: "read_patch" }) + "\\n"); setTimeout(() => {}, 10000);',
            ],
            cwd: req.cwd,
            signal: req.signal,
          });
          return {
            status: res.timedOut ? 'timeout' : req.signal?.aborted ? 'cancelled' : 'completed',
            output: '',
            stderr: res.stderr,
            exitCode: res.exitCode,
            commandPreview: 'codex exec',
            enforcementNote: 'codex:full',
          };
        }

        if (req.task === 'async-parent-flow') {
          const bridge = req.mcpBridge!;
          const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
          const { StreamableHTTPClientTransport } = await import(
            '@modelcontextprotocol/sdk/client/streamableHttp.js'
          );
          const client = new Client({ name: 'parent-bot', version: '1.0.0' });
          await client.connect(
            new StreamableHTTPClientTransport(new URL(bridge.url), {
              requestInit: { headers: { Authorization: `Bearer ${bridge.token}` } },
            }),
          );
          try {
            // Phase 1: run a child whose subprocess PID exits immediately while adapter post-processing settles 120ms later,
            // verifying peer_wait does not prematurely treat alive=false + status='running' as settled.
            const dPidExit = await client.callTool({
              name: 'peer_dispatch',
              arguments: { botId: 'peer-worker', task: 'child-pid-exits-before-settle' },
            });
            const pidChildId = (dPidExit.structuredContent as { runId: string }).runId;
            await delay(60);
            const waitPidChild = await client.callTool({
              name: 'peer_wait',
              arguments: { runIds: [pidChildId], mode: 'all' },
            });
            const waitPidData = waitPidChild.structuredContent as {
              settled: boolean;
              summary: { running: number; completed: number };
              results: Array<{ status: string; handoff?: { summary: string } }>;
            };
            assert.equal(waitPidData.settled, true);
            assert.equal(waitPidData.summary.running, 0);
            assert.equal(waitPidData.summary.completed, 1);
            assert.equal(waitPidData.results[0]?.status, 'completed');
            assert.equal(waitPidData.results[0]?.handoff?.summary, 'post-pid-settled');

            // Phase 2: with Phase 1 already completed on the same parent, omit runIds in peer_wait({ mode: "any" })
            // after dispatching a new slow child + submitting a partial checkpoint — must wait for the new running child!
            const dFast = await client.callTool({
              name: 'peer_dispatch',
              arguments: { botId: 'peer-worker', task: 'child-sleep-1200' },
            });
            const childId = (dFast.structuredContent as { runId: string }).runId;
            await client.callTool({
              name: 'submit_handoff',
              arguments: { status: 'partial', summary: 'Waiting for Phase 2 peer' },
            });
            const waitAny = await client.callTool({
              name: 'peer_wait',
              arguments: { mode: 'any' },
            });
            const waitData = waitAny.structuredContent as {
              settled: boolean;
              summary: { running: number; completed: number };
              results: Array<{ runId: string; status: string; handoff?: { summary: string } }>;
            };
            const targetItem = waitData.results.find((r) => r.runId === childId);
            await client.callTool({
              name: 'submit_handoff',
              arguments: {
                status: 'done',
                summary: `Parent collected: ${waitData.settled}:${targetItem?.handoff?.summary}`,
              },
            });
            return {
              status: 'completed',
              output: 'parent-finished',
              stderr: '',
              exitCode: 0,
              commandPreview: 'codex exec',
              enforcementNote: 'codex:full',
            };
          } finally {
            await client.close();
          }
        }

        if (req.task === 'child-pid-exits-before-settle') {
          await runner({
            cmd: process.execPath,
            args: ['-e', 'process.exit(0)'],
            cwd: req.cwd,
            signal: req.signal,
          });
          await delay(140);
          return {
            status: 'completed',
            output: ['Status: done', 'Result: post-pid-settled', 'Evidence: exit-0'].join('\n'),
            stderr: '',
            exitCode: 0,
            commandPreview: 'codex exec',
            enforcementNote: 'codex:plan',
          };
        }

        if (req.task === 'child-sleep-1200') {
          await delay(1_200);
          return {
            status: 'completed',
            output: ['Status: done', 'Result: child-3line-ok', 'Evidence: check-1'].join('\n'),
            stderr: '',
            exitCode: 0,
            commandPreview: 'codex exec',
            enforcementNote: 'codex:plan',
          };
        }

        if (req.task === 'parent-exits-leaving-orphan') {
          const bridge = req.mcpBridge!;
          const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
          const { StreamableHTTPClientTransport } = await import(
            '@modelcontextprotocol/sdk/client/streamableHttp.js'
          );
          const client = new Client({ name: 'negligent-parent', version: '1.0.0' });
          await client.connect(
            new StreamableHTTPClientTransport(new URL(bridge.url), {
              requestInit: { headers: { Authorization: `Bearer ${bridge.token}` } },
            }),
          );
          await client.callTool({
            name: 'peer_dispatch',
            arguments: { botId: 'peer-worker', task: 'orphan-child-hang' },
          });
          await client.close();
          return {
            status: 'completed',
            output: 'parent exited without peer_wait',
            stderr: '',
            exitCode: 0,
            commandPreview: 'codex exec',
            enforcementNote: 'codex:full',
          };
        }

        if (req.task === 'orphan-child-hang') {
          await new Promise<void>((resolve) => {
            releaseOrphanChild = resolve;
            req.signal?.addEventListener(
              'abort',
              () => {
                orphanAborted = true;
                resolve();
              },
              { once: true },
            );
          });
          return {
            status: req.signal?.aborted ? 'cancelled' : 'completed',
            output: '',
            stderr: '',
            exitCode: null,
            commandPreview: 'codex exec',
            enforcementNote: 'codex:plan',
          };
        }

        return {
          status: 'completed',
          output: `ok:${bot.id}`,
          stderr: '',
          exitCode: 0,
          commandPreview: 'codex exec',
          enforcementNote: `codex:${bot.permissionMode}`,
        };
      },
    });

    const leadBot = await store.createBot({
      id: 'lead-dev',
      name: 'Lead Dev',
      agent: 'codex',
      routingPrompt: 'Lead dev',
      permissionMode: 'full',
    });
    const peerWorker = await store.createBot({
      id: 'peer-worker',
      name: 'Peer Worker',
      agent: 'codex',
      routingPrompt: 'Peer worker',
      permissionMode: 'plan',
    });

    const router = new BotRouter({ store, registry });
    try {
      // 1. Omitted timeoutMs defaults to unlimited (0) and sets bridge timeoutSec to 3600s
      const defaultRun = await router.dispatchBot({
        botId: leadBot.id,
        task: 'quick',
        cwd: tmpDir,
      });
      assert.equal(defaultRun.result.status, 'completed');
      assert.equal(seenBridgeSpecs.get(leadBot.id)?.timeoutSec, 3_600);

      // 2. MCP submit_handoff(status="done") locks status='completed' even if wall-clock timeout fires during CLI exit
      const lockedRun = await router.dispatchBot({
        botId: leadBot.id,
        task: 'handoff-then-slow-exit',
        cwd: tmpDir,
        timeoutMs: 1_000,
      });
      assert.equal(lockedRun.isError, false);
      assert.equal(lockedRun.result.status, 'completed');
      assert.equal(lockedRun.result.error, undefined);
      assert.equal(lockedRun.result.handoff?.status, 'done');
      assert.equal(lockedRun.result.handoff?.source, 'mcp_tool');
      assert.ok(!lockedRun.result.output.includes('[timeout]'));

      // 2b. MCP submit_handoff(status="blocked") before teardown timeout also preserves clean blocked handoff without startup stderr pollution
      const blockedRun = await router.dispatchBot({
        botId: leadBot.id,
        task: 'handoff-blocked-slow-exit',
        cwd: tmpDir,
        timeoutMs: 1_000,
      });
      assert.equal(blockedRun.isError, false);
      assert.equal(blockedRun.result.status, 'completed');
      assert.equal(blockedRun.result.error, undefined);
      assert.equal(blockedRun.result.handoff?.status, 'blocked');
      assert.ok(!blockedRun.result.output.includes('codex_models_manager'));

      // 3. Real timeout preserves "Execution timed out after ...ms" despite startup stderr, and keeps [Last progress]
      const realTimeout = await router.dispatchBot({
        botId: leadBot.id,
        task: 'stderr-and-progress-timeout',
        cwd: tmpDir,
        timeoutMs: 1_000,
      });
      assert.equal(realTimeout.isError, true);
      assert.equal(realTimeout.result.status, 'timeout');
      assert.match(realTimeout.result.error ?? '', /^Execution timed out after 1000ms:/);
      assert.match(realTimeout.result.error ?? '', /codex_models_manager/);
      assert.match(realTimeout.result.output, /\[Last progress\] tool:read_patch/);
      assert.match(realTimeout.result.output, /\[timeout\] Execution timed out after 1000ms/);

      // 4. Parent explicit timeoutMs=1000 does NOT kill parent while child sleeps 1200ms via peer_dispatch + peer_wait,
      //    and child's 3-line text reply is parsed as structured_text handoff
      const parentFlow = await router.dispatchBot({
        botId: leadBot.id,
        task: 'async-parent-flow',
        cwd: tmpDir,
        timeoutMs: 1_000,
      });
      assert.equal(parentFlow.isError, false);
      assert.equal(parentFlow.result.status, 'completed');
      assert.equal(parentFlow.result.handoff?.summary, 'Parent collected: true:child-3line-ok');

      // 5. Parent exiting without awaiting peer_dispatch child automatically cancels the orphan child
      const orphanParent = await router.dispatchBot({
        botId: leadBot.id,
        task: 'parent-exits-leaving-orphan',
        cwd: tmpDir,
      });
      assert.equal(orphanParent.result.status, 'completed');
      assert.equal(orphanAborted, true);
      const orphanChildren = await router.getChildRuns(orphanParent.result.runId);
      assert.equal(orphanChildren.length, 1);
      assert.equal(orphanChildren[0]?.botId, peerWorker.id);
      assert.equal(orphanChildren[0]?.status, 'cancelled');
    } finally {
      releaseOrphanChild?.();
      router.shutdown();
    }
  });

  it('persists discovered agent options across router instances and preserves cache on failed refresh', async () => {
    const store1 = new BotStore({ dataDir: tmpDir });
    const registry1 = new AdapterRegistry();
    let piCalls = 0;
    let codexCalls = 0;
    let piOutcome: { kind: 'ok'; id: string } | { kind: 'error'; msg: string } | { kind: 'empty' } | { kind: 'throw'; msg: string } = {
      kind: 'ok',
      id: 'pi-model-v1',
    };

    const makeOptionsAdapter = (agent: AgentType, onDiscover: () => Promise<AgentOptionsCatalog>): AgentAdapter => ({
      ...createMockAdapter(agent),
      discoverOptions: onDiscover,
    });

    registry1.register(
      makeOptionsAdapter('pi', async () => {
        piCalls += 1;
        if (piOutcome.kind === 'throw') throw new Error(piOutcome.msg);
        if (piOutcome.kind === 'error') {
          return {
            agent: 'pi',
            source: 'pi --list-models',
            models: [],
            supportsReasoningEffort: true,
            supportsSpeedMode: false,
            error: piOutcome.msg,
          };
        }
        if (piOutcome.kind === 'empty') {
          return {
            agent: 'pi',
            source: 'pi --list-models',
            models: [],
            supportsReasoningEffort: true,
            supportsSpeedMode: false,
          };
        }
        return {
          agent: 'pi',
          source: 'pi --list-models',
          models: [{ id: piOutcome.id, label: piOutcome.id }],
          supportsReasoningEffort: true,
          supportsSpeedMode: false,
        };
      }),
    );
    registry1.register(
      makeOptionsAdapter('codex', async () => {
        codexCalls += 1;
        return {
          agent: 'codex',
          source: '~/.codex/models_cache.json',
          models: [{ id: 'codex-model-v1', label: 'codex-model-v1' }],
          supportsReasoningEffort: true,
          supportsSpeedMode: true,
        };
      }),
    );

    const router1 = new BotRouter({ store: store1, registry: registry1 });
    try {
      // 1. First fetch for pi probes once and persists to disk
      const [piFirst] = await router1.getAgentOptions('pi', false);
      assert.equal(piCalls, 1);
      assert.deepEqual(piFirst.models.map((m) => m.id), ['pi-model-v1']);

      // 2. Second fetch on same router reuses cache
      const [piSecond] = await router1.getAgentOptions('pi', false);
      assert.equal(piCalls, 1);
      assert.deepEqual(piSecond.models.map((m) => m.id), ['pi-model-v1']);

      // 3. Switching to codex probes codex once without overwriting pi
      const [codexFirst] = await router1.getAgentOptions('codex', false);
      assert.equal(codexCalls, 1);
      assert.deepEqual(codexFirst.models.map((m) => m.id), ['codex-model-v1']);
    } finally {
      router1.shutdown();
    }

    // 4. Fresh router + store instance (simulates restart / >60s idle / reopen) still skips probing,
    //    and a direct refresh=true failure on cold memory still recovers previous catalog from disk
    const store2 = new BotStore({ dataDir: tmpDir });
    const router2 = new BotRouter({ store: store2, registry: registry1 });
    try {
      piOutcome = { kind: 'throw', msg: '' };
      const [piColdRefreshFail] = await router2.getAgentOptions('pi', true);
      assert.equal(piCalls, 2);
      assert.equal(piColdRefreshFail.error, 'Error');
      assert.deepEqual(piColdRefreshFail.models.map((m) => m.id), ['pi-model-v1']);

      const [piFromDisk] = await router2.getAgentOptions('pi', false);
      const [codexFromDisk] = await router2.getAgentOptions('codex', false);
      assert.equal(piCalls, 2);
      assert.equal(codexCalls, 1);
      assert.deepEqual(piFromDisk.models.map((m) => m.id), ['pi-model-v1']);
      assert.deepEqual(codexFromDisk.models.map((m) => m.id), ['codex-model-v1']);

      // 5. Failed refresh (adapter error, empty list, or throw) preserves cached catalog in memory & disk
      piOutcome = { kind: 'error', msg: 'cli auth expired' };
      const [piErrRefresh] = await router2.getAgentOptions('pi', true);
      assert.equal(piCalls, 3);
      assert.equal(piErrRefresh.error, 'cli auth expired');
      assert.deepEqual(piErrRefresh.models.map((m) => m.id), ['pi-model-v1']);

      piOutcome = { kind: 'empty' };
      const [piEmptyRefresh] = await router2.getAgentOptions('pi', true);
      assert.equal(piCalls, 4);
      assert.equal(piEmptyRefresh.error, 'Refresh returned no models');
      assert.deepEqual(piEmptyRefresh.models.map((m) => m.id), ['pi-model-v1']);

      piOutcome = { kind: 'throw', msg: 'spawn ENOENT' };
      const [piThrowRefresh] = await router2.getAgentOptions('pi', true);
      assert.equal(piCalls, 5);
      assert.equal(piThrowRefresh.error, 'spawn ENOENT');
      assert.deepEqual(piThrowRefresh.models.map((m) => m.id), ['pi-model-v1']);

      const [piStillCached] = await router2.getAgentOptions('pi', false);
      assert.equal(piCalls, 5);
      assert.equal(piStillCached.error, undefined);
      assert.deepEqual(piStillCached.models.map((m) => m.id), ['pi-model-v1']);

      // 6. Successful refresh overwrites memory and disk cache
      piOutcome = { kind: 'ok', id: 'pi-model-v2' };
      const [piUpdated] = await router2.getAgentOptions('pi', true);
      assert.equal(piCalls, 6);
      assert.equal(piUpdated.error, undefined);
      assert.deepEqual(piUpdated.models.map((m) => m.id), ['pi-model-v2']);
      assert.deepEqual((await store2.getAgentOptionsCatalog('pi'))?.models.map((m) => m.id), ['pi-model-v2']);
    } finally {
      router2.shutdown();
    }
  });

  it('deduplicates concurrent initial option probes and ignores stale responses during concurrent refresh', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    const registry = new AdapterRegistry();
    let opencodeCalls = 0;
    const firstProbeStarted = Promise.withResolvers<void>();
    const secondProbeStarted = Promise.withResolvers<void>();
    const firstProbeGate = Promise.withResolvers<void>();
    const secondProbeGate = Promise.withResolvers<void>();

    registry.register({
      ...createMockAdapter('opencode'),
      async discoverOptions() {
        opencodeCalls += 1;
        if (opencodeCalls === 1) {
          firstProbeStarted.resolve();
          await firstProbeGate.promise;
          return {
            agent: 'opencode',
            source: 'opencode models',
            models: [{ id: 'stale-v1', label: 'stale-v1' }],
            supportsReasoningEffort: false,
            supportsSpeedMode: false,
          };
        }
        secondProbeStarted.resolve();
        await secondProbeGate.promise;
        return {
          agent: 'opencode',
          source: 'opencode models',
          models: [{ id: 'fresh-v2', label: 'fresh-v2' }],
          supportsReasoningEffort: false,
          supportsSpeedMode: false,
        };
      },
    });

    const router = new BotRouter({ store, registry });
    try {
      // Concurrent refresh=false calls share one in-flight probe
      const p1 = router.getAgentOptions('opencode', false);
      const p2 = router.getAgentOptions('opencode', false);
      // Concurrent refresh=true supersedes the earlier in-flight probe via optionsFetchSeq
      const pRefresh = router.getAgentOptions('opencode', true);
      await Promise.all([firstProbeStarted.promise, secondProbeStarted.promise]);
      assert.equal(opencodeCalls, 2);

      // Finish refresh=true first, then let stale probe settle
      secondProbeGate.resolve();
      const [refreshed] = await pRefresh;
      assert.deepEqual(refreshed.models.map((m) => m.id), ['fresh-v2']);

      firstProbeGate.resolve();
      await Promise.all([p1, p2]);

      const [finalCached] = await router.getAgentOptions('opencode', false);
      assert.equal(opencodeCalls, 2);
      assert.deepEqual(finalCached.models.map((m) => m.id), ['fresh-v2']);
      assert.deepEqual((await store.getAgentOptionsCatalog('opencode'))?.models.map((m) => m.id), ['fresh-v2']);
    } finally {
      router.shutdown();
    }
  });

  it('marks run as failed when child calls submit_handoff(failed) and exits with code 0', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    const bot = await store.createBot({
      id: 'bridge-worker',
      name: 'Bridge Worker',
      agent: 'codex',
      permissionMode: 'full',
      routingPrompt: 'Worker',
      enabled: true,
      timeoutMs: 10_000,
    });

    const registry = new AdapterRegistry();
    registry.register({
      ...createMockAdapter('codex'),
      mcpBridgeModes: ['full'],
      async execute(_bot, req) {
        assert.ok(req.mcpBridge);
        const client = new Client({ name: 'test-child', version: '1.0.0' });
        const transport = new StreamableHTTPClientTransport(new URL(req.mcpBridge.url), {
          requestInit: {
            headers: {
              Authorization: `Bearer ${req.mcpBridge.token}`,
            },
          },
        });
        await client.connect(transport);
        try {
          const res = await client.callTool({
            name: 'submit_handoff',
            arguments: {
              status: 'failed',
              summary: 'Verification failed',
              unblock: 'Fix failing assertion in auth.ts',
            },
          });
          assert.notEqual(res.isError, true);
        } finally {
          await client.close();
        }
        return {
          status: 'completed',
          output: 'Process exited normally after reporting failure.',
          stderr: '',
          exitCode: 0,
          commandPreview: 'codex exec',
          enforcementNote: 'codex:full',
        };
      },
    });

    const router = new BotRouter({ store, registry });
    try {
      const { result } = await router.dispatchBot({ botId: bot.id, task: 'Run check', cwd: tmpDir, waitMs: 5_000 });
      assert.equal(result.status, 'failed');
      const stored = await store.getRun(result.runId);
      assert.equal(stored?.status, 'failed');
      assert.equal(stored?.error, 'Fix failing assertion in auth.ts');
    } finally {
      router.shutdown();
    }
  });

  it('does not double-wait or disk-poll in waitForRun for an active in-process run', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    const bot = await store.createBot({
      id: 'slow-worker',
      name: 'Slow Worker',
      agent: 'pi',
      permissionMode: 'plan',
      routingPrompt: 'Slow',
      enabled: true,
      timeoutMs: 30_000,
    });

    const releaseGate = Promise.withResolvers<void>();
    const registry = new AdapterRegistry();
    registry.register({
      ...createMockAdapter('pi'),
      async execute() {
        await releaseGate.promise;
        return { status: 'completed', output: 'done', stderr: '', exitCode: 0, commandPreview: 'pi -p', enforcementNote: 'pi:plan' };
      },
    });

    const origGetRun = store.getRun.bind(store);
    let getRunCalls = 0;
    store.getRun = (async (id: string) => {
      getRunCalls += 1;
      return origGetRun(id);
    }) as typeof store.getRun;

    const router = new BotRouter({ store, registry });
    try {
      const { result: started } = await router.dispatchBot({ botId: bot.id, task: 'Wait', cwd: tmpDir, waitMs: 0 });
      assert.equal(started.status, 'running');
      getRunCalls = 0;

      const t0 = Date.now();
      const waited = await router.waitForRun(started.runId, 120);
      const elapsed = Date.now() - t0;

      assert.equal(waited?.status, 'running');
      assert.equal(getRunCalls, 1);
      assert.ok(elapsed >= 100 && elapsed < 220, `expected single ~120ms wait, got ${elapsed}ms`);

      const ac = new AbortController();
      setTimeout(() => ac.abort(), 30).unref();
      const tAbort = Date.now();
      const abortedWait = await router.waitForRun(started.runId, 2_000, ac.signal);
      const abortElapsed = Date.now() - tAbort;
      assert.equal(abortedWait?.status, 'running');
      assert.ok(abortElapsed < 250, `expected early abort return, got ${abortElapsed}ms`);
    } finally {
      releaseGate.resolve();
      await delay(20);
      router.shutdown();
    }
  });

  it('strips inherited ZEROGROK_* peer/bridge env vars for non-peerCliEnabled child runs while keeping bridge env', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    const planBot = await store.createBot({
      id: 'isolated-plan',
      name: 'Isolated Plan',
      agent: 'pi',
      permissionMode: 'plan',
      routingPrompt: 'Read only',
      enabled: true,
      timeoutMs: 10_000,
    });
    const bridgeBot = await store.createBot({
      id: 'bridged-codex',
      name: 'Bridged Codex',
      agent: 'codex',
      permissionMode: 'full',
      routingPrompt: 'Full worker',
      enabled: true,
      timeoutMs: 10_000,
    });

    const prevEnv: Record<string, string | undefined> = {
      ZEROGROK_CALLER_BOT_ID: process.env.ZEROGROK_CALLER_BOT_ID,
      ZEROGROK_CALL_DEPTH: process.env.ZEROGROK_CALL_DEPTH,
      ZEROGROK_CALL_CHAIN: process.env.ZEROGROK_CALL_CHAIN,
      ZEROGROK_BRIDGE_TOKEN: process.env.ZEROGROK_BRIDGE_TOKEN,
    };
    process.env.ZEROGROK_CALLER_BOT_ID = 'parent-admin';
    process.env.ZEROGROK_CALL_DEPTH = '1';
    process.env.ZEROGROK_CALL_CHAIN = 'parent-admin';
    process.env.ZEROGROK_BRIDGE_TOKEN = 'parent-secret-token';

    let seenPlanEnv: Record<string, string | undefined> | undefined;
    let seenBridgeSpec: CommandSpec | undefined;
    const registry = new AdapterRegistry();
    registry.register({
      ...createMockAdapter('pi'),
      async execute(_bot, req, runner) {
        assert.ok(runner);
        const res = await runner({
          cmd: process.execPath,
          args: ['-e', 'process.stdout.write(JSON.stringify({ caller: process.env.ZEROGROK_CALLER_BOT_ID ?? null, token: process.env.ZEROGROK_BRIDGE_TOKEN ?? null, child: process.env.ZEROGROK_CHILD_RUN ?? null }))'],
          cwd: req.cwd,
        });
        seenPlanEnv = JSON.parse(res.stdout);
        return { status: 'completed', output: 'ok', stderr: '', exitCode: 0, commandPreview: 'pi -p', enforcementNote: 'pi:plan' };
      },
    });
    registry.register({
      ...createMockAdapter('codex'),
      mcpBridgeModes: ['full'],
      async execute(_bot, req, runner) {
        assert.ok(req.mcpBridge);
        assert.ok(runner);
        await runner({
          cmd: process.execPath,
          args: ['-e', 'process.stdout.write(JSON.stringify({ caller: process.env.ZEROGROK_CALLER_BOT_ID ?? null, token: process.env.ZEROGROK_BRIDGE_TOKEN ?? null }))'],
          cwd: req.cwd,
          env: { [req.mcpBridge.tokenEnvVar]: req.mcpBridge.token },
        });
        return { status: 'completed', output: 'ok', stderr: '', exitCode: 0, commandPreview: 'codex exec', enforcementNote: 'codex:full' };
      },
    });

    const spyRunner = async (spec: CommandSpec) => {
      if (spec.env?.ZEROGROK_BRIDGE_TOKEN) {
        seenBridgeSpec = spec;
      }
      return defaultCommandRunner(spec);
    };

    const router = new BotRouter({ store, registry, runner: spyRunner });
    try {
      const { result: resPlan } = await router.dispatchBot({
        botId: planBot.id,
        task: 'Check env isolation',
        cwd: tmpDir,
        allowPeerCalls: false,
        waitMs: 5_000,
      });
      assert.equal(resPlan.status, 'completed');
      assert.deepEqual(seenPlanEnv, { caller: null, token: null, child: '1' });

      const { result: resBridge } = await router.dispatchBot({
        botId: bridgeBot.id,
        task: 'Check bridge env',
        cwd: tmpDir,
        waitMs: 5_000,
      });
      assert.equal(resBridge.status, 'completed');
      assert.ok(seenBridgeSpec);
      assert.ok(seenBridgeSpec.unsetEnv?.includes('ZEROGROK_CALLER_BOT_ID'));
      assert.equal(seenBridgeSpec.unsetEnv?.includes('ZEROGROK_BRIDGE_TOKEN'), false);
    } finally {
      router.shutdown();
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('cancels a single run, an entire rootRunId tree, zombie disk runs, and idempotently reports alreadyTerminal', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    const parentBot = await store.createBot({
      id: 'cancel-parent',
      name: 'Cancel Parent',
      agent: 'pi',
      permissionMode: 'plan',
      routingPrompt: 'Parent',
      timeoutMs: 30_000,
    });
    const childBot = await store.createBot({
      id: 'cancel-child',
      name: 'Cancel Child',
      agent: 'codex',
      permissionMode: 'plan',
      routingPrompt: 'Child',
      timeoutMs: 30_000,
    });

    const parentGate = Promise.withResolvers<void>();
    const childGate = Promise.withResolvers<void>();
    let parentAborted = false;
    let childAborted = false;

    const registry = new AdapterRegistry();
    registry.register({
      ...createMockAdapter('pi'),
      async execute(_bot, req) {
        req.signal?.addEventListener('abort', () => {
          parentAborted = true;
          parentGate.resolve();
        }, { once: true });
        await parentGate.promise;
        return {
          status: parentAborted ? 'cancelled' : 'completed',
          output: parentAborted ? 'cancelled' : 'ok',
          stderr: '',
          exitCode: null,
          commandPreview: 'pi -p',
          enforcementNote: 'pi:plan',
        };
      },
    });
    registry.register({
      ...createMockAdapter('codex'),
      async execute(_bot, req) {
        req.signal?.addEventListener('abort', () => {
          childAborted = true;
          childGate.resolve();
        }, { once: true });
        await childGate.promise;
        return {
          status: childAborted ? 'cancelled' : 'completed',
          output: childAborted ? 'cancelled' : 'ok',
          stderr: '',
          exitCode: null,
          commandPreview: 'codex exec',
          enforcementNote: 'codex:plan',
        };
      },
    });

    const router = new BotRouter({ store, registry });
    try {
      const { result: pRun } = await router.dispatchBot({ botId: parentBot.id, task: 'Parent task', cwd: tmpDir, waitMs: 0 });
      const { result: cRun } = await router.dispatchBot({
        botId: childBot.id,
        task: 'Child task',
        cwd: tmpDir,
        waitMs: 0,
        parentRunId: pRun.runId,
        rootRunId: pRun.runId,
      });

      // Single-node cancel only stops the child, leaving parent running
      const singleCancel = await router.cancelRun({ runId: cRun.runId, cascade: false });
      assert.equal(singleCancel.cancelled, true);
      assert.equal(singleCancel.cascade, false);
      assert.deepEqual(singleCancel.cancelledRunIds, [cRun.runId]);
      assert.equal(childAborted, true);
      assert.equal(parentAborted, false);
      assert.equal((await store.getRun(cRun.runId))?.status, 'cancelled');
      assert.equal((await store.getRun(pRun.runId))?.status, 'running');

      // Idempotent cancel on already-terminal run
      const repeatCancel = await router.cancelRun({ runId: cRun.runId, cascade: false });
      assert.equal(repeatCancel.cancelled, false);
      assert.equal(repeatCancel.alreadyTerminal, true);
      assert.deepEqual(repeatCancel.cancelledRunIds, []);

      // Cascade cancel on parent stops the remaining tree
      const treeCancel = await router.cancelRun({ runId: pRun.runId, cascade: true });
      assert.equal(treeCancel.cancelled, true);
      assert.equal(treeCancel.cascade, true);
      assert.deepEqual(treeCancel.cancelledRunIds, [pRun.runId]);
      assert.equal(parentAborted, true);
      assert.equal((await store.getRun(pRun.runId))?.status, 'cancelled');

      // Stale cross-process disk running record with dead pid is marked cancelled
      await store.appendRun({
        runId: 'zombie-disk-run',
        botId: parentBot.id,
        botName: parentBot.name,
        agent: parentBot.agent,
        permissionMode: parentBot.permissionMode,
        cwd: tmpDir,
        task: 'Zombie',
        status: 'running',
        exitCode: null,
        output: '',
        commandPreview: 'pi -p',
        startedAt: new Date(Date.now() - 60_000).toISOString(),
        pid: 999_999_99,
      });
      const zombieCancel = await router.cancelRun({ runId: 'zombie-disk-run' });
      assert.equal(zombieCancel.cancelled, true);
      assert.deepEqual(zombieCancel.cancelledRunIds, ['zombie-disk-run']);
      assert.equal((await store.getRun('zombie-disk-run'))?.status, 'cancelled');

      await assert.rejects(router.cancelRun({ runId: 'missing-run' }), /not found/i);
    } finally {
      parentGate.resolve();
      childGate.resolve();
      router.shutdown();
    }
  });

  it('retries a failed run preserving task/cwd, supporting botIdOverride, and rejecting still-running runs', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    const botA = await store.createBot({
      id: 'retry-a',
      name: 'Retry A',
      agent: 'pi',
      permissionMode: 'plan',
      routingPrompt: 'A',
    });
    const botB = await store.createBot({
      id: 'retry-b',
      name: 'Retry B',
      agent: 'codex',
      permissionMode: 'plan',
      routingPrompt: 'B',
    });

    const runningGate = Promise.withResolvers<void>();
    const registry = new AdapterRegistry();
    registry.register({
      ...createMockAdapter('pi'),
      async execute(_bot, req) {
        if (req.task === 'Hold') {
          req.signal?.addEventListener('abort', () => runningGate.resolve(), { once: true });
          await runningGate.promise;
          return { status: 'cancelled', output: 'held', stderr: '', exitCode: null, commandPreview: 'pi -p', enforcementNote: 'pi:plan' };
        }
        return { status: 'failed', output: '', stderr: 'rate limit', exitCode: 1, commandPreview: 'pi -p', enforcementNote: 'pi:plan' };
      },
    });
    registry.register({
      ...createMockAdapter('codex'),
      async execute(_bot, req) {
        return {
          status: 'completed',
          output: `Retried:${req.task}@${req.cwd}`,
          stderr: '',
          exitCode: 0,
          commandPreview: 'codex exec',
          enforcementNote: 'codex:plan',
        };
      },
    });

    const router = new BotRouter({ store, registry });
    try {
      const { result: failedRun } = await router.dispatchBot({
        botId: botA.id,
        task: 'Fix auth bug',
        cwd: tmpDir,
        waitMs: 5_000,
      });
      assert.equal(failedRun.status, 'failed');

      const retried = await router.retryRun({
        runId: failedRun.runId,
        botIdOverride: botB.id,
        waitMs: 5_000,
      });
      assert.equal(retried.isError, false);
      assert.equal(retried.retriedFromRunId, failedRun.runId);
      assert.equal(retried.result.botId, botB.id);
      assert.equal(retried.result.status, 'completed');
      assert.match(retried.result.output, /Retried:Fix auth bug@/);
      const storedRetry = await store.getRun(retried.result.runId);
      assert.equal(storedRetry?.retriedFromRunId, failedRun.runId);

      const { result: activeRun } = await router.dispatchBot({
        botId: botA.id,
        task: 'Hold',
        cwd: tmpDir,
        waitMs: 0,
      });
      await assert.rejects(router.retryRun({ runId: activeRun.runId }), /still running/i);
      await router.cancelRun({ runId: activeRun.runId });

      // Unattributed failed run stays unattributed when retried without cwdOverride,
      // and attributes normally when cwdOverride is explicitly provided.
      const { result: unattrFailed } = await router.dispatchBot({
        botId: botA.id,
        task: 'Unattributed task',
        waitMs: 5_000,
      });
      assert.equal((await store.getRun(unattrFailed.runId))?.projectUnattributed, true);

      const retriedUnattr = await router.retryRun({
        runId: unattrFailed.runId,
        botIdOverride: botB.id,
        waitMs: 5_000,
      });
      const storedUnattrRetry = await store.getRun(retriedUnattr.result.runId);
      assert.equal(storedUnattrRetry?.projectUnattributed, true);
      assert.equal(storedUnattrRetry?.projectId, undefined);

      const retriedExplicit = await router.retryRun({
        runId: unattrFailed.runId,
        botIdOverride: botB.id,
        cwdOverride: tmpDir,
        waitMs: 5_000,
      });
      const storedExplicitRetry = await store.getRun(retriedExplicit.result.runId);
      assert.equal(storedExplicitRetry?.projectUnattributed, undefined);
      assert.ok(storedExplicitRetry?.projectId);
    } finally {
      runningGate.resolve();
      router.shutdown();
    }
  });

  it('emits preflightWarnings on dispatchBot for unsupported options and resolves queryRunEvents for __unattributed__ and __all__', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    const bot = await store.createBot({
      id: 'agy-warn-bot',
      name: 'Agy Warn',
      agent: 'antigravity',
      permissionMode: 'plan',
      contextWindow: '500k',
      speedMode: 'fast',
      allowedPeerIds: ['other-bot'],
      routingPrompt: 'warn',
    });
    const cleanBot = await store.createBot({
      id: 'pi-clean-bot',
      name: 'Pi Clean',
      agent: 'pi',
      permissionMode: 'plan',
      routingPrompt: 'clean',
    });

    const registry = new AdapterRegistry();
    registry.register({
      ...createMockAdapter('antigravity'),
      async execute() {
        return { status: 'completed', output: 'done', stderr: '', exitCode: 0, commandPreview: 'agy -p', enforcementNote: 'agy:plan' };
      },
    });
    registry.register({
      ...createMockAdapter('pi'),
      async execute() {
        return { status: 'completed', output: 'clean', stderr: '', exitCode: 0, commandPreview: 'pi -p', enforcementNote: 'pi:plan' };
      },
    });

    const router = new BotRouter({ store, registry });
    try {
      const { result: warned } = await router.dispatchBot({
        botId: bot.id,
        task: 'Unattributed with unsupported opts',
        waitMs: 5_000,
      });
      assert.equal(warned.status, 'completed');
      assert.equal(warned.preflightWarnings?.length, 3);

      const unattrEvs = await router.queryRunEvents({
        rootRunId: warned.runId,
        projectId: '__unattributed__',
      });
      assert.equal(unattrEvs.streams.length, 1);
      assert.ok(unattrEvs.streams[0].events.length >= 1);

      const allEvs = await router.queryRunEvents({
        rootRunId: warned.runId,
        projectId: '__all__',
      });
      assert.equal(allEvs.streams.length, 1);

      const { result: clean } = await router.dispatchBot({
        botId: cleanBot.id,
        task: 'Clean check',
        cwd: tmpDir,
        waitMs: 5_000,
      });
      assert.equal(clean.preflightWarnings, undefined);
    } finally {
      router.shutdown();
    }
  });

  it('protects idleTimeoutMs from OS sleep clock jumps while preserving real wake-state idle stalls', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    const bot = await store.createBot({
      id: 'sleep-guard-bot',
      name: 'Sleep Guard Bot',
      agent: 'pi',
      permissionMode: 'full',
      routingPrompt: 'Sleep guard',
    });

    let fakeNow = 1_000_000;
    const registry = new AdapterRegistry();
    registry.register({
      ...createMockAdapter('pi'),
      async execute(_bot, req, runner) {
        if (req.task === 'sleep-then-complete') {
          await new Promise((r) => setTimeout(r, 40));
          // Simulate a 450s OS sleep clock jump far exceeding idleTimeoutMs=150
          fakeNow += 450_000;
          await new Promise((r) => setTimeout(r, 45));
          // Wake-up recovery emits stdout within postWakeGraceMs
          await runner!({ cmd: process.execPath, args: ['-e', 'console.log("WOKEN_OK")'], cwd: req.cwd, signal: req.signal });
          return { status: 'completed', output: 'WOKEN_OK', stderr: '', exitCode: 0, commandPreview: 'pi -p', enforcementNote: 'pi:full' };
        }
        // Sleep jump followed by genuine silence past postWakeGraceMs
        await new Promise((r) => setTimeout(r, 40));
        fakeNow += 450_000;
        await new Promise((_, reject) => {
          const onAbort = () => reject(new Error('Aborted'));
          if (req.signal?.aborted) onAbort();
          else req.signal?.addEventListener('abort', onAbort, { once: true });
        });
        return { status: 'failed', output: '', stderr: '', exitCode: 1, commandPreview: 'pi -p', enforcementNote: 'pi:full' };
      },
    });

    const router = new BotRouter({
      store,
      registry,
      idleWatchdogTickMs: 80,
      idleSleepJumpThresholdMs: 200,
      idlePostWakeGraceMs: 300,
      now: () => fakeNow,
      zerogrokd: false,
    });
    const bump = setInterval(() => {
      fakeNow += 40;
    }, 40);
    bump.unref();
    try {
      const woken = await router.dispatchBot({
        botId: bot.id,
        task: 'sleep-then-complete',
        cwd: tmpDir,
        timeoutMs: 0,
        idleTimeoutMs: 1000,
        waitMs: 5_000,
      });
      assert.equal(woken.result.status, 'completed');
      assert.match(woken.result.output, /WOKEN_OK/);

      const stalledAfterWake = await router.dispatchBot({
        botId: bot.id,
        task: 'sleep-then-real-stall',
        cwd: tmpDir,
        timeoutMs: 0,
        idleTimeoutMs: 1000,
        waitMs: 5_000,
      });
      assert.equal(stalledAfterWake.isError, true);
      assert.equal(stalledAfterWake.result.status, 'timeout');
      assert.match(stalledAfterWake.result.output, /Execution stalled with no stdout\/stderr activity for 1000ms/);
    } finally {
      clearInterval(bump);
      router.shutdown();
    }
  });

  it('cancels active runs globally or by projectId via cancelAllActiveRuns idempotently', async () => {
    const projA = path.join(tmpDir, 'proj-a');
    const projB = path.join(tmpDir, 'proj-b');
    await mkdir(projA, { recursive: true });
    await mkdir(projB, { recursive: true });

    const store = new BotStore({ dataDir: tmpDir });
    const bot = await store.createBot({
      id: 'bulk-cancel-bot',
      name: 'Bulk Cancel Bot',
      agent: 'pi',
      permissionMode: 'plan',
      routingPrompt: 'Hold',
    });

    const registry = new AdapterRegistry();
    registry.register({
      ...createMockAdapter('pi'),
      async execute(_bot, req) {
        await new Promise((_resolve, reject) => {
          const onAbort = () => reject(new Error('Aborted'));
          if (req.signal?.aborted) onAbort();
          else req.signal?.addEventListener('abort', onAbort, { once: true });
        });
        return { status: 'cancelled', output: '', stderr: '', exitCode: 1, commandPreview: 'pi -p', enforcementNote: 'pi:plan' };
      },
    });

    const router = new BotRouter({ store, registry, zerogrokd: false });
    try {
      const runA = await router.dispatchBot({ botId: bot.id, task: 'Hang A', cwd: projA, waitMs: 0 });
      const runB = await router.dispatchBot({ botId: bot.id, task: 'Hang B', cwd: projB, waitMs: 0 });
      assert.equal(runA.result.status, 'running');
      assert.equal(runB.result.status, 'running');

      const scoped = await router.cancelAllActiveRuns({ projectId: projA });
      assert.equal(scoped.cancelled, true);
      assert.equal(scoped.all, true);
      assert.equal(scoped.projectId, realpathSync(projA));
      assert.deepEqual(scoped.cancelledRunIds, [runA.result.runId]);
      assert.equal((await store.getRun(runA.result.runId))?.status, 'cancelled');
      assert.equal((await store.getRun(runB.result.runId))?.status, 'running');

      const all = await router.cancelAllActiveRuns();
      assert.equal(all.cancelled, true);
      assert.deepEqual(all.cancelledRunIds, [runB.result.runId]);
      assert.equal((await store.getRun(runB.result.runId))?.status, 'cancelled');

      const idempotent = await router.cancelAllActiveRuns();
      assert.equal(idempotent.cancelled, false);
      assert.equal(idempotent.alreadyTerminal, true);
      assert.deepEqual(idempotent.cancelledRunIds, []);
    } finally {
      router.shutdown();
    }
  });

  it('persists deduplicated fromRunIds and peerReadRunIds across peer_call, peer_dispatch, and peer_read', async (t) => {
    const store = new BotStore({ dataDir: tmpDir });
    const leadBot = await store.createBot({
      id: 'prov-lead',
      name: 'Provenance Lead',
      agent: 'pi',
      routingPrompt: 'Lead orchestration',
      permissionMode: 'full',
    });
    const workerBot = await store.createBot({
      id: 'prov-worker',
      name: 'Provenance Worker',
      agent: 'codex',
      routingPrompt: 'Worker execution',
      permissionMode: 'plan',
    });

    const leadBridgeReady = Promise.withResolvers<AdapterMcpBridgeSpec>();
    const finishLead = Promise.withResolvers<void>();
    const registry = new AdapterRegistry();
    registry.register({
      ...createMockAdapter('pi'),
      mcpBridgeModes: ['full'],
      async execute(_bot, req) {
        if (!req.mcpBridge) throw new Error('Expected MCP bridge for lead bot');
        leadBridgeReady.resolve(req.mcpBridge);
        await finishLead.promise;
        return {
          status: 'completed',
          output: 'lead finished',
          stderr: '',
          exitCode: 0,
          commandPreview: 'pi --mode full',
          enforcementNote: 'mock:full',
        };
      },
    });
    registry.register({
      ...createMockAdapter('codex', {
        exec: async (req) => ({
          status: 'completed',
          output: `worker-output:${req.task}`,
          stderr: '',
          exitCode: 0,
          commandPreview: 'codex --mode agent',
          enforcementNote: 'mock:agent',
        }),
      }),
    });

    const router = new BotRouter({ store, registry, zerogrokd: false });
    const client = new Client({ name: 'provenance-test', version: '1.0.0' });
    try {
      const leadRes = await router.dispatchBot({
        botId: leadBot.id,
        task: 'Coordinate provenance check',
        cwd: tmpDir,
        waitMs: 0,
      });
      const leadRunId = leadRes.result.runId;
      const bridgeSpec = await leadBridgeReady.promise;

      await client.connect(
        new StreamableHTTPClientTransport(new URL(bridgeSpec.url), {
          requestInit: { headers: { Authorization: `Bearer ${bridgeSpec.token}` } },
        }),
      );

      const seed1 = (
        await client.callTool({
          name: 'peer_call',
          arguments: { botId: workerBot.id, task: 'seed-1' },
        })
      ).structuredContent as { runId: string; status: string };
      assert.equal(seed1.status, 'completed');

      const seed2 = (
        await client.callTool({
          name: 'peer_call',
          arguments: { botId: workerBot.id, task: 'seed-2' },
        })
      ).structuredContent as { runId: string; status: string };
      assert.equal(seed2.status, 'completed');

      // peer_call persists trimmed & deduplicated fromRunIds
      const fromCall = (
        await client.callTool({
          name: 'peer_call',
          arguments: {
            botId: workerBot.id,
            task: 'from-call',
            fromRunIds: [` ${seed1.runId} `, seed1.runId, seed2.runId],
          },
        })
      ).structuredContent as { runId: string; status: string };
      assert.equal(fromCall.status, 'completed');
      const reloadedStore = new BotStore({ dataDir: tmpDir });
      assert.deepEqual((await reloadedStore.getRun(fromCall.runId))?.fromRunIds, [
        seed1.runId,
        seed2.runId,
      ]);

      // peer_dispatch persists deduplicated fromRunIds and excludes self runId
      const selfChildId = '00000000-0000-4000-8000-000000000099';
      const origRandomUUID = crypto.randomUUID.bind(crypto);
      let usedFixedUuid = false;
      const uuidMock = t.mock.method(crypto, 'randomUUID', () => {
        if (!usedFixedUuid) {
          usedFixedUuid = true;
          return selfChildId;
        }
        return origRandomUUID();
      });
      const dispatchedRes = await client.callTool({
        name: 'peer_dispatch',
        arguments: {
          botId: workerBot.id,
          task: 'from-dispatch',
          fromRunIds: [selfChildId, seed2.runId, ` ${seed1.runId} `, seed2.runId],
        },
      });
      uuidMock.mock.restore();
      assert.equal(dispatchedRes.isError, undefined);
      const dispatched = dispatchedRes.structuredContent as { runId: string };
      assert.equal(dispatched.runId, selfChildId);

      const waited = await client.callTool({
        name: 'peer_wait',
        arguments: { runIds: [selfChildId], waitMs: 5_000 },
      });
      assert.equal(waited.isError, undefined);
      assert.deepEqual((await reloadedStore.getRun(selfChildId))?.fromRunIds, [
        seed2.runId,
        seed1.runId,
      ]);

      // peer_read records unique target runIds on caller, skips self-read, and returns intact slices
      const read1a = await client.callTool({
        name: 'peer_read',
        arguments: { runId: seed1.runId, offset: 0, limit: 13 },
      });
      assert.equal(read1a.isError, undefined);
      assert.equal((read1a.structuredContent as { text: string }).text, 'worker-output');

      const read1b = await client.callTool({
        name: 'peer_read',
        arguments: { runId: seed1.runId, offset: 13, limit: 100 },
      });
      assert.equal(read1b.isError, undefined);
      assert.equal((read1b.structuredContent as { text: string }).text, ':seed-1');

      const read2 = await client.callTool({
        name: 'peer_read',
        arguments: { runId: seed2.runId },
      });
      assert.equal(read2.isError, undefined);
      assert.equal((read2.structuredContent as { text: string }).text, 'worker-output:seed-2');

      // Reading own run output must succeed without recording self runId
      const readSelf = await client.callTool({
        name: 'peer_read',
        arguments: { runId: leadRunId },
      });
      assert.equal(readSelf.isError, undefined);
      assert.deepEqual((await reloadedStore.getRun(leadRunId))?.peerReadRunIds, [
        seed1.runId,
        seed2.runId,
      ]);

      // Best-effort provenance persistence failure must not break peer_read return payload
      const origUpdateRun = store.updateRun.bind(store);
      store.updateRun = async () => {
        throw new Error('simulated store write failure');
      };
      try {
        const readDuringErr = await client.callTool({
          name: 'peer_read',
          arguments: { runId: fromCall.runId },
        });
        assert.equal(readDuringErr.isError, undefined);
        assert.equal((readDuringErr.structuredContent as { text: string }).text, 'worker-output:from-call');
      } finally {
        store.updateRun = origUpdateRun;
      }

      finishLead.resolve();
      const settledLead = await router.waitForRun(leadRunId, 5_000);
      assert.equal(settledLead?.status, 'completed');
      assert.deepEqual((await reloadedStore.getRun(leadRunId))?.peerReadRunIds, [
        seed1.runId,
        seed2.runId,
      ]);
    } finally {
      finishLead.resolve();
      await client.close().catch(() => {});
      await router.cancelActiveRunsForReload();
    }
  });

  it('keeps BotRunRecordSchema backward-compatible with legacy records lacking fromRunIds and peerReadRunIds', () => {
    const legacyRecord = {
      runId: 'legacy-run-1',
      botId: 'legacy-bot',
      botName: 'Legacy Bot',
      agent: 'pi',
      permissionMode: 'plan',
      cwd: tmpDir,
      task: 'Inspect repo',
      status: 'completed',
      exitCode: 0,
      output: 'ok',
      commandPreview: 'pi --mode plan',
      startedAt: '2026-11-29T10:00:00.000Z',
      finishedAt: '2026-11-29T10:00:05.000Z',
      durationMs: 5000,
    };
    const parsed = BotRunRecordSchema.safeParse(legacyRecord);
    assert.equal(parsed.success, true);
    assert.equal(parsed.data.fromRunIds, undefined);
    assert.equal(parsed.data.peerReadRunIds, undefined);

    const tooManyFrom = BotRunRecordSchema.safeParse({
      ...legacyRecord,
      fromRunIds: ['r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7'],
    });
    assert.equal(tooManyFrom.success, false);

    const tooManyReads = BotRunRecordSchema.safeParse({
      ...legacyRecord,
      peerReadRunIds: Array.from({ length: 17 }, (_, i) => `r-${i}`),
    });
    assert.equal(tooManyReads.success, false);
  });

  it('injects text zerogrok-handoff contract on top-level non-chat non-bridge runs while keeping chat clean', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    const registry = new AdapterRegistry();
    const capturedContexts = new Map<string, string | undefined>();
    const baseAgy = createMockAdapter('antigravity');
    registry.register({
      ...baseAgy,
      async execute(bot, req) {
        capturedContexts.set(bot.id, req.context);
        return {
          status: 'completed',
          output: '```zerogrok-handoff\n{"status":"done","summary":"Reviewed cleanly","artifacts":[],"evidence":["rg -> 0"]}\n```',
          stderr: '',
          exitCode: 0,
          commandPreview: 'agy -p',
          enforcementNote: `agy:${bot.permissionMode}`,
        };
      },
    });
    const router = new BotRouter({ store, registry, zerogrokd: false });
    const planBot = await store.createBot({
      id: 'agy-plan-solo',
      name: 'Agy Plan Solo',
      agent: 'antigravity',
      permissionMode: 'plan',
      allowedPeerIds: [],
      routingPrompt: 'Read-only review',
    });
    const fullSoloBot = await store.createBot({
      id: 'agy-full-solo',
      name: 'Agy Full Solo',
      agent: 'antigravity',
      permissionMode: 'full',
      allowedPeerIds: [],
      routingPrompt: 'Tech writing',
    });
    const chatBot = await store.createBot({
      id: 'agy-chat-solo',
      name: 'Agy Chat Solo',
      agent: 'antigravity',
      permissionMode: 'chat',
      routingPrompt: 'Pure Q&A',
    });

    const planRes = await router.dispatchBot({ botId: planBot.id, task: 'Review diff', cwd: tmpDir });
    assert.equal(planRes.result.handoff?.source, 'structured_text');
    assert.match(capturedContexts.get(planBot.id) ?? '', /\[ZeroGrok Handoff Contract\]/);
    assert.match(capturedContexts.get(planBot.id) ?? '', /```zerogrok-handoff/);

    await router.dispatchBot({ botId: fullSoloBot.id, task: 'Write README', cwd: tmpDir });
    assert.match(capturedContexts.get(fullSoloBot.id) ?? '', /\[ZeroGrok Handoff Contract\]/);

    await router.dispatchBot({ botId: chatBot.id, task: 'Say hello', cwd: tmpDir });
    assert.doesNotMatch(capturedContexts.get(chatBot.id) ?? '', /\[ZeroGrok Handoff Contract\]/);
  });

  it('cancels all parallel roots, children, and stubborn SIGTERM-ignoring runs for one conversation without touching other conversations', {
    skip: process.platform === 'win32',
    timeout: 10_000,
  }, async (t) => {
    const store = new BotStore({ dataDir: tmpDir });
    const registry = new AdapterRegistry();
    const childHolders: Array<() => void> = [];
    const basePi = createMockAdapter('pi');
    registry.register({
      ...basePi,
      async execute(bot, req) {
        if (req.task === 'SIGKILL_DISK_FALLBACK') {
          return {
            status: 'completed',
            output: 'stub',
            stderr: '',
            exitCode: 0,
            commandPreview: 'node',
            enforcementNote: 'mock:full',
          };
        }
        return new Promise<ExecuteResult>((resolve) => {
          const done = (status: ExecuteResult['status'], output: string) =>
            resolve({
              status,
              output,
              stderr: '',
              exitCode: status === 'completed' ? 0 : null,
              commandPreview: 'pi',
              enforcementNote: `mock:${bot.permissionMode}`,
            });
          const onAbort = () => done('cancelled', 'cancelled-by-signal');
          req.signal?.addEventListener('abort', onAbort, { once: true });
          childHolders.push(() => {
            req.signal?.removeEventListener('abort', onAbort);
            done('completed', `finished:${req.task}`);
          });
        });
      },
    });

    const appDataDir = path.join(tmpDir, 'agy-app-data');
    const { ConversationRunIndex } = await import('../../../src/overview/conversation-runs.ts');
    const conversationIndex = new ConversationRunIndex({ appDataDir, rescanIntervalMs: 50 });
    const router = new BotRouter({ store, registry, zerogrokd: false, conversationIndex });
    t.after(async () => {
      for (const rel of childHolders) rel();
      await router.shutdownAsync();
    });

    const botA = await store.createBot({
      id: 'worker-a',
      name: 'Worker A',
      agent: 'pi',
      permissionMode: 'full',
      routingPrompt: 'Worker A',
    });
    const botB = await store.createBot({
      id: 'worker-b',
      name: 'Worker B',
      agent: 'pi',
      permissionMode: 'full',
      routingPrompt: 'Worker B',
    });

    const convA = 'conv-stop-a';
    const convB = 'conv-stop-b';
    const cwdA1 = path.join(tmpDir, 'cwd-a1');
    const cwdChildA1 = path.join(tmpDir, 'cwd-child-a1');
    const cwdA2 = path.join(tmpDir, 'cwd-a2');
    const cwdB = path.join(tmpDir, 'cwd-b');
    const cwdDisk = path.join(tmpDir, 'cwd-disk');
    await Promise.all([mkdir(cwdA1), mkdir(cwdChildA1), mkdir(cwdA2), mkdir(cwdB), mkdir(cwdDisk)]);

    const rootA1 = await router.dispatchBot({
      botId: botA.id,
      task: 'A1',
      cwd: cwdA1,
      conversationId: convA,
      waitMs: 10,
    });
    const childA1 = await router.dispatchBot({
      botId: botB.id,
      task: 'A1-child',
      cwd: cwdChildA1,
      parentRunId: rootA1.result.runId,
      rootRunId: rootA1.result.runId,
      callerBotId: botA.id,
      callDepth: 1,
      waitMs: 10,
    });
    // Simulate a detached/unattributed run whose conversationId is recovered via transcript.jsonl
    const rootA2 = await router.dispatchBot({
      botId: botA.id,
      task: 'A2-unattributed',
      cwd: cwdA2,
      waitMs: 10,
    });
    const transcriptDir = path.join(appDataDir, 'brain', convA, '.system_generated', 'logs');
    await mkdir(transcriptDir, { recursive: true });
    await writeFile(
      path.join(transcriptDir, 'transcript.jsonl'),
      JSON.stringify({
        tool_calls: [{ name: 'dispatch_bot', args: { botId: botA.id, cwd: cwdA2 } }],
      }) + '\n' +
      JSON.stringify({
        content: JSON.stringify({
          executedBy: 'external_cli',
          runId: rootA2.result.runId,
          rootRunId: rootA2.result.runId,
          botId: botA.id,
          agent: 'pi',
          permissionMode: 'full',
        }),
      }) + '\n',
      'utf8',
    );

    const rootB = await router.dispatchBot({
      botId: botB.id,
      task: 'B1-keep-running',
      cwd: cwdB,
      conversationId: convB,
      waitMs: 10,
    });

    // Spawn a real stubborn process that ignores SIGTERM and register it as a disk-only running record for convA.
    const stubborn = spawn(
      process.execPath,
      ['-e', "process.on('SIGTERM', () => {}); console.log('READY'); setInterval(() => {}, 1000);"],
      { detached: true, stdio: ['ignore', 'pipe', 'ignore'] },
    );
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('stubborn process did not print READY')), 2_000);
      stubborn.stdout?.once('data', () => {
        clearTimeout(t);
        resolve();
      });
    });
    const stubbornPid = stubborn.pid!;
    const diskRunId = crypto.randomUUID();
    await store.appendRun({
      runId: diskRunId,
      conversationId: convA,
      botId: botA.id,
      botName: botA.name,
      agent: 'pi',
      permissionMode: 'full',
      cwd: cwdDisk,
      task: 'stubborn disk process',
      status: 'running',
      ownerPid: 999_999_999,
      pid: stubbornPid,
      exitCode: null,
      output: '',
      commandPreview: 'node',
      startedAt: new Date().toISOString(),
    });
    t.after(() => {
      try {
        process.kill(-stubbornPid, 'SIGKILL');
      } catch {}
    });

    const cancelRes = await router.cancelConversationRuns(convA);
    assert.equal(cancelRes.cancelled, true);
    assert.ok(cancelRes.cancelledRunIds.includes(rootA1.result.runId));
    assert.ok(cancelRes.cancelledRunIds.includes(childA1.result.runId));
    assert.ok(cancelRes.cancelledRunIds.includes(rootA2.result.runId));
    assert.ok(cancelRes.cancelledRunIds.includes(diskRunId));
    assert.equal(cancelRes.cancelledRunIds.includes(rootB.result.runId), false);

    // Stubborn SIGTERM-ignoring process must have been escalated to SIGKILL and died.
    await delay(80);
    assert.equal(isProcessAlive(stubbornPid), false);

    // Other conversation's bot must still be running and able to finish cleanly.
    const checkB = await store.getRun(rootB.result.runId);
    assert.equal(checkB?.status, 'running');
    for (const rel of childHolders) rel();
    const doneB = await router.waitForRun(rootB.result.runId, 2_000);
    assert.equal(doneB?.status, 'completed');
  });

  it('cancels a run that was still in admission when cancelConversationRuns fired and cascades in-flight dispatchBot abort to children', async (t) => {
    const store = new BotStore({ dataDir: tmpDir });
    const registry = new AdapterRegistry();
    const basePi = createMockAdapter('pi');
    let parentAborted = false;
    let childAborted = false;
    registry.register({
      ...basePi,
      async execute(_bot, req) {
        if (req.task === 'parent-inflight') {
          return new Promise<ExecuteResult>((resolve) => {
            req.signal?.addEventListener('abort', () => {
              parentAborted = true;
              resolve({ status: 'cancelled', output: '', stderr: '', exitCode: null, commandPreview: 'pi', enforcementNote: 'mock:full' });
            }, { once: true });
          });
        }
        return new Promise<ExecuteResult>((resolve) => {
          req.signal?.addEventListener('abort', () => {
            childAborted = true;
            resolve({ status: 'cancelled', output: '', stderr: '', exitCode: null, commandPreview: 'pi', enforcementNote: 'mock:full' });
          }, { once: true });
        });
      },
    });

    const router = new BotRouter({ store, registry, zerogrokd: false });
    t.after(async () => {
      await router.shutdownAsync();
    });
    const bot = await store.createBot({
      id: 'race-bot',
      name: 'Race Bot',
      agent: 'pi',
      permissionMode: 'full',
      routingPrompt: 'Race test',
    });
    const raceChildBot = await store.createBot({
      id: 'race-child-bot',
      name: 'Race Child Bot',
      agent: 'pi',
      permissionMode: 'full',
      routingPrompt: 'Race child test',
    });
    const cwdRaceParent = path.join(tmpDir, 'race-parent');
    const cwdRaceChild = path.join(tmpDir, 'race-child');
    await Promise.all([mkdir(cwdRaceParent), mkdir(cwdRaceChild)]);

    // 1. Mid-admission race: pause inside store.listBots while cancelConversationRuns fires
    const convRace = 'conv-mid-admission';
    const origListBots = store.listBots.bind(store);
    let releaseLookup!: () => void;
    const lookupGate = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    let pausedOnce = false;
    store.listBots = async () => {
      const list = await origListBots();
      if (!pausedOnce) {
        pausedOnce = true;
        await lookupGate;
      }
      return list;
    };

    try {
      const inflightDispatch = router.dispatchBot({
        botId: bot.id,
        task: 'mid-admission-child',
        cwd: tmpDir,
        conversationId: convRace,
        waitMs: 2_000,
      });
      await delay(20);
      await router.cancelConversationRuns(convRace);
      releaseLookup();
      const raceResult = await inflightDispatch;
      assert.equal(raceResult.result.status, 'cancelled');
    } finally {
      store.listBots = origListBots;
    }

    // 2. Pre-detach caller abort on parent must immediately cascade to child in same rootRunId
    const parentAc = new AbortController();
    const parentPromise = router.dispatchBot({
      botId: bot.id,
      task: 'parent-inflight',
      cwd: cwdRaceParent,
      conversationId: 'conv-parent-cascade',
      waitMs: 5_000,
      signal: parentAc.signal,
    });
    await delay(25);
    const parentStored = (await store.listRuns()).find((r) => r.task === 'parent-inflight');
    assert.ok(parentStored);
    const childPromise = router.dispatchBot({
      botId: raceChildBot.id,
      task: 'child-inflight',
      cwd: cwdRaceChild,
      parentRunId: parentStored.runId,
      rootRunId: parentStored.runId,
      callerBotId: bot.id,
      callDepth: 1,
      waitMs: 5_000,
    });
    await delay(25);
    parentAc.abort();
    const [pRes, cRes] = await Promise.all([parentPromise, childPromise]);
    assert.equal(pRes.result.status, 'cancelled');
    assert.equal(cRes.result.status, 'cancelled');
    assert.equal(parentAborted, true);
    assert.equal(childAborted, true);
  });

  it('supports single-model default, cross-engine multiModel same-task fan-out, mismatch rejection, and model-preserving retry', async (t) => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'zg-mm-router-'));
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'zg-mm-work-'));
    t.after(async () => {
      await rm(dataDir, { recursive: true, force: true });
      await rm(workDir, { recursive: true, force: true });
    });

    const store = new BotStore({ dataDir });
    await store.createBot({
      id: 'reviewer',
      name: 'Code Reviewer',
      agent: 'pi',
      model: 'openai/gpt-6.2-sol',
      reasoningEffort: 'xhigh',
      extraModels: [
        { agent: 'codex', model: 'gpt-6.1-terra', reasoningEffort: 'high' },
        { agent: 'antigravity', model: 'gemini-4-carbon-high' },
      ],
      routingPrompt: 'Review code carefully',
      permissionMode: 'plan',
    });
    await store.createBot({
      id: 'single-bot',
      name: 'Single Bot',
      agent: 'pi',
      model: 'm-only',
      routingPrompt: 'Single',
      permissionMode: 'plan',
    });
    await store.createBot({
      id: 'writer-bot',
      name: 'Writer Bot',
      agent: 'pi',
      model: 'm1',
      extraModels: [{ agent: 'codex', model: 'm2' }],
      routingPrompt: 'Write',
      permissionMode: 'full',
    });

    const executions: Array<{ agent: AgentType; model?: string; task: string; waitMs?: number }> = [];
    const makeSlowOrFastAdapter = (agent: AgentType): AgentAdapter => ({
      ...createMockAdapter(agent),
      async execute(bot, req) {
        executions.push({ agent, model: bot.model, task: req.task });
        if (req.task.includes('HOLD_OPEN')) {
          await new Promise<void>((resolve) => {
            if (req.signal?.aborted) return resolve();
            req.signal?.addEventListener('abort', () => resolve(), { once: true });
            setTimeout(resolve, 600);
          });
        }
        return {
          status: 'completed',
          exitCode: 0,
          output: `reviewed by ${agent}/${bot.model ?? 'default'} for ${req.task}`,
          stderr: '',
          commandPreview: `${agent} --model ${bot.model ?? ''}`,
          enforcementNote: `${agent}:${bot.permissionMode}`,
        };
      },
    });

    const registry = new AdapterRegistry();
    registry.register(makeSlowOrFastAdapter('pi'));
    registry.register(makeSlowOrFastAdapter('codex'));
    registry.register(makeSlowOrFastAdapter('antigravity'));
    const router = new BotRouter({
      store,
      registry,
      runner: defaultCommandRunner,
      zerogrokd: false,
    });
    t.after(async () => {
      await router.shutdownAsync();
    });

    // 1. Normal task runs ONLY the primary model (pi / openai/gpt-6.2-sol)
    const normal = await router.dispatchBot({
      botId: 'reviewer',
      task: 'normal routine check',
      cwd: workDir,
      waitMs: 5_000,
    });
    assert.equal(normal.result.status, 'completed');
    assert.equal(normal.result.agent, 'pi');
    assert.equal(normal.result.requestedModel, 'openai/gpt-6.2-sol');
    assert.equal(executions.length, 1);

    // 2. Reject multiModel=true on single-model bot
    await assert.rejects(
      router.dispatchBotMultiModel({
        botId: 'single-bot',
        task: 'important task',
        cwd: workDir,
        multiModel: true,
        waitMs: 5_000,
      }),
      (err: unknown) => err instanceof BotRouterError && err.code === 'invalid_request',
    );

    // 3. Reject writable multi-model when zerogrokd is unavailable
    await assert.rejects(
      router.dispatchBotMultiModel({
        botId: 'writer-bot',
        task: 'important write task',
        cwd: workDir,
        multiModel: true,
        waitMs: 5_000,
      }),
      (err: unknown) => err instanceof BotRouterError && err.code === 'zerogrokd_required',
    );

    // 4. Important task with models subset (>= 2) runs concurrently across engines on the exact same task
    executions.length = 0;
    const subsetRes = await router.dispatchBotMultiModel({
      botId: 'reviewer',
      task: 'audit auth.ts',
      cwd: workDir,
      models: ['openai/gpt-6.2-sol', 'codex/gpt-6.1-terra'],
      waitMs: 5_000,
    });
    assert.equal(subsetRes.isError, false);
    assert.equal(subsetRes.result.multiModel, true);
    assert.equal(subsetRes.result.runs.length, 2);
    assert.deepEqual(
      subsetRes.result.runs.map((r) => r.agent).sort(),
      ['codex', 'pi'],
    );
    assert.ok(subsetRes.result.runs[0].output.includes('openai/gpt-6.2-sol'));
    assert.ok(subsetRes.result.runs[1].output.includes('gpt-6.1-terra'));

    // 5. While primary model is running HOLD_OPEN task, launching a DIFFERENT model for another task is rejected with multi_model_task_mismatch
    const holdPromise = router.dispatchBot({
      botId: 'reviewer',
      task: 'HOLD_OPEN task A',
      cwd: workDir,
      waitMs: 5_000,
    });
    await delay(30);
    await assert.rejects(
      router.dispatchBotMultiModel({
        botId: 'reviewer',
        task: 'different task B',
        cwd: workDir,
        multiModel: true,
        waitMs: 5_000,
      }),
      (err: unknown) => err instanceof BotRouterError && err.code === 'multi_model_task_mismatch',
    );
    await holdPromise;

    // 6. retryRun preserves the non-primary extra model profile rather than reverting to primary
    const codexItem = subsetRes.result.runs.find((r) => r.agent === 'codex')!;
    const retried = await router.retryRun({ runId: codexItem.runId, waitMs: 5_000 });
    assert.equal(retried.result.agent, 'codex');
    assert.equal(retried.result.requestedModel, 'gpt-6.1-terra');
    assert.equal(retried.result.modelProfileKey, codexItem.modelProfileKey);

    // 7. retryRun drops old multiModelGroupId when cwdOverride points to a different directory,
    // and rejects skipMerge without zerogrokd on writable multi-model runs
    const otherDir = await mkdtemp(path.join(os.tmpdir(), 'zg-mm-other-'));
    t.after(async () => rm(otherDir, { recursive: true, force: true }));
    const retriedOtherCwd = await router.retryRun({
      runId: codexItem.runId,
      cwdOverride: otherDir,
      waitMs: 5_000,
    });
    assert.equal(retriedOtherCwd.result.multiModelGroupId, undefined);
    await store.appendRun({
      runId: 'fake-writable-mm-run',
      botId: 'writer-bot',
      botName: 'Writer Bot',
      agent: 'pi',
      permissionMode: 'full',
      cwd: workDir,
      task: 'write x',
      status: 'failed',
      exitCode: 1,
      output: '',
      commandPreview: 'pi',
      startedAt: new Date().toISOString(),
      multiModelGroupId: 'grp-w1',
      multiModelTaskHash: 'hash-w1',
      modelProfileKey: 'pi:m1',
    });
    await assert.rejects(
      router.retryRun({ runId: 'fake-writable-mm-run', waitMs: 5_000 }),
      (err: unknown) => err instanceof BotRouterError && err.code === 'zerogrokd_required',
    );
  });

  it('includes multi-model profile & diff fields in peer_wait and preserves denied status in peer_call', async (t) => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'zg-mm-peer-'));
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'zg-mm-peer-work-'));
    t.after(async () => {
      await rm(dataDir, { recursive: true, force: true });
      await rm(workDir, { recursive: true, force: true });
    });

    const store = new BotStore({ dataDir });
    await store.createBot({
      id: 'parent',
      name: 'Parent',
      agent: 'pi',
      routingPrompt: 'Lead',
      permissionMode: 'agent',
      allowedPeerIds: ['rev-mm', 'denied-mm'],
    });
    await store.createBot({
      id: 'rev-mm',
      name: 'Reviewer MM',
      agent: 'pi',
      model: 'm1',
      extraModels: [{ agent: 'codex', model: 'm2' }],
      routingPrompt: 'Review',
      permissionMode: 'plan',
    });
    await store.createBot({
      id: 'denied-mm',
      name: 'Denied MM',
      agent: 'pi',
      model: 'm1',
      extraModels: [{ agent: 'codex', model: 'm2' }],
      routingPrompt: 'Denied',
      permissionMode: 'plan',
    });

    const makeMock = (agent: AgentType, status: 'completed' | 'denied'): AgentAdapter => ({
      ...createMockAdapter(agent),
      mcpBridgeModes: ['agent', 'full'],
      async execute(bot, req) {
        if (bot.id === 'parent' && req.mcpBridge) {
          const client = new Client({ name: 'parent-cli', version: '1.0.0' });
          const transport = new StreamableHTTPClientTransport(new URL(req.mcpBridge.url), {
            requestInit: { headers: { authorization: `Bearer ${req.mcpBridge.token}` } },
          });
          await client.connect(transport);
          const disp = await client.callTool({
            name: 'peer_dispatch',
            arguments: { botId: 'rev-mm', task: 'check file', multiModel: true },
          });
          const dispJson = disp.structuredContent as { runIds: string[] };
          const waited = await client.callTool({
            name: 'peer_wait',
            arguments: { runIds: dispJson.runIds, mode: 'all' },
          });
          const deniedCall = await client.callTool({
            name: 'peer_call',
            arguments: { botId: 'denied-mm', task: 'denied check', multiModel: true },
          });
          await client.callTool({
            name: 'submit_handoff',
            arguments: {
              status: 'done',
              summary: JSON.stringify({
                waitResults: (waited.structuredContent as { results: unknown[] }).results,
                deniedStatus: (deniedCall.structuredContent as { status: string }).status,
              }),
              artifacts: [],
              evidence: ['checked'],
            },
          });
          await client.close();
          return {
            status: 'completed',
            exitCode: 0,
            output: 'parent done',
            stderr: '',
            commandPreview: 'pi',
            enforcementNote: 'pi:agent',
          };
        }
        return {
          status: bot.id === 'denied-mm' ? 'denied' : status,
          exitCode: bot.id === 'denied-mm' ? 1 : 0,
          output: `${agent}/${bot.model}`,
          stderr: bot.id === 'denied-mm' ? 'denied by policy' : '',
          commandPreview: agent,
          enforcementNote: `${agent}:${bot.permissionMode}`,
        };
      },
    });

    const registry = new AdapterRegistry();
    registry.register(makeMock('pi', 'completed'));
    registry.register(makeMock('codex', 'completed'));
    const router = new BotRouter({ store, registry, runner: defaultCommandRunner, zerogrokd: false });
    t.after(async () => router.shutdownAsync());

    const res = await router.dispatchBot({
      botId: 'parent',
      task: 'coordinate multi-model peers',
      cwd: workDir,
      waitMs: 10_000,
    });
    assert.equal(res.result.status, 'completed');
    const summaryData = JSON.parse(res.result.handoff!.summary) as {
      waitResults: Array<{ agent?: string; modelProfileKey?: string }>;
      deniedStatus: string;
    };
    assert.equal(summaryData.waitResults.length, 2);
    assert.deepEqual(
      summaryData.waitResults.map((r) => r.modelProfileKey).sort(),
      ['codex:m2', 'pi:m1'],
    );
    assert.equal(summaryData.deniedStatus, 'denied');
  });

  it('cancels spawned daemon slot and cleans up donePromise if hotSwapSlot appendRun rejects on race', async (t) => {
    const dataDir = await mkdtemp(path.join(os.tmpdir(), 'zg-swap-race-'));
    const workDir = await mkdtemp(path.join(os.tmpdir(), 'zg-swap-race-w-'));
    t.after(async () => {
      await rm(dataDir, { recursive: true, force: true });
      await rm(workDir, { recursive: true, force: true });
    });

    const store = new BotStore({ dataDir });
    await store.createBot({
      id: 'rev',
      name: 'Reviewer',
      agent: 'pi',
      model: 'm1',
      routingPrompt: 'Review',
      permissionMode: 'plan',
    });
    await store.appendRun({
      runId: 'src-swap-1',
      botId: 'rev',
      botName: 'Reviewer',
      agent: 'pi',
      permissionMode: 'plan',
      cwd: workDir,
      task: 'review x',
      status: 'failed',
      exitCode: 1,
      output: '',
      commandPreview: 'pi',
      startedAt: new Date().toISOString(),
      slotId: 'slot-race-1',
      slotEpoch: 1,
      modelProfileKey: 'pi:m1',
    });

    const cancelledDaemonIds: string[] = [];
    const fakeDaemon = Object.create((await import('../../../src/mcp/zerogrokd-client.ts')).ZerogrokdClient.prototype) as {
      hotSwapSlot: () => Promise<unknown>;
      waitSlot: (_slotId: string, sig: AbortSignal) => Promise<undefined>;
      cancelRun: (id: string) => Promise<void>;
      waitForEvents: (_opts?: unknown, sig?: AbortSignal) => Promise<unknown>;
      inspectDag: () => Promise<{ runs: [] }>;
      shutdown: () => Promise<void>;
    };
    fakeDaemon.hotSwapSlot = async () => ({
      newRunId: 'daemon-swap-2',
      fencing: { epoch: 2 },
    });
    fakeDaemon.waitSlot = (_slotId: string, sig: AbortSignal) =>
      new Promise((resolve) => {
        if (sig.aborted) return resolve(undefined);
        sig.addEventListener('abort', () => resolve(undefined), { once: true });
      });
    fakeDaemon.cancelRun = async (id: string) => {
      cancelledDaemonIds.push(id);
    };
    fakeDaemon.waitForEvents = (_opts: unknown, sig?: AbortSignal) =>
      new Promise((resolve) => {
        if (sig?.aborted) return resolve(undefined);
        sig?.addEventListener('abort', () => resolve(undefined), { once: true });
      });
    fakeDaemon.inspectDag = async () => ({ runs: [] });
    fakeDaemon.shutdown = async () => {};

    const registry = new AdapterRegistry();
    registry.register(createMockAdapter('pi'));
    const router = new BotRouter({
      store,
      registry,
      zerogrokd: fakeDaemon as never,
    });
    t.after(async () => router.shutdownAsync());

    const { RunAdmissionError } = await import('../../../src/store/bot-store.ts');
    t.mock.method(store, 'appendRun', async () => {
      throw new RunAdmissionError('multi_model_task_mismatch: simulated race');
    });

    await assert.rejects(
      router.hotSwapSlot({ runId: 'src-swap-1', reason: 'race_test', waitMs: 0 }),
      (err: unknown) => err instanceof BotRouterError && err.code === 'multi_model_task_mismatch',
    );
    assert.deepEqual(cancelledDaemonIds, ['daemon-swap-2']);
  });

  it('rejects hotSwapSlot with revisedTask when another multi-model sibling is active on the same bot', async (t: TestContext) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'zg-swap-rev-'));
    t.after(async () => rm(tmpDir, { recursive: true, force: true }));

    const store = new BotStore({ dataDir: tmpDir });
    await store.createBot({
      id: 'reviewer',
      name: 'Reviewer',
      agent: 'pi',
      model: 'm1',
      extraModels: [{ agent: 'codex', model: 'm2' }],
      permissionMode: 'plan',
      routingPrompt: 'Review',
    });

    await store.appendRun({
      runId: 'mm-active-1',
      botId: 'reviewer',
      botName: 'Reviewer',
      agent: 'pi',
      permissionMode: 'plan',
      cwd: tmpDir,
      task: 'Task A',
      status: 'running',
      ownerPid: process.pid,
      exitCode: null,
      output: '',
      commandPreview: 'pi',
      startedAt: new Date().toISOString(),
      slotId: 'slot-mm-1',
      slotEpoch: 1,
      multiModelGroupId: 'grp-A',
      multiModelTaskHash: 'hash-A',
      modelProfileKey: 'pi:m1',
    });
    await store.appendRun({
      runId: 'mm-failed-2',
      botId: 'reviewer',
      botName: 'Reviewer',
      agent: 'codex',
      permissionMode: 'plan',
      cwd: tmpDir,
      task: 'Task A',
      status: 'failed',
      ownerPid: process.pid,
      exitCode: 1,
      output: '',
      commandPreview: 'codex',
      startedAt: new Date().toISOString(),
      slotId: 'slot-mm-2',
      slotEpoch: 1,
      multiModelGroupId: 'grp-A',
      multiModelTaskHash: 'hash-A',
      modelProfileKey: 'codex:m2',
    });

    const fakeDaemon = Object.create((await import('../../../src/mcp/zerogrokd-client.ts')).ZerogrokdClient.prototype);
    let swapCalls = 0;
    fakeDaemon.hotSwapSlot = async () => {
      swapCalls += 1;
      return { newRunId: 'daemon-should-not-spawn', fencing: { epoch: 2 } };
    };
    fakeDaemon.waitSlot = async () => undefined;
    fakeDaemon.cancelRun = async () => {};
    fakeDaemon.waitForEvents = (_opts: unknown, sig?: AbortSignal) =>
      new Promise((resolve) => {
        if (sig?.aborted) return resolve(undefined);
        sig?.addEventListener('abort', () => resolve(undefined), { once: true });
      });
    fakeDaemon.inspectDag = async () => ({ runs: [] });
    fakeDaemon.shutdown = async () => {};

    const registry = new AdapterRegistry();
    registry.register(createMockAdapter('pi'));
    registry.register(createMockAdapter('codex'));
    const router = new BotRouter({ store, registry, zerogrokd: fakeDaemon as never });
    t.after(async () => router.shutdownAsync());

    await assert.rejects(
      router.hotSwapSlot({
        runId: 'mm-failed-2',
        revisedTask: 'Completely Different Task B',
        reason: 'drift_test',
        waitMs: 0,
      }),
      (err: unknown) => err instanceof BotRouterError && err.code === 'multi_model_task_mismatch',
    );
    assert.equal(swapCalls, 0, 'daemon hotSwapSlot must not be called on rejected revisedTask mismatch');
  });

  it('rejects empty models:[], non-cow skipMerge, preserves skipMerge on same-bot retryRun override, aborts partial multi-model startup failures, and enforces <=8KB 5-model peer payload cap', async (t: TestContext) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'zg-mm-hardening-'));
    t.after(async () => rm(tmpDir, { recursive: true, force: true }));

    const store = new BotStore({ dataDir: tmpDir });
    await store.createBot({
      id: 'dual',
      name: 'Dual',
      agent: 'pi',
      model: 'm1',
      extraModels: [{ agent: 'codex', model: 'm2' }],
      permissionMode: 'full',
      routingPrompt: 'Code',
    });
    await store.createBot({
      id: 'caller',
      name: 'Caller',
      agent: 'pi',
      permissionMode: 'full',
      routingPrompt: 'Call',
    });
    await store.createBot({
      id: 'plan-multi',
      name: 'PlanMulti',
      agent: 'pi',
      model: 'm1',
      extraModels: [
        { agent: 'codex', model: 'm2' },
        { agent: 'codex', model: 'm3' },
        { agent: 'pi', model: 'm4' },
        { agent: 'pi', model: 'm5' },
      ],
      permissionMode: 'plan',
      routingPrompt: 'Plan',
    });

    const fakeDaemon = Object.create((await import('../../../src/mcp/zerogrokd-client.ts')).ZerogrokdClient.prototype);
    fakeDaemon.ensureStarted = async () => {};
    fakeDaemon.resolveCodex = async () => undefined;
    fakeDaemon.createAndRunSlot = async () => ({
      slotId: 'slot-mock',
      runId: 'run-mock',
      fencing: { epoch: 1 },
    });
    fakeDaemon.waitSlot = async () => undefined;
    fakeDaemon.cancelRun = async () => {};
    fakeDaemon.waitForEvents = (_opts: unknown, sig?: AbortSignal) =>
      new Promise((resolve) => {
        if (sig?.aborted) return resolve(undefined);
        sig?.addEventListener('abort', () => resolve(undefined), { once: true });
      });
    fakeDaemon.inspectDag = async () => ({ runs: [] });
    fakeDaemon.shutdown = async () => {};

    const registry = new AdapterRegistry();
    const piBase = createMockAdapter('pi', {
      exec: async ({ signal }) => {
        await new Promise((_, reject) => {
          if (signal?.aborted) return reject(new Error('aborted'));
          signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
        });
        return { status: 'completed', exitCode: 0, output: 'ok', stderr: '', durationMs: 10, commandPreview: 'pi', enforcementNote: 'mock' };
      },
    });
    const codexBase = {
      ...createMockAdapter('codex'),
      mcpBridgeModes: ['plan'] as const,
    };
    registry.register(piBase);
    registry.register(codexBase);

    const router = new BotRouter({ store, registry, zerogrokd: fakeDaemon as never });
    t.after(async () => router.shutdownAsync());

    // 1. models: [] must throw invalid_request rather than fanning out all profiles
    await assert.rejects(
      router.dispatchBotMultiModel({
        botId: 'plan-multi',
        task: 'Check empty models',
        cwd: tmpDir,
        models: [],
      }),
      (err: unknown) => err instanceof BotRouterError && err.code === 'invalid_request',
    );

    // 2. Non-cow isolationMode with writable multi-model or explicit skipMerge must fail closed
    await assert.rejects(
      router.dispatchBotMultiModel({
        botId: 'dual',
        task: 'Non-cow writable',
        cwd: tmpDir,
        isolationMode: 'shared',
        multiModel: true,
      }),
      (err: unknown) => err instanceof BotRouterError && err.code === 'invalid_request',
    );
    await assert.rejects(
      router.dispatchBot({
        botId: 'dual',
        task: 'Explicit skipMerge shared',
        cwd: tmpDir,
        isolationMode: 'shared',
        skipMerge: true,
      }),
      (err: unknown) => err instanceof BotRouterError && err.code === 'invalid_request',
    );

    // 3. Partial startup failure in dispatchBotMultiModel aborts sibling promptly and leaves no running records
    const bridgeObj = (router as unknown as { bridge: { registerRun: (binding: { botId: string }, ttl: number) => Promise<unknown> } }).bridge;
    const restoreRegisterRun = t.mock.method(bridgeObj, 'registerRun', async (binding: { botId: string }) => {
      throw new Error(`codex startup boom (${binding.botId})`);
    });
    const tPartialStart = Date.now();
    await assert.rejects(
      router.dispatchBotMultiModel({
        botId: 'plan-multi',
        task: 'Partial failure test',
        cwd: tmpDir,
        models: ['pi:m1', 'codex:m2'],
        waitMs: 5_000,
      }),
      /codex startup boom/,
    );
    assert.ok(Date.now() - tPartialStart < 2_500, 'sibling run must abort promptly instead of waiting 5000ms');
    restoreRegisterRun.mock.restore();
    const runsAfterPartialFail = await store.listRuns();
    assert.equal(runsAfterPartialFail.filter((r) => r.status === 'running').length, 0);

    // 4. retryRun with explicit same-bot botIdOverride preserves modelProfile, multiModelGroupId, and skipMerge: true
    let capturedSkipMerge: boolean | undefined;
    let capturedModel: string | undefined;
    fakeDaemon.createAndRunSlot = async (req: { skipMerge?: boolean; worker?: { args?: string[] } }) => {
      capturedSkipMerge = req.skipMerge;
      return { slotId: 'slot-retry-cow', runId: 'run-retry-cow', fencing: { epoch: 1 } };
    };
    fakeDaemon.waitSlot = async () => ({
      slotId: 'slot-retry-cow',
      runId: 'run-retry-cow',
      state: 'completed',
      exitCode: 0,
      mergeOutcome: {
        status: 'skipped',
        writeSet: { added: [], modified: [], deleted: [] },
        conflictFiles: [],
        conflictPatchPath: path.join(tmpDir, 'retry.patch'),
        detail: 'skip_merge enabled',
      },
    });
    const origRunBot = registry.get('codex')!;
    const restoreRetryExec = t.mock.method(
      origRunBot,
      'execute',
      async (
        botCfg: { model?: string },
        req: { cwd: string },
        runner: (spec: CommandSpec) => Promise<{ exitCode: number | null; stdout: string; stderr: string; timedOut: boolean; durationMs: number; commandPreview: string; mergeStatus?: string; diffPatchPath?: string }>,
      ) => {
        capturedModel = botCfg.model;
        const r = await runner({ cmd: process.execPath, args: ['-e', 'process.exit(0)'], cwd: req.cwd });
        return {
          status: r.exitCode === 0 ? 'completed' : 'failed',
          output: r.stdout,
          stderr: r.stderr,
          exitCode: r.exitCode,
          durationMs: r.durationMs,
          commandPreview: r.commandPreview,
          enforcementNote: 'mock:full',
          ...(r.mergeStatus ? { mergeStatus: r.mergeStatus } : {}),
          ...(r.diffPatchPath ? { diffPatchPath: r.diffPatchPath } : {}),
        } as ExecuteResult;
      },
    );
    await store.appendRun({
      runId: 'mm-retry-src',
      botId: 'dual',
      botName: 'Dual',
      agent: 'codex',
      permissionMode: 'full',
      cwd: tmpDir,
      task: 'Write patch',
      status: 'failed',
      ownerPid: process.pid,
      exitCode: 1,
      output: '',
      commandPreview: 'codex',
      startedAt: new Date().toISOString(),
      isolationMode: 'cow',
      multiModelGroupId: 'grp-retry-1',
      multiModelTaskHash: 'hash-retry-1',
      modelProfileKey: 'codex:m2',
    });
    const retried = await router.retryRun({
      runId: 'mm-retry-src',
      botIdOverride: 'dual',
      waitMs: 5_000,
    });
    restoreRetryExec.mock.restore();
    assert.equal(capturedSkipMerge, true);
    assert.equal(capturedModel, 'm2');
    const retriedRec = await store.getRun(retried.result.runId);
    assert.equal(retriedRec?.multiModelGroupId, 'grp-retry-1');
    assert.equal(retriedRec?.mergeStatus, 'skipped');

    // 5. 5-model peer_call payload cap strictly enforces <= 8192 bytes even with heavy artifacts/unblock/error/outputRef
    const buildHeavyHandoffOutput = (tag: string) => {
      const env = {
        status: 'blocked',
        summary: `${tag}: ` + 'S'.repeat(1200),
        artifacts: [0, 1, 2, 3].map((idx) => ({
          path: `/tmp/${tag}/artifact-${idx}-${'a'.repeat(160)}.ts`,
          kind: 'diff',
          note: `${tag}-note-${idx}-` + 'N'.repeat(210),
        })),
        evidence: [0, 1, 2].map((idx) => `${tag}-evidence-${idx}-` + 'E'.repeat(100)),
        unblock: `${tag}-unblock-` + 'U'.repeat(340),
      };
      return `\`\`\`zerogrok-handoff\n${JSON.stringify(env)}\n\`\`\``;
    };
    const heavyBridgeRouter = new BotRouter({
      store,
      registry: (() => {
        const reg = new AdapterRegistry();
        reg.register(createMockAdapter('pi', {
          exec: async () => ({
            status: 'failed',
            exitCode: 1,
            output: buildHeavyHandoffOutput('pi'),
            stderr: 'stderr-pi-' + 'Z'.repeat(300),
            durationMs: 50,
            commandPreview: 'pi',
            enforcementNote: 'mock',
          }),
        }));
        reg.register(createMockAdapter('codex', {
          exec: async () => ({
            status: 'failed',
            exitCode: 1,
            output: buildHeavyHandoffOutput('codex'),
            stderr: 'stderr-codex-' + 'Z'.repeat(300),
            durationMs: 50,
            commandPreview: 'codex',
            enforcementNote: 'mock',
          }),
        }));
        return reg;
      })(),
    });
    t.after(async () => heavyBridgeRouter.shutdownAsync());
    const routerInternals = heavyBridgeRouter as unknown as {
      bridge: {
        registerRun: (
          binding: {
            runId: string;
            botId: string;
            rootRunId: string;
            callDepth: number;
            callChain: string[];
            cwd: string;
            canCallPeers: boolean;
            onSubmitHandoff: () => Promise<void>;
          },
          ttlSec: number,
        ) => Promise<{ url: string; token: string }>;
      };
      activeRuns: Map<string, unknown>;
    };
    const callerSpec = await routerInternals.bridge.registerRun(
      {
        runId: 'parent-cap-5',
        botId: 'caller',
        rootRunId: 'parent-cap-5',
        callDepth: 0,
        callChain: ['caller'],
        cwd: tmpDir,
        canCallPeers: true,
        onSubmitHandoff: async () => {},
      },
      3600,
    );
    const parentStored = await store.appendRun({
      runId: 'parent-cap-5',
      botId: 'caller',
      botName: 'Caller',
      agent: 'pi',
      permissionMode: 'full',
      cwd: tmpDir,
      task: 'Parent',
      status: 'running',
      ownerPid: process.pid,
      exitCode: null,
      output: '',
      commandPreview: 'pi',
      startedAt: new Date().toISOString(),
    });
    assert.ok(parentStored);
    // Keep parent active in activeRuns so requireActiveBridgeParent passes
    routerInternals.activeRuns.set('parent-cap-5', {
      finishing: false,
      controller: new AbortController(),
      conversationId: undefined,
    });
    const client = new Client({ name: 'test-cap', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(callerSpec.url), {
      requestInit: { headers: { Authorization: `Bearer ${callerSpec.token}` } },
    });
    await client.connect(transport);
    try {
      const peerRes = await client.callTool({
        name: 'peer_call',
        arguments: {
          botId: 'plan-multi',
          task: 'Heavy 5-model check',
          multiModel: true,
        },
      });
      const textContent = (peerRes.content as Array<{ text?: string }>)[0]?.text ?? '';
      assert.ok(
        Buffer.byteLength(textContent, 'utf8') <= 8192,
        `5-model peer_call payload must fit <= 8192 bytes (got ${Buffer.byteLength(textContent, 'utf8')})`,
      );
      const parsedCap = JSON.parse(textContent) as { multiModel?: boolean; runs?: unknown[] };
      assert.equal(parsedCap.multiModel, true);
      assert.equal(parsedCap.runs?.length, 5);
    } finally {
      routerInternals.activeRuns.delete('parent-cap-5');
      await client.close();
    }
  });

  it('wakes cross-process waitForRun via fs.watch well below the 500ms fallback poll interval', async (t) => {
    const store = new BotStore({ dataDir: tmpDir });
    const registry = new AdapterRegistry();
    registry.register(createMockAdapter('pi'));
    const router = new BotRouter({ store, registry, zerogrokd: false });
    t.after(() => router.shutdownAsync());

    const runId = 'cross-proc-fast-wakeup';
    await store.appendRun({
      runId,
      rootRunId: runId,
      botId: 'worker-ext',
      botName: 'Worker Ext',
      agent: 'pi',
      permissionMode: 'full',
      cwd: tmpDir,
      task: 'External run',
      status: 'running',
      ownerPid: process.pid,
      exitCode: null,
      output: '',
      commandPreview: 'pi',
      startedAt: new Date().toISOString(),
    });

    const writer = new BotStore({ dataDir: tmpDir });
    let writeDoneAt = 0;
    const writeTimer = setTimeout(() => {
      void writer
        .updateRun(runId, {
          status: 'completed',
          exitCode: 0,
          output: 'done',
          finishedAt: new Date().toISOString(),
        })
        .then(() => {
          writeDoneAt = Date.now();
        });
    }, 40);

    const record = await router.waitForRun(runId, 2_000);
    const wokeAt = Date.now();
    clearTimeout(writeTimer);

    assert.equal(record?.status, 'completed');
    assert.ok(writeDoneAt > 0, 'external store write should have completed');
    const wakeupLagMs = wokeAt - writeDoneAt;
    assert.ok(
      wakeupLagMs < 250,
      `expected fs.watch wakeup well below 500ms fallback poll, got ${wakeupLagMs}ms`,
    );
  });

  it('auto-recovers failed non-daemon runs via fallbackBotIds (enforcing permission guards) and resolves superseded epochs in fromRunIds', async (t) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agb-nondaemon-fallback-'));
    t.after(async () => rm(tmpDir, { recursive: true, force: true }));

    const store = new BotStore({ dataDir: tmpDir });
    const registry = new AdapterRegistry();
    let seenRecoveryCtx = '';
    let downstreamCtx = '';

    registry.register({
      agent: 'pi',
      mcpBridgeModes: ['plan', 'full'],
      async checkHealth() { throw new Error('unused'); },
      buildInvocation(_b, req) { return { cmd: 'pi', args: [], cwd: req.cwd, enforcementNote: 'pi' }; },
      async execute(bot, req) {
        if (bot.id === 'primary-bot') {
          return {
            status: 'failed',
            output: '',
            stderr: 'HTTP 429 rate limit exceeded',
            exitCode: 1,
            commandPreview: 'pi',
            enforcementNote: 'pi:plan',
          };
        }
        if (bot.id === 'backup-plan') {
          seenRecoveryCtx = req.context ?? '';
          return {
            status: 'completed',
            output: '```zerogrok-handoff\n{"status":"done","summary":"Recovered by backup-plan","artifacts":[],"evidence":["fallback ok"]}\n```',
            stderr: '',
            exitCode: 0,
            commandPreview: 'pi',
            enforcementNote: 'pi:plan',
          };
        }
        downstreamCtx = req.context ?? '';
        return {
          status: 'completed',
          output: 'downstream ok',
          stderr: '',
          exitCode: 0,
          commandPreview: 'pi',
          enforcementNote: 'pi:plan',
        };
      },
    });

    // fallbackBotIds lists a higher-privilege bot first (must be skipped!) then a matching-privilege backup.
    await store.createBot({
      id: 'backup-full',
      name: 'Backup Full',
      agent: 'pi',
      permissionMode: 'full',
      routingPrompt: 'full backup',
    });
    await store.createBot({
      id: 'backup-plan',
      name: 'Backup Plan',
      agent: 'pi',
      permissionMode: 'plan',
      routingPrompt: 'plan backup',
    });
    await store.createBot({
      id: 'primary-bot',
      name: 'Primary Bot',
      agent: 'pi',
      permissionMode: 'plan',
      fallbackBotIds: ['backup-full', 'backup-plan'],
      routingPrompt: 'primary',
    });
    await store.createBot({
      id: 'downstream-bot',
      name: 'Downstream Bot',
      agent: 'pi',
      permissionMode: 'plan',
      routingPrompt: 'downstream',
    });

    const router = new BotRouter({ store, registry });
    t.after(async () => router.shutdownAsync());

    const res = await router.dispatchBot({
      botId: 'primary-bot',
      task: 'Analyze code',
      cwd: tmpDir,
      waitMs: 5_000,
    });
    assert.equal(res.isError, false);
    assert.equal(res.result.status, 'completed');
    assert.equal(res.result.botId, 'backup-plan', 'must skip higher-privilege backup-full and pick backup-plan');
    assert.ok(res.result.recoveredFromRunId, 'must record recoveredFromRunId pointing to failed epoch 1');
    assert.equal(res.result.handoff?.summary, 'Recovered by backup-plan');
    assert.match(seenRecoveryCtx, /\[Prior Attempt Recovery Context\]/);
    assert.match(seenRecoveryCtx, /quota_or_rate_limit/);

    // Passing the original (superseded) runId in fromRunIds must resolve to the recovered epoch's handoff.
    const nextRes = await router.dispatchBot({
      botId: 'downstream-bot',
      task: 'Continue from prior',
      cwd: tmpDir,
      fromRunIds: [res.result.recoveredFromRunId!],
      waitMs: 5_000,
    });
    assert.equal(nextRes.result.status, 'completed');
    assert.match(downstreamCtx, /Recovered by backup-plan/);

    // Verify top-level fallback preserves rootRunId linkage so tree-scoped fromRunIds works.
    const treeScoped = await router.buildFromRunsContext([res.result.recoveredFromRunId!], res.result.recoveredFromRunId!);
    assert.match(treeScoped, /Recovered by backup-plan/);
  });

  it('chains multi-hop non-daemon fallbackBotIds (b1 -> b2 -> b3) and keeps rootRunId linked', async (t) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agb-nondaemon-chain-'));
    t.after(async () => rm(tmpDir, { recursive: true, force: true }));

    const store = new BotStore({ dataDir: tmpDir });
    const registry = new AdapterRegistry();
    const calledBots: string[] = [];

    registry.register({
      agent: 'pi',
      mcpBridgeModes: ['plan'],
      async checkHealth() { throw new Error('unused'); },
      buildInvocation(_b, req) { return { cmd: 'pi', args: [], cwd: req.cwd, enforcementNote: 'pi' }; },
      async execute(bot) {
        calledBots.push(bot.id);
        if (bot.id === 'b1' || bot.id === 'b2') {
          return {
            status: 'failed',
            output: '',
            stderr: `transient fail on ${bot.id}`,
            exitCode: 1,
            commandPreview: 'pi',
            enforcementNote: 'pi:plan',
          };
        }
        return {
          status: 'completed',
          output: '```zerogrok-handoff\n{"status":"done","summary":"Recovered on hop 3 (b3)","artifacts":[],"evidence":[]}\n```',
          stderr: '',
          exitCode: 0,
          commandPreview: 'pi',
          enforcementNote: 'pi:plan',
        };
      },
    });

    await store.createBot({ id: 'b3', name: 'B3', agent: 'pi', permissionMode: 'plan', routingPrompt: 'b3' });
    await store.createBot({ id: 'b2', name: 'B2', agent: 'pi', permissionMode: 'plan', routingPrompt: 'b2' });
    await store.createBot({
      id: 'b1',
      name: 'B1',
      agent: 'pi',
      permissionMode: 'plan',
      fallbackBotIds: ['b2', 'b3'],
      routingPrompt: 'b1',
    });

    const router = new BotRouter({ store, registry });
    t.after(async () => router.shutdownAsync());

    const res = await router.dispatchBot({ botId: 'b1', task: 'Run chain', cwd: tmpDir, waitMs: 5_000 });
    assert.deepEqual(calledBots, ['b1', 'b2', 'b3']);
    assert.equal(res.isError, false);
    assert.equal(res.result.status, 'completed');
    assert.equal(res.result.botId, 'b3');
    assert.ok(res.result.recoveredFromRunId);
    assert.equal(res.result.rootRunId, res.result.recoveredFromRunId, 'chained fallback must stay under original rootRunId');
    assert.equal(res.result.handoff?.summary, 'Recovered on hop 3 (b3)');
  });

  it('prevents non-daemon fallbackBotIds cancel resurrection, modelProfile leak, timeout/detached skips, hotSwapping exposure, and peer cycle', async (t) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agb-nondaemon-guards-'));
    t.after(async () => rm(tmpDir, { recursive: true, force: true }));

    const store = new BotStore({ dataDir: tmpDir });
    const registry = new AdapterRegistry();
    let seenFallbackModel: string | undefined;
    let seenFallbackAgent: string | undefined;
    let b1Attempts = 0;

    registry.register({
      agent: 'codex',
      mcpBridgeModes: ['plan'],
      async checkHealth() { throw new Error('unused'); },
      buildInvocation(_b, req) { return { cmd: 'codex', args: [], cwd: req.cwd, enforcementNote: 'codex' }; },
      async execute(bot, req) {
        if (bot.id === 'b-primary') {
          b1Attempts += 1;
          // Hang on signal when testing timeout/cancel, else fail fast.
          if (req.task.includes('WAIT_TIMEOUT')) {
            await new Promise((_r, reject) => {
              req.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
            }).catch(() => {});
          }
          return {
            status: 'failed',
            output: '',
            stderr: 'transient transport 502 error',
            exitCode: 1,
            commandPreview: 'codex',
            enforcementNote: 'codex:plan',
          };
        }
        return { status: 'failed', output: '', stderr: 'unexpected codex fallback', exitCode: 1, commandPreview: 'codex', enforcementNote: 'codex' };
      },
    });
    registry.register({
      agent: 'claude',
      mcpBridgeModes: ['plan'],
      async checkHealth() { throw new Error('unused'); },
      buildInvocation(_b, req) { return { cmd: 'claude', args: [], cwd: req.cwd, enforcementNote: 'claude' }; },
      async execute(bot) {
        seenFallbackAgent = bot.agent;
        seenFallbackModel = bot.model;
        return {
          status: 'completed',
          output: '```zerogrok-handoff\n{"status":"done","summary":"Claude fallback succeeded","artifacts":[],"evidence":[]}\n```',
          stderr: '',
          exitCode: 0,
          commandPreview: 'claude',
          enforcementNote: 'claude:plan',
        };
      },
    });

    await store.createBot({
      id: 'upstream-caller',
      name: 'Upstream',
      agent: 'claude',
      permissionMode: 'plan',
      allowedPeerIds: ['b-primary', 'b-backup', 'upstream-caller'],
      routingPrompt: 'up',
    });
    await store.createBot({ id: 'b-backup', name: 'Backup', agent: 'claude', model: 'claude-sonnet', permissionMode: 'plan', routingPrompt: 'backup' });
    await store.createBot({
      id: 'b-primary',
      name: 'Primary',
      agent: 'codex',
      model: 'gpt-5',
      permissionMode: 'plan',
      timeoutMs: 1000,
      fallbackBotIds: ['upstream-caller', 'b-backup'],
      routingPrompt: 'primary',
    });

    const router = new BotRouter({ store, registry });
    t.after(async () => router.shutdownAsync());

    // 1. modelProfile clearing + router-enforced timeout + detached caller signal abort + callChain cycle skip (`upstream-caller` skipped -> picks `b-backup`)
    const reqAc = new AbortController();
    const res1 = await router.dispatchBot({
      botId: 'b-primary',
      callerBotId: 'upstream-caller',
      callChain: ['upstream-caller'],
      task: 'WAIT_TIMEOUT',
      cwd: tmpDir,
      modelProfile: { agent: 'codex', model: 'gpt-5-override' },
      waitMs: 5,
      signal: reqAc.signal,
    });
    assert.equal(res1.result.status, 'running');
    reqAc.abort(); // Detached initial MCP signal aborts; background fallback must still run!
    const settled1 = await router.waitForRun(res1.result.runId, 5_000);
    assert.equal(settled1?.status, 'timeout');
    assert.ok(settled1?.supersededByRunId, 'router-enforced timeout + detached run must trigger fallback');
    const settled2 = await router.waitForRun(settled1.supersededByRunId, 5_000);
    assert.equal(settled2?.status, 'completed');
    assert.equal(settled2?.botId, 'b-backup');
    assert.equal(seenFallbackAgent, 'claude');
    assert.equal(seenFallbackModel, 'claude-sonnet', 'fallback must NOT inherit failing primary modelProfile');

    // 2. enrichRun masks hotSwapping status as running & cancelConversationRuns during terminal updateRun prevents fallback resurrection.
    let sawRunningDuringHotSwap = false;
    const origUpdateRun = store.updateRun.bind(store);
    let releaseUpdate!: () => void;
    let enteredUpdate!: () => void;
    const updateEntered = new Promise<void>((r) => { enteredUpdate = r; });
    const updateGate = new Promise<void>((r) => { releaseUpdate = r; });
    let holdFirstTerminalUpdate = true;
    t.mock.method(store, 'updateRun', async (id: string, patch: Partial<import('../../../src/shared/types.ts').BotRunRecord>, updater?: unknown) => {
      if (holdFirstTerminalUpdate && patch.status === 'failed') {
        holdFirstTerminalUpdate = false;
        const storedRunning = await store.getRun(id);
        if (storedRunning) {
          const masked = await router.enrichRun({ ...storedRunning, status: 'failed' });
          sawRunningDuringHotSwap = masked.status === 'running';
        }
        enteredUpdate();
        await updateGate;
      }
      return origUpdateRun(id, patch, updater as never);
    });

    const bBefore = b1Attempts;
    seenFallbackAgent = undefined;
    const convId = 'conv-cancel-race-test';
    const res2 = await router.dispatchBot({
      botId: 'b-primary',
      task: 'FAST_FAIL',
      cwd: tmpDir,
      conversationId: convId,
      waitMs: 0,
    });
    await updateEntered;
    assert.equal(sawRunningDuringHotSwap, true, 'enrichRun must mask hotSwapping run as running before supersededByRunId');
    await router.cancelConversationRuns(convId);
    releaseUpdate();
    await router.waitForRun(res2.result.runId, 5_000);
    await delay(50);
    assert.equal(b1Attempts, bBefore + 1);
    assert.equal(seenFallbackAgent, undefined, 'cancelled conversation must NOT resurrect non-daemon fallback');
  });

  it('aborts dispatchBotMultiModel without spawning models when conversation is cancelled during appendRunsAtomic', async (t) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agb-multimodel-cancel-'));
    t.after(async () => rm(tmpDir, { recursive: true, force: true }));

    const store = new BotStore({ dataDir: tmpDir });
    const registry = new AdapterRegistry();
    let executedCount = 0;

    for (const agent of ['codex', 'claude'] as const) {
      registry.register({
        agent,
        mcpBridgeModes: ['plan'],
        async checkHealth() { throw new Error('unused'); },
        buildInvocation(_b, req) { return { cmd: agent, args: [], cwd: req.cwd, enforcementNote: agent }; },
        async execute() {
          executedCount += 1;
          return {
            status: 'completed',
            output: 'ok',
            stderr: '',
            exitCode: 0,
            commandPreview: agent,
            enforcementNote: `${agent}:plan`,
          };
        },
      });
    }

    await store.createBot({
      id: 'mm-bot',
      name: 'MM Bot',
      agent: 'codex',
      model: 'gpt-5',
      extraModels: [{ agent: 'claude', model: 'claude-sonnet' }],
      permissionMode: 'plan',
      routingPrompt: 'multi',
    });

    const router = new BotRouter({ store, registry });
    t.after(async () => router.shutdownAsync());

    const origAppendRunsAtomic = store.appendRunsAtomic.bind(store);
    const convId = 'conv-mm-cancel-race';
    t.mock.method(store, 'appendRunsAtomic', async (records: import('../../../src/shared/types.ts').BotRunRecord[], check?: unknown) => {
      const inserted = await origAppendRunsAtomic(records, check as never);
      await router.cancelConversationRuns(convId);
      return inserted;
    });

    await assert.rejects(
      () =>
        router.dispatchBotMultiModel({
          botId: 'mm-bot',
          task: 'Review concurrently',
          cwd: tmpDir,
          conversationId: convId,
          multiModel: true,
          waitMs: 5_000,
        }),
      /cancelled/i,
    );
    assert.equal(executedCount, 0, 'cancelled multi-model batch must spawn zero child executions');
    const persisted = await store.listRuns();
    assert.equal(persisted.length, 2);
    assert.ok(persisted.every((r) => r.status === 'cancelled'), 'pre-admitted runs must be marked cancelled');
  });

  it('waitForRun continues after transient waitSlot error and hotSwapSlot enforces active_children_pending + explicit cancel', async (t) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agb-p2-slot-'));
    t.after(async () => rm(tmpDir, { recursive: true, force: true }));

    const store = new BotStore({ dataDir: tmpDir });
    await store.createBot({ id: 'hs-bot', name: 'HS', agent: 'pi', permissionMode: 'plan', routingPrompt: 'hs' });

    // 1. Cross-process waitForRun with transient waitSlot failure must NOT return running prematurely.
    const runCross = 'cross-wait-run-1';
    await store.appendRun({
      runId: runCross,
      botId: 'hs-bot',
      botName: 'HS',
      agent: 'pi',
      permissionMode: 'plan',
      cwd: tmpDir,
      task: 'cross',
      status: 'running',
      pid: process.pid,
      exitCode: null,
      output: '',
      commandPreview: 'pi',
      startedAt: new Date().toISOString(),
      slotId: 'slot-cross-1',
      slotEpoch: 1,
    });

    let waitSlotCalls = 0;
    let releaseHotSwapWait!: () => void;
    const waitGate = new Promise<void>((r) => { releaseHotSwapWait = r; });
    const fakeDaemon = Object.create((await import('../../../src/mcp/zerogrokd-client.ts')).ZerogrokdClient.prototype) as {
      waitSlot: (slotId: string, sig: AbortSignal) => Promise<unknown>;
      hotSwapSlot: () => Promise<unknown>;
      cancelRun: () => Promise<void>;
      waitForEvents: (_o?: unknown, sig?: AbortSignal) => Promise<unknown>;
      inspectDag: () => Promise<{ runs: Array<{ runId: string; status: string; exitCode?: number }> }>;
      shutdown: () => Promise<void>;
    };
    fakeDaemon.waitSlot = async (slotId: string, sig: AbortSignal) => {
      if (slotId === 'slot-cross-1') {
        waitSlotCalls += 1;
        if (waitSlotCalls === 1) {
          throw new Error('transient waitSlot error');
        }
        await store.updateRun(runCross, { status: 'completed', exitCode: 0, output: 'done-cross', finishedAt: new Date().toISOString() });
        return { state: 'completed' };
      }
      await waitGate;
      if (sig.aborted) return undefined;
      return { state: 'cancelled' };
    };
    fakeDaemon.hotSwapSlot = async () => ({ newRunId: 'daemon-hs-ep2', fencing: { epoch: 2 } });
    fakeDaemon.cancelRun = async () => { releaseHotSwapWait(); };
    fakeDaemon.waitForEvents = (_o, sig) =>
      new Promise((resolve) => {
        if (sig?.aborted) return resolve(undefined);
        sig?.addEventListener('abort', () => resolve(undefined), { once: true });
      });
    fakeDaemon.inspectDag = async () => ({ runs: [{ runId: 'daemon-hs-ep2', status: 'cancelled' }] });
    fakeDaemon.shutdown = async () => {};

    const registry = new AdapterRegistry();
    registry.register({
      agent: 'pi',
      mcpBridgeModes: ['plan'],
      async checkHealth() { throw new Error('unused'); },
      buildInvocation(_b, req) { return { cmd: 'pi', args: [], cwd: req.cwd, enforcementNote: 'pi:plan' }; },
      async execute(_b, _r, runner) {
        const res = await runner?.({ cmd: 'pi', args: [], cwd: tmpDir });
        return {
          status: res?.exitCode === 0 ? 'completed' : 'cancelled',
          output: res?.stdout ?? '',
          stderr: res?.stderr ?? '',
          exitCode: res?.exitCode ?? null,
          commandPreview: 'pi',
          enforcementNote: 'pi:plan',
        };
      },
    });
    const router = new BotRouter({ store, registry, zerogrokd: fakeDaemon as never });
    t.after(async () => router.shutdownAsync());

    const waitedCross = await router.waitForRun(runCross, 2_000);
    assert.equal(waitedCross?.status, 'completed', 'waitForRun must retry after transient waitSlot error');

    // 2. hotSwapSlot must reject submit_handoff(done) while a direct child is running, and keep cancelled status on explicit cancel.
    await store.appendRun({
      runId: 'src-hs-ep1',
      botId: 'hs-bot',
      botName: 'HS',
      agent: 'pi',
      permissionMode: 'plan',
      cwd: tmpDir,
      task: 'swap task',
      status: 'failed',
      exitCode: 1,
      output: '',
      commandPreview: 'pi',
      startedAt: new Date().toISOString(),
      slotId: 'slot-hs-guard',
      slotEpoch: 1,
    });
    const bridgeRegisterSpy = t.mock.method(router['bridge'], 'registerRun');
    const swapAsync = await router.hotSwapSlot({ runId: 'src-hs-ep1', reason: 'test', waitMs: 0 });
    const regOpts = bridgeRegisterSpy.mock.calls[0]?.arguments[0] as {
      onSubmitHandoff: (h: import('../../../src/shared/types.ts').HandoffEnvelope) => Promise<void>;
    };
    await store.appendRun({
      runId: 'running-child-1',
      botId: 'hs-bot',
      botName: 'HS',
      agent: 'pi',
      permissionMode: 'plan',
      cwd: tmpDir,
      task: 'child',
      status: 'running',
      exitCode: null,
      output: '',
      parentRunId: swapAsync.newRunId,
      rootRunId: 'src-hs-ep1',
      commandPreview: 'pi',
      startedAt: new Date().toISOString(),
    });
    await assert.rejects(
      () =>
        regOpts.onSubmitHandoff({
          status: 'done',
          summary: 'premature done',
          artifacts: [],
          evidence: [],
          source: 'mcp_tool',
        }),
      (err: unknown) => err instanceof BotRouterError && err.code === 'active_children_pending',
    );
    await store.updateRun('running-child-1', { status: 'completed', exitCode: 0, finishedAt: new Date().toISOString() });
    await regOpts.onSubmitHandoff({
      status: 'done',
      summary: 'all children finished',
      artifacts: [],
      evidence: [],
      source: 'mcp_tool',
    });
    await router.cancelRun({ runId: swapAsync.newRunId, cascade: false });
    const cancelledEp2 = await store.getRun(swapAsync.newRunId);
    assert.equal(cancelledEp2?.status, 'cancelled', 'explicit cancel must not be overwritten to completed');
  });

  it('ZerogrokdClient shutdown() during ensureStarted() prevents spawnDaemon and clears externalDaemon', async (t) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agb-zg-client-race-'));
    t.after(async () => rm(tmpDir, { recursive: true, force: true }));

    const { ZerogrokdClient } = await import('../../../src/mcp/zerogrokd-client.ts');
    const client = new ZerogrokdClient({ binaryPath: '/nonexistent/zerogrokd', dataDir: tmpDir });
    let releaseProbe!: () => void;
    let enteredProbe!: () => void;
    const probeEntered = new Promise<void>((r) => { enteredProbe = r; });
    const probeGate = new Promise<void>((r) => { releaseProbe = r; });
    let spawnCalled = false;

    const clientInternals = client as unknown as {
      closed: boolean;
      externalDaemon: boolean;
      probeExistingDaemon: () => Promise<boolean>;
      spawnDaemon: () => Promise<void>;
    };
    clientInternals.probeExistingDaemon = async () => {
      enteredProbe();
      await probeGate;
      if (!clientInternals.closed) {
        clientInternals.externalDaemon = true;
        return true;
      }
      return false;
    };
    clientInternals.spawnDaemon = async () => {
      spawnCalled = true;
    };

    const startP = client.ensureStarted();
    await probeEntered;
    const shutP = client.shutdown();
    releaseProbe();
    await Promise.all([
      startP.catch(() => {}),
      shutP,
    ]);
    assert.equal(spawnCalled, false, 'shutdown during probe must not call spawnDaemon');
    assert.equal(client.isRunning, false, 'client.isRunning must remain false after shutdown');
  });

  it('recommends waitMs: 120000 for polling running background tasks', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    await store.createBot({
      id: 'poll-hint-bot',
      name: 'Poll Hint Bot',
      agent: 'pi',
      permissionMode: 'plan',
      routingPrompt: 'Slow task',
      timeoutMs: 30_000,
    });
    const gate = Promise.withResolvers<void>();
    const registry = new AdapterRegistry();
    registry.register({
      ...createMockAdapter('pi'),
      async execute(_bot, req) {
        req.signal?.addEventListener('abort', () => gate.resolve(), { once: true });
        await gate.promise;
        return {
          status: 'cancelled',
          output: 'cancelled',
          stderr: '',
          exitCode: null,
          commandPreview: 'pi -p',
          enforcementNote: 'pi:plan',
        };
      },
    });
    const router = new BotRouter({ store, registry, zerogrokd: false });
    try {
      const dispatchRes = await router.dispatchBot({
        botId: 'poll-hint-bot',
        task: 'Wait in background',
        cwd: tmpDir,
        waitMs: 100,
      });
      assert.equal(dispatchRes.result.status, 'running');
      assert.match(dispatchRes.result.output, /waitMs:\s*120000/);
    } finally {
      gate.resolve();
      await router.shutdownAsync();
    }
  });
});
