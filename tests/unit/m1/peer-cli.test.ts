import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { LocalPeerMcpBridge } from '../../../src/mcp/peer-bridge.ts';
import { BotStore } from '../../../src/store/bot-store.ts';

const execFileAsync = promisify(execFile);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const PEER_CLI = path.join(REPO_ROOT, 'dist/cli/peer.mjs');

describe('ZeroGrok Peer CLI (dist/cli/peer.mjs)', () => {
  let tmpDir: string;
  let mockBinDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agb-peer-cli-'));
    mockBinDir = path.join(tmpDir, 'mock-bin');
    const { mkdirSync, writeFileSync, chmodSync } = await import('node:fs');
    mkdirSync(mockBinDir, { recursive: true });
    const mockCli = path.join(REPO_ROOT, 'tests/e2e/mock-cli.mjs');
    for (const binName of ['pi', 'codex', 'cursor-agent', 'opencode']) {
      const shim = path.join(mockBinDir, binName);
      writeFileSync(
        shim,
        `#!/bin/sh\nMOCK_CLI_NAME="${binName}" exec "${process.execPath}" "${mockCli}" "$@"\n`,
        { mode: 0o755 },
      );
      chmodSync(shim, 0o755);
    }
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('blocks standalone calls and every batch item when the plugin or caller is disabled', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    for (const id of ['caller', 'peer']) {
      await store.createBot({ id, name: id, agent: 'codex', routingPrompt: 'test', permissionMode: 'full' });
    }
    const run = (...args: string[]) => spawnSync(process.execPath, [PEER_CLI, ...args], {
      cwd: tmpDir,
      env: { ...process.env, PATH: `${mockBinDir}:${process.env.PATH ?? ''}`, AGENT_BOTS_DATA_DIR: tmpDir, ZEROGROK_CALLER_BOT_ID: 'caller' },
      encoding: 'utf8',
    });
    await store.setPluginEnabled(false);
    assert.equal(JSON.parse(run('list', '--json').stdout).code, 'plugin_disabled');
    const call = () => run('call', '--bot', 'peer', '--task', 'do not run');
    assert.equal(call().status, 1);
    assert.match(call().stderr, /plugin_disabled/);
    const batch = run('batch', '--spec-json', JSON.stringify([{ bot: 'peer', task: 'one' }, { bot: 'peer', task: 'two' }]), '--json');
    assert.equal(batch.status, 1);
    for (const item of JSON.parse(batch.stdout).results) {
      assert.equal(item.runId, undefined);
      assert.match(item.error, /plugin_disabled/);
      assert.equal(item.code, 'plugin_disabled');
    }

    await store.setPluginEnabled(true);
    await store.updateBot({ id: 'caller', enabled: false });
    assert.match(call().stderr, /bot_disabled.*Caller/);
    await writeFile(path.join(tmpDir, 'settings.json'), '{invalid');
    assert.match(call().stderr, /settings_unavailable/);
    assert.deepEqual(await store.listRuns(), []);
  });

  it('exempts a waiting same-cwd parent from the write lock for CLI call and batch, but not an active sibling', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    for (const id of ['caller', 'peer']) {
      await store.createBot({ id, name: id, agent: 'codex', routingPrompt: 'test', permissionMode: 'full' });
    }
    const parent = await store.appendRun({
      runId: 'cli-parent', botId: 'caller', botName: 'caller', agent: 'codex', permissionMode: 'full',
      cwd: tmpDir, task: 'parent', commandPreview: 'codex exec', status: 'running',
      exitCode: null, output: '', ownerPid: process.pid, startedAt: new Date().toISOString(),
    });
    const run = (...args: string[]) => spawnSync(process.execPath, [PEER_CLI, ...args, '--json'], {
      cwd: tmpDir,
      env: {
        ...process.env,
        PATH: `${mockBinDir}:${process.env.PATH ?? ''}`,
        AGENT_BOTS_DATA_DIR: tmpDir,
        ZEROGROK_PARENT_RUN_ID: parent.runId,
        ZEROGROK_ROOT_RUN_ID: parent.runId,
        ZEROGROK_CALLER_BOT_ID: parent.botId,
        ZEROGROK_CALL_DEPTH: '0',
        ZEROGROK_CALL_CHAIN: parent.botId,
        ZEROGROK_MAX_CONCURRENT_RUNS: '6',
        ZEROGROK_MAX_CONCURRENT_RUNS_PER_ENGINE: '4',
      },
      encoding: 'utf8',
      timeout: 10_000,
    });
    const call = (task: string) => run('call', '--bot', 'peer', '--task', task);
    const batch = (concurrency: number, items: Array<{ task: string; cwd?: string }>) =>
      run('batch', '--concurrency', String(concurrency), '--spec-json',
        JSON.stringify(items.map((item) => ({ bot: 'peer', ...item }))));
    const assertCompleted = async (runId: string) => {
      const child = await store.getRun(runId);
      assert.equal(child?.status, 'completed');
      assert.equal(child?.parentRunId, parent.runId);
      assert.equal(child?.syncPeerCall, true);
      assert.equal(child?.canonicalCwd, await realpath(tmpDir));
    };

    const called = call('sync writer');
    assert.equal(called.status, 0, called.stderr);
    await assertCompleted(JSON.parse(called.stdout).run.runId);
    const serial = batch(1, [{ task: 'serial one' }, { task: 'serial two' }]);
    assert.equal(serial.status, 0, serial.stderr);
    const serialResult = JSON.parse(serial.stdout);
    assert.deepEqual(serialResult.summary, { total: 2, completed: 2, failed: 0 });
    for (const item of serialResult.results) await assertCompleted(item.runId);

    // Hold a real admission record open to make the competing writer deterministic.
    const sibling = await store.appendRun({
      ...parent, runId: 'cli-active-sibling', botId: 'peer', botName: 'peer', task: 'active writer',
      parentRunId: parent.runId, rootRunId: parent.runId, syncPeerCall: true,
    });
    const conflict = /cwd_write_conflict: peer \(cli-active-sibling, codex:full\)/;
    const deniedCall = call('conflicting call');
    assert.equal(deniedCall.status, 1);
    assert.match(deniedCall.stderr, /busy/);
    assert.match(deniedCall.stderr, conflict);

    const otherCwd = path.join(tmpDir, 'other-project');
    await mkdir(otherCwd);
    const parallel = batch(2, [{ task: 'conflicting batch item' }, { task: 'independent writer', cwd: otherCwd }]);
    assert.equal(parallel.status, 1, parallel.stderr);
    const parallelResult = JSON.parse(parallel.stdout);
    assert.deepEqual(parallelResult.summary, { total: 2, completed: 1, failed: 1 });
    const [deniedItem, independentItem] = parallelResult.results;
    assert.equal(deniedItem.code, 'busy');
    assert.equal(deniedItem.runId, undefined);
    assert.match(deniedItem.error, conflict);
    assert.equal(independentItem.status, 'completed');
    const runs = await store.listRuns();
    assert.equal(runs.find((item) => item.runId === parent.runId)?.status, 'running');
    assert.equal(runs.find((item) => item.runId === sibling.runId)?.status, 'running');
    assert.ok(!runs.some((item) => item.task.startsWith('conflicting')));
  });

  it('lists enabled bots, calls peer bot by ID or Chinese name with --task-file, records lineage, and enforces cycle/depth limits', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    await store.createBot({
      id: 'dev-bot',
      name: '开发专家',
      agent: 'pi',
      routingPrompt: '开发代码',
      permissionMode: 'full',
    });
    await store.createBot({
      id: 'qa-bot',
      name: '测试专家',
      agent: 'codex',
      routingPrompt: '执行测试',
      permissionMode: 'full',
    });
    await store.createBot({
      id: 'off-bot',
      name: 'Disabled',
      agent: 'cursor',
      routingPrompt: 'Disabled',
      permissionMode: 'chat',
      enabled: false,
    });

    const rootCwd = path.join(tmpDir, 'root-project');
    const peerCwd = path.join(tmpDir, 'peer-project');
    await Promise.all([mkdir(rootCwd), mkdir(peerCwd)]);
    await store.appendRun({
      runId: 'root-run-1', botId: 'dev-bot', botName: '开发专家', agent: 'pi', permissionMode: 'full',
      cwd: rootCwd, task: 'legacy root', commandPreview: 'pi -p', status: 'completed',
      exitCode: 0, output: 'done', startedAt: '2026-11-29T01:00:00Z',
    });

    const baseEnv = {
      ...process.env,
      PATH: `${mockBinDir}:${process.env.PATH ?? ''}`,
      AGENT_BOTS_DATA_DIR: tmpDir,
      ZEROGROK_PARENT_RUN_ID: 'root-run-1',
      ZEROGROK_ROOT_RUN_ID: 'root-run-1',
      ZEROGROK_CALLER_BOT_ID: 'dev-bot',
      ZEROGROK_CALL_DEPTH: '0',
      ZEROGROK_CALL_CHAIN: 'dev-bot',
    };

    // 1. list --json
    const listRes = spawnSync(process.execPath, [PEER_CLI, 'list', '--json'], {
      cwd: tmpDir,
      env: baseEnv,
      encoding: 'utf8',
    });
    assert.equal(listRes.status, 0, listRes.stderr);
    const listed = JSON.parse(listRes.stdout) as { bots: Array<{ id: string; inCallChain: boolean }> };
    assert.equal(listed.bots.length, 2);
    assert.equal(listed.bots.find((b) => b.id === 'dev-bot')?.inCallChain, true);
    assert.equal(listed.bots.find((b) => b.id === 'qa-bot')?.inCallChain, false);

    // 2. call by Chinese name + --task-file
    const taskFile = path.join(tmpDir, 'peer-task.txt');
    await writeFile(taskFile, 'Line 1\nLine 2: verify API', 'utf8');
    const callRes = spawnSync(
      process.execPath,
      [PEER_CLI, 'call', '--bot', '测试专家', '--task-file', taskFile, '--cwd', peerCwd, '--json'],
      { cwd: tmpDir, env: baseEnv, encoding: 'utf8' },
    );
    assert.equal(callRes.status, 0, callRes.stderr);
    const called = JSON.parse(callRes.stdout) as {
      run: {
        runId: string;
        botId: string;
        status: string;
        parentRunId?: string;
        rootRunId?: string;
        callerBotId?: string;
        callDepth?: number;
        output: string;
      };
    };
    assert.equal(called.run.botId, 'qa-bot');
    assert.equal(called.run.status, 'completed');
    assert.equal(called.run.parentRunId, 'root-run-1');
    assert.equal(called.run.rootRunId, 'root-run-1');
    assert.equal(called.run.callerBotId, 'dev-bot');
    assert.equal(called.run.callDepth, 1);
    const storedPeer = await store.getRun(called.run.runId);
    assert.equal(storedPeer?.projectId, await realpath(rootCwd));
    assert.equal(storedPeer?.cwd, peerCwd);
    assert.ok(called.run.output.includes('MOCK_CODEX_OK'));

    // 3. status --run-id --json
    const statusRes = spawnSync(
      process.execPath,
      [PEER_CLI, 'status', '--run-id', called.run.runId, '--json'],
      { cwd: tmpDir, env: baseEnv, encoding: 'utf8' },
    );
    assert.equal(statusRes.status, 0, statusRes.stderr);
    const statusJson = JSON.parse(statusRes.stdout) as { run: { runId: string; status: string } };
    assert.equal(statusJson.run.runId, called.run.runId);
    assert.equal(statusJson.run.status, 'completed');

    // 4. Cycle rejection when calling dev-bot which is in ZEROGROK_CALL_CHAIN
    const cycleRes = spawnSync(
      process.execPath,
      [PEER_CLI, 'call', '--bot', 'dev-bot', '--task', 'Cycle back', '--cwd', tmpDir],
      { cwd: tmpDir, env: baseEnv, encoding: 'utf8' },
    );
    assert.notEqual(cycleRes.status, 0);
    assert.match(cycleRes.stderr, /Peer call cycle detected/);

    // 5. Depth rejection when ZEROGROK_CALL_DEPTH is already at max (3 -> child 4)
    const depthRes = spawnSync(
      process.execPath,
      [PEER_CLI, 'call', '--bot', 'qa-bot', '--task', 'Too deep', '--cwd', tmpDir],
      {
        cwd: tmpDir,
        env: { ...baseEnv, ZEROGROK_CALL_DEPTH: '3' },
        encoding: 'utf8',
      },
    );
    assert.notEqual(depthRes.status, 0);
    assert.match(depthRes.stderr, /exceeds maximum allowed depth/);

    // 6. peer read + --from-run + --context size guard + peer batch
    const readRes = spawnSync(
      process.execPath,
      [PEER_CLI, 'read', '--run-id', called.run.runId, '--offset', '0', '--limit', '200', '--json'],
      { cwd: tmpDir, env: baseEnv, encoding: 'utf8' },
    );
    assert.equal(readRes.status, 0, readRes.stderr);
    const readJson = JSON.parse(readRes.stdout) as { text: string; runId: string };
    assert.equal(readJson.runId, called.run.runId);
    assert.ok(readJson.text.includes('MOCK_CODEX_OK'));

    const oversizeRes = spawnSync(
      process.execPath,
      [PEER_CLI, 'call', '--bot', 'qa-bot', '--task', 'Oversized ctx', '--context', 'X'.repeat(8_500), '--cwd', tmpDir],
      { cwd: tmpDir, env: baseEnv, encoding: 'utf8' },
    );
    assert.notEqual(oversizeRes.status, 0);
    assert.match(oversizeRes.stderr, /exceeds 8000 chars/);

    const fromRunRes = spawnSync(
      process.execPath,
      [
        PEER_CLI,
        'call',
        '--bot',
        'qa-bot',
        '--task',
        'Follow-up with summary',
        '--from-run',
        called.run.runId,
        '--cwd',
        tmpDir,
        '--json',
      ],
      { cwd: tmpDir, env: baseEnv, encoding: 'utf8' },
    );
    assert.equal(fromRunRes.status, 0, fromRunRes.stderr);

    const extraCwds = ['c3', 'c4', 'c5'].map((name) => path.join(tmpDir, name));
    await Promise.all(extraCwds.map((dir) => mkdir(dir)));
    const batchRes = spawnSync(
      process.execPath,
      [
        PEER_CLI,
        'batch',
        '--spec-json',
        JSON.stringify([
          { bot: 'qa-bot', task: 'Batch A', cwd: rootCwd },
          { bot: 'qa-bot', task: 'Batch B', cwd: peerCwd },
          { bot: 'qa-bot', task: 'Batch C', cwd: extraCwds[0] },
          { bot: 'qa-bot', task: 'Batch D', cwd: extraCwds[1] },
          { bot: 'qa-bot', task: 'Batch E', cwd: extraCwds[2] },
        ]),
        '--concurrency',
        '5',
        '--cwd',
        tmpDir,
        '--json',
      ],
      { cwd: tmpDir, env: baseEnv, encoding: 'utf8' },
    );
    assert.equal(batchRes.status, 0, batchRes.stderr);
    const batchJson = JSON.parse(batchRes.stdout) as { summary: { total: number; completed: number }; results: unknown[] };
    assert.equal(batchJson.summary.total, 5);
    assert.equal(batchJson.summary.completed, 5);

    const sixItemsRejected = spawnSync(
      process.execPath,
      [
        PEER_CLI,
        'batch',
        '--spec-json',
        JSON.stringify([1, 2, 3, 4, 5, 6].map((i) => ({ bot: 'qa-bot', task: `Item ${i}`, cwd: tmpDir }))),
        '--concurrency',
        '6',
        '--cwd',
        tmpDir,
        '--json',
      ],
      { cwd: tmpDir, env: baseEnv, encoding: 'utf8' },
    );
    assert.equal(sixItemsRejected.status, 1);
    assert.match(sixItemsRejected.stderr, /1\.\.5 items/);

    // 7. peer batch keeps polling slow tasks until terminal completion
    const slowBatchRes = spawnSync(
      process.execPath,
      [
        PEER_CLI,
        'batch',
        '--spec-json',
        JSON.stringify([{ bot: 'qa-bot', task: 'Slow batch item' }]),
        '--cwd',
        tmpDir,
        '--json',
      ],
      {
        cwd: tmpDir,
        env: { ...baseEnv, MOCK_CLI_SCENARIO: JSON.stringify({ delayMs: 400 }) },
        encoding: 'utf8',
      },
    );
    assert.equal(slowBatchRes.status, 0, slowBatchRes.stderr);
    const slowBatchJson = JSON.parse(slowBatchRes.stdout) as {
      summary: { total: number; completed: number };
      results: Array<{ status: string }>;
    };
    assert.equal(slowBatchJson.summary.completed, 1);
    assert.equal(slowBatchJson.results[0]?.status, 'completed');

    // 8. Failing peer call returns structured failureReport in JSON output
    const scenarioPath = path.join(tmpDir, 'quota-fail-scenario.json');
    await writeFile(
      scenarioPath,
      JSON.stringify({ exitCode: 1, stderr: "You've hit your usage limit" }),
      'utf8',
    );
    const failedCallRes = spawnSync(
      process.execPath,
      [PEER_CLI, 'call', '--bot', 'qa-bot', '--task', 'Trigger CLI fail', '--cwd', tmpDir, '--json'],
      {
        cwd: tmpDir,
        env: {
          ...baseEnv,
          MOCK_CLI_SCENARIO_FILE: scenarioPath,
        },
        encoding: 'utf8',
      },
    );
    assert.equal(failedCallRes.status, 1);
    const failedJson = JSON.parse(failedCallRes.stdout) as {
      run: { status: string; failureReport?: { category: string; recommendedAction: string } };
      failureReport?: { category: string; recommendedAction: string };
    };
    assert.equal(failedJson.run.status, 'failed');
    assert.equal(failedJson.failureReport?.category, 'quota_or_rate_limit');
    assert.equal(failedJson.failureReport?.recommendedAction, 'hot_swap_fallback_bot');
  });

  it('supports dispatch, wait, and hot-swap subcommands via ZEROGROK_BRIDGE_URL /cli-tool', async (t) => {
    const { LocalPeerMcpBridge } = await import('../../../src/mcp/peer-bridge.ts');
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agb-peer-cli-bridge-'));
    t.after(async () => {
      await rm(tmpDir, { recursive: true, force: true });
    });

    const received: Array<{ tool: string; req: unknown }> = [];
    const bridge = new LocalPeerMcpBridge({
      listPeers: async () => [
        {
          id: 'bot-qa',
          name: 'QA Bot',
          agent: 'pi',
          permissionMode: 'plan',
          whenToUse: 'QA',
          inCallChain: false,
        },
      ],
      callPeer: async (_b, req) => ({ runId: 'r-sync', botId: req.botId, status: 'completed', durationMs: 5 }),
      dispatchPeer: async (_b, req) => {
        received.push({ tool: 'peer_dispatch', req });
        return {
          runId: 'r-async-1',
          botId: req.botId,
          agent: 'pi',
          permissionMode: 'plan',
          status: 'running',
          startedAt: '2026-12-03T10:00:00.000Z',
        };
      },
      waitPeers: async (_b, req) => {
        received.push({ tool: 'peer_wait', req });
        return {
          settled: true,
          summary: { total: 1, running: 0, completed: 1, failed: 0, blocked: 0 },
          results: [{ runId: 'r-async-1', botId: 'bot-qa', status: 'completed', durationMs: 12 }],
        };
      },
      readOutput: async (_b, req) => ({
        runId: req.runId,
        offset: 0,
        nextOffset: null,
        totalChars: 0,
        totalBytes: 0,
        text: '',
      }),
      hotSwapPeer: async (_b, req) => {
        received.push({ tool: 'peer_hot_swap', req });
        return {
          slotId: 'slot-qa',
          epoch: 2,
          oldRunId: req.runId ?? 'r-async-1',
          newRunId: 'r-async-2',
          botId: req.newBotId ?? 'bot-qa',
          botName: 'QA Bot',
          status: 'completed',
          inheritedPriorSandbox: true,
          relinkedChildRunIds: ['child-test-1'],
        };
      },
    });

    const spec = await bridge.registerRun(
      {
        runId: 'parent-cli-run',
        botId: 'bot-dev',
        rootRunId: 'parent-cli-run',
        callDepth: 0,
        callChain: ['bot-dev'],
        cwd: tmpDir,
        canCallPeers: true,
        onSubmitHandoff: async () => {},
      },
      3600,
    );
    const bridgeEnv = {
      ...process.env,
      AGENT_BOTS_DATA_DIR: tmpDir,
      ZEROGROK_BRIDGE_URL: spec.url.replace(/\/mcp$/, '/cli-tool'),
      ZEROGROK_BRIDGE_TOKEN: spec.token,
    };

    try {
      const disp = await execFileAsync(
        process.execPath,
        [PEER_CLI, 'dispatch', '--bot', 'bot-qa', '--task', 'Async QA', '--json'],
        { cwd: tmpDir, env: bridgeEnv, encoding: 'utf8' },
      );
      assert.equal(JSON.parse(disp.stdout).runId, 'r-async-1');

      const waitRes = await execFileAsync(
        process.execPath,
        [PEER_CLI, 'wait', '--run-id', 'r-async-1', '--mode', 'all', '--wait-ms', '5000', '--json'],
        { cwd: tmpDir, env: bridgeEnv, encoding: 'utf8' },
      );
      assert.equal(JSON.parse(waitRes.stdout).settled, true);

      const swapRes = await execFileAsync(
        process.execPath,
        [
          PEER_CLI,
          'hot-swap',
          '--run-id',
          'r-async-1',
          '--progress-summary',
          'Keep half-written tests',
          '--inherit-sandbox',
          'true',
          '--json',
        ],
        { cwd: tmpDir, env: bridgeEnv, encoding: 'utf8' },
      );
      const swapJson = JSON.parse(swapRes.stdout) as { newRunId: string; inheritedPriorSandbox: boolean };
      assert.equal(swapJson.newRunId, 'r-async-2');
      assert.equal(swapJson.inheritedPriorSandbox, true);
      assert.equal((received[2]?.req as { progressSummary?: string })?.progressSummary, 'Keep half-written tests');
    } finally {
      await bridge.close();
    }
  });

  it('forwards --multi-model and --model flags via peer call and lists extraModels in peer list', async () => {
    const received: Array<{ tool: string; req: Record<string, unknown> }> = [];
    const bridge = new LocalPeerMcpBridge({
      listPeers: async () => [
        {
          id: 'reviewer',
          name: 'Reviewer',
          agent: 'pi',
          model: 'm1',
          extraModels: ['codex/m2'],
          permissionMode: 'plan',
          whenToUse: 'Review',
          inCallChain: false,
        },
      ],
      callPeer: async (_binding, req) => {
        received.push({ tool: 'peer_call', req: req as unknown as Record<string, unknown> });
        return {
          runId: 'cli-mm-1',
          botId: req.botId,
          status: 'completed',
          durationMs: 25,
          multiModel: true,
          multiModelGroupId: 'grp-cli-1',
          runIds: ['cli-mm-1', 'cli-mm-2'],
          runs: [
            { runId: 'cli-mm-1', agent: 'pi', modelProfileKey: 'pi:m1', status: 'completed', durationMs: 12 },
            { runId: 'cli-mm-2', agent: 'codex', modelProfileKey: 'codex:m2', status: 'completed', durationMs: 25 },
          ],
        };
      },
      readOutput: async () => assert.fail('No read expected'),
    });
    const spec = await bridge.registerRun({
      runId: 'cli-caller-mm',
      rootRunId: 'cli-caller-mm',
      botId: 'web',
      callDepth: 0,
      callChain: ['web'],
      cwd: tmpDir,
      canCallPeers: true,
      onSubmitHandoff: async () => {},
    });
    const bridgeEnv = {
      ...process.env,
      AGENT_BOTS_DATA_DIR: tmpDir,
      ZEROGROK_BRIDGE_URL: spec.url.replace(/\/mcp$/, '/cli-tool'),
      ZEROGROK_BRIDGE_TOKEN: spec.token,
    };

    try {
      const listRes = await execFileAsync(process.execPath, [PEER_CLI, 'list'], {
        cwd: tmpDir,
        env: bridgeEnv,
        encoding: 'utf8',
      });
      assert.match(listRes.stdout, /extra_models=codex\/m2/);

      const callRes = await execFileAsync(
        process.execPath,
        [
          PEER_CLI,
          'call',
          '--bot',
          'reviewer',
          '--task',
          'Audit critical PR',
          '--multi-model',
          '--model',
          'pi:m1[ctx=200k,effort=high]',
          '--model',
          'codex:m2',
          '--json',
        ],
        { cwd: tmpDir, env: bridgeEnv, encoding: 'utf8' },
      );
      const parsed = JSON.parse(callRes.stdout) as { multiModel?: boolean; runIds?: string[] };
      assert.equal(parsed.multiModel, true);
      assert.deepEqual(parsed.runIds, ['cli-mm-1', 'cli-mm-2']);
      assert.equal(received[0]?.req.multiModel, true);
      assert.deepEqual(received[0]?.req.models, ['pi:m1[ctx=200k,effort=high]', 'codex:m2']);

      const batchRes = await execFileAsync(
        process.execPath,
        [
          PEER_CLI,
          'batch',
          '--spec-json',
          JSON.stringify({
            calls: [{ bot: 'reviewer', task: 'Audit batch PR', multiModel: true }],
          }),
        ],
        { cwd: tmpDir, env: bridgeEnv, encoding: 'utf8' },
      );
      assert.match(batchRes.stdout, /ZeroGrok Peer Multi-Model Batch Item/);
      assert.match(batchRes.stdout, /pi:m1/);
      assert.match(batchRes.stdout, /codex:m2/);
    } finally {
      await bridge.close();
    }
  });

  it('rejects empty models:[] in non-bridge peer batch and outputs runId/runIds/status in non-bridge peer call --multi-model --json', async () => {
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

    const batchRes = await execFileAsync(
      process.execPath,
      [
        PEER_CLI,
        'batch',
        '--spec-json',
        JSON.stringify({ calls: [{ bot: 'reviewer', task: 'Empty models', models: [] }] }),
        '--json',
      ],
      { cwd: tmpDir, env: { ...process.env, AGENT_BOTS_DATA_DIR: tmpDir }, encoding: 'utf8' },
    ).then(
      (ok) => ({ stdout: ok.stdout, code: 0 }),
      (err: { stdout?: string; code?: number }) => ({ stdout: err.stdout ?? '', code: err.code ?? 1 }),
    );
    assert.notEqual(batchRes.code, 0);
    const batchOut = JSON.parse(batchRes.stdout) as { results: Array<{ status: string; code?: string; multiModel?: boolean }> };
    assert.equal(batchOut.results[0]?.status, 'failed');
    assert.equal(batchOut.results[0]?.code, 'invalid_request');
    assert.equal(batchOut.results[0]?.multiModel, undefined);

    // Non-bridge peer call --multi-model --json includes runId, runIds, and status
    const callOut = await execFileAsync(
      process.execPath,
      [
        PEER_CLI,
        'call',
        '--bot',
        'reviewer',
        '--task',
        'Audit non-bridge',
        '--multi-model',
        '--json',
      ],
      {
        cwd: tmpDir,
        env: { ...process.env, AGENT_BOTS_DATA_DIR: tmpDir, PATH: `${mockBinDir}:${process.env.PATH ?? ''}` },
        encoding: 'utf8',
      },
    );
    assert.ok(callOut.stdout.trim().length > 0, 'non-bridge peer call --multi-model --json must output JSON');
    const parsed = JSON.parse(callOut.stdout) as { runId?: string; runIds?: string[]; status?: string };
    assert.equal(typeof parsed.runId, 'string');
    assert.ok(parsed.runId && parsed.runId.length > 0);
    assert.ok(Array.isArray(parsed.runIds) && parsed.runIds.length === 2);
    assert.equal(parsed.status, 'completed');
  });

  it('retries transient bridge socket resets on idempotent peer_list and coalesces peer_list in bridge batch', async () => {
    const http = await import('node:http');
    let listRequests = 0;
    let batchRequests = 0;
    let dropFirstList = true;

    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}') as { tool?: string; args?: Record<string, unknown> };
        if (parsed.tool === 'peer_list') {
          listRequests += 1;
          if (dropFirstList) {
            dropFirstList = false;
            req.socket.destroy();
            return;
          }
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            isError: false,
            data: { bots: [{ id: 'w1', name: 'Worker One', agent: 'codex', permissionMode: 'plan' }] },
            text: '',
          }));
          return;
        }
        if (parsed.tool === 'peer_batch') {
          batchRequests += 1;
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            isError: false,
            data: {
              summary: { total: 3, completed: 3, failed: 0, blocked: 0 },
              results: [
                { botId: 'w1', runId: 'r1', status: 'completed' },
                { botId: 'w1', runId: 'r2', status: 'completed' },
                { botId: 'w1', runId: 'r3', status: 'completed' },
              ],
            },
            text: '',
          }));
          return;
        }
        res.writeHead(404).end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const bridgeEnv = {
      ...process.env,
      ZEROGROK_BRIDGE_URL: `http://127.0.0.1:${addr.port}/cli-tool`,
      ZEROGROK_BRIDGE_TOKEN: 'test-token',
    };
    try {
      // 1. Transient socket reset on first peer_list attempt recovers via retry
      const listOut = await execFileAsync(process.execPath, [PEER_CLI, 'list', '--json'], {
        cwd: tmpDir,
        env: bridgeEnv,
        encoding: 'utf8',
      });
      const listData = JSON.parse(listOut.stdout) as { bots: Array<{ id: string }> };
      assert.equal(listData.bots[0]?.id, 'w1');
      assert.equal(listRequests, 2, 'must retry once after initial socket reset');

      // 2. Bridge batch with 3 items coalesces peer_list to a single RPC call
      listRequests = 0;
      const batchOut = await execFileAsync(
        process.execPath,
        [
          PEER_CLI,
          'batch',
          '--spec-json',
          JSON.stringify({
            calls: [
              { bot: 'Worker One', task: 't1' },
              { bot: 'Worker One', task: 't2' },
              { bot: 'Worker One', task: 't3' },
            ],
          }),
          '--json',
        ],
        { cwd: tmpDir, env: bridgeEnv, encoding: 'utf8' },
      );
      const batchData = JSON.parse(batchOut.stdout) as { summary: { completed: number } };
      assert.equal(batchData.summary.completed, 3);
      assert.equal(batchRequests, 1);
      assert.equal(listRequests, 1, '3 concurrent resolveBotIdViaBridge calls must coalesce into 1 peer_list RPC');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects standalone peer hot-swap --wait-ms and waits to settlement when --wait-ms is omitted', async (t) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agb-standalone-hs-'));
    try {
      const store = new BotStore({ dataDir: tmpDir });
      await store.setPluginEnabled(true);
      await store.createBot({
        id: 'hs-worker',
        name: 'HS Worker',
        agent: 'pi',
        permissionMode: 'plan',
        routingPrompt: 'work',
      });
      await store.appendRun({
        runId: 'old-hs-run',
        botId: 'hs-worker',
        botName: 'HS Worker',
        agent: 'pi',
        permissionMode: 'plan',
        cwd: tmpDir,
        task: 'task',
        status: 'failed',
        exitCode: 1,
        output: '',
        commandPreview: 'pi',
        startedAt: new Date().toISOString(),
        slotId: 'slot-hs-1',
        slotEpoch: 1,
      });

      const env: NodeJS.ProcessEnv = { ...process.env, AGENT_BOTS_DATA_DIR: tmpDir };
      delete env.ZEROGROK_BRIDGE_URL;
      delete env.ZEROGROK_BRIDGE_TOKEN;
      for (const waitArg of ['0', '500']) {
        await assert.rejects(
          () =>
            execFileAsync(
              process.execPath,
              [PEER_CLI, 'hot-swap', '--run-id', 'old-hs-run', '--wait-ms', waitArg, '--json'],
              { cwd: tmpDir, env, encoding: 'utf8' },
            ),
          (err: unknown) => {
            const msg = err && typeof err === 'object' ? `${(err as { stdout?: string; stderr?: string; message?: string }).stdout ?? ''}${(err as { stderr?: string }).stderr ?? ''}` : String(err);
            return msg.includes('--wait-ms');
          },
        );
      }

      // Omitting --wait-ms in standalone mode waits via waitFollowingEpochs, renders handoff, and returns statusExitCode.
      const { BotRouter } = await import('../../../src/mcp/router.ts');
      const { runStandalonePeerCommand } = await import('../../../src/cli/peer-standalone.ts');
      t.mock.method(BotRouter.prototype, 'hotSwapSlot', async () => ({
        slotId: 'slot-hs-1',
        epoch: 2,
        oldRunId: 'old-hs-run',
        newRunId: 'new-hs-ep2',
        botId: 'hs-worker',
        botName: 'HS Worker',
        status: 'running',
      }));
      t.mock.method(BotRouter.prototype, 'waitForRun', async () => ({
        runId: 'new-hs-ep2',
        botId: 'hs-worker',
        botName: 'HS Worker',
        agent: 'pi',
        permissionMode: 'plan',
        cwd: tmpDir,
        task: 'task',
        status: 'completed',
        exitCode: 0,
        output: 'settled',
        durationMs: 42,
        commandPreview: 'pi',
        startedAt: new Date().toISOString(),
        handoff: {
          status: 'done',
          summary: 'Standalone hot-swap settled cleanly',
          artifacts: [],
          evidence: [],
          source: 'mcp_tool',
        },
      }));
      const prevWrite = process.stdout.write.bind(process.stdout);
      let stdoutText = '';
      process.stdout.write = ((chunk: string | Uint8Array) => {
        stdoutText += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        return true;
      }) as typeof process.stdout.write;
      let exitCode: number;
      try {
        const parsed = {
          flags: new Map([
            ['--run-id', 'old-hs-run'],
            ['--data-dir', tmpDir],
          ]),
          multiFlags: new Map<string, string[]>(),
          bools: new Set<string>(),
        };
        exitCode = await runStandalonePeerCommand('hot-swap', parsed, false);
      } finally {
        process.stdout.write = prevWrite;
      }
      assert.equal(exitCode, 0);
      assert.match(stdoutText, /status=completed/);
      assert.match(stdoutText, /Standalone hot-swap settled cleanly/);

      // Also verify --json merges updated epoch, outputRef, error, and returns statusExitCode on multi-epoch failure.
      let waitCall = 0;
      t.mock.method(BotRouter.prototype, 'waitForRun', async () => {
        waitCall += 1;
        if (waitCall === 1) {
          return {
            runId: 'new-hs-ep2',
            botId: 'hs-worker',
            botName: 'HS Worker',
            agent: 'pi',
            permissionMode: 'plan',
            cwd: tmpDir,
            task: 'task',
            status: 'failed',
            exitCode: 1,
            output: '',
            supersededByRunId: 'new-hs-ep3',
            slotEpoch: 2,
            commandPreview: 'pi',
            startedAt: new Date().toISOString(),
          };
        }
        return {
          runId: 'new-hs-ep3',
          botId: 'hs-worker',
          botName: 'HS Worker',
          agent: 'pi',
          permissionMode: 'plan',
          cwd: tmpDir,
          task: 'task',
          status: 'denied',
          exitCode: 1,
          output: '',
          error: 'permission denied in ep3',
          outputRef: { runId: 'new-hs-ep3', path: '/tmp/ep3.txt', bytes: 120, truncated: false },
          slotEpoch: 3,
          commandPreview: 'pi',
          startedAt: new Date().toISOString(),
        };
      });
      t.mock.method(BotRouter.prototype, 'resolveLatestEpochRun', async () => ({
        runId: 'new-hs-ep3',
        botId: 'hs-worker',
        botName: 'HS Worker',
        agent: 'pi',
        permissionMode: 'plan',
        cwd: tmpDir,
        task: 'task',
        status: 'denied',
        exitCode: 1,
        output: '',
        error: 'permission denied in ep3',
        outputRef: { runId: 'new-hs-ep3', path: '/tmp/ep3.txt', bytes: 120, truncated: false },
        slotEpoch: 3,
        commandPreview: 'pi',
        startedAt: new Date().toISOString(),
      }));
      t.mock.method(BotRouter.prototype, 'enrichRun', async (r: import('../../../src/shared/types.ts').BotRunRecord) => r);
      const prevWrite2 = process.stdout.write.bind(process.stdout);
      let jsonOut = '';
      process.stdout.write = ((chunk: string | Uint8Array) => {
        jsonOut += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        return true;
      }) as typeof process.stdout.write;
      let exitDenied: number;
      try {
        const parsed2 = {
          flags: new Map([
            ['--run-id', 'old-hs-run'],
            ['--data-dir', tmpDir],
          ]),
          multiFlags: new Map<string, string[]>(),
          bools: new Set<string>(['--json']),
        };
        exitDenied = await runStandalonePeerCommand('hot-swap', parsed2, true);
      } finally {
        process.stdout.write = prevWrite2;
      }
      assert.equal(exitDenied, 2, 'denied status must return statusExitCode 2');
      const parsedOut = JSON.parse(jsonOut) as { epoch: number; newRunId: string; error?: string; outputRef?: { runId: string } };
      assert.equal(parsedOut.epoch, 3);
      assert.equal(parsedOut.newRunId, 'new-hs-ep3');
      assert.equal(parsedOut.error, 'permission denied in ep3');
      assert.equal(parsedOut.outputRef?.runId, 'new-hs-ep3');
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
