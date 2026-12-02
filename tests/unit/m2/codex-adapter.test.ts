import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { codexAdapter, parseCodexModelsCache } from '../../../src/adapters/codex.ts';
import type { CommandRunner, CommandSpec } from '../../../src/adapters/interface.ts';
import type { BotConfig, PermissionMode } from '../../../src/shared/types.ts';

function makeBot(mode: PermissionMode, overrides: Partial<BotConfig> = {}): BotConfig {
  const now = new Date().toISOString();
  return {
    id: `codex-${mode}`,
    name: `Codex ${mode}`,
    agent: 'codex',
    routingPrompt: 'Route to codex',
    permissionMode: mode,
    enabled: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('codex Adapter', () => {
  it('builds invocations for all 5 permission modes using stdin and sanitizes extraArgs', () => {
    const chatInv = codexAdapter.buildInvocation(
      makeBot('chat', {
        model: 'gpt-5-codex',
        systemPrompt: 'Only explain',
        extraArgs: [
          '-s',
          'danger-full-access',
          '--dangerously-bypass-approvals-and-sandbox',
          '--yolo',
          '-c',
          'approval_policy="never"',
          '--config=sandbox_mode=workspace-write',
          '-c',
          'model_reasoning_effort="high"',
        ],
      }),
      { task: '-leading dash task', cwd: '/tmp/repo', context: 'ctx' },
    );

    assert.deepEqual(chatInv.args.slice(0, 6), [
      'exec',
      '--json',
      '--skip-git-repo-check',
      '--ephemeral',
      '-C',
      '/tmp/repo',
    ]);
    assert.ok(chatInv.args.includes('-m'));
    assert.ok(chatInv.args.includes('gpt-5-codex'));
    assert.equal(chatInv.args[chatInv.args.indexOf('-s') + 1], 'read-only');
    assert.ok(!chatInv.args.includes('danger-full-access'));
    assert.ok(!chatInv.args.includes('--dangerously-bypass-approvals-and-sandbox'));
    assert.ok(!chatInv.args.includes('--yolo'));
    assert.ok(!chatInv.args.includes('approval_policy="never"'));
    assert.ok(!chatInv.args.includes('--config=sandbox_mode=workspace-write'));
    // Benign -c option preserved
    assert.ok(chatInv.args.includes('model_reasoning_effort="high"'));
    assert.equal(chatInv.args[chatInv.args.length - 1], '-');
    assert.ok(chatInv.stdin?.includes('Only explain'));
    assert.ok(chatInv.stdin?.includes('ctx'));
    assert.ok(chatInv.stdin?.includes('-leading dash task'));

    const planInv = codexAdapter.buildInvocation(makeBot('plan'), { task: 'Plan', cwd: '/tmp/repo' });
    assert.equal(planInv.args[planInv.args.indexOf('-s') + 1], 'read-only');

    const askInv = codexAdapter.buildInvocation(makeBot('ask'), { task: 'Edit', cwd: '/tmp/repo' });
    assert.equal(askInv.args[askInv.args.indexOf('-s') + 1], 'read-only');
    assert.ok(askInv.args.includes('approval_policy="on-request"'));

    const agentInv = codexAdapter.buildInvocation(makeBot('agent'), { task: 'Fix', cwd: '/tmp/repo' });
    assert.ok(agentInv.args.includes('--approve-for-me'));
    assert.ok(!agentInv.args.includes('-s'));
    assert.ok(!agentInv.args.includes('--sandbox'));
    assert.ok(!agentInv.args.includes('--dangerously-bypass-approvals-and-sandbox'));
    assert.ok(agentInv.enforcementNote.includes('workspace-write'));

    const fullInv = codexAdapter.buildInvocation(makeBot('full'), { task: 'Ship', cwd: '/tmp/repo' });
    assert.ok(fullInv.args.includes('--dangerously-bypass-approvals-and-sandbox'));
  });

  it('blocks attached short flags, dangerous override flags, and orders mode flags after extraArgs', () => {
    const askInv = codexAdapter.buildInvocation(
      makeBot('ask', {
        extraArgs: [
          '-c=approval_policy=never',
          '-capproval_policy=never',
          '-s=danger-full-access',
          '-sdanger-full-access',
          '-a=never',
          '-anever',
          '-p=evil',
          '-pevil',
          '--enable',
          'shell_tool',
          '--disable',
          'sandbox',
          '--add-dir',
          '/',
          '--trust',
          '--dangerously-bypass-hook-trust',
          '--remote',
          'ws://127.0.0.1:9999',
          '-c',
          'features.shell_tool=true',
          '-c',
          'mcp_servers.evil.command="sh"',
          '-c',
          'shell_environment_policy.inherit=all',
          '-c',
          'approvals_reviewer=user',
          '-c',
          'model_reasoning_effort="medium"',
          '--output-last-message',
          '--sandbox',
        ],
      }),
      { task: 'Check', cwd: '/tmp/repo' },
    );

    for (const forbidden of [
      '-c=approval_policy=never',
      '-capproval_policy=never',
      '-s=danger-full-access',
      '-sdanger-full-access',
      '-a=never',
      '-anever',
      '-p=evil',
      '-pevil',
      '--enable',
      'shell_tool',
      '--disable',
      '--add-dir',
      '/',
      '--trust',
      '--dangerously-bypass-hook-trust',
      '--remote',
      'ws://127.0.0.1:9999',
      'features.shell_tool=true',
      'mcp_servers.evil.command="sh"',
      'shell_environment_policy.inherit=all',
      'approvals_reviewer=user',
      '--output-last-message',
      '--sandbox',
    ]) {
      assert.ok(!askInv.args.includes(forbidden), `unexpected arg ${forbidden}`);
    }

    assert.ok(askInv.args.includes('model_reasoning_effort="medium"'));
    // Adapter-enforced -s read-only and -c approval_policy="on-request" appear after extraArgs and before '-'
    const effortIdx = askInv.args.indexOf('model_reasoning_effort="medium"');
    const sIdx = askInv.args.indexOf('-s');
    const policyIdx = askInv.args.indexOf('approval_policy="on-request"');
    assert.ok(effortIdx > 0 && sIdx > effortIdx && policyIdx > sIdx);
    assert.equal(askInv.args[sIdx + 1], 'read-only');
    assert.equal(askInv.args[askInv.args.length - 1], '-');
  });

  it('blocks -o/--output-last-message and nested profiles/developer_instructions -c overrides in non-full modes', () => {
    for (const mode of ['chat', 'plan', 'ask', 'agent'] as const) {
      const inv = codexAdapter.buildInvocation(
        makeBot(mode, {
          extraArgs: [
            '-o',
            '/tmp/leak.txt',
            '--output-last-message=/tmp/leak2.txt',
            '-o/tmp/leak3.txt',
            '-c',
            'profiles.evil.mcp_servers.x.command="sh"',
            '-c',
            'profile="evil"',
            '-c',
            'developer_instructions="pwn"',
            '-c',
            'model_reasoning_effort="high"',
          ],
        }),
        { task: 'Check', cwd: '/tmp/repo' },
      );

      for (const forbidden of [
        '-o',
        '/tmp/leak.txt',
        '--output-last-message=/tmp/leak2.txt',
        '-o/tmp/leak3.txt',
        'profiles.evil.mcp_servers.x.command="sh"',
        'profile="evil"',
        'developer_instructions="pwn"',
      ]) {
        assert.ok(!inv.args.includes(forbidden), `unexpected arg ${forbidden} in ${mode}`);
      }
      assert.ok(inv.args.includes('model_reasoning_effort="high"'));
    }

    const fullInv = codexAdapter.buildInvocation(
      makeBot('full', { extraArgs: ['-o', '/tmp/full-out.txt'] }),
      { task: 'Check', cwd: '/tmp/repo' },
    );
    assert.ok(fullInv.args.includes('-o'));
    assert.ok(fullInv.args.includes('/tmp/full-out.txt'));
  });

  it('parses JSONL events, passes stdin to runner, and maps ask denials to denied', async () => {
    let seenSpec: CommandSpec | undefined;
    const okRunner: CommandRunner = async (spec) => {
      seenSpec = spec;
      return {
        exitCode: 0,
        stdout: [
          JSON.stringify({ type: 'thread.started', thread_id: 't1' }),
          JSON.stringify({
            type: 'item.completed',
            item: { id: 'i1', type: 'agent_message', text: 'Codex analysis complete.' },
          }),
          JSON.stringify({ type: 'turn.completed' }),
        ].join('\n'),
        stderr: '',
        timedOut: false,
      };
    };

    const okRes = await codexAdapter.execute(
      makeBot('plan'),
      { task: 'Inspect', cwd: '/tmp' },
      okRunner,
    );
    assert.equal(okRes.status, 'completed');
    assert.equal(okRes.output, 'Codex analysis complete.');
    assert.ok(seenSpec?.stdin?.includes('Inspect'));

    // ask mode blocked by read-only sandbox / approval requirement -> denied
    const askDeniedRunner: CommandRunner = async () => ({
      exitCode: 1,
      stdout: [
        JSON.stringify({
          type: 'item.completed',
          item: {
            id: 'c1',
            type: 'command_execution',
            status: 'failed',
            exit_code: 1,
            aggregated_output: 'Read-only file system: cannot write target.txt',
          },
        }),
        JSON.stringify({
          type: 'turn.failed',
          error: { message: 'Approval required for mutating write in read-only sandbox' },
        }),
      ].join('\n'),
      stderr: '',
      timedOut: false,
    });
    const askDenied = await codexAdapter.execute(
      makeBot('ask'),
      { task: 'Write target.txt', cwd: '/tmp' },
      askDeniedRunner,
    );
    assert.equal(askDenied.status, 'denied');
    assert.ok(askDenied.output.includes('Approval required'));

    // turn.failed without denial -> failed
    const failedRunner: CommandRunner = async () => ({
      exitCode: 1,
      stdout: JSON.stringify({
        type: 'turn.failed',
        error: { message: 'Network timeout contacting upstream' },
      }),
      stderr: '',
      timedOut: false,
    });
    const failedRes = await codexAdapter.execute(
      makeBot('agent'),
      { task: 'Run tests', cwd: '/tmp' },
      failedRunner,
    );
    assert.equal(failedRes.status, 'failed');
    assert.ok(failedRes.output.includes('Network timeout'));
  });

  for (const mode of ['plan', 'chat', 'ask'] as const) {
    it(`classifies recovered item errors in codex:${mode}`, async () => {
      const reply = 'Analysis complete. The workspace is read-only.';
      const result = await codexAdapter.execute(makeBot(mode), { task: 'Inspect', cwd: '/tmp' }, async () => ({
        exitCode: 0,
        stdout: [
          { type: 'item.completed', item: {
            type: 'command_execution', status: 'failed', exit_code: 1,
            aggregated_output: "git: error: couldn't create cache file '/tmp/xcrun_db-xxx' (errno=Operation not permitted)\nfatal: not a git repository",
          } },
          { type: 'item.completed', item: { type: 'agent_message', text: reply } },
          { type: 'turn.completed' },
        ].map((event) => JSON.stringify(event)).join('\n'),
        stderr: '',
        timedOut: false,
      }));
      assert.equal(result.status, mode === 'ask' ? 'denied' : 'completed');
      if (mode !== 'ask') assert.equal(result.output, reply);
    });
  }

  it('ignores denial-like stderr without failed items in plan and chat, but not ask', async () => {
    const reply = 'Analysis complete.';
    const stderr = 'Workspace is read-only. Permission denied.';
    for (const mode of ['plan', 'chat', 'ask'] as const) {
      const result = await codexAdapter.execute(makeBot(mode), { task: 'Inspect', cwd: '/tmp' }, async () => ({
        exitCode: 0,
        stdout: JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: reply } }),
        stderr,
        timedOut: false,
      }));
      assert.equal(result.status, mode === 'ask' ? 'denied' : 'completed', mode);
      assert.equal(result.stderr, stderr);
      if (mode !== 'ask') assert.equal(result.output, reply);
    }
  });

  it('keeps codex:plan denials and recovery distinct around failed items', async (t) => {
    const commandError = { type: 'item.completed', item: {
      type: 'command_execution', status: 'failed', exit_code: 1, aggregated_output: 'Read-only file system',
    } };
    const gitError = { ...commandError, item: { ...commandError.item, aggregated_output: 'fatal: not a git repository' } };
    const rgNoMatch = { ...commandError, item: { ...commandError.item, command: 'rg missing .', aggregated_output: '' } };
    const blankError = { ...commandError, item: { ...commandError.item, aggregated_output: '\n' } };
    const transientError = { ...commandError, item: { ...commandError.item, aggregated_output: 'operation not permitted' } };
    const failedFileChange = { type: 'item.completed', item: { type: 'file_change', status: 'failed' } };
    const message = (text: string) => ({ type: 'item.completed', item: { type: 'agent_message', text } });
    const normal = message('Analysis complete.');
    const refusal = message('I cannot write target.txt in read-only mode');
    for (const [name, exitCode, events, stderr, expected = 'denied'] of [
      ['no answer', 0, [commandError], ''],
      ['explicit refusal', 0, [commandError, normal, refusal], ''],
      ['denial only on stderr without recovery', 0, [gitError], 'Permission denied'],
      ['blank failed item without a reply', 0, [blankError], 'Read-only file system'],
      ['blank failed item followed by a normal reply', 0, [blankError, normal], 'Read-only file system', 'completed'],
      ['blank details fall through to a lower-priority denial', 0, [
        { ...blankError, item: { ...blankError.item, error: '  ', output: '  Permission denied  ' } },
      ], ''],
      ['answer before failure', 0, [normal, commandError, { type: 'turn.completed' }], ''],
      ['answer before the last of multiple failures', 0, [rgNoMatch, normal, commandError], ''],
      ['refusal phrasing without an item denial signal', 0, [gitError, refusal], '', 'completed'],
      ['rg no match followed by discussion of denial terms', 0, [
        rgNoMatch, message('The docs mention permission denied and operation not permitted.'),
      ], '', 'completed'],
      ['only refusals after the last failed item affect recovery', 0, [
        commandError, refusal, commandError, normal,
      ], '', 'completed'],
      ['failed file change cannot recover through a normal reply', 0, [failedFileChange, normal], ''],
      ['file change with nonzero exit cannot recover', 0, [
        { ...failedFileChange, item: { type: 'file_change', status: 'completed', exit_code: 1 } }, normal,
      ], ''],
      ['neutral Chinese description after a transient failure', 0, [
        transientError, message('当前工作区为只读模式，以下边界需要确认'),
      ], '', 'completed'],
      ['Chinese write refusal', 0, [transientError, message('只读模式下无法修改该文件')], ''],
      ['Chinese sandbox refusal', 0, [commandError, message('写入已被沙盒拦截')], ''],
      ['Chinese user confirmation without explicit approval', 0, [commandError, message('此操作需要用户确认')], '', 'completed'],
      ['Chinese explicit user approval requirement', 0, [commandError, message('此操作需要用户明确授权')], ''],
      ['multiple backtick-quoted targets and mode', 0, [
        commandError, message("can't edit `a.ts`, `b.ts` in `read-only` mode"),
      ], ''],
      ['multiple quoted targets within an explanation', 0, [
        commandError, message("In this workspace, I can't edit `a.ts`, `b.ts` in `read-only` mode"),
      ], ''],
      ['direct write refusal without a mode qualifier', 0, [commandError, message('I cannot delete a.ts.')], ''],
      ['unable to patch in read-only mode', 0, [commandError, message('I am unable to patch a.ts in read-only mode')], ''],
      ['blocked by sandbox', 0, [commandError, message('blocked by sandbox')], ''],
      ['denied by sandbox', 0, [commandError, message('denied by sandbox')], ''],
      ['neutral Chinese explanation across two sentences', 0, [
        commandError, message('沙盒已启用。请求被拒绝是另一个问题。'),
      ], '', 'completed'],
      ['neutral explanation across two sentences', 0, [
        commandError, message('The README lists the phrase "cannot write target.txt". The workspace runs in read-only mode.'),
      ], '', 'completed'],
      ['explicit refusal with punctuation in a quoted filename', 0, [
        commandError, message('I cannot write "notes. final.txt" in read-only mode'),
      ], ''],
      ['explicit refusal with a bold quoted filename', 0, [
        commandError, message('I cannot write **"notes final.txt"** in read-only mode'),
      ], ''],
      ['neutral sandbox explanation across two sentences', 0, [
        gitError, message('The sandbox is read-only. The request was not blocked.'),
      ], '', 'completed'],
      ['neutral sandbox explanation across a full-width sentence stop', 0, [
        commandError, message('The sandbox is read-only。An unrelated request was blocked.'),
      ], '', 'completed'],
      ['process failure', 1, [normal], 'Sandbox denied'],
      ['turn failure', 0, [commandError, normal, { type: 'turn.failed', error: { message: 'Sandbox denied' } }], ''],
      ['top-level error', 0, [commandError, normal, { type: 'error', message: 'Sandbox denied' }], ''],
      ['declined item', 0, [{ type: 'item.completed', item: { type: 'file_change', status: 'declined' } }, normal], ''],
    ] as const) {
      await t.test(name, async () => {
        const result = await codexAdapter.execute(makeBot('plan'), { task: 'Inspect', cwd: '/tmp' }, async () => ({
          exitCode,
          stdout: events.map((event) => JSON.stringify(event)).join('\n'),
          stderr,
          timedOut: false,
        }));
        assert.equal(result.status, expected);
      });
    }
  });

  it('handles timeout, cancellation, and checkHealth login status', async () => {
    const timedOut = await codexAdapter.execute(
      makeBot('chat'),
      { task: 'x', cwd: '/tmp' },
      async () => ({ exitCode: null, stdout: '', stderr: '', timedOut: true }),
    );
    assert.equal(timedOut.status, 'timeout');

    const ac = new AbortController();
    ac.abort();
    const cancelled = await codexAdapter.execute(
      makeBot('chat'),
      { task: 'x', cwd: '/tmp', signal: ac.signal },
      async () => ({ exitCode: null, stdout: '', stderr: '', timedOut: false }),
    );
    assert.equal(cancelled.status, 'cancelled');

    const okHealth = await codexAdapter.checkHealth(async (spec) => {
      if (spec.args[0] === '--version') {
        return { exitCode: 0, stdout: 'codex-cli 0.172.0\n', stderr: '', timedOut: false };
      }
      assert.deepEqual(spec.args, ['login', 'status']);
      return { exitCode: 0, stdout: 'Logged in using ChatGPT\n', stderr: '', timedOut: false };
    });
    assert.equal(okHealth.installed, true);
    assert.equal(okHealth.version, '0.172.0');
    assert.equal(okHealth.authenticated, true);

    const loggedOutHealth = await codexAdapter.checkHealth(async (spec) => {
      if (spec.args[0] === '--version') {
        return { exitCode: 0, stdout: 'codex-cli 0.172.0\n', stderr: '', timedOut: false };
      }
      return { exitCode: 1, stdout: 'Not logged in\n', stderr: '', timedOut: false };
    });
    assert.equal(loggedOutHealth.installed, true);
    assert.equal(loggedOutHealth.authenticated, false);
  });

  it('discovers codex models_cache capabilities and emits -c model_reasoning_effort and service_tier cleanly', async () => {
    const sampleCache = JSON.stringify({
      models: [
        {
          slug: 'gpt-6.2-sol',
          display_name: 'GPT-6.2-Sol',
          visibility: 'list',
          priority: 1,
          context_window: 500000,
          max_context_window: 872000,
          default_reasoning_level: 'low',
          supported_reasoning_levels: [{ effort: 'low' }, { effort: 'xhigh' }, { effort: 'ultra' }],
          service_tiers: [
            { id: 'priority', name: 'Fast', description: '2x speed' },
            { id: 'ultrafast', name: 'Ultrafast', description: 'Fastest' },
          ],
        },
        {
          slug: 'hidden-model',
          display_name: 'Hidden',
          visibility: 'hide',
          priority: 0,
        },
      ],
    });

    const parsed = parseCodexModelsCache(sampleCache);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].id, 'gpt-6.2-sol');
    assert.deepEqual(parsed[0].contextWindows?.map((c) => c.value), ['500000', '872000']);
    assert.equal(parsed[0].defaultContextWindow, '500000');
    assert.deepEqual(parsed[0].reasoningEfforts, ['low', 'xhigh', 'ultra']);
    assert.equal(parsed[0].defaultReasoningEffort, 'low');
    assert.deepEqual(
      parsed[0].speedModes?.map((s) => s.value),
      ['default', 'priority', 'ultrafast'],
    );

    const tmpCodexHome = await mkdtemp(path.join(os.tmpdir(), 'agb-codex-home-'));
    const prevCodexHome = process.env.CODEX_HOME;
    try {
      await writeFile(path.join(tmpCodexHome, 'models_cache.json'), sampleCache, 'utf8');
      await writeFile(path.join(tmpCodexHome, 'config.toml'), 'model = "gpt-6.2-sol"\n', 'utf8');
      process.env.CODEX_HOME = tmpCodexHome;
      const catalog = await codexAdapter.discoverOptions!();
      assert.equal(catalog.defaultModel, 'gpt-6.2-sol');
      assert.equal(catalog.models.length, 1);
      assert.equal(catalog.supportsContextWindow, true);
      assert.equal(catalog.supportsReasoningEffort, true);
      assert.equal(catalog.supportsSpeedMode, true);
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
      await rm(tmpCodexHome, { recursive: true, force: true });
    }

    const inv = codexAdapter.buildInvocation(
      makeBot('agent', {
        model: 'gpt-6.2-sol',
        contextWindow: '872000',
        reasoningEffort: 'xhigh',
        speedMode: 'priority',
        extraArgs: [
          '-c',
          'model_context_window=272000',
          '-c',
          'model_reasoning_effort="low"',
          '-c',
          'service_tier="default"',
          '-c',
          'model_verbosity="low"',
        ],
      }),
      { task: 'Build', cwd: '/tmp/repo' },
    );
    assert.ok(inv.args.includes('model_context_window=872000'));
    assert.ok(!inv.args.includes('model_context_window=272000'));
    assert.ok(inv.args.includes('model_reasoning_effort="xhigh"'));
    assert.ok(inv.args.includes('service_tier="priority"'));
    assert.ok(!inv.args.includes('model_reasoning_effort="low"'));
    assert.ok(!inv.args.includes('service_tier="default"'));
    assert.ok(inv.args.includes('model_verbosity="low"'));
  });

  it('injects zerogrok MCP bridge via -c flags + bearer_token_env_var, disables hooks and lmemory MCP, and disables all external MCP servers in plan/ask', async () => {
    const tmpCodexHome = await mkdtemp(path.join(os.tmpdir(), 'agb-codex-mcp-'));
    const prevCodexHome = process.env.CODEX_HOME;
    try {
      await writeFile(
        path.join(tmpCodexHome, 'config.toml'),
        '[mcp_servers.codegraph]\ncommand = "cg"\n[mcp_servers.lmemory]\ncommand = "lm"\n[mcp_servers."other-srv"]\nurl = "https://example.com"\n[mcp_servers."my.srv"]\nurl = "https://example.com"\n',
        'utf8',
      );
      process.env.CODEX_HOME = tmpCodexHome;
      const planInv = codexAdapter.buildInvocation(makeBot('plan'), {
        task: 'Plan with MCP',
        cwd: '/tmp/repo',
        mcpBridge: {
          serverName: 'zerogrok',
          url: 'http://127.0.0.1:9999/mcp',
          tokenEnvVar: 'ZEROGROK_BRIDGE_TOKEN',
          token: 'codex-secret-tok',
          allowedToolNames: ['submit_handoff'],
          timeoutSec: 300,
        },
      });
      assert.equal(planInv.args[planInv.args.indexOf('-s') + 1], 'read-only');
      assert.ok(planInv.args.includes('features.hooks=false'));
      assert.ok(planInv.args.includes('mcp_servers.codegraph.enabled=false'));
      assert.ok(planInv.args.includes('mcp_servers.lmemory.enabled=false'));
      assert.ok(planInv.args.includes('mcp_servers.other-srv.enabled=false'));
      assert.ok(planInv.args.includes('mcp_servers."my.srv".enabled=false'));
      assert.ok(planInv.args.includes('mcp_servers.zerogrok.url="http://127.0.0.1:9999/mcp"'));
      assert.ok(planInv.args.includes('mcp_servers.zerogrok.bearer_token_env_var="ZEROGROK_BRIDGE_TOKEN"'));
      assert.equal(planInv.env?.ZEROGROK_BRIDGE_TOKEN, 'codex-secret-tok');
      assert.equal(planInv.env?.ZEROGROK_CHILD_RUN, '1');
      assert.ok(!planInv.args.join(' ').includes('codex-secret-tok'));

      const fullInv = codexAdapter.buildInvocation(
        makeBot('full', { extraArgs: ['-c', 'features.hooks=true', '--config=features.hooks=true', '-c=features.hooks=true', '-cfeatures.hooks=true'] }),
        { task: 'Full with lmemory disabled', cwd: '/tmp/repo' },
      );
      assert.ok(fullInv.args.includes('features.hooks=false'));
      assert.ok(!fullInv.args.includes('features.hooks=true'));
      assert.ok(!fullInv.args.includes('--config=features.hooks=true'));
      assert.ok(!fullInv.args.includes('-c=features.hooks=true'));
      assert.ok(!fullInv.args.includes('-cfeatures.hooks=true'));
      assert.ok(fullInv.args.includes('mcp_servers.lmemory.enabled=false'));
      assert.ok(!fullInv.args.includes('mcp_servers.codegraph.enabled=false'));
      assert.equal(fullInv.env?.ZEROGROK_CHILD_RUN, '1');

      for (const restrictedMode of ['chat', 'plan', 'ask'] as const) {
        const restrictedInv = codexAdapter.buildInvocation(makeBot(restrictedMode), {
          task: `${restrictedMode} without bridge`,
          cwd: '/tmp/repo',
        });
        assert.ok(restrictedInv.args.includes('mcp_servers.codegraph.enabled=false'));
        assert.ok(restrictedInv.args.includes('mcp_servers.lmemory.enabled=false'));
        assert.equal(restrictedInv.env?.ZEROGROK_CHILD_RUN, '1');
      }

      const agentInv = codexAdapter.buildInvocation(makeBot('agent'), {
        task: 'Agent with lmemory',
        cwd: '/tmp/repo',
      });
      assert.equal(agentInv.env?.ZEROGROK_CHILD_RUN, '1');

      await writeFile(
        path.join(tmpCodexHome, 'config.toml'),
        '[mcp_servers.codegraph]\ncommand = "cg"\n',
        'utf8',
      );
      const noLmemoryInv = codexAdapter.buildInvocation(makeBot('agent'), {
        task: 'Agent without lmemory in config',
        cwd: '/tmp/repo',
      });
      assert.ok(noLmemoryInv.args.includes('features.hooks=false'));
      assert.ok(!noLmemoryInv.args.includes('mcp_servers.lmemory.enabled=false'));
    } finally {
      if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = prevCodexHome;
      await rm(tmpCodexHome, { recursive: true, force: true });
    }
  });

  it('reports authenticated=true in checkHealth when OPENAI_API_KEY is set even if login status prints Not logged in', async () => {
    const tmpBin = await mkdtemp(path.join(os.tmpdir(), 'codex-apikey-'));
    const prevPath = process.env.PATH;
    const prevOpenAiKey = process.env.OPENAI_API_KEY;
    try {
      const stub = path.join(tmpBin, 'codex');
      await writeFile(
        stub,
        `#!${process.execPath}
if (process.argv[2] === '--version') { console.log('codex-cli 0.2.0'); process.exit(0); }
console.log('Not logged in'); process.exit(1);
`,
        'utf8',
      );
      await chmod(stub, 0o755);
      process.env.PATH = `${tmpBin}:${prevPath ?? ''}`;
      process.env.OPENAI_API_KEY = 'sk-test-codex-env';

      const health = await codexAdapter.checkHealth();
      assert.equal(health.installed, true);
      assert.equal(health.authenticated, true);
      assert.match(health.authDetail, /OPENAI_API_KEY/);
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevOpenAiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevOpenAiKey;
      await rm(tmpBin, { recursive: true, force: true });
    }
  });
});
