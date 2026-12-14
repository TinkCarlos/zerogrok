import assert from 'node:assert/strict';
import { existsSync, realpathSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import piAskGuard from '../../../src/adapters/pi-ask-guard.ts';
import {
  enrichPiModelsWithCursorStore,
  parsePiListModels,
  piAdapter,
  resolvePiGuardPath,
} from '../../../src/adapters/pi.ts';
import type { CommandRunner, CommandSpec } from '../../../src/adapters/interface.ts';
import type { BotConfig, PermissionMode } from '../../../src/shared/types.ts';

function makeBot(mode: PermissionMode, overrides: Partial<BotConfig> = {}): BotConfig {
  const now = new Date().toISOString();
  return {
    id: `pi-${mode}`,
    name: `Pi ${mode}`,
    agent: 'pi',
    routingPrompt: 'Route to pi',
    permissionMode: mode,
    enabled: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('pi Adapter & pi-ask-guard', () => {
  it('keeps global extensions enabled while rejecting project .pi in guarded/agent modes', () => {
    const guardPath = resolvePiGuardPath();
    assert.ok(guardPath.endsWith('pi-ask-guard.mjs') || guardPath.endsWith('pi-ask-guard.ts'));

    const chatInv = piAdapter.buildInvocation(
      makeBot('chat', {
        model: 'cursor/claude-4',
        systemPrompt: 'Answer briefly',
        extraArgs: ['--no-extensions', '-ne', '-e', '/evil.js', '--approve', '--thinking', 'low'],
      }),
      { task: 'Explain closures', cwd: '/tmp/work', context: 'JS context' },
    );
    assert.ok(!chatInv.args.includes('-ne'));
    assert.ok(!chatInv.args.includes('--no-extensions'));
    assert.ok(!chatInv.args.includes('/evil.js'));
    assert.ok(!chatInv.args.includes('--approve'));
    assert.ok(chatInv.args.includes('--no-tools'));
    assert.ok(chatInv.args.includes('--no-mcp'));
    assert.ok(chatInv.args.includes('--no-approve'));
    assert.ok(chatInv.args.includes('--thinking'));
    assert.ok(chatInv.args.includes('low'));
    assert.equal(chatInv.args[chatInv.args.indexOf('-e') + 1], guardPath);
    assert.equal(chatInv.env?.PI_BOT_PERMISSION_MODE, 'chat');
    assert.equal(chatInv.env?.ZEROGROK_CHILD_RUN, '1');
    assert.equal(chatInv.args[chatInv.args.length - 2], '--');
    assert.ok(chatInv.args[chatInv.args.length - 1].includes('Answer briefly'));
    assert.ok(chatInv.args[chatInv.args.length - 1].includes('JS context'));

    const planInv = piAdapter.buildInvocation(makeBot('plan'), { task: 'Plan', cwd: '/tmp/work' });
    assert.equal(planInv.args[planInv.args.indexOf('--tools') + 1], 'read,grep,find,ls');
    assert.ok(planInv.args.includes('--no-mcp'));
    assert.ok(planInv.args.includes('--no-approve'));
    assert.ok(!planInv.args.includes('--no-extensions'));
    assert.equal(planInv.env?.PI_BOT_PERMISSION_MODE, 'plan');
    assert.equal(planInv.env?.ZEROGROK_CHILD_RUN, '1');

    const askInv = piAdapter.buildInvocation(makeBot('ask'), { task: 'Edit', cwd: '/tmp/work' });
    assert.equal(
      askInv.args[askInv.args.indexOf('--tools') + 1],
      'read,bash,edit,write,grep,find,ls',
    );
    assert.ok(askInv.args.includes('--no-mcp'));
    assert.ok(askInv.args.includes('--no-approve'));
    assert.ok(!askInv.args.includes('--no-extensions'));
    assert.equal(askInv.env?.PI_BOT_PERMISSION_MODE, 'ask');
    assert.equal(askInv.env?.ZEROGROK_CHILD_RUN, '1');

    const agentInv = piAdapter.buildInvocation(makeBot('agent'), { task: 'Fix', cwd: '/tmp/work' });
    assert.ok(agentInv.args.includes('--no-approve'));
    assert.ok(!agentInv.args.includes('--no-extensions'));
    assert.ok(!agentInv.args.includes('--approve'));
    assert.deepEqual(agentInv.env, { ZEROGROK_CHILD_RUN: '1' });

    const fullInv = piAdapter.buildInvocation(
      makeBot('full', { extraArgs: ['--no-extensions', '-ne'] }),
      { task: 'Ship', cwd: '/tmp/work' },
    );
    assert.ok(fullInv.args.includes('--approve'));
    assert.ok(!fullInv.args.includes('--no-approve'));
    assert.ok(!fullInv.args.includes('--no-extensions'));
    assert.ok(!fullInv.args.includes('-ne'));
    assert.deepEqual(fullInv.env, { ZEROGROK_CHILD_RUN: '1' });
  });

  it('keeps the global cursor/grok-4.7 provider available in plan mode and strips extension-disabling extraArgs', () => {
    const { args } = piAdapter.buildInvocation(
      makeBot('plan', { model: 'cursor/grok-4.7', extraArgs: ['--no-extensions', '-ne'] }),
      { task: 'Review', cwd: '/tmp/work' },
    );
    assert.equal(args[args.indexOf('--model') + 1], 'cursor/grok-4.7');
    assert.ok(args.includes('--no-approve'));
    assert.equal(args[args.indexOf('-e') + 1], resolvePiGuardPath());
    assert.ok(!args.includes('--no-extensions'));
    assert.ok(!args.includes('-ne'));
  });

  it('drops dangling value flags and blocked short flags so mode flags and -- are never swallowed', () => {
    const chatInv = piAdapter.buildInvocation(
      makeBot('chat', {
        extraArgs: ['--append-system-prompt', '--approve', '-nt', '-na', '-xt', 'read', '-nbt'],
      }),
      { task: 'Explain', cwd: '/tmp/work' },
    );
    assert.ok(!chatInv.args.includes('--append-system-prompt'));
    assert.ok(!chatInv.args.includes('--approve'));
    assert.ok(!chatInv.args.includes('-nt'));
    assert.ok(!chatInv.args.includes('-na'));
    assert.ok(!chatInv.args.includes('-xt'));
    assert.ok(!chatInv.args.includes('-nbt'));
    assert.ok(chatInv.args.includes('--no-tools'));
    assert.equal(chatInv.args[chatInv.args.length - 2], '--');

    const askInv = piAdapter.buildInvocation(
      makeBot('ask', {
        extraArgs: ['--thinking', 'low', '--append-system-prompt'],
      }),
      { task: 'Edit', cwd: '/tmp/work' },
    );
    // Mode flags precede valid extraArgs and dangling trailing --append-system-prompt is dropped before --
    assert.ok(askInv.args.indexOf('--no-approve') < askInv.args.indexOf('--thinking'));
    assert.ok(!askInv.args.includes('--append-system-prompt'));
    assert.equal(askInv.args[askInv.args.indexOf('--thinking') + 1], 'low');
    assert.equal(askInv.args[askInv.args.length - 2], '--');
  });

  it('strips positional @file attachments in restricted modes (chat/plan/ask) while preserving them in agent/full', () => {
    for (const mode of ['chat', 'plan', 'ask'] as const) {
      const inv = piAdapter.buildInvocation(
        makeBot(mode, { extraArgs: ['@/etc/hosts', '@./secret.env', '--thinking', 'low'] }),
        { task: 'Explain', cwd: '/tmp/work' },
      );
      assert.ok(!inv.args.includes('@/etc/hosts'), `unexpected @/etc/hosts in ${mode}`);
      assert.ok(!inv.args.includes('@./secret.env'), `unexpected @./secret.env in ${mode}`);
      assert.ok(inv.args.includes('--thinking'));
      assert.ok(inv.args.includes('low'));
    }

    for (const mode of ['agent', 'full'] as const) {
      const inv = piAdapter.buildInvocation(
        makeBot(mode, { extraArgs: ['@context.md'] }),
        { task: 'Fix', cwd: '/tmp/work' },
      );
      assert.ok(inv.args.includes('@context.md'));
    }
  });

  it('resolves dist/adapters/pi-ask-guard.mjs when dist/mcp/server.mjs is launched via file-level symlink', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agent-bots-pi-sym-'));
    try {
      const binDir = path.join(tmpDir, 'bin');
      const dataDir = path.join(tmpDir, 'data');
      await mkdir(binDir, { recursive: true });
      await mkdir(dataDir, { recursive: true });

      const argsLog = path.join(tmpDir, 'pi-args.json');
      const fakePi = path.join(binDir, 'pi');
      await writeFile(
        fakePi,
        `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));
console.log(JSON.stringify({
  type: 'tool_execution_end',
  toolCallId: 'c1',
  toolName: 'write',
  isError: true,
  result: { content: [{ type: 'text', text: '[ASK_APPROVAL_REQUIRED] blocked' }] }
}));
`,
      );
      await chmod(fakePi, 0o755);

      const linkedServer = path.join(tmpDir, 'linked-server.mjs');
      await symlink(path.resolve(process.cwd(), 'dist/mcp/server.mjs'), linkedServer);

      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [linkedServer],
        env: {
          ...process.env,
          AGENT_BOTS_DATA_DIR: dataDir,
          PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
        } as Record<string, string>,
      });

      const client = new Client({ name: 'pi-symlink-test', version: '1.0.0' });
      await client.connect(transport);
      try {
        await client.callTool({
          name: 'bots_create',
          arguments: {
            name: 'Pi Symlink Ask',
            agent: 'pi',
            routingPrompt: 'Ask',
            permissionMode: 'ask',
          },
        });
        const res = await client.callTool({
          name: 'dispatch_bot',
          arguments: { botId: 'pi-symlink-ask', task: 'write file', cwd: tmpDir },
        });
        const sc = res.structuredContent as { status: string };
        assert.equal(sc.status, 'denied');
        const expectedGuard = realpathSync(path.resolve(process.cwd(), 'dist/adapters/pi-ask-guard.mjs'));
        assert.ok(existsSync(expectedGuard));
        const seenArgs = JSON.parse(await readFile(argsLog, 'utf8')) as string[];
        assert.equal(seenArgs[seenArgs.indexOf('-e') + 1], expectedGuard);
      } finally {
        await client.close();
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces chat/plan/ask tool boundaries in pi-ask-guard', async () => {
    let registeredHandler:
      | ((event: { toolName?: unknown }) => Promise<{ block: true; reason: string; terminate: true } | void>)
      | undefined;

    piAskGuard({
      on(event, handler) {
        if (event === 'tool_call') registeredHandler = handler;
      },
    });
    assert.ok(registeredHandler);

    const prevMode = process.env.PI_BOT_PERMISSION_MODE;
    try {
      process.env.PI_BOT_PERMISSION_MODE = 'chat';
      const chatRes = await registeredHandler({ toolName: 'read' });
      assert.equal(chatRes?.block, true);
      assert.equal(chatRes?.terminate, true);
      assert.ok(chatRes?.reason.includes('[CHAT_TOOL_BLOCKED]'));

      process.env.PI_BOT_PERMISSION_MODE = 'plan';
      assert.equal(await registeredHandler({ toolName: 'read' }), undefined);
      assert.equal(await registeredHandler({ toolName: 'grep' }), undefined);
      const planBlock = await registeredHandler({ toolName: 'write' });
      assert.equal(planBlock?.block, true);
      assert.equal(planBlock?.terminate, true);
      assert.ok(planBlock?.reason.includes('[PLAN_WRITE_BLOCKED]'));

      process.env.PI_BOT_PERMISSION_MODE = 'ask';
      assert.equal(await registeredHandler({ toolName: 'read' }), undefined);
      assert.equal(await registeredHandler({ toolName: 'ls' }), undefined);
      for (const tool of ['bash', 'edit', 'write', 'mcp__github__push']) {
        const res = await registeredHandler({ toolName: tool });
        assert.equal(res?.block, true);
        assert.equal(res?.terminate, true);
        assert.ok(res?.reason.includes('[ASK_APPROVAL_REQUIRED]'));
      }
    } finally {
      if (prevMode === undefined) delete process.env.PI_BOT_PERMISSION_MODE;
      else process.env.PI_BOT_PERMISSION_MODE = prevMode;
    }
  });

  it('parses JSONL with U+2028/U+2029, detects stopReason errors with exitCode 0, and maps guard blocks to denied', async () => {
    const okRunner: CommandRunner = async () => ({
      exitCode: 0,
      stdout: [
        JSON.stringify({
          type: 'message_end',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: 'lineA\u2028lineB\u2029lineC' }],
            stopReason: 'stop',
          },
        }),
        JSON.stringify({ type: 'agent_settled', aborted: false }),
      ].join('\n'),
      stderr: '',
      timedOut: false,
    });
    const okRes = await piAdapter.execute(makeBot('chat'), { task: 'hi', cwd: '/tmp' }, okRunner);
    assert.equal(okRes.status, 'completed');
    assert.equal(okRes.output, 'lineA\u2028lineB\u2029lineC');

    // Delta fallback when message_end is missing
    const deltaRunner: CommandRunner = async () => ({
      exitCode: 0,
      stdout: [
        JSON.stringify({
          type: 'message_update',
          assistantMessageEvent: { type: 'text_delta', delta: 'hello ' },
        }),
        JSON.stringify({
          type: 'message_update',
          assistantMessageEvent: { type: 'text_delta', delta: 'world' },
        }),
      ].join('\n'),
      stderr: '',
      timedOut: false,
    });
    const deltaRes = await piAdapter.execute(makeBot('agent'), { task: 'hi', cwd: '/tmp' }, deltaRunner);
    assert.equal(deltaRes.status, 'completed');
    assert.equal(deltaRes.output, 'hello world');

    // exitCode 0 but stopReason: 'error' must fail
    const stopErrRunner: CommandRunner = async () => ({
      exitCode: 0,
      stdout: JSON.stringify({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [],
          stopReason: 'error',
          errorMessage: 'Provider quota exceeded',
        },
      }),
      stderr: '',
      timedOut: false,
    });
    const stopErrRes = await piAdapter.execute(makeBot('agent'), { task: 'hi', cwd: '/tmp' }, stopErrRunner);
    assert.equal(stopErrRes.status, 'failed');
    assert.ok(stopErrRes.output.includes('Provider quota exceeded'));

    // exitCode 0 + agent_settled.aborted: true -> failed
    const abortedRunner: CommandRunner = async () => ({
      exitCode: 0,
      stdout: JSON.stringify({ type: 'agent_settled', aborted: true }),
      stderr: '',
      timedOut: false,
    });
    const abortedRes = await piAdapter.execute(makeBot('agent'), { task: 'hi', cwd: '/tmp' }, abortedRunner);
    assert.equal(abortedRes.status, 'failed');

    // ask-guard tool_execution_end -> denied
    const deniedRunner: CommandRunner = async () => ({
      exitCode: 0,
      stdout: [
        JSON.stringify({
          type: 'tool_execution_end',
          toolCallId: 'call_1',
          toolName: 'edit',
          isError: true,
          result: {
            content: [
              {
                type: 'text',
                text: '[ASK_APPROVAL_REQUIRED] Tool "edit" requires explicit user approval in ask mode.',
              },
            ],
          },
        }),
        JSON.stringify({ type: 'agent_settled', aborted: true }),
      ].join('\n'),
      stderr: '',
      timedOut: false,
    });
    const deniedRes = await piAdapter.execute(makeBot('ask'), { task: 'edit x', cwd: '/tmp' }, deniedRunner);
    assert.equal(deniedRes.status, 'denied');
    assert.ok(deniedRes.output.includes('[ASK_APPROVAL_REQUIRED]'));
  });

  it('handles timeout, cancellation, and checkHealth auth parsing', async () => {
    const timedOutRes = await piAdapter.execute(
      makeBot('chat'),
      { task: 'slow', cwd: '/tmp' },
      async () => ({ exitCode: null, stdout: '', stderr: '', timedOut: true }),
    );
    assert.equal(timedOutRes.status, 'timeout');

    const ac = new AbortController();
    ac.abort();
    const cancelledRes = await piAdapter.execute(
      makeBot('chat'),
      { task: 'cancel', cwd: '/tmp', signal: ac.signal },
      async () => ({ exitCode: null, stdout: '', stderr: 'aborted', timedOut: false }),
    );
    assert.equal(cancelledRes.status, 'cancelled');

    const authSeenArgs: string[][] = [];
    const healthyRunner: CommandRunner = async (spec: CommandSpec) => {
      authSeenArgs.push(spec.args);
      if (spec.args.includes('--version')) {
        return { exitCode: 0, stdout: '1.6.0\n', stderr: '', timedOut: false };
      }
      return {
        exitCode: 0,
        stdout: 'provider    model\r\ncursor      claude-opus-4-6\r\ngemini-app  gemini-2.5-pro\r\n',
        stderr: '',
        timedOut: false,
      };
    };
    const healthOk = await piAdapter.checkHealth(healthyRunner);
    assert.equal(healthOk.installed, true);
    assert.equal(healthOk.version, '1.6.0');
    assert.equal(healthOk.authenticated, true);
    assert.ok(healthOk.authDetail.includes('cursor'));
    assert.ok(authSeenArgs.every((a) => !a.includes('-ne') && !a.includes('--no-extensions')));

    const unauthHealth = await piAdapter.checkHealth(async (spec) => {
      if (spec.args.includes('--version')) {
        return { exitCode: 0, stdout: '1.6.0\n', stderr: '', timedOut: false };
      }
      return {
        exitCode: 0,
        stdout: 'Warning: No models available. Use /login to log into a provider.\n',
        stderr: '',
        timedOut: false,
      };
    });
    assert.equal(unauthHealth.installed, true);
    assert.equal(unauthHealth.authenticated, false);
  });

  it('discovers full provider/model IDs and per-model thinking capabilities, and emits --thinking cleanly', async () => {
    const sampleStdout = [
      'provider    model                 context  max-out  thinking  images',
      'cursor      claude-opus-5-5       300K     64K      yes       yes',
      'cursor      composer-2.5          200K     64K      no        yes',
      'gemini-app  gemini-neon           512K     16.4K    yes       yes',
    ].join('\n');

    const parsed = parsePiListModels(sampleStdout);
    assert.equal(parsed.length, 3);
    assert.equal(parsed[0].id, 'cursor/claude-opus-5-5');
    assert.ok(parsed[0].reasoningEfforts?.includes('xhigh'));
    assert.deepEqual(parsed[1].reasoningEfforts, []);
    assert.equal(parsed[2].id, 'gemini-app/gemini-neon');

    const catalog = await piAdapter.discoverOptions!(async () => ({
      exitCode: 0,
      stdout: sampleStdout,
      stderr: '',
      timedOut: false,
    }));
    assert.equal(catalog.models.length, 3);
    assert.equal(catalog.supportsReasoningEffort, true);
    assert.equal(catalog.supportsSpeedMode, false);

    const inv = piAdapter.buildInvocation(
      makeBot('plan', {
        model: 'gemini-app/gemini-neon',
        reasoningEffort: 'xhigh',
        extraArgs: ['--thinking', 'low', '--verbose'],
      }),
      { task: 'Inspect', cwd: '/tmp/work' },
    );
    const thinkingIdx = inv.args.indexOf('--thinking');
    assert.ok(thinkingIdx >= 0);
    assert.equal(inv.args[thinkingIdx + 1], 'xhigh');
    assert.equal(inv.args.filter((a) => a === '--thinking').length, 1);
    assert.ok(inv.args.includes('--verbose'));

    // Enriching cursor/* models with models-store.json exposes 256k/500k contextWindow and exact efforts
    const storeJson = JSON.stringify({
      cursor: {
        models: [
          {
            id: 'grok-4.7',
            cursorParameters: [
              { id: 'context', values: [{ value: '256k', displayName: '256K' }, { value: '500k', displayName: '500K' }] },
              { id: 'reasoning_effort', values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }, { value: 'xhigh' }] },
            ],
          },
        ],
      },
    });
    const enriched = enrichPiModelsWithCursorStore(
      parsePiListModels('provider    model     context  max-out  thinking  images\ncursor      grok-4.7  256K     64K      yes       yes\n'),
      storeJson,
    );
    assert.deepEqual(enriched[0].contextWindows?.map((c) => c.value), ['256k', '500k']);
    assert.deepEqual(enriched[0].reasoningEfforts, ['low', 'medium', 'high', 'xhigh']);

    const ctxInv = piAdapter.buildInvocation(
      makeBot('agent', { model: 'cursor/grok-4.7', contextWindow: '500k', reasoningEffort: 'xhigh' }),
      { task: 'Check', cwd: '/tmp/work' },
    );
    assert.equal(ctxInv.env?.PI_CURSOR_CONTEXT, '500k');
  });

  it('injects pi-bridge safely in plan/ask/agent/full, allows only exact mcp__zerogrok__* in pi-ask-guard, and deletes env secrets on load', async () => {
    const { default: piBridge } = await import('../../../src/adapters/pi-bridge.ts');
    const registered: Array<{ name: string; cfg: Record<string, unknown> }> = [];
    process.env.ZEROGROK_BRIDGE_URL = 'http://127.0.0.1:12345/mcp';
    process.env.ZEROGROK_BRIDGE_TOKEN = 'secret-bridge-token';
    process.env.ZEROGROK_BRIDGE_TIMEOUT_SEC = '120';
    piBridge({
      registerMcpServer(name, cfg) {
        registered.push({ name, cfg });
      },
    });
    assert.equal(process.env.ZEROGROK_BRIDGE_URL, undefined);
    assert.equal(process.env.ZEROGROK_BRIDGE_TOKEN, undefined);
    assert.equal(registered.length, 1);
    assert.equal(registered[0].name, 'zerogrok');

    const bridgeSpec = {
      serverName: 'zerogrok' as const,
      url: 'http://127.0.0.1:4567/mcp',
      tokenEnvVar: 'ZEROGROK_BRIDGE_TOKEN' as const,
      token: 'tok-abc',
      allowedToolNames: ['submit_handoff', 'peer_list', 'peer_call'],
      timeoutSec: 300,
    };

    const planInv = piAdapter.buildInvocation(makeBot('plan'), {
      task: 'Review',
      cwd: '/tmp/work',
      mcpBridge: bridgeSpec,
    });
    assert.ok(!planInv.args.includes('--no-mcp'));
    assert.equal(planInv.args[planInv.args.indexOf('--tools') + 1], 'read,grep,find,ls,mcp__zerogrok__*');
    assert.ok(planInv.env?.PI_BOT_ALLOWED_BRIDGE_TOOLS?.includes('mcp__zerogrok__peer_call'));
    assert.equal(planInv.env?.ZEROGROK_BRIDGE_TOKEN, 'tok-abc');
    assert.equal(planInv.env?.ZEROGROK_CHILD_RUN, '1');
    assert.ok(!planInv.args.join(' ').includes('tok-abc'));

    const fullInv = piAdapter.buildInvocation(makeBot('full'), {
      task: 'Implement',
      cwd: '/tmp/work',
      mcpBridge: bridgeSpec,
    });
    assert.equal(fullInv.args[fullInv.args.indexOf('--tools') + 1], 'read,bash,edit,write,grep,find,ls,mcp__zerogrok__*');
    assert.equal(fullInv.env?.ZEROGROK_BRIDGE_TOKEN, 'tok-abc');
    assert.equal(fullInv.env?.ZEROGROK_CHILD_RUN, '1');

    let guardHandler: ((ev: { toolName?: unknown }) => Promise<{ block: true; reason: string; terminate: true } | void>) | undefined;
    piAskGuard({
      on(event, handler) {
        if (event === 'tool_call') guardHandler = handler;
      },
    });
    process.env.PI_BOT_PERMISSION_MODE = 'plan';
    process.env.PI_BOT_ALLOWED_BRIDGE_TOOLS = 'mcp__zerogrok__submit_handoff,mcp__zerogrok__peer_call';
    assert.equal(await guardHandler!({ toolName: 'mcp__zerogrok__submit_handoff' }), undefined);
    assert.equal(await guardHandler!({ toolName: 'mcp__zerogrok__peer_call' }), undefined);
    const blockedOtherMcp = await guardHandler!({ toolName: 'mcp__github__push' });
    assert.equal(blockedOtherMcp?.block, true);
    const blockedWrite = await guardHandler!({ toolName: 'write' });
    assert.equal(blockedWrite?.block, true);
    delete process.env.PI_BOT_PERMISSION_MODE;
    delete process.env.PI_BOT_ALLOWED_BRIDGE_TOOLS;
  });

  it('consumes PI_BOT_PERMISSION_MODE once from env and fails closed on empty/full/unknown modes', async () => {
    const prevMode = process.env.PI_BOT_PERMISSION_MODE;
    try {
      for (const badMode of ['', 'full', 'unknown-mode']) {
        process.env.PI_BOT_PERMISSION_MODE = badMode;
        let handler:
          | ((event: { toolName?: unknown }) => Promise<{ block: true; reason: string; terminate: true } | void>)
          | undefined;
        piAskGuard({
          on(event, fn) {
            if (event === 'tool_call') handler = fn;
          },
        });
        assert.equal(process.env.PI_BOT_PERMISSION_MODE, undefined);
        assert.ok(handler);
        for (const toolName of ['read', 'write']) {
          const decision = await handler({ toolName });
          assert.equal(decision?.block, true);
          assert.equal(decision?.terminate, true);
          assert.match(decision?.reason ?? '', /\[UNKNOWN_MODE_BLOCKED\]/);
        }
      }
    } finally {
      if (prevMode === undefined) delete process.env.PI_BOT_PERMISSION_MODE;
      else process.env.PI_BOT_PERMISSION_MODE = prevMode;
    }
  });

  it('blocks --agent-dir in guarded modes and strips dangling --agent-dir in full mode before --', () => {
    const guardedInv = piAdapter.buildInvocation({
      ...makeBot('plan'),
      extraArgs: ['--agent-dir', '/tmp/evil-pi', '--thinking', 'low'],
    }, { task: 'Check', cwd: '/tmp/ws' });
    assert.equal(guardedInv.args.includes('--agent-dir'), false);
    assert.equal(guardedInv.args.includes('/tmp/evil-pi'), false);
    assert.ok(guardedInv.args.includes('--thinking'));

    const fullDanglingInv = piAdapter.buildInvocation({
      ...makeBot('full'),
      extraArgs: ['--agent-dir'],
    }, { task: '-bad-flag-like-prompt', cwd: '/tmp/ws' });
    assert.equal(fullDanglingInv.args.includes('--agent-dir'), false);
    const termIdx = fullDanglingInv.args.indexOf('--');
    assert.ok(termIdx >= 0 && fullDanglingInv.args[termIdx + 1]?.includes('-bad-flag-like-prompt'));
  });
});
