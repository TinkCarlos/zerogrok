import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { describe, it } from 'node:test';
import { claudeAdapter } from '../../../src/adapters/claude.ts';
import type { CommandRunner } from '../../../src/adapters/interface.ts';
import type { BotConfig } from '../../../src/shared/types.ts';

function makeBot(overrides: Partial<BotConfig> = {}): BotConfig {
  const now = new Date().toISOString();
  return {
    id: 'claude-code',
    name: 'Claude Code',
    agent: 'claude',
    routingPrompt: 'Claude tasks',
    permissionMode: 'agent',
    enabled: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('Claude Code Adapter', () => {
  it('checkHealth parses claude --version and loose auth status JSON', async () => {
    const runner: CommandRunner = async (spec) => {
      if (spec.args[0] === '--version') {
        return { exitCode: 0, stdout: '2.1.329 (Claude Code)\n', stderr: '', timedOut: false };
      }
      if (spec.args[0] === 'auth' && spec.args[1] === 'status') {
        return {
          exitCode: 0,
          stdout: '{"loggedIn":true,"authMethod":"oauth_token","apiProvider":"firstParty"}\nB',
          stderr: '',
          timedOut: false,
        };
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected', timedOut: false };
    };

    const health = await claudeAdapter.checkHealth(runner);
    assert.equal(health.agent, 'claude');
    assert.equal(health.installed, true);
    assert.equal(health.version, '2.1.329');
    assert.equal(health.authenticated, true);
    assert.match(health.authDetail, /oauth_token/);
  });

  it('checkHealth reports authenticated=false when loggedIn is false', async () => {
    const runner: CommandRunner = async (spec) => {
      if (spec.args[0] === '--version') {
        return { exitCode: 0, stdout: '2.1.329 (Claude Code)\n', stderr: '', timedOut: false };
      }
      return {
        exitCode: 1,
        stdout: '{"loggedIn":false}',
        stderr: '',
        timedOut: false,
      };
    };

    const prevKey = process.env.ANTHROPIC_API_KEY;
    const prevOauth = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    try {
      const health = await claudeAdapter.checkHealth(runner);
      assert.equal(health.installed, true);
      assert.equal(health.authenticated, false);
      assert.match(health.authDetail, /claude/i);
    } finally {
      if (prevKey !== undefined) process.env.ANTHROPIC_API_KEY = prevKey;
      if (prevOauth !== undefined) process.env.CLAUDE_CODE_OAUTH_TOKEN = prevOauth;
    }
  });

  it('builds invocations for all 5 permission modes, sanitizes extraArgs, and cleans up MCP config', async () => {
    const chatInv = claudeAdapter.buildInvocation(makeBot({ permissionMode: 'chat', extraArgs: ['--dangerously-skip-permissions', '--permission-prompt-tool', 'none', '--max-turns', '3'] }), {
      task: 'Hello',
      cwd: '/tmp',
    });
    assert.ok(chatInv.args.includes('--strict-mcp-config'));
    assert.ok(!chatInv.args.includes('--dangerously-skip-permissions'));
    assert.ok(!chatInv.args.includes('--permission-prompt-tool'));
    assert.ok(chatInv.args.includes('--max-turns'));
    assert.equal(chatInv.env?.ZEROGROK_CHILD_RUN, '1');

    const planInv = claudeAdapter.buildInvocation(makeBot({ permissionMode: 'plan', model: 'opus', reasoningEffort: 'high' }), {
      task: 'Inspect',
      cwd: '/tmp',
      mcpBridge: {
        serverName: 'zerogrok',
        url: 'http://127.0.0.1:9999/mcp',
        tokenEnvVar: 'ZEROGROK_BRIDGE_TOKEN',
        token: 'tok-123',
        allowedToolNames: ['peer_list'],
        timeoutSec: 30,
      },
    });
    assert.ok(planInv.args.includes('--model'));
    assert.ok(planInv.args.includes('opus'));
    assert.ok(planInv.args.includes('--effort'));
    assert.ok(planInv.args.includes('high'));
    const mcpFlagIdx = planInv.args.indexOf('--mcp-config');
    assert.ok(mcpFlagIdx >= 0);
    const mcpPath = planInv.args[mcpFlagIdx + 1];
    assert.ok(existsSync(mcpPath));
    await planInv.cleanup?.();
    assert.equal(existsSync(mcpPath), false);

    const askInv = claudeAdapter.buildInvocation(makeBot({ permissionMode: 'ask' }), { task: 'Ask', cwd: '/tmp' });
    assert.equal(askInv.args[askInv.args.indexOf('--permission-mode') + 1], 'dontAsk');

    const agentInv = claudeAdapter.buildInvocation(makeBot({ permissionMode: 'agent' }), {
      task: 'Edit',
      cwd: '/tmp',
      mcpBridge: {
        serverName: 'zerogrok',
        url: 'http://127.0.0.1:9999/mcp',
        tokenEnvVar: 'ZEROGROK_BRIDGE_TOKEN',
        token: 'tok-agent',
        allowedToolNames: ['submit_handoff', 'peer_list'],
        timeoutSec: 30,
      },
    });
    assert.equal(
      agentInv.args[agentInv.args.indexOf('--allowedTools') + 1],
      'mcp__zerogrok__submit_handoff,mcp__zerogrok__peer_list',
    );
    await agentInv.cleanup?.();

    const fullInv = claudeAdapter.buildInvocation(makeBot({ permissionMode: 'full', sessionPersistence: true }), {
      task: 'Do',
      cwd: '/tmp',
    });
    assert.ok(fullInv.args.includes('--dangerously-skip-permissions'));
    assert.ok(!fullInv.args.includes('--no-session-persistence'));

    const resumeInv = claudeAdapter.buildResumeInvocation!(makeBot({ permissionMode: 'agent' }), {
      task: 'Continue',
      cwd: '/tmp',
      sessionId: 'sess-abc',
    });
    assert.equal(resumeInv.args[resumeInv.args.indexOf('--resume') + 1], 'sess-abc');
  });

  it('maps execute results to completed, denied, failed, timeout, and cancelled', async () => {
    const bot = makeBot({ permissionMode: 'ask' });

    const okRes = await claudeAdapter.execute(bot, { task: 'hi', cwd: '/tmp' }, async () => ({
      exitCode: 0,
      stdout: [
        JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'partial' }] } }),
        JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'final-claude' }),
      ].join('\n'),
      stderr: '',
      timedOut: false,
    }));
    assert.equal(okRes.status, 'completed');
    assert.equal(okRes.output, 'final-claude');

    const deniedRes = await claudeAdapter.execute(bot, { task: 'edit', cwd: '/tmp' }, async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        result: 'Cannot write without approval',
        permission_denials: [{ tool_name: 'Edit' }],
      }),
      stderr: '',
      timedOut: false,
    }));
    assert.equal(deniedRes.status, 'denied');

    const timedOutRes = await claudeAdapter.execute(bot, { task: 'slow', cwd: '/tmp' }, async () => ({
      exitCode: null,
      stdout: '',
      stderr: '',
      timedOut: true,
    }));
    assert.equal(timedOutRes.status, 'timeout');

    const ac = new AbortController();
    ac.abort();
    const cancelledRes = await claudeAdapter.execute(
      bot,
      { task: 'cancel', cwd: '/tmp', signal: ac.signal },
      async () => ({ exitCode: null, stdout: '', stderr: '', timedOut: false }),
    );
    assert.equal(cancelledRes.status, 'cancelled');

    const failedRes = await claudeAdapter.execute(bot, { task: 'err', cwd: '/tmp' }, async () => ({
      exitCode: 1,
      stdout: JSON.stringify({ type: 'result', subtype: 'error', is_error: true, result: 'boom' }),
      stderr: '',
      timedOut: false,
    }));
    assert.equal(failedRes.status, 'failed');
    assert.match(failedRes.output, /boom/);
  });

  it('blocks -- and dangling --setting-sources in restricted modes and places extraArgs after --mcp-config', () => {
    const bot: BotConfig = {
      id: 'claude-args',
      name: 'Claude Args',
      agent: 'claude',
      permissionMode: 'plan',
      routingPrompt: 'inspect',
      extraArgs: ['--', '--setting-sources', '--model', 'sonnet'],
      enabled: true,
      createdAt: '2026-12-08T00:00:00.000Z',
      updatedAt: '2026-12-08T00:00:00.000Z',
    };
    const inv = claudeAdapter.buildInvocation(bot, {
      task: 'Check',
      cwd: '/tmp/ws',
      mcpBridge: {
        serverName: 'zerogrok',
        url: 'http://127.0.0.1:9999/mcp',
        token: 'tok',
        tokenEnvVar: 'ZEROGROK_BRIDGE_TOKEN',
        timeoutSec: 30,
        allowedToolNames: ['submit_handoff'],
      },
    });
    assert.equal(inv.args.includes('--'), false, 'restricted mode must drop --');
    assert.equal(inv.args.includes('--setting-sources'), false, 'dangling --setting-sources must be dropped');
    const mcpIdx = inv.args.indexOf('--mcp-config');
    const modelIdx = inv.args.indexOf('--model');
    assert.ok(mcpIdx >= 0 && modelIdx > mcpIdx, '--mcp-config must precede sanitized extraArgs');
  });
});
