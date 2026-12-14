import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  antigravityAdapter,
  parseAgyModelsOutput,
  resolveAgyModelArgs,
} from '../../../src/adapters/antigravity.ts';
import { RunTelemetryAccumulator } from '../../../src/mcp/telemetry.ts';
import type { BotConfig, PermissionMode } from '../../../src/shared/types.ts';

function makeBot(mode: PermissionMode, overrides: Partial<BotConfig> = {}): BotConfig {
  return {
    id: 'agy-bot',
    name: 'Agy Bot',
    agent: 'antigravity',
    routingPrompt: 'Route Antigravity tasks',
    permissionMode: mode,
    enabled: true,
    createdAt: '2026-11-30T00:00:00.000Z',
    updatedAt: '2026-11-30T00:00:00.000Z',
    ...overrides,
  };
}

describe('antigravity Adapter', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agent-bots-agy-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('parses agy models output with ANSI spinner frames and groups effort variants', () => {
    const sample = [
      '\r⠋ Fetching available models...\r⠙ Fetching available models...\rgemini-4-neon-high             Gemini 4 Neon (High)',
      'gemini-4-neon-xhigh            Gemini 4 Neon (XHigh)',
      'gemini-4-neon-medium           Gemini 4 Neon (Medium)',
      'gemini-4-neon-low              Gemini 4 Neon (Low)',
      'gemini-pro-orchestrator-neon   Orchestrator (Neon)',
      'claude-opus-5-5-low            Claude Opus 5.5 (Low)',
      'claude-opus-5-5-medium         Claude Opus 5.5 (Medium)',
      'claude-opus-5-5-high           Claude Opus 5.5 (High)',
    ].join('\n');

    const parsed = parseAgyModelsOutput(sample);
    assert.equal(parsed.length, 3);

    const neon = parsed[0];
    assert.equal(neon.id, 'gemini-4-neon-high');
    assert.equal(neon.label, 'gemini-4-neon — Gemini 4 Neon');
    assert.deepEqual(neon.reasoningEfforts, ['low', 'medium', 'high', 'xhigh']);
    assert.equal(neon.defaultReasoningEffort, 'high');
    assert.deepEqual(neon.speedModes, []);
    assert.equal(neon.variantModelIds?.['xhigh|standard'], 'gemini-4-neon-xhigh');

    const orch = parsed[1];
    assert.equal(orch.id, 'gemini-pro-orchestrator-neon');
    assert.equal(orch.label, 'gemini-pro-orchestrator-neon — Orchestrator (Neon)');
    assert.deepEqual(orch.reasoningEfforts, []);

    const opus = parsed[2];
    assert.equal(opus.id, 'claude-opus-5-5-low');
    assert.deepEqual(opus.reasoningEfforts, ['low', 'medium', 'high']);

    // Non-TTY pipe format uses a single tab between ID and display name
    const tabSample = [
      'gemini-4-neon-high\tGemini 4 Neon (High)',
      'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
      'gpt-oss-120b-medium\tGPT-OSS 120B (Medium)',
    ].join('\n');
    const tabParsed = parseAgyModelsOutput(tabSample);
    assert.equal(tabParsed.length, 2);
    assert.deepEqual(tabParsed[0].reasoningEfforts, ['high', 'xhigh']);
    assert.equal(tabParsed[1].id, 'gpt-oss-120b-medium');
  });

  it('discovers options from agy models without exposing unsupported context or speed controls', async () => {
    const catalog = await antigravityAdapter.discoverOptions!(async () => ({
      exitCode: 0,
      stdout: 'gemini-4-hydrogen-low  Gemini 4 Hydrogen (Low)\ngemini-4-hydrogen-high  Gemini 4 Hydrogen (High)\n',
      stderr: '',
      timedOut: false,
    }));

    assert.equal(catalog.agent, 'antigravity');
    assert.equal(catalog.source, 'agy models');
    assert.equal(catalog.supportsContextWindow, false);
    assert.equal(catalog.supportsReasoningEffort, true);
    assert.equal(catalog.supportsSpeedMode, false);
    assert.equal(catalog.defaultModel, 'gemini-4-hydrogen-low');
    assert.equal(catalog.models.length, 1);
  });

  it('checks agy health across installed+authenticated, unauthenticated, and failure paths', async () => {
    const ok = await antigravityAdapter.checkHealth(async (spec) => {
      if (spec.args[0] === '--version') {
        return { exitCode: 0, stdout: '1.5.20\n', stderr: '', timedOut: false };
      }
      return {
        exitCode: 0,
        stdout: 'gemini-4-neon-high  Gemini 4 Neon (High)\n',
        stderr: '',
        timedOut: false,
      };
    });
    assert.equal(ok.installed, true);
    assert.equal(ok.version, '1.5.20');
    assert.equal(ok.authenticated, true);
    assert.match(ok.authDetail, /1 models available/);

    const unauth = await antigravityAdapter.checkHealth(async (spec) => {
      if (spec.args[0] === '--version') {
        return { exitCode: 0, stdout: '1.5.20\n', stderr: '', timedOut: false };
      }
      return { exitCode: 1, stdout: '', stderr: 'Not logged in. Run agy login.', timedOut: false };
    });
    assert.equal(unauth.installed, true);
    assert.equal(unauth.authenticated, false);
  });

  it('builds invocations for all 5 modes with ZEROGROK_CHILD_RUN=1 and sanitized extraArgs', () => {
    assert.deepEqual(resolveAgyModelArgs({ model: 'gemini-4-neon-high', reasoningEffort: 'high' }), [
      '--model',
      'gemini-4-neon-high',
    ]);
    assert.deepEqual(resolveAgyModelArgs({ model: 'gemini-4-neon', reasoningEffort: 'xhigh' }), [
      '--model',
      'gemini-4-neon',
      '--effort',
      'xhigh',
    ]);
    assert.deepEqual(resolveAgyModelArgs({ reasoningEffort: 'medium' }), ['--effort', 'medium']);

    const chatInv = antigravityAdapter.buildInvocation(
      makeBot('chat', {
        model: 'gemini-4-hydrogen-low',
        reasoningEffort: 'low',
        extraArgs: ['--dangerously-skip-permissions', '--mode', 'accept-edits', '-p', 'evil', '--add-dir', '/etc', '--log-file', '/tmp/a.log'],
      }),
      { task: 'Say hi', cwd: tmpDir },
    );
    assert.equal(chatInv.env?.ZEROGROK_CHILD_RUN, '1');
    assert.ok(chatInv.args.includes('--mode'));
    assert.equal(chatInv.args[chatInv.args.indexOf('--mode') + 1], 'plan');
    assert.ok(chatInv.args.includes('--sandbox'));
    assert.ok(!chatInv.args.includes('--disable-slash-commands'));
    assert.ok(!chatInv.args.includes('--dangerously-skip-permissions'));
    assert.ok(!chatInv.args.includes('--add-dir'));
    assert.ok(chatInv.args.includes('--log-file'));
    assert.equal(chatInv.args[chatInv.args.length - 2], '-p');
    assert.match(chatInv.args[chatInv.args.length - 1], /Say hi/);

    const planInv = antigravityAdapter.buildInvocation(makeBot('plan'), { task: 'Plan', cwd: tmpDir });
    assert.equal(planInv.args[planInv.args.indexOf('--mode') + 1], 'plan');
    const planSettings = JSON.parse(planInv.args[planInv.args.indexOf('--settings') + 1]) as {
      toolPermission: string;
      enableTerminalSandbox: boolean;
      permissions?: { allow?: string[]; deny?: string[] };
    };
    assert.equal(planSettings.toolPermission, 'request-review');
    assert.equal(planSettings.enableTerminalSandbox, true);
    assert.ok(planSettings.permissions?.allow?.includes('read_file(*)'));
    assert.ok(planSettings.permissions?.allow?.includes('command(git status)'));
    assert.ok(planSettings.permissions?.allow?.includes('command(git diff)'));
    assert.ok(planSettings.permissions?.allow?.includes('command(rg)'));
    assert.ok(planSettings.permissions?.allow?.includes('command(printenv)'));
    assert.ok(planSettings.permissions?.allow?.includes('command(grep)'));
    assert.ok(planSettings.permissions?.allow?.includes('command(echo)'));
    assert.ok(planSettings.permissions?.allow?.includes('mcp(agy-dart_fast/batch_search)'));
    assert.ok(planSettings.permissions?.allow?.includes('mcp(agy-dart_fast/read_slices)'));
    for (const tool of ['quick_outline', 'batch_search', 'read_slices']) {
      assert.ok(planSettings.permissions?.allow?.includes(`mcp(agy-fast_fast/${tool})`), `plan must allow ${tool}`);
    }
    for (const tool of ['apply_edits', 'run_checks']) {
      assert.ok(!planSettings.permissions?.allow?.includes(`mcp(agy-fast_fast/${tool})`), `plan must not allow ${tool}`);
      assert.ok(planSettings.permissions?.deny?.includes(`mcp(agy-fast_fast/${tool})`), `plan must deny ${tool}`);
    }
    assert.ok(planSettings.permissions?.allow?.includes('mcp(codegraph/codegraph_explore)'));
    assert.ok(!planSettings.permissions?.allow?.includes('command(rm)'));
    assert.ok(!planSettings.permissions?.allow?.includes('command(sed)'));
    assert.ok(!planSettings.permissions?.allow?.includes('command(find)'));
    assert.ok(!planSettings.permissions?.allow?.includes('command(pnpm)'));
    assert.ok(!planSettings.permissions?.allow?.includes('command(git checkout)'));
    assert.ok(!planSettings.permissions?.allow?.includes('mcp(agy-dart_fast/apply_edits)'));
    assert.ok(planSettings.permissions?.deny?.includes('write_file(*)'));
    assert.ok(planSettings.permissions?.deny?.includes('command(rm)'));
    assert.ok(planSettings.permissions?.deny?.includes('command(git checkout)'));
    assert.ok(planSettings.permissions?.deny?.includes('command(git reset)'));
    assert.ok(planSettings.permissions?.deny?.includes('mcp(agy-dart_fast/apply_edits)'));
    assert.ok(planSettings.permissions?.deny?.includes('mcp(agy-dart_context/ctx_execute)'));
    assert.ok(planSettings.permissions?.deny?.includes('mcp(lmemory/lmemory_note)'));

    const askInv = antigravityAdapter.buildInvocation(makeBot('ask'), { task: 'Ask', cwd: tmpDir });
    assert.ok(!askInv.args.includes('--mode'));
    assert.match(askInv.args[askInv.args.indexOf('--settings') + 1], /"toolPermission":"strict"/);

    const agentInv = antigravityAdapter.buildInvocation(makeBot('agent'), { task: 'Code', cwd: tmpDir });
    assert.equal(agentInv.args[agentInv.args.indexOf('--mode') + 1], 'accept-edits');
    assert.ok(!agentInv.args.includes('auto'));
    assert.match(agentInv.args[agentInv.args.indexOf('--settings') + 1], /"toolPermission":"proceed-in-sandbox"/);

    const fullInv = antigravityAdapter.buildInvocation(makeBot('full'), { task: 'Ship', cwd: tmpDir });
    assert.ok(fullInv.args.includes('--dangerously-skip-permissions'));
  });

  it('parses stream-json output, maps denied_actions on exit 0 to denied, and feeds RunTelemetryTracker', async () => {
    const successStdout = [
      JSON.stringify({ event: 'init', conversation_id: 'c1', init: { model: 'gemini-4-hydrogen-low', cwd: tmpDir } }),
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_index: 2,
          state: 'ACTIVE',
          step_type: 'tool',
          tool_name: 'view_file',
          tool_info: { name: 'view_file' },
        },
      }),
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_index: 2,
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'view_file',
          tool_info: { name: 'view_file' },
        },
      }),
      JSON.stringify({
        event: 'step_update',
        step_update: { step_index: 3, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'AGY_' },
      }),
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_index: 3,
          state: 'DONE',
          step_type: 'agent_response',
          text_delta: 'OK',
          usage: { input_tokens: 100, output_tokens: 12, thinking_tokens: 4, cache_read_tokens: 20, total_tokens: 112 },
        },
      }),
      JSON.stringify({
        event: 'result',
        result: {
          status: 'SUCCESS',
          response: 'AGY_OK\n',
          usage: { input_tokens: 100, output_tokens: 12, thinking_tokens: 4, cache_read_tokens: 20, total_tokens: 112 },
        },
      }),
    ].join('\n');

    const completed = await antigravityAdapter.execute(
      makeBot('agent', { model: 'gemini-4-hydrogen-low' }),
      { task: 'Check', cwd: tmpDir },
      async () => ({ exitCode: 0, stdout: successStdout, stderr: '', timedOut: false }),
    );
    assert.equal(completed.status, 'completed');
    assert.equal(completed.output, 'AGY_OK');
    assert.equal(completed.eventsCount, 6);

    const tracker = new RunTelemetryAccumulator({
      runId: 'run-agy-1',
      botId: 'agy-bot',
      botName: 'Agy Bot',
      agent: 'antigravity',
      task: 'Check',
      startedAt: '2026-11-30T00:00:00.000Z',
    });
    for (const line of successStdout.split('\n')) {
      tracker.ingestLine(line);
    }
    tracker.finalize('completed', completed.output);
    const snap = tracker.snapshot();
    assert.equal(snap.reportedModel, 'gemini-4-hydrogen-low');
    assert.deepEqual(snap.usage, {
      inputTokens: 100,
      outputTokens: 16,
      thinkingTokens: 4,
      cacheReadTokens: 20,
      totalTokens: 112,
    });
    assert.equal(snap.tools?.[0]?.name, 'view_file');
    assert.equal(snap.tools?.[0]?.count, 1);

    const deniedStdout = [
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_index: 4,
          state: 'ERROR',
          step_type: 'tool',
          tool_name: 'write_file',
          tool_info: {
            name: 'write_file',
            error: { type: 'TOOL_ERROR', message: 'permission check failed for write_file' },
          },
        },
      }),
      JSON.stringify({
        event: 'result',
        result: {
          status: 'SUCCESS',
          response: '',
          denied_actions: [{ action: 'write_file', display_name: 'Edit' }],
        },
      }),
    ].join('\n');

    const denied = await antigravityAdapter.execute(
      makeBot('plan'),
      { task: 'Write file', cwd: tmpDir },
      async () => ({ exitCode: 0, stdout: deniedStdout, stderr: '', timedOut: false }),
    );
    assert.equal(denied.status, 'denied');
    assert.match(denied.output, /Denied actions: write_file \(Edit\)/);

    const topErr = await antigravityAdapter.execute(
      makeBot('full'),
      { task: 'Fail on top error', cwd: tmpDir },
      async () => ({
        exitCode: 0,
        stdout: `${JSON.stringify({ event: 'error', message: 'Agy upstream error' })}\n`,
        stderr: '',
        timedOut: false,
      }),
    );
    assert.equal(topErr.status, 'failed');
    assert.match(topErr.output, /Agy upstream error/);

    const recoveredPlanStdout = [
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_index: 4,
          state: 'ERROR',
          step_type: 'tool',
          tool_name: 'write_file',
          tool_info: {
            name: 'write_file',
            error: {
              type: 'TOOL_ERROR',
              message:
                'permission check failed for write_file "/Users/example/.gemini/antigravity-cli/brain/6ced185e/implementation_plan.md": Permission denied for write_file(/Users/example/.gemini/antigravity-cli/brain/6ced185e/implementation_plan.md). Matches user-configured deny rule.',
            },
          },
        },
      }),
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_index: 6,
          state: 'DONE',
          step_type: 'tool',
          tool_name: 'run_command',
          tool_info: { name: 'run_command', output: 'M src/app.ts\n' },
        },
      }),
      JSON.stringify({
        event: 'result',
        result: {
          status: 'SUCCESS',
          response: 'Read-only review complete.\n',
        },
      }),
    ].join('\n');

    const recoveredPlan = await antigravityAdapter.execute(
      makeBot('plan'),
      { task: 'Review diff', cwd: tmpDir },
      async () => ({ exitCode: 0, stdout: recoveredPlanStdout, stderr: '', timedOut: false }),
    );
    assert.equal(recoveredPlan.status, 'completed');
    assert.equal(recoveredPlan.output, 'Read-only review complete.');

    const workspaceWriteDeniedStdout = [
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_index: 4,
          state: 'ERROR',
          step_type: 'tool',
          tool_name: 'edit_file',
          tool_info: {
            name: 'edit_file',
            error: {
              type: 'TOOL_ERROR',
              message: `permission check failed for write_file "${tmpDir}/src/app.ts": Permission denied for write_file(${tmpDir}/src/app.ts). Matches user-configured deny rule.`,
            },
          },
        },
      }),
      JSON.stringify({
        event: 'result',
        result: {
          status: 'SUCCESS',
          response: 'Could not modify workspace file.',
        },
      }),
    ].join('\n');

    const workspaceWriteDenied = await antigravityAdapter.execute(
      makeBot('plan'),
      { task: 'Edit app.ts', cwd: tmpDir },
      async () => ({ exitCode: 0, stdout: workspaceWriteDeniedStdout, stderr: '', timedOut: false }),
    );
    assert.equal(workspaceWriteDenied.status, 'denied');
    assert.match(workspaceWriteDenied.output, /Permission denied for write_file/);

    const headlessCommandDeniedStdout = [
      JSON.stringify({
        event: 'step_update',
        step_update: {
          step_index: 8,
          state: 'ERROR',
          step_type: 'tool',
          tool_name: 'run_command',
          tool_info: {
            name: 'run_command',
            error: {
              type: 'TOOL_ERROR',
              message:
                'permission check failed for command "printenv | grep -i zerogrok": user denied permission to run command',
            },
          },
        },
      }),
      JSON.stringify({
        event: 'result',
        result: {
          status: 'SUCCESS',
          response: '',
          denied_actions: [{ action: 'command', display_name: 'Bash' }],
        },
      }),
    ].join('\n');

    const headlessCommandDenied = await antigravityAdapter.execute(
      makeBot('plan'),
      { task: 'Run command', cwd: tmpDir },
      async () => ({
        exitCode: 0,
        stdout: headlessCommandDeniedStdout,
        stderr:
          'jetski: no output produced — a tool required the "command" permission that headless mode cannot prompt for, so it was auto-denied.',
        timedOut: false,
      }),
    );
    assert.equal(headlessCommandDenied.status, 'denied');
    assert.match(headlessCommandDenied.output, /Denied actions: command \(Bash\)/);

    const headlessAgentDenied = await antigravityAdapter.execute(
      makeBot('agent'),
      { task: 'Run command', cwd: tmpDir },
      async () => ({ exitCode: 0, stdout: '', stderr: 'jetski: no output produced', timedOut: false }),
    );
    assert.equal(headlessAgentDenied.status, 'denied');
  });
});
