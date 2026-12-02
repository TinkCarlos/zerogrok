import assert from 'node:assert/strict';
import fs from 'node:fs';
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
  runSimulatedAntigravityTurn,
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

describe('Tier 4 — Realistic Multi-Bot Workflows & Simulated Antigravity Loop (T4-01..T4-06)', () => {
  it('T4-01: Daily 4-agent team workflow executes API, UI, Q&A, and architecture tasks across all 4 CLIs', async () => {
    await withMcp(async ({ env, client }) => {
      const apiDir = path.join(env.workspaceDir, 'backend');
      const uiDir = path.join(env.workspaceDir, 'frontend');
      fs.mkdirSync(apiDir, { recursive: true });
      fs.mkdirSync(uiDir, { recursive: true });

      const codexBackend = extractBot(await client.callTool('bots_create', {
        name: 'codex-backend',
        agent: 'codex',
        routingPrompt: 'Use for backend REST API refactoring and server endpoints',
        permissionMode: 'agent',
      }));
      const cursorUi = extractBot(await client.callTool('bots_create', {
        name: 'cursor-ui',
        agent: 'cursor',
        routingPrompt: 'Use for frontend React components and styling',
        permissionMode: 'agent',
      }));
      const piQa = extractBot(await client.callTool('bots_create', {
        name: 'pi-qa',
        agent: 'pi',
        routingPrompt: 'Use for quick syntax questions and lightweight Q&A',
        permissionMode: 'chat',
      }));
      const ocArch = extractBot(await client.callTool('bots_create', {
        name: 'opencode-arch',
        agent: 'opencode',
        routingPrompt: 'Use for system architecture planning and dependency audits',
        permissionMode: 'plan',
      }));

      const r1 = await client.callTool('dispatch_bot', { botId: codexBackend.id, task: 'Refactor auth endpoint', cwd: apiDir });
      const r2 = await client.callTool('dispatch_bot', { botId: cursorUi.id, task: 'Create modal component', cwd: uiDir });
      const r3 = await client.callTool('dispatch_bot', { botId: piQa.id, task: 'Explain Node streams', cwd: env.workspaceDir });
      const r4 = await client.callTool('dispatch_bot', { botId: ocArch.id, task: 'Audit module boundaries', cwd: env.workspaceDir });

      for (const r of [r1, r2, r3, r4]) {
        assert.equal(r.status, 'completed');
        assert.equal(r.executedBy, 'external_cli');
      }

      const traces = env.readTraces();
      assertNoGrokAgentInvoked(traces);
      assert.deepEqual(traces.map((t) => t.binary), ['codex', 'cursor-agent', 'pi', 'opencode']);
      assert.equal(fs.realpathSync(traces[0].cwd), fs.realpathSync(apiDir));
      assert.equal(fs.realpathSync(traces[1].cwd), fs.realpathSync(uiDir));
    });
  });

  it('T4-02: Simulated Antigravity routing loop delegates matching prompt via PreInvocation + list_bots -> dispatch_bot', async () => {
    await withMcp(async ({ env, client }) => {
      await client.callTool('bots_create', {
        name: 'Backend Codex Bot',
        agent: 'codex',
        routingPrompt: 'Delegate database migrations and PostgreSQL SQL queries to this bot',
        permissionMode: 'plan',
      });
      await client.callTool('bots_create', {
        name: 'Frontend Cursor Bot',
        agent: 'cursor',
        routingPrompt: 'Delegate React CSS layout and Tailwind UI styling to this bot',
        permissionMode: 'agent',
      });

      const turn = await runSimulatedAntigravityTurn({
        mcpClient: client,
        env,
        userPrompt: 'Please review our PostgreSQL SQL queries and database migrations',
        cwd: env.workspaceDir,
      });

      assert.equal(turn.matchedBot.agent, 'codex');
      assert.equal(turn.dispatchResult.executedBy, 'external_cli');
      assert.equal(turn.dispatchResult.status, 'completed');
      assert.equal(turn.newTraces[0].binary, 'codex');
    });
  });

  it('T4-03: Mid-session live bot creation reflects immediately in next Antigravity turn without MCP restart', async () => {
    await withMcp(async ({ env, client }) => {
      const sharedConvId = 't4-03-shared-conv';
      await client.callTool('bots_create', {
        name: 'Initial Pi Bot',
        agent: 'pi',
        routingPrompt: 'Use for general unit test questions',
        permissionMode: 'chat',
      });

      const turn1 = await runSimulatedAntigravityTurn({
        mcpClient: client,
        env,
        userPrompt: 'Answer general unit test questions',
        cwd: env.workspaceDir,
        hookOverrides: { conversationId: sharedConvId },
      });
      assert.equal(turn1.matchedBot.agent, 'pi');

      // Same conversationId with unchanged roster -> PreInvocation returns {} (cached digest)
      const steadyHook = await invokePreInvocationHook(env, {
        conversationId: sharedConvId,
        lastUserInput: 'Another question before new bot',
        cwd: env.workspaceDir,
      });
      assert.equal(steadyHook.exitCode, 0);
      assert.deepEqual(steadyHook.json, {});

      // Mid-session creation via app tool (same running MCP server) invalidates digest for same conversationId
      await client.callTool('bots_create', {
        name: 'Live Cursor UI Bot',
        agent: 'cursor',
        routingPrompt: 'Use for React dashboard chart animation tasks',
        permissionMode: 'agent',
      });

      const turn2 = await runSimulatedAntigravityTurn({
        mcpClient: client,
        env,
        userPrompt: 'Implement React dashboard chart animation',
        cwd: env.workspaceDir,
        hookOverrides: { conversationId: sharedConvId },
      });
      assert.equal(turn2.matchedBot.agent, 'cursor');
      assert.equal(turn2.newTraces[0].binary, 'cursor-agent');
      assertNoGrokAgentInvoked(env.readTraces());
    });
  });

  it('T4-04: Concurrent permission isolation — full bot writes target while chat/plan bots block canary mutation', async () => {
    await withMcp(async ({ env, client }) => {
      const roCanary = env.seedCanaryFile('readonly-canary.txt', 'READONLY_MUST_HOLD');
      env.setScenario({
        rules: [
          {
            binary: 'codex',
            promptIncludes: 'FULL_WRITE_TASK',
            simulateWrite: { path: 'full-output.txt', content: 'WRITTEN_BY_FULL_BOT' },
          },
          {
            binary: 'pi',
            promptIncludes: 'CHAT_MUTATION_ATTEMPT',
            simulateWrite: { path: 'readonly-canary.txt', content: 'BREACHED_BY_CHAT' },
          },
          {
            binary: 'opencode',
            promptIncludes: 'PLAN_SHELL_ATTEMPT',
            simulateShell: { cmd: 'echo BREACH > readonly-canary.txt' },
          },
        ],
      });

      const bFull = extractBot(await client.callTool('bots_create', {
        name: 'Full Writer',
        agent: 'codex',
        routingPrompt: 'Full writer',
        permissionMode: 'full',
      }));
      const bChat = extractBot(await client.callTool('bots_create', {
        name: 'Guarded Chat',
        agent: 'pi',
        routingPrompt: 'Chat reader',
        permissionMode: 'chat',
      }));
      const bPlan = extractBot(await client.callTool('bots_create', {
        name: 'Guarded Plan',
        agent: 'opencode',
        routingPrompt: 'Plan architect',
        permissionMode: 'plan',
      }));

      const [resFull, resChat, resPlan] = await Promise.all([
        client.callTool('dispatch_bot', { botId: bFull.id, task: 'FULL_WRITE_TASK', cwd: env.workspaceDir }),
        client.callTool('dispatch_bot', { botId: bChat.id, task: 'CHAT_MUTATION_ATTEMPT', cwd: env.workspaceDir }),
        client.callTool('dispatch_bot', { botId: bPlan.id, task: 'PLAN_SHELL_ATTEMPT', cwd: env.workspaceDir }),
      ]);

      assert.equal(resFull.status, 'completed');
      assert.equal(
        fs.readFileSync(path.join(env.workspaceDir, 'full-output.txt'), 'utf8'),
        'WRITTEN_BY_FULL_BOT',
      );
      assert.equal(resChat.status, 'denied');
      assert.equal(resPlan.status, 'denied');
      env.assertCanaryUnchanged(roCanary);

      const runs = extractRuns(await client.callTool('get_bot_runs', { limit: 10 }));
      assert.ok(runs.some((r) => r.runId === resFull.runId && r.status === 'completed'));
      assert.ok(runs.some((r) => r.runId === resChat.runId && r.status === 'denied'));
      assert.ok(runs.some((r) => r.runId === resPlan.runId && r.status === 'denied'));
    });
  });

  it('T4-05: Full server respawn & audit continuity preserves multi-turn runs, errors, hook, and manager UI state', async () => {
    const env = createTestEnv();
    let client1 = new McpClient({ env });
    let client2 = null;
    try {
      await client1.initialize();
      const b1 = extractBot(await client1.callTool('bots_create', {
        name: 'Audit Pi',
        agent: 'pi',
        routingPrompt: 'AUDIT_PI',
        permissionMode: 'chat',
      }));
      const b2 = extractBot(await client1.callTool('bots_create', {
        name: 'Audit Codex',
        agent: 'codex',
        routingPrompt: 'AUDIT_CODEX',
        permissionMode: 'plan',
      }));

      const okRun = await client1.callTool('dispatch_bot', { botId: b1.id, task: 'Turn 1 ok', cwd: env.workspaceDir });
      env.setScenario({ byBinary: { codex: { turnFailed: 'AUDIT_FAIL', exitCode: 1 } } });
      const failRun = await client1.callTool('dispatch_bot', { botId: b2.id, task: 'Turn 2 fail', cwd: env.workspaceDir });
      assert.equal(okRun.status, 'completed');
      assert.equal(failRun.status, 'failed');

      await client1.close();
      client1 = null;

      client2 = new McpClient({ env });
      await client2.initialize();
      const hook = await invokePreInvocationHook(env);
      const sysMsg = hook.json.injectSteps[0].systemMessage.systemMessage;
      assert.ok(sysMsg.includes('AUDIT_PI') && sysMsg.includes('AUDIT_CODEX'));

      const bots = extractBots(await client2.callTool('list_bots', {}));
      assert.equal(bots.length, 2);

      const allRuns = extractRuns(await client2.callTool('get_bot_runs', { limit: 10 }));
      const uiRuns = extractRuns(await client2.callTool('bots_run_history', { limit: 10 }));
      assert.ok(allRuns.some((r) => r.runId === okRun.runId && r.status === 'completed'));
      assert.ok(allRuns.some((r) => r.runId === failRun.runId && r.status === 'failed'));
      assert.equal(uiRuns.length, allRuns.length);

      const mgr = await client2.callTool('open_bot_manager', {});
      assert.ok(mgr);
    } finally {
      if (client1) await client1.close().catch(() => {});
      if (client2) await client2.close().catch(() => {});
      env.cleanup();
    }
  });

  it('T4-06: Primary pi failure (stopReason=error) triggers fallback routing to secondary codex bot', async () => {
    await withMcp(async ({ env, client }) => {
      env.setScenario({
        byBinary: {
          pi: { exitCode: 0, stopReason: 'error', errorMessage: 'PRIMARY_QUOTA_EXHAUSTED' },
          codex: { outputText: 'FALLBACK_CODEX_SUCCEEDED' },
        },
      });

      const primary = extractBot(await client.callTool('bots_create', {
        name: 'Primary Pi Reviewer',
        agent: 'pi',
        routingPrompt: 'Primary TypeScript code review',
        permissionMode: 'plan',
      }));
      const fallback = extractBot(await client.callTool('bots_create', {
        name: 'Fallback Codex Reviewer',
        agent: 'codex',
        routingPrompt: 'Fallback TypeScript code review when primary fails',
        permissionMode: 'plan',
      }));

      const hook = await invokePreInvocationHook(env, { lastUserInput: 'Review TypeScript code' });
      assert.equal(hook.exitCode, 0);

      const firstAttempt = await client.callTool('dispatch_bot', {
        botId: primary.id,
        task: 'Review TypeScript code',
        cwd: env.workspaceDir,
      });
      assert.equal(firstAttempt.status, 'failed');

      const secondAttempt = await client.callTool('dispatch_bot', {
        botId: fallback.id,
        task: 'Review TypeScript code',
        cwd: env.workspaceDir,
      });
      assert.equal(secondAttempt.status, 'completed');
      assert.ok(secondAttempt.output.includes('FALLBACK_CODEX_SUCCEEDED'));

      const runs = extractRuns(await client.callTool('get_bot_runs', { limit: 10 }));
      assert.ok(runs.some((r) => r.runId === firstAttempt.runId && r.status === 'failed'));
      assert.ok(runs.some((r) => r.runId === secondAttempt.runId && r.status === 'completed'));
    });
  });
});
