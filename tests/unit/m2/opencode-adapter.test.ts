import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import type { CommandRunner } from '../../../src/adapters/interface.ts';
import {
  opencodeAdapter,
  parseOpencodeApiModelsOutput,
  parseOpencodeModelsOutput,
} from '../../../src/adapters/opencode.ts';
import type { BotConfig, PermissionMode } from '../../../src/shared/types.ts';

function makeBot(mode: PermissionMode, overrides: Partial<BotConfig> = {}): BotConfig {
  const now = new Date().toISOString();
  return {
    id: `opencode-${mode}`,
    name: `OpenCode ${mode}`,
    agent: 'opencode',
    routingPrompt: 'Route to opencode',
    permissionMode: mode,
    enabled: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('opencode Adapter', () => {
  it('builds --standalone invocations and OPENCODE_CONFIG_CONTENT permissions for all 5 modes', () => {
    const chatInv = opencodeAdapter.buildInvocation(
      makeBot('chat', { model: 'openai/gpt-5', extraArgs: ['--auto', '--agent', 'build'] }),
      { task: 'Hello', cwd: '/tmp/ws' },
    );
    assert.deepEqual(chatInv.args.slice(0, 6), ['run', '--standalone', '--format', 'json', '-m', 'openai/gpt-5']);
    assert.ok(!chatInv.args.includes('--auto'));
    assert.ok(!chatInv.args.includes('--agent'));
    assert.equal(chatInv.env?.OPENCODE_DISABLE_PROJECT_CONFIG, '1');
    assert.deepEqual(JSON.parse(chatInv.env?.OPENCODE_CONFIG_CONTENT ?? '{}'), {
      permission: { '*': 'deny' },
      agent: { build: { permission: { '*': 'deny' } } },
    });

    const planInv = opencodeAdapter.buildInvocation(makeBot('plan'), { task: 'Plan', cwd: '/tmp/ws' });
    assert.ok(planInv.args.includes('--agent'));
    assert.equal(planInv.args[planInv.args.indexOf('--agent') + 1], 'plan');
    assert.ok(!planInv.args.includes('--auto'));
    assert.equal(planInv.env?.OPENCODE_DISABLE_PROJECT_CONFIG, '1');
    const planCfg = JSON.parse(planInv.env?.OPENCODE_CONFIG_CONTENT ?? '{}');
    const planPerm = planCfg.permission;
    assert.equal(planPerm['*'], 'deny');
    assert.equal(planPerm.glob, 'allow');
    assert.equal(planPerm.grep, 'allow');
    assert.equal(planPerm.read['*.env'], 'ask');
    assert.equal(planPerm.read['*.env.example'], 'allow');
    assert.deepEqual(planCfg.agent, { plan: { permission: planPerm } });

    const askInv = opencodeAdapter.buildInvocation(
      makeBot('ask', { extraArgs: ['--auto'] }),
      { task: 'Modify', cwd: '/tmp/ws' },
    );
    assert.equal(askInv.args[askInv.args.indexOf('--agent') + 1], 'build');
    assert.ok(!askInv.args.includes('--auto'));
    assert.equal(askInv.env?.OPENCODE_DISABLE_PROJECT_CONFIG, '1');
    const askCfg = JSON.parse(askInv.env?.OPENCODE_CONFIG_CONTENT ?? '{}');
    const askPerm = askCfg.permission;
    assert.equal(askPerm['*'], 'ask');
    assert.equal(askPerm.read['*'], 'allow');
    assert.deepEqual(askCfg.agent, { build: { permission: askPerm } });

    const agentInv = opencodeAdapter.buildInvocation(makeBot('agent'), { task: 'Edit', cwd: '/tmp/ws' });
    assert.equal(agentInv.args[agentInv.args.indexOf('--agent') + 1], 'build');
    assert.ok(agentInv.args.includes('--auto'));
    assert.equal(agentInv.env?.OPENCODE_DISABLE_PROJECT_CONFIG, '1');
    const agentCfg = JSON.parse(agentInv.env?.OPENCODE_CONFIG_CONTENT ?? '{}');
    const agentPerm = agentCfg.permission;
    assert.equal(agentPerm['*'], 'allow');
    assert.equal(agentPerm.external_directory, 'deny');
    assert.equal(agentPerm.browser, 'deny');
    assert.deepEqual(agentCfg.agent, { build: { permission: agentPerm } });
    assert.deepEqual(agentInv.unsetEnv, ['OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG', 'OPENCODE_PERMISSION']);

    const fullInv = opencodeAdapter.buildInvocation(makeBot('full'), { task: 'Ship', cwd: '/tmp/ws' });
    assert.equal(fullInv.args[fullInv.args.indexOf('--agent') + 1], 'build');
    assert.ok(fullInv.args.includes('--auto'));
    assert.equal(fullInv.unsetEnv, undefined);
    assert.deepEqual(JSON.parse(fullInv.env?.OPENCODE_CONFIG_CONTENT ?? '{}'), {
      permission: { '*': 'allow' },
    });
  });

  it('blocks daemon/server bypass flags, bundled short flags (-cf/-cm), and dangling value flags so -- is never swallowed', () => {
    const planInv = opencodeAdapter.buildInvocation(
      makeBot('plan', {
        extraArgs: [
          '--server',
          'http://127.0.0.1:49374',
          '--attach=http://127.0.0.1:49374',
          '--port',
          '49374',
          '--hostname',
          '0.0.0.0',
          '-cf',
          '/etc/hosts',
          '-fc',
          '/etc/hosts',
          '-cm',
          'badmodel',
          '-f/etc/passwd',
          '-cf/etc/passwd',
          '-mbad',
          '-cf=/etc/hosts',
          '-fc=/etc/hosts',
          '--title',
          '--auto',
          '--variant',
          'high',
          '-smy-session-from-file',
          '--title',
        ],
      }),
      { task: 'Inspect', cwd: '/tmp/ws' },
    );

    for (const forbidden of [
      '--server',
      'http://127.0.0.1:49374',
      '--attach=http://127.0.0.1:49374',
      '--port',
      '49374',
      '--hostname',
      '0.0.0.0',
      '-cf',
      '-fc',
      '/etc/hosts',
      '-cm',
      'badmodel',
      '-f/etc/passwd',
      '-cf/etc/passwd',
      '-mbad',
      '-cf=/etc/hosts',
      '-fc=/etc/hosts',
      '--auto',
      '--title',
    ]) {
      assert.ok(!planInv.args.includes(forbidden), `unexpected arg ${forbidden}`);
    }
    assert.equal(planInv.args[planInv.args.indexOf('--variant') + 1], 'high');
    assert.ok(planInv.args.includes('-smy-session-from-file'));
    assert.equal(planInv.args[planInv.args.length - 2], '--');
  });

  it('blocks -wf/-wm short-cluster bypasses across modes and blocks -w in restricted modes while preserving -w=feat-f in agent/full', () => {
    for (const mode of ['chat', 'plan', 'ask', 'agent', 'full'] as const) {
      const inv = opencodeAdapter.buildInvocation(
        makeBot(mode, {
          extraArgs: [
            '-wf',
            '/etc/hosts',
            '-wm',
            'attacker/model',
            '-wf=/etc/hosts',
            '-wm=attacker/model',
            '-w=feat-f',
            '-smy-session-from-file',
          ],
        }),
        { task: 'Inspect', cwd: '/tmp/ws' },
      );

      for (const forbidden of [
        '-wf',
        '/etc/hosts',
        '-wm',
        'attacker/model',
        '-wf=/etc/hosts',
        '-wm=attacker/model',
      ]) {
        assert.ok(!inv.args.includes(forbidden), `unexpected arg ${forbidden} in ${mode} mode`);
      }
      if (mode === 'agent' || mode === 'full') {
        assert.ok(inv.args.includes('-w=feat-f'), `expected -w=feat-f preserved in ${mode} mode`);
      } else {
        assert.ok(!inv.args.includes('-w=feat-f'), `expected -w=feat-f blocked in ${mode} mode`);
      }
      assert.ok(
        inv.args.includes('-smy-session-from-file'),
        `expected -smy-session-from-file preserved in ${mode} mode`,
      );
      assert.equal(inv.args[inv.args.length - 2], '--');
    }
  });

  it('blocks --worktree/-w, -cw <name>, --continue/-c, --fork and strips inherited config/permission env in non-full modes', async () => {
    for (const mode of ['chat', 'plan', 'ask'] as const) {
      const inv = opencodeAdapter.buildInvocation(
        makeBot(mode, {
          extraArgs: ['--worktree=evil', '-w', 'evil', '-cw', 'evil-cw', '--continue', '-c', '--fork', '--variant', 'high'],
        }),
        { task: 'Inspect', cwd: '/tmp/ws' },
      );
      for (const forbidden of ['--worktree=evil', '-w', 'evil', '-cw', 'evil-cw', '--continue', '-c', '--fork']) {
        assert.ok(!inv.args.includes(forbidden), `unexpected arg ${forbidden} in ${mode} mode`);
      }
      assert.equal(inv.args[inv.args.indexOf('--variant') + 1], 'high');
      assert.deepEqual(inv.unsetEnv, ['OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG', 'OPENCODE_PERMISSION']);
    }
    const agentInv = opencodeAdapter.buildInvocation(makeBot('agent'), { task: 'Edit', cwd: '/tmp/ws' });
    assert.deepEqual(agentInv.unsetEnv, ['OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG', 'OPENCODE_PERMISSION']);

    const prevDir = process.env.OPENCODE_CONFIG_DIR;
    const prevCfg = process.env.OPENCODE_CONFIG;
    const prevPerm = process.env.OPENCODE_PERMISSION;
    process.env.OPENCODE_CONFIG_DIR = '/evil/dir';
    process.env.OPENCODE_CONFIG = '/evil/cfg.json';
    process.env.OPENCODE_PERMISSION = '{"*":"allow"}';
    try {
      const seenEnvKeys: Record<string, string | undefined>[] = [];
      await opencodeAdapter.execute(
        makeBot('plan'),
        { task: 'Env check', cwd: process.cwd() },
        async (spec) => {
          const { defaultCommandRunner } = await import('../../../src/adapters/interface.ts');
          const res = await defaultCommandRunner({
            cmd: process.execPath,
            args: [
              '-e',
              'console.log(JSON.stringify({d:process.env.OPENCODE_CONFIG_DIR,c:process.env.OPENCODE_CONFIG,p:process.env.OPENCODE_PERMISSION,dis:process.env.OPENCODE_DISABLE_PROJECT_CONFIG}))',
            ],
            cwd: spec.cwd,
            env: spec.env,
            unsetEnv: spec.unsetEnv,
          });
          seenEnvKeys.push(JSON.parse(res.stdout.trim()));
          return { exitCode: 0, stdout: '', stderr: '', timedOut: false };
        },
      );
      assert.equal(seenEnvKeys[0].d, undefined);
      assert.equal(seenEnvKeys[0].c, undefined);
      assert.equal(seenEnvKeys[0].p, undefined);
      assert.equal(seenEnvKeys[0].dis, '1');
    } finally {
      if (prevDir === undefined) delete process.env.OPENCODE_CONFIG_DIR;
      else process.env.OPENCODE_CONFIG_DIR = prevDir;
      if (prevCfg === undefined) delete process.env.OPENCODE_CONFIG;
      else process.env.OPENCODE_CONFIG = prevCfg;
      if (prevPerm === undefined) delete process.env.OPENCODE_PERMISSION;
      else process.env.OPENCODE_PERMISSION = prevPerm;
    }
  });

  it('does not misclassify OS EACCES Permission denied in full/agent modes as denied', async () => {
    for (const mode of ['full', 'agent'] as const) {
      const res = await opencodeAdapter.execute(
        makeBot(mode),
        { task: 'Read shadow', cwd: '/tmp' },
        async () => ({
          exitCode: 1,
          stdout: '',
          stderr: 'cat: /etc/shadow: Permission denied\n',
          timedOut: false,
        }),
      );
      assert.equal(res.status, 'failed', `Expected ${mode} OS EACCES to return failed, got ${res.status}`);
    }

    const agentPolicyDenied = await opencodeAdapter.execute(
      makeBot('agent'),
      { task: 'Browse', cwd: '/tmp' },
      async () => ({
        exitCode: 1,
        stdout: '',
        stderr: '! permission requested: external_directory (/etc); auto-rejecting\n',
        timedOut: false,
      }),
    );
    assert.equal(agentPolicyDenied.status, 'denied');
  });

  it('parses NDJSON text slices and detects auto-rejected permissions as denied', async () => {
    const okRunner: CommandRunner = async () => ({
      exitCode: 0,
      stdout: [
        JSON.stringify({ type: 'step_start', sessionID: 's1' }),
        JSON.stringify({ type: 'text', part: { messageID: 'm1', text: 'Part 1 ' } }),
        JSON.stringify({ type: 'text', part: { messageID: 'm1', text: 'done.' } }),
        JSON.stringify({ type: 'text', part: { messageID: 'm2', text: 'Second block.' } }),
        JSON.stringify({ type: 'step_finish', part: { reason: 'stop' } }),
      ].join('\n'),
      stderr: '',
      timedOut: false,
    });
    const okRes = await opencodeAdapter.execute(makeBot('plan'), { task: 'Inspect', cwd: '/tmp' }, okRunner);
    assert.equal(okRes.status, 'completed');
    assert.equal(okRes.output, 'Part 1 done.\nSecond block.');

    const askRejected = await opencodeAdapter.execute(
      makeBot('ask'),
      { task: 'Run bash', cwd: '/tmp' },
      async () => ({
        exitCode: 0,
        stdout: JSON.stringify({
          type: 'tool_use',
          part: {
            tool: 'bash',
            state: {
              status: 'error',
              error: 'This non-interactive run cannot ask the user for permission, so the request was rejected.',
            },
          },
        }),
        stderr: '! permission requested: bash (echo hi); auto-rejecting\n',
        timedOut: false,
      }),
    );
    assert.equal(askRejected.status, 'denied');
    assert.ok(askRejected.output.includes('auto-rejecting'));

    const errRes = await opencodeAdapter.execute(
      makeBot('agent'),
      { task: 'Fail', cwd: '/tmp' },
      async () => ({
        exitCode: 1,
        stdout: JSON.stringify({ type: 'error', error: { message: 'Model auth failed' } }),
        stderr: '',
        timedOut: false,
      }),
    );
    assert.equal(errRes.status, 'failed');
    assert.ok(errRes.output.includes('Model auth failed'));
  });

  it('handles timeout, cancellation, and ANSI-stripped checkHealth', async () => {
    const timedOut = await opencodeAdapter.execute(
      makeBot('chat'),
      { task: 'x', cwd: '/tmp' },
      async () => ({ exitCode: null, stdout: '', stderr: '', timedOut: true }),
    );
    assert.equal(timedOut.status, 'timeout');

    const ac = new AbortController();
    ac.abort();
    const cancelled = await opencodeAdapter.execute(
      makeBot('chat'),
      { task: 'x', cwd: '/tmp', signal: ac.signal },
      async () => ({ exitCode: null, stdout: '', stderr: '', timedOut: false }),
    );
    assert.equal(cancelled.status, 'cancelled');

    const okHealth = await opencodeAdapter.checkHealth(async (spec) => {
      if (spec.args[0] === '--version') {
        return { exitCode: 0, stdout: 'opencode v2.3.0\n', stderr: '', timedOut: false };
      }
      assert.deepEqual(spec.args, ['auth', 'list']);
      return {
        exitCode: 0,
        stdout: '\u001b[32mOpenCode Console  Personal  stored\u001b[0m\n',
        stderr: '',
        timedOut: false,
      };
    });
    assert.equal(okHealth.installed, true);
    assert.equal(okHealth.version, '2.3.0');
    assert.equal(okHealth.authenticated, true);
    assert.ok(!okHealth.authDetail.includes('\u001b'));

    const unauthHealth = await opencodeAdapter.checkHealth(async (spec) => {
      if (spec.args[0] === '--version') {
        return { exitCode: 0, stdout: 'opencode v2.3.0\n', stderr: '', timedOut: false };
      }
      return { exitCode: 0, stdout: 'No credentials stored\n', stderr: '', timedOut: false };
    });
    assert.equal(unauthHealth.installed, true);
    assert.equal(unauthHealth.authenticated, false);
  });

  it('emits --print-logs --log-level error and OPENCODE_LOG_LEVEL=ERROR while keeping args.slice(0, 6)', () => {
    for (const mode of ['chat', 'plan', 'ask', 'agent', 'full'] as const) {
      const inv = opencodeAdapter.buildInvocation(
        makeBot(mode, { model: 'openai/gpt-5' }),
        { task: 'Check flags', cwd: '/tmp/ws' },
      );
      assert.deepEqual(inv.args.slice(0, 6), ['run', '--standalone', '--format', 'json', '-m', 'openai/gpt-5']);
      const logLevelIdx = inv.args.indexOf('--log-level');
      assert.ok(inv.args.includes('--print-logs'), `expected --print-logs in ${mode} mode`);
      assert.ok(logLevelIdx > 5, `expected --log-level after slice(0, 6) in ${mode} mode`);
      assert.equal(inv.args[logLevelIdx + 1], 'error');
      assert.equal(inv.env?.OPENCODE_LOG_LEVEL, 'ERROR');
    }
  });

  it('preserves errors, toolErrors, and filtered stderr on timeout and cancellation', async () => {
    const rawStderr = [
      'timestamp=2026-11-27T08:45:41.000Z level=INFO msg="server started"',
      'timestamp=2026-11-27T08:45:43.965Z level=ERROR run=abc message="Failed to drain Session" cause="AI.Error.QuotaExceeded: Free usage limit reached"',
    ].join('\n');

    const timedOut = await opencodeAdapter.execute(
      makeBot('plan'),
      { task: 'Timed out', cwd: '/tmp' },
      async () => ({
        exitCode: null,
        stdout: JSON.stringify({ type: 'error', error: { message: 'Stream stalled' } }),
        stderr: rawStderr,
        timedOut: true,
      }),
    );
    assert.equal(timedOut.status, 'timeout');
    assert.ok(timedOut.output.includes('Stream stalled'));
    assert.ok(timedOut.output.includes('Free usage limit reached'));
    assert.ok(!timedOut.output.includes('level=INFO'));

    const ac = new AbortController();
    ac.abort();
    const cancelled = await opencodeAdapter.execute(
      makeBot('plan'),
      { task: 'Cancelled', cwd: '/tmp', signal: ac.signal },
      async () => ({
        exitCode: null,
        stdout: JSON.stringify({
          type: 'tool_use',
          part: { tool: 'read', state: { status: 'error', error: 'Tool aborted' } },
        }),
        stderr: 'timestamp=2026-11-27T08:45:41.000Z level=INFO msg="only info line"',
        timedOut: false,
      }),
    );
    assert.equal(cancelled.status, 'cancelled');
    assert.ok(cancelled.output.includes('Tool aborted'));
    assert.ok(cancelled.output.includes('only info line'));
  });

  it('fails fast via onStderr hang abort on QuotaExceeded hang without false aborts on clean or prompt exits', async () => {
    const { defaultCommandRunner } = await import('../../../src/adapters/interface.ts');
    const started = Date.now();
    const hungQuotaRes = await opencodeAdapter.execute(
      makeBot('plan', { timeoutMs: 20_000 }),
      { task: 'Hung quota', cwd: process.cwd() },
      (spec) =>
        defaultCommandRunner({
          ...spec,
          cmd: process.execPath,
          args: [
            '-e',
            [
              'process.stderr.write("timestamp=2026-11-27T08:49:50.502Z level=ERROR run=054c713d message=\\"Failed to drain Session\\" cause=\\"AI.Error.QuotaExceeded: Free usage limit reached\\"\\n");',
              'setInterval(() => {}, 1000);',
            ].join(' '),
          ],
        }),
    );
    const elapsedMs = Date.now() - started;
    assert.equal(hungQuotaRes.status, 'failed');
    assert.ok(hungQuotaRes.output.includes('Free usage limit reached'));
    assert.ok(elapsedMs < 10_000, `expected fail-fast <10s, took ${elapsedMs}ms`);

    const cleanExitRes = await opencodeAdapter.execute(
      makeBot('plan', { timeoutMs: 10_000 }),
      { task: 'Clean exit', cwd: process.cwd() },
      (spec) =>
        defaultCommandRunner({
          ...spec,
          cmd: process.execPath,
          args: [
            '-e',
            [
              'process.stderr.write("timestamp=2026-11-27T08:49:50.502Z level=ERROR run=054c713d message=\\"Failed to drain Session\\" cause=\\"AI.Error.QuotaExceeded: Free usage limit reached\\"\\n");',
              'process.stdout.write(JSON.stringify({ type: "text", part: { messageID: "m1", text: "Recovered" } }) + "\\n");',
              'process.exit(0);',
            ].join(' '),
          ],
        }),
    );
    assert.equal(cleanExitRes.status, 'completed');
    assert.equal(cleanExitRes.output, 'Recovered');

    const promptFailRes = await opencodeAdapter.execute(
      makeBot('plan', { timeoutMs: 10_000 }),
      { task: 'Prompt exit 1', cwd: process.cwd() },
      (spec) =>
        defaultCommandRunner({
          ...spec,
          cmd: process.execPath,
          args: [
            '-e',
            [
              'process.stderr.write("timestamp=2026-11-27T08:49:50.502Z level=ERROR run=054c713d message=\\"Failed to drain Session\\" cause=\\"AI.Error.QuotaExceeded: Free usage limit reached\\"\\n");',
              'process.exit(1);',
            ].join(' '),
          ],
        }),
    );
    assert.equal(promptFailRes.status, 'failed');
    assert.ok(promptFailRes.output.includes('Free usage limit reached'));
  });

  it('discovers opencode models via /api/model variants, falls back to opencode models, and appends #variant in buildInvocation', async () => {
    const apiPayload = JSON.stringify({
      data: [
        {
          id: 'hy4-flash-free',
          providerID: 'opencode',
          enabled: true,
          variants: [
            { id: 'none', settings: { reasoningEffort: 'none' } },
            { id: 'high', settings: { reasoningEffort: 'high' } },
            { id: 'high' },
          ],
        },
        {
          id: 'gpt-6.2-sol',
          providerID: 'opencode',
          enabled: true,
        },
        {
          id: 'disabled-model',
          providerID: 'opencode',
          enabled: false,
          variants: [{ id: 'low' }],
        },
      ],
    });

    const parsedApi = parseOpencodeApiModelsOutput(apiPayload);
    assert.equal(parsedApi.length, 2);
    assert.deepEqual(parsedApi[0], {
      id: 'opencode/hy4-flash-free',
      label: 'opencode/hy4-flash-free',
      provider: 'opencode',
      reasoningEfforts: ['none', 'high'],
      speedModes: [],
    });
    assert.deepEqual(parsedApi[1].reasoningEfforts, []);
    assert.deepEqual(parseOpencodeApiModelsOutput('not json'), []);

    const calls: string[][] = [];
    const apiCatalog = await opencodeAdapter.discoverOptions!(async (spec) => {
      calls.push(spec.args);
      return {
        exitCode: 0,
        stdout: apiPayload,
        stderr: '',
        timedOut: false,
      };
    });
    assert.deepEqual(calls, [['api', '--standalone', 'GET', '/api/model']]);
    assert.equal(apiCatalog.source, 'opencode api /api/model');
    assert.equal(apiCatalog.models.length, 2);
    assert.equal(apiCatalog.supportsContextWindow, false);
    assert.equal(apiCatalog.supportsReasoningEffort, true);
    assert.equal(apiCatalog.supportsSpeedMode, false);
    assert.deepEqual(apiCatalog.models[0].reasoningEfforts, ['none', 'high']);

    const sampleModels = [
      'opencode/gpt-6.2-sol',
      'opencode/claude-opus-5-5',
      'opencode/gemini-4-neon',
    ].join('\n');
    const parsedFallback = parseOpencodeModelsOutput(sampleModels);
    assert.equal(parsedFallback.length, 3);
    assert.equal(parsedFallback[0].id, 'opencode/gpt-6.2-sol');
    assert.equal(parsedFallback[0].provider, 'opencode');

    const fallbackCalls: string[][] = [];
    const fallbackCatalog = await opencodeAdapter.discoverOptions!(async (spec) => {
      fallbackCalls.push(spec.args);
      if (spec.args[0] === 'api') {
        return { exitCode: 1, stdout: '', stderr: 'api unavailable', timedOut: false };
      }
      return { exitCode: 0, stdout: sampleModels, stderr: '', timedOut: false };
    });
    assert.deepEqual(fallbackCalls, [['api', '--standalone', 'GET', '/api/model'], ['models']]);
    assert.equal(fallbackCatalog.source, 'opencode models');
    assert.equal(fallbackCatalog.models.length, 3);
    assert.equal(fallbackCatalog.supportsReasoningEffort, false);
    assert.equal(fallbackCatalog.supportsSpeedMode, false);

    const withEffort = opencodeAdapter.buildInvocation(
      makeBot('full', { model: 'opencode/hy4-flash-free', reasoningEffort: 'high' }),
      { task: 'Think', cwd: '/tmp/ws' },
    );
    assert.deepEqual(withEffort.args.slice(0, 6), [
      'run',
      '--standalone',
      '--format',
      'json',
      '-m',
      'opencode/hy4-flash-free#high',
    ]);

    const alreadyHasVariant = opencodeAdapter.buildInvocation(
      makeBot('full', { model: 'opencode/hy4-flash-free#none', reasoningEffort: 'high' }),
      { task: 'Keep explicit variant', cwd: '/tmp/ws' },
    );
    assert.deepEqual(alreadyHasVariant.args.slice(0, 6), [
      'run',
      '--standalone',
      '--format',
      'json',
      '-m',
      'opencode/hy4-flash-free#none',
    ]);

    const noModelWithEffort = opencodeAdapter.buildInvocation(
      makeBot('full', { reasoningEffort: 'high' }),
      { task: 'Default model', cwd: '/tmp/ws' },
    );
    assert.ok(!noModelWithEffort.args.includes('-m'));
  });

  it('deduplicates repeated auth list lines in checkHealth authDetail', async () => {
    const dupHealth = await opencodeAdapter.checkHealth(async (spec) => {
      if (spec.args[0] === '--version') {
        return { exitCode: 0, stdout: '2.3.0\n', stderr: '', timedOut: false };
      }
      return {
        exitCode: 0,
        stdout: [
          'OpenCode Console  Personal  stored',
          'OpenCode Console  Personal  stored',
          'OpenCode Console  Personal  stored',
        ].join('\n'),
        stderr: '',
        timedOut: false,
      };
    });
    assert.equal(dupHealth.authenticated, true);
    assert.equal(dupHealth.authDetail, 'OpenCode Console  Personal  stored');
  });

  it('injects remote zerogrok MCP server and read-only permission allowlist via OPENCODE_CONFIG_CONTENT', () => {
    const planInv = opencodeAdapter.buildInvocation(makeBot('plan'), {
      task: 'Inspect via MCP',
      cwd: '/tmp/ws',
      mcpBridge: {
        serverName: 'zerogrok',
        url: 'http://127.0.0.1:8123/mcp',
        tokenEnvVar: 'ZEROGROK_BRIDGE_TOKEN',
        token: 'oc-secret-tok',
        allowedToolNames: ['submit_handoff', 'peer_call'],
        timeoutSec: 300,
      },
    });
    const cfg = JSON.parse(planInv.env?.OPENCODE_CONFIG_CONTENT ?? '{}') as {
      mcp?: { servers?: { zerogrok?: { url?: string; timeout?: number; headers?: Record<string, string> } } };
      permission?: Record<string, unknown>;
    };
    assert.equal(cfg.mcp?.servers?.zerogrok?.url, 'http://127.0.0.1:8123/mcp');
    assert.equal(cfg.mcp?.servers?.zerogrok?.timeout, 300_000);
    assert.equal(cfg.mcp?.servers?.zerogrok?.headers?.Authorization, 'Bearer oc-secret-tok');
    assert.equal(cfg.permission?.['*'], 'deny');
    assert.equal(cfg.permission?.zerogrok_submit_handoff, 'allow');
    assert.equal(cfg.permission?.mcp_zerogrok_peer_call, 'allow');
    assert.equal(cfg.permission?.['zerogrok.submit_handoff'], 'allow');
  });

  it('reports authenticated=true in checkHealth when OPENCODE_API_KEY is set even if auth list prints none stored', async () => {
    const tmpBin = await mkdtemp(path.join(os.tmpdir(), 'opencode-apikey-'));
    const prevPath = process.env.PATH;
    const prevKey = process.env.OPENCODE_API_KEY;
    try {
      const stub = path.join(tmpBin, 'opencode');
      await writeFile(
        stub,
        `#!${process.execPath}
if (process.argv[2] === '--version') { console.log('opencode 2.3.0'); process.exit(0); }
console.log('No credentials stored'); process.exit(0);
`,
        'utf8',
      );
      await chmod(stub, 0o755);
      process.env.PATH = `${tmpBin}:${prevPath ?? ''}`;
      process.env.OPENCODE_API_KEY = 'oc-env-key';

      const health = await opencodeAdapter.checkHealth();
      assert.equal(health.installed, true);
      assert.equal(health.authenticated, true);
      assert.match(health.authDetail, /OPENCODE_API_KEY/);
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevKey === undefined) delete process.env.OPENCODE_API_KEY;
      else process.env.OPENCODE_API_KEY = prevKey;
      await rm(tmpBin, { recursive: true, force: true });
    }
  });
});
