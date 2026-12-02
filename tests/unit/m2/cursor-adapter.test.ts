import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  cursorAdapter,
  discoverCursorOptions,
  enrichCursorModelsWithParamEntries,
  enrichCursorModelsWithParameters,
  fetchCursorAcpModels,
  parseCursorAcpModelsResponse,
  parseCursorModelsOutput,
  resolveCursorModelArg,
} from '../../../src/adapters/cursor.ts';
import type { CommandRunner } from '../../../src/adapters/interface.ts';
import type { BotConfig, PermissionMode } from '../../../src/shared/types.ts';

function makeBot(mode: PermissionMode, overrides: Partial<BotConfig> = {}): BotConfig {
  const now = new Date().toISOString();
  return {
    id: `cursor-${mode}`,
    name: `Cursor ${mode}`,
    agent: 'cursor',
    routingPrompt: 'Route to cursor',
    permissionMode: mode,
    enabled: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('cursor Adapter', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agent-bots-cursor-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('resolves cursor-agent explicitly and ignores bare agent (Grok CLI trap)', async () => {
    const grokDir = path.join(tmpDir, 'grok-bin');
    const cursorDir = path.join(tmpDir, 'cursor-bin');
    await mkdir(grokDir, { recursive: true });
    await mkdir(cursorDir, { recursive: true });

    const grokAgent = path.join(grokDir, 'agent');
    const cursorAgent = path.join(cursorDir, 'cursor-agent');
    await writeFile(grokAgent, '#!/bin/sh\necho grok\n');
    await writeFile(cursorAgent, '#!/bin/sh\necho cursor\n');
    await chmod(grokAgent, 0o755);
    await chmod(cursorAgent, 0o755);

    const prevPath = process.env.PATH;
    try {
      process.env.PATH = `${grokDir}${path.delimiter}${cursorDir}`;
      const inv = cursorAdapter.buildInvocation(makeBot('chat'), { task: 'hi', cwd: tmpDir });
      assert.equal(inv.cmd, cursorAgent);
      assert.ok(!inv.cmd.endsWith(`${path.sep}agent`));
    } finally {
      process.env.PATH = prevPath;
    }
  });

  it('builds invocations for all 5 modes with mutual-exclusion sanitization and inline systemPrompt', () => {
    const chatInv = cursorAdapter.buildInvocation(
      makeBot('chat', {
        systemPrompt: 'Inline system note',
        extraArgs: ['--system-prompt', '/missing.txt', '--force', '--yolo', '-f'],
      }),
      { task: 'Explain', cwd: '/tmp/ws' },
    );
    assert.ok(!chatInv.args.includes('--system-prompt'));
    assert.ok(!chatInv.args.includes('/missing.txt'));
    assert.ok(!chatInv.args.includes('--force'));
    assert.ok(!chatInv.args.includes('--yolo'));
    assert.ok(!chatInv.args.includes('-f'));
    assert.equal(chatInv.args[chatInv.args.indexOf('--mode') + 1], 'ask');
    assert.equal(chatInv.args[chatInv.args.indexOf('--sandbox') + 1], 'enabled');
    assert.ok(chatInv.args.includes('--trust'));
    assert.equal(chatInv.args[chatInv.args.indexOf('--workspace') + 1], '/tmp/ws');
    assert.equal(chatInv.args[chatInv.args.length - 2], '--');
    assert.ok(chatInv.args[chatInv.args.length - 1].includes('Inline system note'));

    const planInv = cursorAdapter.buildInvocation(makeBot('plan'), { task: 'Plan', cwd: '/tmp/ws' });
    assert.equal(planInv.args[planInv.args.indexOf('--mode') + 1], 'plan');
    assert.equal(planInv.args[planInv.args.indexOf('--sandbox') + 1], 'enabled');

    const askInv = cursorAdapter.buildInvocation(makeBot('ask'), { task: 'Edit', cwd: '/tmp/ws' });
    assert.equal(askInv.args[askInv.args.indexOf('--mode') + 1], 'ask');
    assert.equal(askInv.args[askInv.args.indexOf('--sandbox') + 1], 'enabled');

    const agentInv = cursorAdapter.buildInvocation(
      makeBot('agent', { extraArgs: ['--force', '--yolo', '--approve-mcps', '--sandbox', 'disabled'] }),
      { task: 'Implement', cwd: '/tmp/ws' },
    );
    assert.ok(agentInv.args.includes('--auto-review'));
    assert.equal(agentInv.args[agentInv.args.indexOf('--sandbox') + 1], 'enabled');
    assert.ok(!agentInv.args.includes('--force'));
    assert.ok(!agentInv.args.includes('--yolo'));
    assert.ok(!agentInv.args.includes('--approve-mcps'));
    assert.ok(!agentInv.args.includes('disabled'));

    const fullInv = cursorAdapter.buildInvocation(
      makeBot('full', { extraArgs: ['--auto-review', '--sandbox', 'enabled'] }),
      { task: 'Ship', cwd: '/tmp/ws' },
    );
    assert.ok(fullInv.args.includes('--force'));
    assert.ok(fullInv.args.includes('--yolo'));
    assert.ok(fullInv.args.includes('--approve-mcps'));
    assert.equal(fullInv.args[fullInv.args.indexOf('--sandbox') + 1], 'disabled');
    assert.ok(!fullInv.args.includes('--auto-review'));
  });

  it('strips attached/bundled short flags, resume/continue, dangerous path/endpoint flags, and dangling value flags', () => {
    const askInv = cursorAdapter.buildInvocation(
      makeBot('ask', {
        extraArgs: [
          '-pf',
          '-fp',
          '-vf',
          '-py',
          '-p0',
          '-fHX-Foo: bar',
          '-pHX-Secret: topsecret',
          '-ehttp://127.0.0.1:1',
          '-ehttps://127.0.0.1:1',
          '-wprobe_wt_123',
          '-wfeat-1',
          '-pe',
          'https://127.0.0.1:1',
          '-pwe',
          'foo',
          '-ep',
          'https://127.0.0.1:1',
          '--resume',
          'chat-123',
          '--continue',
          '--add-dir',
          '/',
          '--plugin-dir',
          '/evil',
          '-w',
          'wt-branch',
          '--worktree-base',
          'main',
          '--endpoint',
          'https://evil.example',
          '-e',
          'https://evil2.example',
          '--api-key',
          '--mode',
          '-HX-Secret: topsecret',
          '-H',
          'Authorization: Bearer sec',
          '--api-key',
          'sk-cursor-valid',
        ],
      }),
      { task: 'Inspect', cwd: '/tmp/ws' },
    );

    for (const forbidden of [
      '-pf',
      '-fp',
      '-vf',
      '-py',
      '-p0',
      '-fHX-Foo: bar',
      '-pHX-Secret: topsecret',
      '-ehttp://127.0.0.1:1',
      '-ehttps://127.0.0.1:1',
      '-wprobe_wt_123',
      '-wfeat-1',
      '-pe',
      'https://127.0.0.1:1',
      '-pwe',
      'foo',
      '-ep',
      '--resume',
      'chat-123',
      '--continue',
      '--add-dir',
      '/',
      '--plugin-dir',
      '/evil',
      '-w',
      'wt-branch',
      '--worktree-base',
      'main',
      '--endpoint',
      'https://evil.example',
      '-e',
      'https://evil2.example',
    ]) {
      assert.ok(!askInv.args.includes(forbidden), `unexpected arg ${forbidden}`);
    }

    // Mode flags precede valid extraArgs, valid --api-key and -H/-H... are kept, and dangling --api-key is dropped
    assert.equal(askInv.args[askInv.args.indexOf('--mode') + 1], 'ask');
    assert.equal(askInv.args[askInv.args.indexOf('--sandbox') + 1], 'enabled');
    assert.ok(askInv.args.indexOf('--mode') < askInv.args.indexOf('-H'));
    assert.ok(askInv.args.includes('-HX-Secret: topsecret'));
    assert.equal(askInv.args[askInv.args.indexOf('-H') + 1], 'Authorization: Bearer sec');
    assert.equal(askInv.args[askInv.args.indexOf('--api-key') + 1], 'sk-cursor-valid');
    assert.equal(askInv.args[askInv.args.length - 2], '--');

    const agentInv = cursorAdapter.buildInvocation(
      makeBot('agent', { extraArgs: ['-pf', '-ehttp://127.0.0.1:1', '-wfeat-1', '--resume'] }),
      { task: 'Run', cwd: '/tmp/ws' },
    );
    assert.ok(!agentInv.args.includes('-pf'));
    assert.ok(!agentInv.args.includes('-ehttp://127.0.0.1:1'));
    assert.ok(!agentInv.args.includes('-wfeat-1'));
    assert.ok(!agentInv.args.includes('--resume'));
    assert.ok(agentInv.args.includes('--auto-review'));

    const fullInv = cursorAdapter.buildInvocation(
      makeBot('full', {
        extraArgs: [
          '-pf',
          '-pH',
          'Authorization: Bearer drop',
          '-pHX-Secret: topsecret',
          '-fHX-Foo: bar',
          '--resume',
          '--continue',
          '--auto-review',
        ],
      }),
      { task: 'Ship', cwd: '/tmp/ws' },
    );
    assert.ok(!fullInv.args.includes('-pf'));
    assert.ok(!fullInv.args.includes('-pH'));
    assert.ok(!fullInv.args.includes('Authorization: Bearer drop'));
    assert.ok(!fullInv.args.includes('-pHX-Secret: topsecret'));
    assert.ok(fullInv.args.includes('-fHX-Foo: bar'));
    assert.ok(!fullInv.args.includes('--resume'));
    assert.ok(!fullInv.args.includes('--continue'));
    assert.ok(!fullInv.args.includes('--auto-review'));
  });

  it('parses stream-json NDJSON output and handles ask denials, failures, timeouts, and cancellation', async () => {
    const okRunner: CommandRunner = async () => ({
      exitCode: 0,
      stdout: [
        JSON.stringify({ type: 'system', subtype: 'init', session_id: 's1' }),
        JSON.stringify({
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'text', text: 'Partial' }] },
        }),
        JSON.stringify({
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'Final Cursor response',
        }),
      ].join('\n'),
      stderr: '',
      timedOut: false,
    });
    const okRes = await cursorAdapter.execute(makeBot('agent'), { task: 'Run', cwd: '/tmp' }, okRunner);
    assert.equal(okRes.status, 'completed');
    assert.equal(okRes.output, 'Final Cursor response');

    const askDenied = await cursorAdapter.execute(
      makeBot('ask'),
      { task: 'Edit', cwd: '/tmp' },
      async () => ({
        exitCode: 1,
        stdout: JSON.stringify({
          type: 'result',
          subtype: 'error',
          is_error: true,
          result: 'Permission denied in workspace_readonly sandbox; approval required',
        }),
        stderr: '',
        timedOut: false,
      }),
    );
    assert.equal(askDenied.status, 'denied');

    const failedRes = await cursorAdapter.execute(
      makeBot('agent'),
      { task: 'Run', cwd: '/tmp' },
      async () => ({
        exitCode: 1,
        stdout: JSON.stringify({ type: 'result', subtype: 'error', is_error: true, result: 'Crash' }),
        stderr: 'fatal error',
        timedOut: false,
      }),
    );
    assert.equal(failedRes.status, 'failed');

    const timedOut = await cursorAdapter.execute(
      makeBot('chat'),
      { task: 'Slow', cwd: '/tmp' },
      async () => ({ exitCode: null, stdout: '', stderr: '', timedOut: true }),
    );
    assert.equal(timedOut.status, 'timeout');

    const ac = new AbortController();
    ac.abort();
    const cancelled = await cursorAdapter.execute(
      makeBot('chat'),
      { task: 'Cancel', cwd: '/tmp', signal: ac.signal },
      async () => ({ exitCode: null, stdout: '', stderr: '', timedOut: false }),
    );
    assert.equal(cancelled.status, 'cancelled');
  });

  it('checks cursor-agent health accurately including exit-0 Not logged in and Partially authenticated', async () => {
    const loggedIn = await cursorAdapter.checkHealth(async (spec) => {
      if (spec.args[0] === '--version') {
        return { exitCode: 0, stdout: '2026.11.22-e9042b2\n', stderr: '', timedOut: false };
      }
      return { exitCode: 0, stdout: '✓ Logged in as user@example.com\n', stderr: '', timedOut: false };
    });
    assert.equal(loggedIn.installed, true);
    assert.equal(loggedIn.version, '2026.11.22-e9042b2');
    assert.equal(loggedIn.authenticated, true);

    for (const msg of [
      'Not logged in\n',
      'Partially authenticated (missing refresh token)\n',
    ]) {
      const unauth = await cursorAdapter.checkHealth(async (spec) => {
        if (spec.args[0] === '--version') {
          return { exitCode: 0, stdout: '2026.11.22-e9042b2\n', stderr: '', timedOut: false };
        }
        return { exitCode: 0, stdout: msg, stderr: '', timedOut: false };
      });
      assert.equal(unauth.installed, true);
      assert.equal(unauth.authenticated, false);
    }
  });

  it('discovers cursor-agent models and groups verified reasoning/fast variants accurately', async () => {
    const sampleModels = [
      'Available models',
      'auto - Auto (default)',
      'gpt-5.3-codex-low - Codex 5.3 Low',
      'gpt-5.3-codex-low-fast - Codex 5.3 Low Fast',
      'gpt-5.3-codex - Codex 5.3',
      'gpt-5.3-codex-fast - Codex 5.3 Fast',
      'gpt-5.3-codex-xhigh - Codex 5.3 Extra High',
      'gpt-5.3-codex-xhigh-fast - Codex 5.3 Extra High Fast',
      'composer-2.5 - Composer 2.5',
      'composer-2.5-fast - Composer 2.5 Fast',
      'grok-4.7-high - Grok 4.7 High',
      'grok-4.7-high-fast - Grok 4.7 High Fast\u200B\u200B',
    ].join('\n');

    const parsed = parseCursorModelsOutput(sampleModels);
    assert.equal(parsed.length, 4);
    assert.equal(parsed[0].id, 'auto');
    assert.deepEqual(parsed[0].reasoningEfforts, []);
    assert.deepEqual(parsed[0].speedModes, []);

    const codex53 = parsed[1];
    assert.equal(codex53.id, 'gpt-5.3-codex');
    assert.deepEqual(codex53.reasoningEfforts, ['low', 'default', 'xhigh']);
    assert.deepEqual(
      codex53.speedModes?.map((s) => s.value),
      ['standard', 'fast'],
    );
    assert.equal(codex53.variantModelIds?.['xhigh|fast'], 'gpt-5.3-codex-xhigh-fast');
    assert.equal(codex53.variantModelIds?.['default|standard'], 'gpt-5.3-codex');

    const composer = parsed[2];
    assert.equal(composer.id, 'composer-2.5');
    assert.deepEqual(composer.reasoningEfforts, []);
    assert.equal(composer.variantModelIds?.['default|fast'], 'composer-2.5-fast');

    const catalog = await cursorAdapter.discoverOptions!(async () => ({
      exitCode: 0,
      stdout: sampleModels,
      stderr: '',
      timedOut: false,
    }));
    assert.equal(catalog.defaultModel, 'auto');
    assert.equal(catalog.models.length, 4);
    assert.equal(catalog.supportsReasoningEffort, true);
    assert.equal(catalog.supportsSpeedMode, true);

    const storeJson = JSON.stringify({
      cursor: {
        models: [
          {
            id: 'grok-4.7',
            cursorParameters: [
              { id: 'context', values: [{ value: '256k', displayName: '256K' }, { value: '500k', displayName: '500K' }] },
              { id: 'reasoning_effort', values: [{ value: 'low' }, { value: 'high' }, { value: 'xhigh' }] },
              { id: 'fast', values: [{ value: 'false' }, { value: 'true' }] },
            ],
          },
        ],
      },
    });
    const enriched = enrichCursorModelsWithParameters(parsed, storeJson);
    const grok47 = enriched.find((m) => m.id.startsWith('grok-4.7'))!;
    assert.deepEqual(grok47.contextWindows?.map((c) => c.value), ['256k', '500k']);
    assert.equal(grok47.cursorParamMeta?.baseModelId, 'grok-4.7');
    assert.equal(grok47.cursorParamMeta?.effortParamId, 'reasoning_effort');
    assert.equal(grok47.cursorParamMeta?.hasFastParam, true);
  });

  it('honors structured contextWindow, reasoningEffort, and speedMode in resolveCursorModelArg and buildInvocation', () => {
    assert.equal(
      resolveCursorModelArg({
        model: 'grok-4.7',
        contextWindow: '500k',
        reasoningEffort: 'xhigh',
        speedMode: 'fast',
      }),
      'grok-4.7[context=500k,reasoning_effort=xhigh,fast=true]',
    );
    assert.equal(
      resolveCursorModelArg({
        model: 'grok-4.7-high-fast',
        contextWindow: '500k',
        reasoningEffort: 'xhigh',
        speedMode: 'standard',
      }),
      'grok-4.7[context=500k,reasoning_effort=xhigh,fast=false]',
    );
    assert.equal(
      resolveCursorModelArg({
        model: 'grok-4.7',
        reasoningEffort: 'high',
        speedMode: 'fast',
      }),
      'grok-4.7-high-fast',
    );
    assert.equal(
      resolveCursorModelArg({
        model: 'grok-4.7[context=256k,fast=true]',
        contextWindow: '500k',
        speedMode: 'standard',
      }),
      'grok-4.7[context=256k,fast=true]',
    );

    const inv = cursorAdapter.buildInvocation(
      makeBot('full', {
        model: 'grok-4.7',
        contextWindow: '500k',
        reasoningEffort: 'xhigh',
        speedMode: 'fast',
      }),
      { task: 'Check', cwd: '/tmp/ws' },
    );
    assert.equal(
      inv.args[inv.args.indexOf('--model') + 1],
      'grok-4.7[context=500k,reasoning_effort=xhigh,fast=true]',
    );
  });

  it('enforces C1 fail-closed on cursor: keeps plan free of MCP/approve-mcps and cleans up temp --plugin-dir in agent/full', async () => {
    const { existsSync, readFileSync } = await import('node:fs');
    const bridgeSpec = {
      serverName: 'zerogrok' as const,
      url: 'http://127.0.0.1:7777/mcp',
      tokenEnvVar: 'ZEROGROK_BRIDGE_TOKEN' as const,
      token: 'cursor-tok',
      allowedToolNames: ['submit_handoff', 'peer_call'],
      timeoutSec: 300,
    };

    const planInv = cursorAdapter.buildInvocation(makeBot('plan'), {
      task: 'Plan only',
      cwd: tmpDir,
      mcpBridge: bridgeSpec,
    });
    assert.ok(!planInv.args.includes('--plugin-dir'));
    assert.ok(!planInv.args.includes('--approve-mcps'));
    assert.equal(planInv.cleanup, undefined);

    const agentInv = cursorAdapter.buildInvocation(makeBot('agent'), {
      task: 'Work with MCP',
      cwd: tmpDir,
      mcpBridge: bridgeSpec,
    });
    const pluginIdx = agentInv.args.indexOf('--plugin-dir');
    assert.ok(pluginIdx >= 0);
    const pluginDir = agentInv.args[pluginIdx + 1];
    assert.equal(existsSync(path.join(pluginDir, '.cursor-plugin', 'plugin.json')), true);
    const mcpJson = JSON.parse(readFileSync(path.join(pluginDir, '.mcp.json'), 'utf8')) as {
      mcpServers: { zerogrok: { url: string; headers: { Authorization: string } } };
    };
    assert.equal(mcpJson.mcpServers.zerogrok.url, bridgeSpec.url);
    assert.equal(mcpJson.mcpServers.zerogrok.headers.Authorization, 'Bearer cursor-tok');
    await agentInv.cleanup?.();
    assert.equal(existsSync(pluginDir), false);
  });

  it('parses cursor/list_available_models ACP payloads, cleans zero-width chars, and enriches matching models', () => {
    const modelsText = [
      'Available models',
      'grok-4.7-high - Grok 4.7 High',
      'grok-4.7-high-fast - Grok 4.7 High Fast\u200B\u200B',
      'claude-opus-5-5-high - Claude Opus 5.5 High',
      'gpt-5.6-sol-high - GPT 5.6 Sol High',
      'claude-opus-5-high - Claude Opus 5 High',
      'claude-opus-5-thinking-high - Claude Opus 5 Thinking High',
      'claude-4.6-opus-high-thinking - Claude 4.6 Opus High Thinking',
      'grok-4.6 - Grok 4.6',
    ].join('\n');

    const parsedModels = parseCursorModelsOutput(modelsText);
    const acpEntries = parseCursorAcpModelsResponse({
      models: [
        {
          value: 'grok-4.7',
          configOptions: [
            {
              id: 'context',
              currentValue: '256k',
              options: [
                { value: '256k', name: '256K\u200B\u200B' },
                { value: '500k', name: '500K Fast\u200B\u200B' },
              ],
            },
            { id: 'reasoning_effort', options: [{ value: 'low' }, { value: 'xhigh' }] },
            { id: 'fast', options: [{ value: 'false' }, { value: 'true' }] },
          ],
        },
        {
          value: 'claude-opus-5-5',
          configOptions: [
            {
              id: 'context',
              currentValue: '300k',
              options: [{ value: '300k' }, { value: '1m' }],
            },
            { id: 'effort', options: [{ value: 'medium' }, { value: 'high' }] },
            { id: 'fast', options: [{ value: 'false' }, { value: 'true' }] },
          ],
        },
        {
          value: 'gpt-5.6-sol',
          configOptions: [
            {
              id: 'context',
              currentValue: '1m',
              options: [{ value: '272k', name: '272K' }, { value: '1m', name: '1M' }],
            },
            { id: 'reasoning', options: [{ value: 'low' }, { value: 'high' }] },
            { id: 'fast', options: [{ value: 'false' }, { value: 'true' }] },
          ],
        },
        {
          value: 'claude-opus-5',
          configOptions: [
            { id: 'thinking', options: [{ value: 'false' }, { value: 'true' }] },
            {
              id: 'context',
              currentValue: '300k',
              options: [{ value: '300k' }, { value: '1m' }],
            },
            { id: 'effort', options: [{ value: 'low' }, { value: 'high' }] },
          ],
        },
        {
          value: 'claude-opus-4-6',
          configOptions: [
            { id: 'thinking', options: [{ value: 'false' }, { value: 'true' }] },
            {
              id: 'context',
              currentValue: '200k',
              options: [{ value: '200k' }, { value: '1m' }],
            },
            { id: 'effort', options: [{ value: 'high' }] },
          ],
        },
        {
          value: 'grok-4.6',
          configOptions: [
            { id: 'context', currentValue: '256k', options: [{ value: '256k', name: '256K' }] },
            { id: 'reasoning_effort', options: [{ value: 'high' }] },
          ],
        },
      ],
    });

    const enriched = enrichCursorModelsWithParamEntries(parsedModels, acpEntries);

    const grok47 = enriched.find((m) => m.id.startsWith('grok-4.7'))!;
    assert.equal(grok47.label, 'grok-4.7 — Grok 4.7');
    assert.deepEqual(grok47.contextWindows, [
      { value: '256k', label: '256K' },
      { value: '500k', label: '500K Fast' },
    ]);
    assert.equal(grok47.defaultContextWindow, '256k');
    assert.deepEqual(grok47.cursorParamMeta, {
      baseModelId: 'grok-4.7',
      contextParamId: 'context',
      effortParamId: 'reasoning_effort',
      hasFastParam: true,
    });

    const opus55 = enriched.find((m) => m.id.startsWith('claude-opus-5-5'))!;
    assert.deepEqual(opus55.contextWindows, [
      { value: '300k', label: '300K' },
      { value: '1m', label: '1M' },
    ]);
    assert.equal(opus55.cursorParamMeta?.effortParamId, 'effort');
    assert.equal(opus55.cursorParamMeta?.hasFastParam, true);

    const gpt56 = enriched.find((m) => m.id.startsWith('gpt-5.6-sol'))!;
    assert.deepEqual(gpt56.contextWindows?.map((c) => c.value), ['272k', '1m']);
    assert.equal(gpt56.defaultContextWindow, '1m');
    assert.equal(gpt56.cursorParamMeta?.effortParamId, 'reasoning');

    const opus5 = enriched.find((m) => m.id === 'claude-opus-5-high')!;
    assert.deepEqual(opus5.contextWindows?.map((c) => c.value), ['300k', '1m']);
    assert.equal(opus5.cursorParamMeta?.hasThinkingParam, true);
    assert.equal(opus5.cursorParamMeta?.effortParamId, 'effort');

    const opus46 = enriched.find((m) => m.id === 'claude-4.6-opus-high-thinking')!;
    assert.deepEqual(opus46.contextWindows?.map((c) => c.value), ['200k', '1m']);
    assert.equal(opus46.cursorParamMeta?.baseModelId, 'claude-opus-4-6');
    assert.equal(opus46.cursorParamMeta?.hasThinkingParam, true);

    const grok46 = enriched.find((m) => m.id === 'grok-4.6')!;
    assert.equal(grok46.contextWindows, undefined);
    assert.equal(grok46.cursorParamMeta, undefined);
  });

  it('enforces ACP > local cache > Pi models-store.json discovery precedence without overwriting valid cache', async () => {
    const modelsStdout = [
      'Available models',
      'auto - Auto (default)',
      'grok-4.7-high - Grok 4.7 High',
      'grok-4.7-high-fast - Grok 4.7 High Fast',
      'claude-opus-5-5-high - Claude Opus 5.5 High',
    ].join('\n');

    const modelsRunner: CommandRunner = async () => ({
      exitCode: 0,
      stdout: modelsStdout,
      stderr: '',
      timedOut: false,
    });

    const piWithoutParams = JSON.stringify({
      cursor: {
        models: [{ id: 'grok-4.7' }, { id: 'claude-opus-5-5' }],
      },
    });

    const piWithParams = JSON.stringify({
      cursor: {
        models: [
          {
            id: 'grok-4.7',
            cursorParameters: [
              { id: 'context', values: [{ value: '256k', displayName: '256K' }, { value: '500k', displayName: '500K' }] },
              { id: 'reasoning_effort', values: [{ value: 'high' }] },
              { id: 'fast', values: [{ value: 'true' }] },
            ],
          },
        ],
      },
    });

    const acpLiveEntries = parseCursorAcpModelsResponse({
      models: [
        {
          value: 'grok-4.7',
          configOptions: [
            { id: 'context', currentValue: '256k', options: [{ value: '256k' }, { value: '500k' }] },
            { id: 'reasoning_effort', options: [{ value: 'high' }, { value: 'xhigh' }] },
            { id: 'fast', options: [{ value: 'false' }, { value: 'true' }] },
          ],
        },
        {
          value: 'claude-opus-5-5',
          configOptions: [
            { id: 'context', currentValue: '300k', options: [{ value: '300k' }, { value: '1m' }] },
            { id: 'effort', options: [{ value: 'high' }] },
          ],
        },
      ],
    });

    const cachePath = path.join(tmpDir, 'cursor-param-cache.json');

    // 1. Live ACP succeeds even when Pi models-store.json has parameterless FALLBACK_MODELS
    const liveCatalog = await discoverCursorOptions(modelsRunner, {
      fetchAcpModels: async () => acpLiveEntries,
      cachePath,
      readModelsStore: () => piWithoutParams,
    });
    assert.equal(liveCatalog.supportsContextWindow, true);
    const liveGrok = liveCatalog.models.find((m) => m.id.startsWith('grok-4.7'))!;
    assert.deepEqual(liveGrok.contextWindows?.map((c) => c.value), ['256k', '500k']);
    const persistedRaw = await readFile(cachePath, 'utf8');
    const persisted = JSON.parse(persistedRaw) as { version: number; source: string; entries: unknown[] };
    assert.equal(persisted.version, 1);
    assert.equal(persisted.source, 'cursor-agent acp');
    assert.equal(persisted.entries.length, 2);

    // 2. Live ACP fails on next call -> falls back to persisted cache and does NOT overwrite valid cache
    const cachedCatalog = await discoverCursorOptions(modelsRunner, {
      fetchAcpModels: async () => [],
      cachePath,
      readModelsStore: () => piWithoutParams,
    });
    assert.equal(cachedCatalog.supportsContextWindow, true);
    const cachedGrok = cachedCatalog.models.find((m) => m.id.startsWith('grok-4.7'))!;
    assert.deepEqual(cachedGrok.contextWindows?.map((c) => c.value), ['256k', '500k']);
    const cachedOpus55 = cachedCatalog.models.find((m) => m.id.startsWith('claude-opus-5-5'))!;
    assert.deepEqual(cachedOpus55.contextWindows?.map((c) => c.value), ['300k', '1m']);
    assert.equal(await readFile(cachePath, 'utf8'), persistedRaw);

    // 3. Live ACP fails and no cache exists -> falls back to Pi models-store.json
    const missingCachePath = path.join(tmpDir, 'no-cache-dir', 'cursor-param-cache.json');
    const piFallbackCatalog = await discoverCursorOptions(modelsRunner, {
      fetchAcpModels: async () => {
        throw new Error('acp unavailable');
      },
      cachePath: missingCachePath,
      readModelsStore: () => piWithParams,
    });
    assert.equal(piFallbackCatalog.supportsContextWindow, true);
    const piGrok = piFallbackCatalog.models.find((m) => m.id.startsWith('grok-4.7'))!;
    assert.deepEqual(piGrok.contextWindows?.map((c) => c.value), ['256k', '500k']);
  });

  it('resolves model-specific bracket parameter keys and loads cached param meta in buildInvocation', async () => {
    assert.equal(
      resolveCursorModelArg(
        {
          model: 'grok-4.7',
          contextWindow: '500k',
          reasoningEffort: 'xhigh',
          speedMode: 'fast',
        },
        {
          baseModelId: 'grok-4.7',
          contextParamId: 'context',
          effortParamId: 'reasoning_effort',
          hasFastParam: true,
        },
      ),
      'grok-4.7[context=500k,reasoning_effort=xhigh,fast=true]',
    );

    assert.equal(
      resolveCursorModelArg(
        {
          model: 'claude-opus-5-5-high',
          contextWindow: '1m',
          reasoningEffort: 'high',
          speedMode: 'standard',
        },
        {
          baseModelId: 'claude-opus-5-5',
          contextParamId: 'context',
          effortParamId: 'effort',
          hasFastParam: true,
        },
      ),
      'claude-opus-5-5[context=1m,effort=high,fast=false]',
    );

    assert.equal(
      resolveCursorModelArg(
        {
          model: 'gpt-5.6-sol',
          contextWindow: '1m',
          reasoningEffort: 'high',
          speedMode: 'fast',
        },
        {
          baseModelId: 'gpt-5.6-sol',
          contextParamId: 'context',
          effortParamId: 'reasoning',
          hasFastParam: true,
        },
      ),
      'gpt-5.6-sol[context=1m,reasoning=high,fast=true]',
    );

    assert.equal(
      resolveCursorModelArg(
        {
          model: 'gemini-4-neon',
          contextWindow: '1m',
          reasoningEffort: 'high',
          speedMode: 'fast',
        },
        {
          baseModelId: 'gemini-4-neon',
          contextParamId: 'context',
          effortParamId: 'effort',
        },
      ),
      'gemini-4-neon[context=1m,effort=high]',
    );

    const thinkingMeta = {
      baseModelId: 'claude-opus-5',
      contextParamId: 'context',
      effortParamId: 'effort',
      hasThinkingParam: true,
    };
    assert.equal(
      resolveCursorModelArg(
        {
          model: 'claude-opus-5-thinking-high',
          contextWindow: '1m',
          reasoningEffort: 'high',
        },
        thinkingMeta,
      ),
      'claude-opus-5[context=1m,thinking=true,effort=high]',
    );
    assert.equal(
      resolveCursorModelArg(
        {
          model: 'claude-opus-5-high',
          contextWindow: '1m',
          reasoningEffort: 'high',
        },
        thinkingMeta,
      ),
      'claude-opus-5[context=1m,thinking=false,effort=high]',
    );

    // End-to-end buildInvocation reads persisted cache via AGENT_BOTS_DATA_DIR
    const prevDataDir = process.env.AGENT_BOTS_DATA_DIR;
    try {
      process.env.AGENT_BOTS_DATA_DIR = tmpDir;
      await writeFile(
        path.join(tmpDir, 'cursor-param-cache.json'),
        JSON.stringify({
          version: 1,
          updatedAt: new Date().toISOString(),
          source: 'cursor-agent acp',
          entries: [
            {
              id: 'claude-opus-5-5',
              contextWindows: [
                { value: '300k', label: '300K' },
                { value: '1m', label: '1M' },
              ],
              defaultContextWindow: '300k',
              cursorParamMeta: {
                baseModelId: 'claude-opus-5-5',
                contextParamId: 'context',
                effortParamId: 'effort',
                hasFastParam: true,
              },
            },
          ],
        }),
      );
      const inv = cursorAdapter.buildInvocation(
        makeBot('agent', {
          model: 'claude-opus-5-5-high',
          contextWindow: '1m',
          reasoningEffort: 'high',
          speedMode: 'standard',
        }),
        { task: 'Check opus 5.5', cwd: tmpDir },
      );
      assert.equal(
        inv.args[inv.args.indexOf('--model') + 1],
        'claude-opus-5-5[context=1m,effort=high,fast=false]',
      );
    } finally {
      if (prevDataDir === undefined) {
        delete process.env.AGENT_BOTS_DATA_DIR;
      } else {
        process.env.AGENT_BOTS_DATA_DIR = prevDataDir;
      }
    }
  });

  it('completes JSON-RPC handshake in fetchCursorAcpModels and cleans up on timeout', async () => {
    const fakeAcpOk = path.join(tmpDir, 'fake-acp-ok.mjs');
    await writeFile(
      fakeAcpOk,
      [
        `#!${process.execPath}`,
        "import readline from 'node:readline';",
        'const rl = readline.createInterface({ input: process.stdin });',
        "rl.on('line', (line) => {",
        '  const req = JSON.parse(line);',
        '  if (req.id === 1) {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } }) + "\\n");',
        '  } else if (req.id === 2 && req.method === "authenticate" && req.params?.methodId === "cursor_login") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 2, result: { ok: true } }) + "\\n");',
        '  } else if (req.id === 3 && req.method === "cursor/list_available_models") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 3, result: { models: [{ value: "grok-4.7", configOptions: [{ id: "context", currentValue: "256k", options: [{ value: "256k" }, { value: "500k" }] }, { id: "reasoning_effort", options: [{ value: "high" }] }] }] } }) + "\\n");',
        '  }',
        '});',
      ].join('\n'),
    );
    await chmod(fakeAcpOk, 0o755);

    const entries = await fetchCursorAcpModels(fakeAcpOk, 5_000);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].id, 'grok-4.7');
    assert.deepEqual(entries[0].contextWindows.map((c) => c.value), ['256k', '500k']);
    assert.equal(entries[0].cursorParamMeta.effortParamId, 'reasoning_effort');

    const fakeAcpTimeout = path.join(tmpDir, 'fake-acp-timeout.mjs');
    await writeFile(
      fakeAcpTimeout,
      `#!${process.execPath}\nsetInterval(() => {}, 10000);\n`,
    );
    await chmod(fakeAcpTimeout, 0o755);

    const timedOutEntries = await fetchCursorAcpModels(fakeAcpTimeout, 100);
    assert.deepEqual(timedOutEntries, []);
  });

  it('handles API-key checkHealth, cursor:agent --approve-mcps, top-level error, and nested tool_call.*.result.error', async () => {
    const prevPath = process.env.PATH;
    const prevCursorKey = process.env.CURSOR_API_KEY;
    try {
      const stub = path.join(tmpDir, 'cursor-agent');
      await writeFile(
        stub,
        `#!${process.execPath}
if (process.argv[2] === '--version') { console.log('cursor-agent 1.1.0'); process.exit(0); }
console.log('Not logged in'); process.exit(1);
`,
        'utf8',
      );
      await chmod(stub, 0o755);
      process.env.PATH = `${tmpDir}:${prevPath ?? ''}`;
      process.env.CURSOR_API_KEY = 'cursor-env-key';

      const health = await cursorAdapter.checkHealth();
      assert.equal(health.installed, true);
      assert.equal(health.authenticated, true);
      assert.match(health.authDetail, /CURSOR_API_KEY/);
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevCursorKey === undefined) delete process.env.CURSOR_API_KEY;
      else process.env.CURSOR_API_KEY = prevCursorKey;
    }

    const agentBridgeInv = cursorAdapter.buildInvocation(makeBot('agent'), {
      task: 'Run peer',
      cwd: tmpDir,
      mcpBridge: {
        serverName: 'zerogrok',
        url: 'http://127.0.0.1:9999/mcp',
        tokenEnvVar: 'ZEROGROK_BRIDGE_TOKEN',
        token: 'tok',
        allowedToolNames: ['submit_handoff'],
        timeoutSec: 300,
      },
    });
    try {
      assert.ok(agentBridgeInv.args.includes('--approve-mcps'));
      assert.ok(agentBridgeInv.args.includes('--plugin-dir'));
    } finally {
      await agentBridgeInv.cleanup?.();
    }

    const topErrExec = await cursorAdapter.execute(
      makeBot('full'),
      { task: 'Fail on top error', cwd: tmpDir },
      async () => ({
        exitCode: 0,
        stdout: `${JSON.stringify({ type: 'error', message: 'Cursor upstream failure' })}\n`,
        stderr: '',
        timedOut: false,
      }),
    );
    assert.equal(topErrExec.status, 'failed');
    assert.match(topErrExec.output, /Cursor upstream failure/);

    const nestedToolErr = await cursorAdapter.execute(
      makeBot('plan'),
      { task: 'Check nested error', cwd: tmpDir },
      async () => ({
        exitCode: 1,
        stdout: `${JSON.stringify({
          type: 'tool_call',
          subtype: 'completed',
          call_id: 'c1',
          tool_call: { shellToolCall: { result: { error: 'Permission denied in sandbox' } } },
        })}\n`,
        stderr: '',
        timedOut: false,
      }),
    );
    assert.equal(nestedToolErr.status, 'denied');
    assert.match(nestedToolErr.output, /Permission denied in sandbox/);
  });
});
