import assert from 'node:assert/strict';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  McpClient,
  assertNoGrokAgentInvoked,
  createTestEnv,
  extractBot,
  extractBots,
  extractRuns,
  invokePreInvocationHook,
} from './harness.mjs';

async function withMcp(fn) {
  const env = createTestEnv();
  const client = new McpClient({ env });
  try {
    await client.initialize();
    return await fn({ env, client });
  } finally {
    await client.close().catch(() => {});
    env.cleanup();
  }
}

function getFlagValue(argv, flag) {
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === flag && i + 1 < argv.length) return argv[i + 1];
    if (argv[i].startsWith(`${flag}=`)) return argv[i].slice(flag.length + 1);
  }
  return null;
}

describe('Tier 3 — Pairwise Cross-Feature Integration (T3-01..T3-12)', () => {
  it('T3-01: UI create -> PreInvocation hook -> dispatch_bot -> get_bot_runs & bots_run_history', async () => {
    await withMcp(async ({ env, client }) => {
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Pairwise Pi',
        agent: 'pi',
        routingPrompt: 'PAIRWISE_PI_TRIGGER',
        permissionMode: 'chat',
      }));
      const hook = await invokePreInvocationHook(env);
      const sysMsg = hook.json.injectSteps[0].systemMessage.systemMessage;
      assert.ok(sysMsg.includes(bot.id) && sysMsg.includes('PAIRWISE_PI_TRIGGER'));

      const run = await client.callTool('dispatch_bot', {
        botId: bot.id,
        task: 'Pairwise check',
        cwd: env.workspaceDir,
      });
      assert.equal(run.status, 'completed');

      const modelRuns = extractRuns(await client.callTool('get_bot_runs', { botId: bot.id, limit: 5 }));
      const uiRuns = extractRuns(await client.callTool('bots_run_history', { botId: bot.id, limit: 5 }));
      assert.equal(modelRuns[0].runId, run.runId);
      assert.equal(uiRuns[0].runId, run.runId);
      assert.equal(modelRuns[0].output, run.output);
    });
  });

  it('T3-02: Permission switch via bots_update (plan -> agent -> full) updates CLI flags deterministically', async () => {
    await withMcp(async ({ env, client }) => {
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Mode Switcher',
        agent: 'codex',
        routingPrompt: 'Switch modes',
        permissionMode: 'plan',
      }));
      const r1 = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Step 1', cwd: env.workspaceDir });
      assert.equal(r1.status, 'completed');

      await client.callTool('bots_update', { id: bot.id, permissionMode: 'agent' });
      const r2 = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Step 2', cwd: env.workspaceDir });
      assert.equal(r2.status, 'completed');

      await client.callTool('bots_update', { id: bot.id, permissionMode: 'full' });
      const r3 = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Step 3', cwd: env.workspaceDir });
      assert.equal(r3.status, 'completed');

      const traces = env.readTraces();
      assert.equal(traces.length, 3);
      assert.equal(getFlagValue(traces[0].argv, '-s') ?? getFlagValue(traces[0].argv, '--sandbox'), 'read-only');
      const sandboxVal = getFlagValue(traces[1].argv, '-s') || getFlagValue(traces[1].argv, '--sandbox');
      const hasSandboxFlag = traces[1].argv.some(
        (a) => a === '-s' || (a.startsWith('-s') && !a.startsWith('--')) || a === '--sandbox' || a.startsWith('--sandbox='),
      );
      const hasApproveForMe = traces[1].argv.includes('--approve-for-me');
      assert.ok(
        (hasApproveForMe && !hasSandboxFlag) || (!hasApproveForMe && sandboxVal === 'workspace-write'),
        `Expected --approve-for-me (without -s/--sandbox) or workspace-write sandbox in codex agent argv: ${JSON.stringify(traces[1].argv)}`,
      );
      assert.ok(!traces[1].argv.includes('--yolo'));
      assert.ok(!traces[1].argv.includes('--dangerously-bypass-approvals-and-sandbox'));
      assert.ok(!traces[1].argv.some((a) => a.includes('danger-full-access')));
      assert.ok(
        traces[2].argv.includes('--dangerously-bypass-approvals-and-sandbox') ||
          (getFlagValue(traces[2].argv, '-s') ?? getFlagValue(traces[2].argv, '--sandbox')) === 'danger-full-access',
      );
    });
  });

  it('T3-03: Enable/disable toggle synchronizes PreInvocation, list_bots, and dispatch_bot guard', async () => {
    await withMcp(async ({ env, client }) => {
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Toggle Bot',
        agent: 'pi',
        routingPrompt: 'TOGGLE_TOKEN',
        permissionMode: 'chat',
      }));

      await client.callTool('bots_update', { id: bot.id, enabled: false });
      const hookDisabled = await invokePreInvocationHook(env);
      const sysDisabled = hookDisabled.json?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
      assert.ok(!sysDisabled.includes('TOGGLE_TOKEN'));

      const activeBots = extractBots(await client.callTool('list_bots', {})).filter((b) => b.enabled !== false);
      assert.ok(!activeBots.some((b) => b.id === bot.id));
      await assert.rejects(() => client.callTool('dispatch_bot', { botId: bot.id, task: 'Blocked', cwd: env.workspaceDir }));

      await client.callTool('bots_update', { id: bot.id, enabled: true });
      const hookEnabled = await invokePreInvocationHook(env);
      assert.ok(hookEnabled.json.injectSteps[0].systemMessage.systemMessage.includes('TOGGLE_TOKEN'));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Allowed again', cwd: env.workspaceDir });
      assert.equal(res.status, 'completed');
    });
  });

  it('T3-04: Multi-bot disambiguation exposes and dispatches all 4 distinct agents accurately', async () => {
    await withMcp(async ({ env, client }) => {
      const specs = [
        { name: 'Pi Bot', agent: 'pi', routingPrompt: 'PI_ROUTE', expectedBin: 'pi' },
        { name: 'Codex Bot', agent: 'codex', routingPrompt: 'CODEX_ROUTE', expectedBin: 'codex' },
        { name: 'Cursor Bot', agent: 'cursor', routingPrompt: 'CURSOR_ROUTE', expectedBin: 'cursor-agent' },
        { name: 'Opencode Bot', agent: 'opencode', routingPrompt: 'OPENCODE_ROUTE', expectedBin: 'opencode' },
      ];
      const created = [];
      for (const s of specs) {
        created.push({
          ...s,
          bot: extractBot(await client.callTool('bots_create', {
            name: s.name,
            agent: s.agent,
            routingPrompt: s.routingPrompt,
            permissionMode: 'plan',
          })),
        });
      }

      const hook = await invokePreInvocationHook(env);
      const sysMsg = hook.json.injectSteps[0].systemMessage.systemMessage;
      for (const item of created) {
        assert.ok(sysMsg.includes(item.routingPrompt));
        const res = await client.callTool('dispatch_bot', {
          botId: item.bot.id,
          task: `Run ${item.agent}`,
          cwd: env.workspaceDir,
        });
        assert.equal(res.status, 'completed');
      }

      const traces = env.readTraces();
      assertNoGrokAgentInvoked(traces);
      assert.deepEqual(
        traces.map((t) => t.binary),
        ['pi', 'codex', 'cursor-agent', 'opencode'],
      );
    });
  });

  it('T3-05: Restart persistence preserves bots, hook injection, and run history across MCP respawn', async () => {
    const env = createTestEnv();
    let client1 = new McpClient({ env });
    let client2 = null;
    try {
      await client1.initialize();
      const bot = extractBot(await client1.callTool('bots_create', {
        name: 'Persistent Bot',
        agent: 'codex',
        routingPrompt: 'PERSIST_TOKEN',
        permissionMode: 'plan',
      }));
      const run1 = await client1.callTool('dispatch_bot', { botId: bot.id, task: 'Before restart', cwd: env.workspaceDir });
      await client1.close();
      client1 = null;

      client2 = new McpClient({ env });
      await client2.initialize();
      const listed = extractBots(await client2.callTool('bots_list', {}));
      assert.equal(listed.length, 1);
      assert.equal(listed[0].id, bot.id);

      const hook = await invokePreInvocationHook(env);
      assert.ok(hook.json.injectSteps[0].systemMessage.systemMessage.includes('PERSIST_TOKEN'));

      const runs = extractRuns(await client2.callTool('get_bot_runs', { botId: bot.id, limit: 5 }));
      assert.ok(runs.some((r) => r.runId === run1.runId));
    } finally {
      if (client1) await client1.close().catch(() => {});
      if (client2) await client2.close().catch(() => {});
      env.cleanup();
    }
  });

  it('T3-06: Health check <-> UI test dispatch <-> run history flow', async () => {
    await withMcp(async ({ env, client }) => {
      const health = await client.callTool('bots_check_health', { agent: 'pi' });
      const list = Array.isArray(health) ? health : (health.agents || health.statuses || health.results || [health]);
      const piHealth = list.find((h) => h.agent === 'pi');
      assert.ok(piHealth && piHealth.installed === true);

      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Health Verified Pi',
        agent: 'pi',
        routingPrompt: 'Verified',
        permissionMode: 'chat',
      }));
      const testRun = await client.callTool('bots_test_dispatch', {
        botId: bot.id,
        task: 'Verify live mock',
        cwd: env.workspaceDir,
      });
      assert.equal(testRun.status, 'completed');
      const hist = extractRuns(await client.callTool('bots_run_history', { botId: bot.id, limit: 5 }));
      assert.ok(hist.some((r) => r.runId === testRun.runId));
    });
  });

  it('T3-07: Agent rebinding via bots_update (codex -> cursor) spawns cursor-agent safely', async () => {
    await withMcp(async ({ env, client }) => {
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Rebindable Bot',
        agent: 'codex',
        routingPrompt: 'Rebind me',
        permissionMode: 'plan',
      }));
      await client.callTool('dispatch_bot', { botId: bot.id, task: 'As codex', cwd: env.workspaceDir });
      await client.callTool('bots_update', { id: bot.id, agent: 'cursor' });
      await client.callTool('dispatch_bot', { botId: bot.id, task: 'As cursor', cwd: env.workspaceDir });

      const traces = env.readTraces();
      assertNoGrokAgentInvoked(traces);
      assert.equal(traces[0].binary, 'codex');
      assert.equal(traces[1].binary, 'cursor-agent');
    });
  });

  it('T3-08: bots_delete cascades across PreInvocation, list_bots, and dispatch_bot', async () => {
    await withMcp(async ({ env, client }) => {
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Ephemeral Bot',
        agent: 'opencode',
        routingPrompt: 'EPHEMERAL_TOKEN',
        permissionMode: 'chat',
      }));
      await client.callTool('bots_delete', { id: bot.id });

      const hook = await invokePreInvocationHook(env);
      const sysMsg = hook.json?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
      assert.ok(!sysMsg.includes('EPHEMERAL_TOKEN'));
      const listed = extractBots(await client.callTool('list_bots', {}));
      assert.ok(!listed.some((b) => b.id === bot.id));
      await assert.rejects(() => client.callTool('dispatch_bot', { botId: bot.id, task: 'Gone', cwd: env.workspaceDir }));
    });
  });

  it('T3-09: Concurrent dispatches (codex plan + pi agent) execute independently with zero cross-contamination', async () => {
    await withMcp(async ({ env, client }) => {
      const bCodex = extractBot(await client.callTool('bots_create', {
        name: 'Concurrent Codex',
        agent: 'codex',
        routingPrompt: 'Concurrent codex',
        permissionMode: 'plan',
      }));
      const bPi = extractBot(await client.callTool('bots_create', {
        name: 'Concurrent Pi',
        agent: 'pi',
        routingPrompt: 'Concurrent pi',
        permissionMode: 'agent',
      }));

      const [r1, r2] = await Promise.all([
        client.callTool('dispatch_bot', { botId: bCodex.id, task: 'TASK_CODEX_ONLY', cwd: env.workspaceDir }),
        client.callTool('dispatch_bot', { botId: bPi.id, task: 'TASK_PI_ONLY', cwd: env.workspaceDir }),
      ]);
      assert.equal(r1.status, 'completed');
      assert.equal(r2.status, 'completed');
      assert.ok(r1.output.includes('TASK_CODEX_ONLY') && !r1.output.includes('TASK_PI_ONLY'));
      assert.ok(r2.output.includes('TASK_PI_ONLY') && !r2.output.includes('TASK_CODEX_ONLY'));

      const traces = env.readTraces();
      assert.equal(traces.length, 2);
      const tCodex = traces.find((t) => t.binary === 'codex');
      const tPi = traces.find((t) => t.binary === 'pi');
      assert.equal(getFlagValue(tCodex.argv, '-s') ?? getFlagValue(tCodex.argv, '--sandbox'), 'read-only');
      assert.ok(getFlagValue(tPi.argv, '--tools').includes('write'));
    });
  });

  it('T3-10: Failed external CLI run maintains status/exitCode/error consistency across get_bot_runs and bots_run_history', async () => {
    await withMcp(async ({ env, client }) => {
      env.setScenario({ exitCode: 7, stderr: 'CONSISTENT_FAIL_ERR' });
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Fail Audit Bot',
        agent: 'cursor',
        routingPrompt: 'Fail audit',
        permissionMode: 'chat',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Trigger failure', cwd: env.workspaceDir });
      assert.equal(res.status, 'failed');
      assert.equal(res.exitCode, 7);

      const modelRuns = extractRuns(await client.callTool('get_bot_runs', { botId: bot.id, limit: 1 }));
      const uiRuns = extractRuns(await client.callTool('bots_run_history', { botId: bot.id, limit: 1 }));
      assert.equal(modelRuns[0].status, 'failed');
      assert.equal(uiRuns[0].status, 'failed');
      assert.equal(modelRuns[0].exitCode, 7);
      assert.equal(uiRuns[0].exitCode, 7);
    });
  });

  it('T3-11: open_bot_manager({}) reflects seeded bots consistently with bots_list()', async () => {
    await withMcp(async ({ client }) => {
      for (const name of ['Mgr One', 'Mgr Two', 'Mgr Three']) {
        await client.callTool('bots_create', {
          name,
          agent: 'pi',
          routingPrompt: `Route ${name}`,
          permissionMode: 'chat',
        });
      }
      const listed = extractBots(await client.callTool('bots_list', {}));
      const mgrRes = await client.callTool('open_bot_manager', {});
      assert.equal(listed.length, 3);
      if (mgrRes && Array.isArray(mgrRes.bots)) {
        assert.equal(mgrRes.bots.length, 3);
      } else {
        assert.ok(JSON.stringify(mgrRes).includes('Mgr One'));
      }
    });
  });

  it('T3-12: Timeout cleanup leaves MCP server healthy for immediate subsequent dispatch', async () => {
    await withMcp(async ({ env, client }) => {
      const slowBot = extractBot(await client.callTool('bots_create', {
        name: 'Timeout Bot A',
        agent: 'pi',
        routingPrompt: 'Slow A',
        permissionMode: 'chat',
      }));
      const fastBot = extractBot(await client.callTool('bots_create', {
        name: 'Fast Bot B',
        agent: 'codex',
        routingPrompt: 'Fast B',
        permissionMode: 'plan',
      }));

      env.setScenario({
        byBinary: {
          pi: { sleepMs: 3000 },
          codex: { sleepMs: 0 },
        },
      });
      const rTimeout = await client.callTool('dispatch_bot', {
        botId: slowBot.id,
        task: 'Timeout now',
        cwd: env.workspaceDir,
        timeoutMs: 1000,
      });
      assert.equal(rTimeout.status, 'timeout');

      const rFast = await client.callTool('dispatch_bot', {
        botId: fastBot.id,
        task: 'Immediate follow-up',
        cwd: env.workspaceDir,
      });
      assert.equal(rFast.status, 'completed');
    });
  });
});
