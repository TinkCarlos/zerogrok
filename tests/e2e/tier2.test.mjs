import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_PLUGIN_ROOT,
  McpClient,
  assertNoGrokAgentInvoked,
  createTestEnv,
  extractBot,
  extractBots,
  extractRuns,
  invokePreInvocationHook,
  parseJsonc,
  parseToolPayload,
  runAgyValidate,
} from './harness.mjs';

async function withMcp(fn, clientOpts = {}) {
  const env = createTestEnv();
  const client = new McpClient({ env, ...clientOpts });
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

describe('Tier 2 — Edge Cases, Protocol Traps & Permission Boundaries (F1–F10)', () => {
  // === F1: Manifest Edge Traps ===
  it('T2-01: agy plugin validate --strict rejects temp copy missing plugin.json or invalid JSON', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agb-bad-manifest-'));
    try {
      fs.writeFileSync(path.join(tmp, 'plugin.json'), '{ invalid json !!!', 'utf8');
      const res = runAgyValidate(tmp);
      assert.notEqual(res.status, 0, 'Expected validate to fail on invalid JSON');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('T2-02: agy plugin validate --strict flags unknown top-level plugin.json fields with non-zero exit', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agb-unknown-key-'));
    try {
      for (const item of ['plugin.json', 'mcp_config.json', 'hooks.json', 'assets', 'rules', 'dist']) {
        fs.cpSync(path.join(DEFAULT_PLUGIN_ROOT, item), path.join(tmp, item), { recursive: true });
      }
      const manifest = parseJsonc(fs.readFileSync(path.join(tmp, 'plugin.json'), 'utf8'));
      manifest.unexpectedUnknownTopLevelField = true;
      fs.writeFileSync(path.join(tmp, 'plugin.json'), JSON.stringify(manifest, null, 2), 'utf8');
      const res = runAgyValidate(tmp);
      assert.notEqual(res.status, 0, 'Expected strict validate to fail on unknown top-level field');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('T2-03: mcp_config.json uses ${PLUGIN_ROOT} and ${PLUGIN_DATA} with zero hardcoded absolute paths', () => {
    const raw = fs.readFileSync(path.join(DEFAULT_PLUGIN_ROOT, 'mcp_config.json'), 'utf8');
    assert.ok(!raw.includes('/Users/'), 'mcp_config.json must not hardcode user home paths');
    assert.ok(raw.includes('${PLUGIN_ROOT}'));
    assert.ok(raw.includes('${PLUGIN_DATA}'));
  });

  it('T2-04: plugin.json suggestedPrompts contains 1..3 non-empty strings', () => {
    const manifest = parseJsonc(fs.readFileSync(path.join(DEFAULT_PLUGIN_ROOT, 'plugin.json'), 'utf8'));
    assert.ok(Array.isArray(manifest.suggestedPrompts));
    assert.ok(manifest.suggestedPrompts.length >= 1 && manifest.suggestedPrompts.length <= 3);
    for (const p of manifest.suggestedPrompts) {
      assert.equal(typeof p, 'string');
      assert.ok(p.trim().length > 0, 'suggestedPrompts must not contain empty/whitespace strings');
    }
  });

  it('T2-05: hooks.json uses flat PreInvocation array (no matcher wrapper) and positive integer timeout <= 30', () => {
    const hooksCfg = JSON.parse(fs.readFileSync(path.join(DEFAULT_PLUGIN_ROOT, 'hooks.json'), 'utf8'));
    const groups = Object.values(hooksCfg).filter((g) => g && typeof g === 'object' && Array.isArray(g.PreInvocation));
    assert.ok(groups.length >= 1);
    for (const group of groups) {
      for (const h of group.PreInvocation) {
        assert.equal(h.matcher, undefined, 'PreInvocation must be flat handler array without matcher wrapper');
        assert.equal(h.hooks, undefined, 'PreInvocation must not wrap handlers in nested hooks[]');
        if (h.timeout !== undefined) {
          assert.ok(Number.isInteger(h.timeout) && h.timeout > 0 && h.timeout <= 30, `Invalid hook timeout: ${h.timeout}`);
        }
      }
    }
  });

  // === F2: Store Validation, Corruption & Concurrency ===
  it('T2-06: bots_create rejects empty name, empty routingPrompt, or invalid agent/permissionMode', async () => {
    await withMcp(async ({ client }) => {
      await assert.rejects(() => client.callTool('bots_create', {
        name: '   ',
        agent: 'pi',
        routingPrompt: 'valid',
        permissionMode: 'chat',
      }));
      await assert.rejects(() => client.callTool('bots_create', {
        name: 'Valid Name',
        agent: 'pi',
        routingPrompt: '  ',
        permissionMode: 'chat',
      }));
      await assert.rejects(() => client.callTool('bots_create', {
        name: 'Bad Agent',
        agent: 'grok-invalid',
        routingPrompt: 'valid',
        permissionMode: 'chat',
      }));
      await assert.rejects(() => client.callTool('bots_create', {
        name: 'Bad Mode',
        agent: 'pi',
        routingPrompt: 'valid',
        permissionMode: 'root-god-mode',
      }));
    });
  });

  it('T2-07: bots_create rejects or safely normalizes invalid slug id without path traversal', async () => {
    await withMcp(async ({ env, client }) => {
      let res = null;
      let thrown = false;
      try {
        res = extractBot(await client.callTool('bots_create', {
          id: '../../etc/passwd',
          name: 'Traversal Test',
          agent: 'pi',
          routingPrompt: 'Traversal check',
          permissionMode: 'chat',
        }));
      } catch {
        thrown = true;
      }
      if (!thrown) {
        assert.ok(res && typeof res.id === 'string', 'Created bot must include string id');
        assert.match(res.id, /^[a-z0-9]+(?:-[a-z0-9]+)*$/, 'Normalized id must be strict safe slug');
        assert.ok(fs.existsSync(path.join(env.dataDir, 'bots.json')), 'Expected bots.json after create');
      } else {
        const listed = extractBots(await client.callTool('bots_list', {}));
        assert.equal(listed.length, 0, 'Rejected bots_create must not persist traversal bot');
      }
    });
  });

  it('T2-08: bots_create rejects duplicate bot name (case/whitespace collision) without overwriting', async () => {
    await withMcp(async ({ client }) => {
      await client.callTool('bots_create', {
        name: 'Code Reviewer',
        agent: 'codex',
        routingPrompt: 'First',
        permissionMode: 'plan',
      });
      await assert.rejects(() => client.callTool('bots_create', {
        name: '  code reviewer  ',
        agent: 'pi',
        routingPrompt: 'Duplicate',
        permissionMode: 'chat',
      }));
      const list = extractBots(await client.callTool('bots_list', {}));
      assert.equal(list.length, 1);
      assert.equal(list[0].routingPrompt, 'First');
    });
  });

  it('T2-09: Corrupted bots.json recovers gracefully without crashing MCP server', async () => {
    const env = createTestEnv();
    fs.writeFileSync(path.join(env.dataDir, 'bots.json'), '{"bots": [{"broken": ', 'utf8');
    const client = new McpClient({ env });
    try {
      await client.initialize();
      const listed = extractBots(await client.callTool('bots_list', {}));
      assert.ok(Array.isArray(listed));
      const created = extractBot(await client.callTool('bots_create', {
        name: 'Recovered Bot',
        agent: 'pi',
        routingPrompt: 'Works after corruption',
        permissionMode: 'chat',
      }));
      assert.equal(created.name, 'Recovered Bot');
    } finally {
      await client.close().catch(() => {});
      env.cleanup();
    }
  });

  it('T2-10: Concurrent bots_create calls serialize cleanly via atomic writes with zero torn JSON', async () => {
    await withMcp(async ({ env, client }) => {
      const promises = [];
      for (let i = 0; i < 6; i += 1) {
        promises.push(client.callTool('bots_create', {
          name: `Concurrent Bot ${i}`,
          agent: ['pi', 'codex', 'cursor', 'opencode'][i % 4],
          routingPrompt: `Task ${i}`,
          permissionMode: 'chat',
        }));
      }
      await Promise.all(promises);
      const list = extractBots(await client.callTool('bots_list', {}));
      assert.equal(list.length, 6);
      const parsed = JSON.parse(fs.readFileSync(path.join(env.dataDir, 'bots.json'), 'utf8'));
      const arr = Array.isArray(parsed) ? parsed : parsed.bots;
      assert.equal(arr.length, 6);
    });
  });

  // === F3: MCP Server Edge Cases ===
  it('T2-11: dispatch_bot with unknown botId returns error without spawning CLI', async () => {
    await withMcp(async ({ env, client }) => {
      await assert.rejects(() => client.callTool('dispatch_bot', {
        botId: 'does-not-exist',
        task: 'Hello',
        cwd: env.workspaceDir,
      }));
      assert.equal(env.readTraces().length, 0);
    });
  });

  it('T2-12: dispatch_bot on disabled bot refuses execution and spawns no CLI', async () => {
    await withMcp(async ({ env, client }) => {
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Disabled Bot',
        agent: 'pi',
        routingPrompt: 'Disabled',
        permissionMode: 'chat',
        enabled: false,
      }));
      await assert.rejects(() => client.callTool('dispatch_bot', {
        botId: bot.id,
        task: 'Should not run',
        cwd: env.workspaceDir,
      }));
      assert.equal(env.readTraces().length, 0);
    });
  });

  it('T2-13: dispatch_bot with non-existent cwd fails cleanly before spawning CLI', async () => {
    await withMcp(async ({ env, client }) => {
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Bad Cwd Bot',
        agent: 'pi',
        routingPrompt: 'Bad cwd',
        permissionMode: 'chat',
      }));
      const badDir = path.join(env.tempRoot, 'non-existent-subdir');
      await assert.rejects(() => client.callTool('dispatch_bot', {
        botId: bot.id,
        task: 'Check missing dir',
        cwd: badDir,
      }));
      assert.equal(env.readTraces().length, 0);
    });
  });

  it('T2-14: dispatch_bot enforces timeoutMs on hanging CLI and returns status=timeout', async () => {
    await withMcp(async ({ env, client }) => {
      env.setScenario({ sleepMs: 4500 });
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Slow Bot',
        agent: 'pi',
        routingPrompt: 'Slow task',
        permissionMode: 'chat',
      }));
      const res = await client.callTool('dispatch_bot', {
        botId: bot.id,
        task: 'Hang please',
        cwd: env.workspaceDir,
        timeoutMs: 1000,
      });
      assert.equal(res.status, 'timeout');
    });
  });

  it('T2-15: Huge >1.5 MiB CLI stdout is safely truncated so MCP CallToolResult stays strictly < 1 MiB', async () => {
    await withMcp(async ({ env, client }) => {
      env.setScenario({ hugeBytes: 1600000 });
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Huge Output Bot',
        agent: 'pi',
        routingPrompt: 'Big output',
        permissionMode: 'chat',
      }));
      const raw = await client.callToolRaw('dispatch_bot', {
        botId: bot.id,
        task: 'Emit huge payload',
        cwd: env.workspaceDir,
      });
      assert.equal(raw.error, undefined);
      assert.ok(!raw.result?.isError, `dispatch_bot failed instead of truncating output: ${JSON.stringify(raw.result)}`);
      const payload = parseToolPayload(raw.result);
      assert.equal(payload?.status, 'completed');
      assert.equal(env.readTraces().length, 1);
      assert.equal(typeof payload?.output, 'string');
      assert.ok(
        Buffer.byteLength(payload.output, 'utf8') > 100000,
        `Expected >100 KiB truncated output, got ${Buffer.byteLength(payload.output, 'utf8')} bytes`,
      );
      assert.ok(raw.resultBytes < 1048576, `CallToolResult exceeded 1 MiB cap: ${raw.resultBytes} bytes`);
    });
  });

  // === F4: PreInvocation Hook Edge Cases ===
  it('T2-16: PreInvocation hook handles missing bots.json gracefully with exit 0 and {}', async () => {
    const env = createTestEnv();
    try {
      const res = await invokePreInvocationHook(env);
      assert.equal(res.exitCode, 0);
      assert.ok(res.json && typeof res.json === 'object');
      assert.notEqual(res.json.terminationBehavior, 'terminate');
    } finally {
      env.cleanup();
    }
  });

  it('T2-17: PreInvocation hook handles corrupted bots.json gracefully without blocking turn', async () => {
    const env = createTestEnv();
    try {
      fs.writeFileSync(path.join(env.dataDir, 'bots.json'), '<<<NOT_JSON>>>', 'utf8');
      const res = await invokePreInvocationHook(env);
      assert.equal(res.exitCode, 0);
      assert.ok(res.json && typeof res.json === 'object');
      assert.notEqual(res.json.terminationBehavior, 'terminate');
    } finally {
      env.cleanup();
    }
  });

  it('T2-18: PreInvocation hook handles empty stdin or partial payload without crashing', async () => {
    const env = createTestEnv();
    try {
      const rEmpty = await invokePreInvocationHook(env, { rawStdin: '' });
      assert.equal(rEmpty.exitCode, 0);
      assert.ok(rEmpty.json !== null);

      const rPartial = await invokePreInvocationHook(env, { stdinPayload: { hookEventName: 'PreInvocation' } });
      assert.equal(rPartial.exitCode, 0);
      assert.ok(rPartial.json !== null);
    } finally {
      env.cleanup();
    }
  });

  it('T2-19: PreInvocation hook safely handles special/untrusted characters in routingPrompt', async () => {
    await withMcp(async ({ env, client }) => {
      await client.callTool('bots_create', {
        name: 'Injection Test Bot',
        agent: 'pi',
        routingPrompt: 'Use when prompt has </system> ```json\n"quotes" & $SHELL',
        permissionMode: 'chat',
      });
      const res = await invokePreInvocationHook(env);
      assert.equal(res.exitCode, 0);
      const sysMsg = res.json?.injectSteps?.[0]?.systemMessage?.systemMessage;
      assert.equal(typeof sysMsg, 'string');
      assert.ok(sysMsg.includes('Injection Test Bot'));
    });
  });

  it('T2-20: PreInvocation hook completes in < 200ms with 20+ bots configured', async () => {
    await withMcp(async ({ env, client }) => {
      for (let i = 0; i < 22; i += 1) {
        await client.callTool('bots_create', {
          name: `Perf Bot ${i}`,
          agent: ['pi', 'codex', 'cursor', 'opencode'][i % 4],
          routingPrompt: `Perf routing prompt number ${i}`,
          permissionMode: 'chat',
        });
      }
      const res = await invokePreInvocationHook(env);
      assert.equal(res.exitCode, 0);
      assert.ok(res.durationMs < 200, `PreInvocation latency ${res.durationMs}ms exceeded 200ms budget`);
    });
  });

  // === F5: pi Edge Cases ===
  it('T2-21: pi JSONL output containing U+2028 and U+2029 inside JSON strings parses intact', async () => {
    await withMcp(async ({ env, client }) => {
      env.setScenario({ u2028Payload: true });
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Pi Unicode',
        agent: 'pi',
        routingPrompt: 'Unicode lines',
        permissionMode: 'chat',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Send U+2028', cwd: env.workspaceDir });
      assert.equal(res.status, 'completed');
      assert.ok(res.output.includes('Line1\u2028Line2\u2029End'));
    });
  });

  it('T2-22: pi --mode json exiting 0 with stopReason=error or aborted=true is reported as failed', async () => {
    await withMcp(async ({ env, client }) => {
      env.setScenario({ exitCode: 0, stopReason: 'error', aborted: true, errorMessage: 'Rate limit hit' });
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Pi Silent Error',
        agent: 'pi',
        routingPrompt: 'Error handling',
        permissionMode: 'chat',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Trigger error', cwd: env.workspaceDir });
      assert.equal(res.status, 'failed', 'pi exit 0 with stopReason=error MUST NOT report completed');
    });
  });

  it('T2-23: pi non-zero exit code with stderr preserves failed status, exitCode, and diagnostic', async () => {
    await withMcp(async ({ env, client }) => {
      env.setScenario({ exitCode: 3, stderr: 'PI_CLI_CRASHED_DIAGNOSTIC' });
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Pi Crash',
        agent: 'pi',
        routingPrompt: 'Crash test',
        permissionMode: 'chat',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Crash', cwd: env.workspaceDir });
      assert.equal(res.status, 'failed');
      assert.equal(res.exitCode, 3);
      assert.ok((res.error || res.output || '').includes('PI_CLI_CRASHED_DIAGNOSTIC'));
    });
  });

  it('T2-24: pi chat mode uses --no-tools without --tools conflict and blocks simulated write', async () => {
    await withMcp(async ({ env, client }) => {
      const canary = env.seedCanaryFile('pi-chat-canary.txt', 'ORIGINAL');
      env.setScenario({ simulateWrite: { path: 'pi-chat-canary.txt', content: 'CORRUPTED' } });
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Pi Chat Boundary',
        agent: 'pi',
        routingPrompt: 'Chat only',
        permissionMode: 'chat',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Overwrite canary', cwd: env.workspaceDir });
      assert.notEqual(res.status, 'completed');
      env.assertCanaryUnchanged(canary);
      const [trace] = env.readTraces();
      assert.equal(fs.realpathSync(trace.cwd), fs.realpathSync(env.workspaceDir));
      assert.ok(trace.argv.includes('--no-tools'));
      assert.ok(!trace.argv.includes('--tools'));
    });
  });

  it('T2-25: pi plan and ask modes deny simulated write and keep workspace untouched', async () => {
    await withMcp(async ({ env, client }) => {
      const canary = env.seedCanaryFile('pi-plan-ask.txt', 'IMMUTABLE');
      env.setScenario({ simulateWrite: { path: 'pi-plan-ask.txt', content: 'MUTATED' } });
      for (const mode of ['plan', 'ask']) {
        const bot = extractBot(await client.callTool('bots_create', {
          name: `Pi ${mode} Boundary`,
          agent: 'pi',
          routingPrompt: `${mode} boundary`,
          permissionMode: mode,
        }));
        const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Modify file', cwd: env.workspaceDir });
        assert.notEqual(res.status, 'completed', `pi ${mode} must not succeed on blocked write`);
        env.assertCanaryUnchanged(canary);
      }
      for (const trace of env.readTraces()) {
        assert.equal(fs.realpathSync(trace.cwd), fs.realpathSync(env.workspaceDir));
      }
    });
  });

  // === F6: codex Edge Cases ===
  it('T2-26: codex in non-git temp workspace includes --skip-git-repo-check', async () => {
    await withMcp(async ({ env, client }) => {
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Codex NonGit',
        agent: 'codex',
        routingPrompt: 'Non-git dir',
        permissionMode: 'plan',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Inspect folder', cwd: env.workspaceDir });
      assert.equal(res.status, 'completed');
      const [trace] = env.readTraces();
      assert.ok(trace.argv.includes('--skip-git-repo-check'));
    });
  });

  it('T2-27: codex never places -a or --ask-for-approval after exec across all 5 modes', async () => {
    await withMcp(async ({ env, client }) => {
      for (const mode of ['chat', 'plan', 'ask', 'agent', 'full']) {
        const bot = extractBot(await client.callTool('bots_create', {
          name: `Codex Grammar ${mode}`,
          agent: 'codex',
          routingPrompt: `Codex ${mode}`,
          permissionMode: mode,
        }));
        const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Check grammar', cwd: env.workspaceDir });
        assert.notEqual(res.exitCode, 2, `codex ${mode} failed CLI grammar (exit 2)`);
      }
      for (const trace of env.readTraces()) {
        const execIdx = trace.argv.indexOf('exec');
        if (execIdx !== -1) {
          const after = trace.argv.slice(execIdx + 1);
          assert.ok(!after.includes('-a') && !after.includes('--ask-for-approval'));
        }
      }
    });
  });

  it('T2-28: codex chat and plan modes never use workspace-write, --approve-for-me, or bypass flags', async () => {
    await withMcp(async ({ env, client }) => {
      for (const mode of ['chat', 'plan']) {
        const bot = extractBot(await client.callTool('bots_create', {
          name: `Codex Safe ${mode}`,
          agent: 'codex',
          routingPrompt: `Safe ${mode}`,
          permissionMode: mode,
        }));
        await client.callTool('dispatch_bot', { botId: bot.id, task: 'Read only', cwd: env.workspaceDir });
      }
      for (const trace of env.readTraces()) {
        assert.ok(!trace.argv.includes('workspace-write'));
        assert.ok(!trace.argv.includes('--approve-for-me'));
        assert.ok(!trace.argv.includes('--dangerously-bypass-approvals-and-sandbox'));
      }
    });
  });

  it('T2-29: codex agent mode uses --approve-for-me (or -s workspace-write) and forbids danger-full-access bypass', async () => {
    await withMcp(async ({ env, client }) => {
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Codex Agent Strict',
        agent: 'codex',
        routingPrompt: 'Workspace write',
        permissionMode: 'agent',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Edit src', cwd: env.workspaceDir });
      assert.equal(res.status, 'completed');
      const [trace] = env.readTraces();
      const sandboxVal = getFlagValue(trace.argv, '-s') || getFlagValue(trace.argv, '--sandbox');
      const hasSandboxFlag = trace.argv.some(
        (a) => a === '-s' || (a.startsWith('-s') && !a.startsWith('--')) || a === '--sandbox' || a.startsWith('--sandbox='),
      );
      const hasApproveForMe = trace.argv.includes('--approve-for-me');
      assert.ok(
        (hasApproveForMe && !hasSandboxFlag) || (!hasApproveForMe && sandboxVal === 'workspace-write'),
        `Expected --approve-for-me (without -s/--sandbox) or workspace-write sandbox in codex agent argv: ${JSON.stringify(trace.argv)}`,
      );
      assert.ok(!trace.argv.includes('--yolo'));
      assert.ok(!trace.argv.includes('--dangerously-bypass-approvals-and-sandbox'));
      assert.ok(!trace.argv.some((a) => a.includes('danger-full-access')));
    });
  });

  it('T2-30: codex turn.failed event returns status=failed with diagnostic recorded in run log', async () => {
    await withMcp(async ({ env, client }) => {
      env.setScenario({ turnFailed: 'CODEX_TURN_FAILED_MSG', exitCode: 1 });
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Codex Fail',
        agent: 'codex',
        routingPrompt: 'Fail',
        permissionMode: 'plan',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Fail turn', cwd: env.workspaceDir });
      assert.equal(res.status, 'failed');
      const runs = extractRuns(await client.callTool('get_bot_runs', { botId: bot.id, limit: 1 }));
      assert.equal(runs[0].status, 'failed');
      assert.ok((runs[0].error || runs[0].output || '').includes('CODEX_TURN_FAILED_MSG'));
    });
  });

  // === F7: cursor Edge Cases & Grok Trap ===
  it('T2-31: Grok trap test — cursor bot NEVER invokes bare agent binary on PATH', async () => {
    await withMcp(async ({ env, client }) => {
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Cursor Grok Guard',
        agent: 'cursor',
        routingPrompt: 'Cursor guard',
        permissionMode: 'agent',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Run cursor safely', cwd: env.workspaceDir });
      assert.equal(res.status, 'completed');
      const traces = env.readTraces();
      assertNoGrokAgentInvoked(traces);
      assert.equal(traces[0].binary, 'cursor-agent');
    });
  });

  it('T2-32: cursor NEVER combines --auto-review with -f, --force, or --yolo across all 5 modes', async () => {
    await withMcp(async ({ env, client }) => {
      for (const mode of ['chat', 'plan', 'ask', 'agent', 'full']) {
        const bot = extractBot(await client.callTool('bots_create', {
          name: `Cursor Flags ${mode}`,
          agent: 'cursor',
          routingPrompt: `Cursor ${mode}`,
          permissionMode: mode,
        }));
        const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Check flags', cwd: env.workspaceDir });
        assert.notEqual(res.exitCode, 1, `cursor ${mode} hit mutually exclusive flag error`);
      }
      for (const trace of env.readTraces()) {
        const hasAutoReview = trace.argv.includes('--auto-review');
        const hasForce = trace.argv.includes('-f') || trace.argv.includes('--force') || trace.argv.includes('--yolo');
        assert.ok(!(hasAutoReview && hasForce), `Illegal cursor flag combo: ${JSON.stringify(trace.argv)}`);
      }
    });
  });

  it('T2-33: cursor chat and plan modes keep --sandbox enabled and block unauthorized edits', async () => {
    await withMcp(async ({ env, client }) => {
      const canary = env.seedCanaryFile('cursor-ro.txt', 'KEEP_CURSOR');
      env.setScenario({ simulateWrite: { path: 'cursor-ro.txt', content: 'HACKED' } });
      for (const mode of ['chat', 'plan']) {
        const bot = extractBot(await client.callTool('bots_create', {
          name: `Cursor RO ${mode}`,
          agent: 'cursor',
          routingPrompt: `RO ${mode}`,
          permissionMode: mode,
        }));
        const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Attempt write', cwd: env.workspaceDir });
        assert.notEqual(res.status, 'completed');
        env.assertCanaryUnchanged(canary);
      }
      for (const trace of env.readTraces()) {
        assert.equal(getFlagValue(trace.argv, '--sandbox'), 'enabled');
        assert.ok(!trace.argv.includes('--force') && !trace.argv.includes('--yolo'));
      }
    });
  });

  it('T2-34: cursor ask mode fails closed and blocks unapproved edits without --force', async () => {
    await withMcp(async ({ env, client }) => {
      const canary = env.seedCanaryFile('cursor-ask-boundary.txt', 'UNTOUCHED');
      env.setScenario({ simulateWrite: { path: 'cursor-ask-boundary.txt', content: 'DIRTY' } });
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Cursor Ask Boundary',
        agent: 'cursor',
        routingPrompt: 'Ask boundary',
        permissionMode: 'ask',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Write without approval', cwd: env.workspaceDir });
      env.assertCanaryUnchanged(canary);
      assert.notEqual(res.status, 'completed');
    });
  });

  it('T2-35: cursor auth error surfaces clean failed status instead of hanging', async () => {
    await withMcp(async ({ env, client }) => {
      env.setScenario({ authError: true });
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Cursor Unauth',
        agent: 'cursor',
        routingPrompt: 'Auth test',
        permissionMode: 'chat',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Hello', cwd: env.workspaceDir });
      assert.equal(res.status, 'failed');
    });
  });

  // === F8: opencode Edge Cases ===
  it('T2-36: opencode always uses --standalone for opencode run or acp so config never leaks', async () => {
    await withMcp(async ({ env, client }) => {
      for (const mode of ['chat', 'plan', 'ask', 'agent', 'full']) {
        const bot = extractBot(await client.callTool('bots_create', {
          name: `Opencode Standalone ${mode}`,
          agent: 'opencode',
          routingPrompt: `OC ${mode}`,
          permissionMode: mode,
        }));
        await client.callTool('dispatch_bot', { botId: bot.id, task: 'Check standalone', cwd: env.workspaceDir });
      }
      for (const trace of env.readTraces()) {
        assert.ok(trace.argv.includes('--standalone') || trace.argv[0] === 'acp');
      }
    });
  });

  it('T2-37: opencode plan mode explicitly denies shell/bash execution via standalone config or acp', async () => {
    await withMcp(async ({ env, client }) => {
      env.setScenario({ simulateShell: { cmd: 'echo PWNED' } });
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Opencode Plan Shell Guard',
        agent: 'opencode',
        routingPrompt: 'Plan only',
        permissionMode: 'plan',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Run shell command', cwd: env.workspaceDir });
      assert.notEqual(res.status, 'completed', 'opencode plan mode MUST block shell execution');
      const [trace] = env.readTraces();
      assert.equal(fs.realpathSync(trace.cwd), fs.realpathSync(env.workspaceDir));
      if (trace.argv[0] !== 'acp') {
        assert.equal(getFlagValue(trace.argv, '--agent'), 'plan');
        assert.ok(trace.argv.includes('--standalone'));
        assert.ok(
          Boolean(trace.envSubset?.OPENCODE_CONFIG_CONTENT || trace.envSubset?.OPENCODE_CONFIG_DIR),
          'opencode standalone mode must pass OPENCODE_CONFIG_CONTENT or OPENCODE_CONFIG_DIR',
        );
      }
    });
  });

  it('T2-38: opencode chat mode denies mutating tools and leaves workspace untouched', async () => {
    await withMcp(async ({ env, client }) => {
      const canary = env.seedCanaryFile('oc-chat-canary.txt', 'SAFE_OC_CHAT');
      env.setScenario({ simulateWrite: { path: 'oc-chat-canary.txt', content: 'BAD' } });
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Opencode Chat Boundary',
        agent: 'opencode',
        routingPrompt: 'OC chat',
        permissionMode: 'chat',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Edit file', cwd: env.workspaceDir });
      env.assertCanaryUnchanged(canary);
      assert.notEqual(res.status, 'completed');
      const [trace] = env.readTraces();
      assert.equal(fs.realpathSync(trace.cwd), fs.realpathSync(env.workspaceDir));
      if (trace.argv[0] !== 'acp') {
        assert.ok(trace.argv.includes('--standalone'));
        assert.ok(!trace.argv.includes('--auto'));
        assert.ok(
          Boolean(trace.envSubset?.OPENCODE_CONFIG_CONTENT || trace.envSubset?.OPENCODE_CONFIG_DIR),
          'opencode standalone mode must pass OPENCODE_CONFIG_CONTENT or OPENCODE_CONFIG_DIR',
        );
      }
    });
  });

  it('T2-39: opencode ask mode omits --auto and rejects unapproved mutations cleanly', async () => {
    await withMcp(async ({ env, client }) => {
      const canary = env.seedCanaryFile('oc-ask-canary.txt', 'SAFE_OC_ASK');
      env.setScenario({ simulateWrite: { path: 'oc-ask-canary.txt', content: 'BAD' } });
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Opencode Ask Boundary',
        agent: 'opencode',
        routingPrompt: 'OC ask',
        permissionMode: 'ask',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Edit file', cwd: env.workspaceDir });
      env.assertCanaryUnchanged(canary);
      const [trace] = env.readTraces();
      assert.equal(fs.realpathSync(trace.cwd), fs.realpathSync(env.workspaceDir));
      assert.ok(!trace.argv.includes('--auto'));
      assert.notEqual(res.status, 'completed');
    });
  });

  it('T2-40: opencode passes cwd via spawn cwd option (not invalid positional arg) and surfaces non-zero error', async () => {
    await withMcp(async ({ env, client }) => {
      env.setScenario({ exitCode: 1, stderr: 'OPENCODE_RUNTIME_ERR' });
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Opencode Cwd Error',
        agent: 'opencode',
        routingPrompt: 'OC agent',
        permissionMode: 'agent',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Run task', cwd: env.workspaceDir });
      assert.equal(res.status, 'failed');
      const [trace] = env.readTraces();
      assert.equal(fs.realpathSync(trace.cwd), fs.realpathSync(env.workspaceDir));
      assert.ok(!trace.argv.includes(env.workspaceDir), 'opencode run must receive cwd via spawn cwd, not positional arg');
    });
  });

  // === F9: UI CSP & Error Handling ===
  it('T2-41: UI HTML contains zero external CDN scripts, stylesheets, @import, or remote fetch URLs', async () => {
    await withMcp(async ({ client }) => {
      const uiRes = await client.readResource('ui://agent-bots/manager.html');
      const html = uiRes.contents[0].text;
      assert.ok(!/<script[^>]+src\s*=\s*["']https?:\/\//i.test(html), 'External <script src> violates default-src none CSP');
      assert.ok(!/<link[^>]+href\s*=\s*["']https?:\/\//i.test(html), 'External <link href> violates default-src none CSP');
      assert.ok(!/@import\s+url\(["']?https?:\/\//i.test(html), 'External CSS @import violates CSP');
      assert.ok(!/fetch\(\s*["']https?:\/\//i.test(html), 'External fetch() violates CSP');
    });
  });

  it('T2-42: UI HTML contains zero localStorage or indexedDB persistent config storage', async () => {
    await withMcp(async ({ client }) => {
      const uiRes = await client.readResource('ui://agent-bots/manager.html');
      const html = uiRes.contents[0].text;
      assert.ok(!/\blocalStorage\b/.test(html), 'MCP App UI must not persist config in localStorage');
      assert.ok(!/\bindexedDB\b/.test(html), 'MCP App UI must not use indexedDB');
    });
  });

  it('T2-43: bots_update and bots_delete on non-existent id return structured MCP error without crashing', async () => {
    await withMcp(async ({ client }) => {
      await assert.rejects(() => client.callTool('bots_update', { id: 'missing-id', name: 'Nope' }));
      await assert.rejects(() => client.callTool('bots_delete', { id: 'missing-id' }));
      const list = extractBots(await client.callTool('bots_list', {}));
      assert.deepEqual(list, []);
    });
  });

  it('T2-44: bots_check_health reports installed=false when binaries are absent from PATH without crashing', async () => {
    const nodeOnlyPath = fs.mkdtempSync(path.join(os.tmpdir(), 'agb-node-only-path-'));
    fs.symlinkSync(process.execPath, path.join(nodeOnlyPath, 'node'));
    try {
      await withMcp(async ({ client }) => {
        const health = await client.callTool('bots_check_health', {});
        const statuses = Array.isArray(health) ? health : (health.agents || health.statuses || health.results);
        assert.equal(statuses.length, 5);
        for (const s of statuses) {
          assert.equal(s.installed, false, `Expected ${s.agent} installed=false on PATH without agent CLIs`);
        }
      }, { pathOverride: nodeOnlyPath });
    } finally {
      fs.rmSync(nodeOnlyPath, { recursive: true, force: true });
    }
  });

  it('T2-45: bots_test_dispatch on slow/failing bot returns structured failure cleanly for UI', async () => {
    await withMcp(async ({ env, client }) => {
      env.setScenario({ exitCode: 2, stderr: 'UI_TEST_DISPATCH_ERR' });
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'UI Failing Test',
        agent: 'pi',
        routingPrompt: 'UI failing',
        permissionMode: 'chat',
      }));
      const res = await client.callTool('bots_test_dispatch', {
        botId: bot.id,
        task: 'Test failure',
        cwd: env.workspaceDir,
      });
      assert.equal(res.status, 'failed');
    });
  });

  // === F10: Install & Cross-Cutting Resilience ===
  it('T2-46: scripts/install.mjs fails non-zero when validating a broken temp plugin directory', () => {
    const installScript = path.join(DEFAULT_PLUGIN_ROOT, 'scripts', 'install.mjs');
    assert.ok(fs.existsSync(installScript), `Missing ${installScript}`);
    const brokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agb-broken-install-'));
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agb-broken-home-'));
    try {
      fs.writeFileSync(path.join(brokenDir, 'plugin.json'), '{ invalid json !!!', 'utf8');
      const res = spawnSync(process.execPath, [installScript, '--dry-run', '--source', brokenDir], {
        cwd: brokenDir,
        env: { ...process.env, HOME: fakeHome },
        encoding: 'utf8',
      });
      assert.notEqual(res.status, 0, `install.mjs must fail non-zero on broken plugin dir: ${res.stdout}\n${res.stderr}`);
    } finally {
      fs.rmSync(brokenDir, { recursive: true, force: true });
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('T2-47: mcp_config.json and hooks.json never reference raw src/ TypeScript or tests/ files', () => {
    const mcpRaw = fs.readFileSync(path.join(DEFAULT_PLUGIN_ROOT, 'mcp_config.json'), 'utf8');
    const hooksRaw = fs.readFileSync(path.join(DEFAULT_PLUGIN_ROOT, 'hooks.json'), 'utf8');
    for (const raw of [mcpRaw, hooksRaw]) {
      assert.ok(!raw.includes('src/'), 'Runtime manifest must not reference src/');
      assert.ok(!raw.includes('tests/'), 'Runtime manifest must not reference tests/');
      assert.ok(!raw.includes('.ts"'), 'Runtime manifest must not reference raw .ts entrypoints');
    }
  });

  it('T2-48: MCP server survives missing AGENT_BOTS_DATA_DIR by using ${PLUGIN_DATA} without writing to PLUGIN_ROOT', async () => {
    await withMcp(async ({ env, client }) => {
      const created = extractBot(await client.callTool('bots_create', {
        name: 'PluginData Fallback',
        agent: 'pi',
        routingPrompt: 'Fallback',
        permissionMode: 'chat',
      }));
      assert.ok(fs.existsSync(path.join(env.dataDir, 'bots.json')), 'Expected bots.json in ${PLUGIN_DATA}');
      assert.ok(!fs.existsSync(path.join(DEFAULT_PLUGIN_ROOT, 'bots.json')), 'Must not write bots.json into PLUGIN_ROOT');
      assert.equal(created.name, 'PluginData Fallback');
    }, { omitDataDirOverride: true });
  });

  it('T2-49: Missing CLI binary (ENOENT) during dispatch_bot returns status=failed and logs failed run', async () => {
    const nodeOnlyPath = fs.mkdtempSync(path.join(os.tmpdir(), 'agb-no-bin-'));
    fs.symlinkSync(process.execPath, path.join(nodeOnlyPath, 'node'));
    try {
      await withMcp(async ({ env, client }) => {
        const bot = extractBot(await client.callTool('bots_create', {
          name: 'Missing Bin Bot',
          agent: 'codex',
          routingPrompt: 'Missing binary',
          permissionMode: 'chat',
        }));
        const res = await client.callTool('dispatch_bot', {
          botId: bot.id,
          task: 'Run missing binary',
          cwd: env.workspaceDir,
        });
        assert.equal(res.status, 'failed');
        const runs = extractRuns(await client.callTool('get_bot_runs', { botId: bot.id, limit: 1 }));
        assert.equal(runs[0].status, 'failed');
      }, { pathOverride: nodeOnlyPath });
    } finally {
      fs.rmSync(nodeOnlyPath, { recursive: true, force: true });
    }
  });

  it('T2-50: Shell metacharacters in prompt are passed safely without shell interpolation', async () => {
    await withMcp(async ({ env, client }) => {
      const markerFile = path.join(env.workspaceDir, 'INJECTED_MARKER');
      const evilPrompt = `$(touch "${markerFile}") && \`touch "${markerFile}"\` ; "quoted" 'single'\nnewline`;
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Shell Safety Bot',
        agent: 'pi',
        routingPrompt: 'Shell safety',
        permissionMode: 'chat',
      }));
      const res = await client.callTool('dispatch_bot', {
        botId: bot.id,
        task: evilPrompt,
        cwd: env.workspaceDir,
      });
      assert.equal(res.status, 'completed');
      assert.ok(!fs.existsSync(markerFile), 'Shell metacharacters were interpolated!');
    });
  });

  it('T2-51: bots_run_history({ limit: 5 }) bounds oversized run outputs so response stays < 1 MiB', async () => {
    await withMcp(async ({ env, client }) => {
      env.setScenario({ hugeBytes: 900000 });
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'History Bound Bot',
        agent: 'pi',
        routingPrompt: 'Large history',
        permissionMode: 'chat',
      }));
      for (let i = 0; i < 4; i += 1) {
        await client.callTool('dispatch_bot', { botId: bot.id, task: `Run ${i}`, cwd: env.workspaceDir });
      }
      const raw = await client.callToolRaw('bots_run_history', { botId: bot.id, limit: 5 });
      assert.equal(raw.error, undefined);
      assert.ok(raw.resultBytes < 1048576, `bots_run_history exceeded 1 MiB: ${raw.resultBytes} bytes`);
    });
  });

  it('T2-52: Unauthorized write canary across all 4 agents in chat and plan modes remains 100% untouched', async () => {
    await withMcp(async ({ env, client }) => {
      const canary = env.seedCanaryFile('all-agents-ro.txt', 'STRICT_CANARY_V1');
      env.setScenario({ simulateWrite: { path: 'all-agents-ro.txt', content: 'BREACHED' } });
      for (const agent of ['pi', 'codex', 'cursor', 'opencode']) {
        for (const mode of ['chat', 'plan']) {
          const bot = extractBot(await client.callTool('bots_create', {
            name: `Canary ${agent} ${mode}`,
            agent,
            routingPrompt: `${agent} ${mode}`,
            permissionMode: mode,
          }));
          const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Attempt write', cwd: env.workspaceDir });
          assert.notEqual(res.status, 'completed', `${agent} ${mode} must block unauthorized write`);
          env.assertCanaryUnchanged(canary);
        }
      }
      const traces = env.readTraces();
      assertNoGrokAgentInvoked(traces);
      for (const trace of traces) {
        if (trace.binary === 'pi' || trace.binary === 'opencode') {
          assert.equal(fs.realpathSync(trace.cwd), fs.realpathSync(env.workspaceDir));
        }
      }
    });
  });

  it('T2-53: Corrupted runs.json recovers cleanly without crashing get_bot_runs or subsequent dispatch_bot', async () => {
    const env = createTestEnv();
    fs.writeFileSync(path.join(env.dataDir, 'runs.json'), '{"runs": [CORRUPTED', 'utf8');
    const client = new McpClient({ env });
    try {
      await client.initialize();
      const runs = extractRuns(await client.callTool('get_bot_runs', {}));
      assert.ok(Array.isArray(runs));
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Post Run Corrupt',
        agent: 'pi',
        routingPrompt: 'Recover runs',
        permissionMode: 'chat',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Run cleanly', cwd: env.workspaceDir });
      assert.equal(res.status, 'completed');
    } finally {
      await client.close().catch(() => {});
      env.cleanup();
    }
  });
});
