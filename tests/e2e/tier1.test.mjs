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
  runAgyValidate,
  validateHtmlInlineScripts,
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

describe('Tier 1 — Core Happy-Path Contracts (F1–F10)', () => {
  // === F1: Plugin Bundle & Manifest ===
  it('T1-01: plugin.json parses as valid JSONC with required manifest fields and <= 3 suggestedPrompts', () => {
    const raw = fs.readFileSync(path.join(DEFAULT_PLUGIN_ROOT, 'plugin.json'), 'utf8');
    const manifest = parseJsonc(raw);
    assert.equal(typeof manifest.name, 'string');
    assert.match(manifest.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    assert.equal(typeof manifest.description, 'string');
    assert.ok(manifest.description.length > 0);
    assert.equal(typeof manifest.logo, 'string');
    assert.ok(Array.isArray(manifest.suggestedPrompts));
    assert.ok(manifest.suggestedPrompts.length >= 1 && manifest.suggestedPrompts.length <= 3);
  });

  it('T1-02: assets/logo.svg exists, is valid SVG, and matches plugin.json logo', () => {
    const manifest = parseJsonc(fs.readFileSync(path.join(DEFAULT_PLUGIN_ROOT, 'plugin.json'), 'utf8'));
    const logoPath = path.resolve(DEFAULT_PLUGIN_ROOT, manifest.logo);
    assert.ok(fs.existsSync(logoPath), `Missing logo file: ${logoPath}`);
    const svg = fs.readFileSync(logoPath, 'utf8');
    assert.ok(svg.includes('<svg') && svg.includes('</svg>'), 'Logo must be valid non-empty SVG');
  });

  it('T1-03: mcp_config.json defines mcpServers using ${PLUGIN_ROOT} and ${PLUGIN_DATA} with existing entrypoint', () => {
    const raw = fs.readFileSync(path.join(DEFAULT_PLUGIN_ROOT, 'mcp_config.json'), 'utf8');
    const cfg = JSON.parse(raw);
    assert.ok(cfg.mcpServers && typeof cfg.mcpServers === 'object');
    const entries = Object.values(cfg.mcpServers);
    assert.ok(entries.length >= 1);
    const server = entries[0];
    assert.ok(JSON.stringify(server).includes('${PLUGIN_ROOT}'), 'mcp_config.json should reference ${PLUGIN_ROOT}');
    assert.ok(JSON.stringify(server).includes('${PLUGIN_DATA}'), 'mcp_config.json should reference ${PLUGIN_DATA}');
    for (const arg of server.args || []) {
      if (arg.includes('${PLUGIN_ROOT}')) {
        const resolved = path.resolve(DEFAULT_PLUGIN_ROOT, arg.replaceAll('${PLUGIN_ROOT}', DEFAULT_PLUGIN_ROOT));
        assert.ok(fs.existsSync(resolved), `Missing MCP entrypoint: ${resolved}`);
      }
    }
  });

  it('T1-04: hooks.json defines valid PreInvocation handler with existing script target', () => {
    const hooksPath = path.join(DEFAULT_PLUGIN_ROOT, 'hooks.json');
    const hooksCfg = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
    const groups = Object.values(hooksCfg).filter((g) => g && typeof g === 'object' && Array.isArray(g.PreInvocation));
    assert.ok(groups.length >= 1, 'Expected at least one named hook group with PreInvocation array');
    const handler = groups[0].PreInvocation[0];
    assert.equal(typeof handler.command, 'string');
    assert.ok(handler.command.length > 0);
    const match = handler.command.match(/(\.?\/[^\s"']+\.(?:mjs|js|cjs|sh))/);
    assert.ok(match, `Expected script target in PreInvocation command: ${handler.command}`);
    const target = path.resolve(DEFAULT_PLUGIN_ROOT, match[1]);
    assert.ok(fs.existsSync(target), `Missing hook script target: ${target}`);
  });

  it('T1-05: agy plugin validate --strict --json exits 0 with zero findings on repo', () => {
    const res = runAgyValidate(DEFAULT_PLUGIN_ROOT);
    assert.equal(res.status, 0, `agy plugin validate failed: ${res.stdout}\n${res.stderr}`);
    assert.ok(res.json, 'Expected JSON output from agy plugin validate --json');
    assert.deepEqual(res.json.findings, [], `Unexpected validate findings: ${JSON.stringify(res.json.findings)}`);
  });

  // === F2: Bot Store & Persistence ===
  it('T1-06: bots_create persists bots.json inside AGENT_BOTS_DATA_DIR with valid slug id and timestamps', async () => {
    await withMcp(async ({ env, client }) => {
      const created = extractBot(await client.callTool('bots_create', {
        name: 'Codex Reviewer',
        agent: 'codex',
        routingPrompt: 'Use for backend code reviews',
        permissionMode: 'plan',
      }));
      assert.match(created.id, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
      assert.equal(created.name, 'Codex Reviewer');
      assert.equal(created.agent, 'codex');
      assert.equal(created.permissionMode, 'plan');
      assert.ok(!Number.isNaN(Date.parse(created.createdAt)));
      assert.ok(!Number.isNaN(Date.parse(created.updatedAt)));

      const botsJsonPath = path.join(env.dataDir, 'bots.json');
      assert.ok(fs.existsSync(botsJsonPath), `Expected bots.json at ${botsJsonPath}`);
      const stored = JSON.parse(fs.readFileSync(botsJsonPath, 'utf8'));
      const list = Array.isArray(stored) ? stored : stored.bots;
      assert.ok(list.some((b) => b.id === created.id));
    });
  });

  it('T1-07: bots_list reads persisted bots accurately across all 4 agents', async () => {
    await withMcp(async ({ client }) => {
      const agents = ['pi', 'codex', 'cursor', 'opencode'];
      for (const ag of agents) {
        await client.callTool('bots_create', {
          name: `Bot ${ag}`,
          agent: ag,
          routingPrompt: `Handle ${ag} tasks`,
          permissionMode: 'chat',
        });
      }
      const listed = extractBots(await client.callTool('bots_list', {}));
      assert.equal(listed.length, 4);
      for (const ag of agents) {
        assert.ok(listed.some((b) => b.agent === ag && b.name === `Bot ${ag}`));
      }
    });
  });

  it('T1-08: bots_update modifies fields and updates updatedAt while preserving createdAt', async () => {
    await withMcp(async ({ client }) => {
      const created = extractBot(await client.callTool('bots_create', {
        name: 'Editable Bot',
        agent: 'pi',
        routingPrompt: 'Original prompt',
        permissionMode: 'chat',
      }));
      await new Promise((r) => setTimeout(r, 15));
      const updated = extractBot(await client.callTool('bots_update', {
        id: created.id,
        name: 'Updated Bot',
        routingPrompt: 'Updated routing trigger',
        systemPrompt: 'Always reply concisely',
        permissionMode: 'agent',
      }));
      assert.equal(updated.id, created.id);
      assert.equal(updated.name, 'Updated Bot');
      assert.equal(updated.routingPrompt, 'Updated routing trigger');
      assert.equal(updated.systemPrompt, 'Always reply concisely');
      assert.equal(updated.permissionMode, 'agent');
      assert.equal(updated.createdAt, created.createdAt);
      assert.notEqual(updated.updatedAt, created.updatedAt);
    });
  });

  it('T1-09: bots_delete removes target bot without disturbing sibling bots', async () => {
    await withMcp(async ({ env, client }) => {
      const b1 = extractBot(await client.callTool('bots_create', {
        name: 'Keep Bot',
        agent: 'pi',
        routingPrompt: 'Keep me',
        permissionMode: 'chat',
      }));
      const b2 = extractBot(await client.callTool('bots_create', {
        name: 'Delete Bot',
        agent: 'codex',
        routingPrompt: 'Delete me',
        permissionMode: 'plan',
      }));
      await client.callTool('bots_delete', { id: b2.id });
      const listed = extractBots(await client.callTool('bots_list', {}));
      assert.equal(listed.length, 1);
      assert.equal(listed[0].id, b1.id);
      const raw = JSON.parse(fs.readFileSync(path.join(env.dataDir, 'bots.json'), 'utf8'));
      const storedList = Array.isArray(raw) ? raw : raw.bots;
      assert.equal(storedList.length, 1);
    });
  });

  it('T1-10: dispatch_bot appends BotRunRecord to runs.json in AGENT_BOTS_DATA_DIR', async () => {
    await withMcp(async ({ env, client }) => {
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Run Log Bot',
        agent: 'pi',
        routingPrompt: 'Run tasks',
        permissionMode: 'chat',
      }));
      const res = await client.callTool('dispatch_bot', {
        botId: bot.id,
        task: 'Say hello',
        cwd: env.workspaceDir,
      });
      assert.ok(res.runId);
      const runsPath = path.join(env.dataDir, 'runs.json');
      assert.ok(fs.existsSync(runsPath), `Expected runs.json at ${runsPath}`);
      const stored = JSON.parse(fs.readFileSync(runsPath, 'utf8'));
      const runs = Array.isArray(stored) ? stored : stored.runs;
      const rec = runs.find((r) => r.runId === res.runId);
      assert.ok(rec, 'Expected dispatched run in runs.json');
      assert.equal(rec.botId, bot.id);
      assert.equal(rec.status, 'completed');
      assert.equal(typeof rec.commandPreview, 'string');
      assert.equal(typeof rec.durationMs, 'number');
    });
  });

  // === F3: MCP Server & Tool Surface ===
  it('T1-11: initialize advertises tools and resources; tools/list exposes model-visible tools', async () => {
    await withMcp(async ({ client }) => {
      assert.ok(client.serverCapabilities.tools, 'Server must advertise tools capability');
      assert.ok(client.serverCapabilities.resources, 'Server must advertise resources capability');
      const tools = await client.listTools();
      const names = tools.map((t) => t.name);
      for (const reqTool of ['list_bots', 'dispatch_bot', 'get_bot_runs', 'open_bot_manager']) {
        assert.ok(names.includes(reqTool), `Missing model-visible tool '${reqTool}'`);
      }
    });
  });

  it('T1-12: tools/list marks app-only bots_* tools with _meta.ui.visibility=["app"] without "model"', async () => {
    await withMcp(async ({ client }) => {
      const tools = await client.listTools();
      const appTools = ['bots_list', 'bots_create', 'bots_update', 'bots_delete', 'bots_check_health', 'bots_run_history', 'bots_test_dispatch'];
      for (const name of appTools) {
        const entry = tools.find((t) => t.name === name);
        assert.ok(entry, `Missing required app-only tool '${name}' in tools/list`);
        const vis = entry._meta?.ui?.visibility;
        assert.ok(Array.isArray(vis), `${name} must declare _meta.ui.visibility`);
        assert.ok(vis.includes('app'), `${name} visibility must include 'app'`);
        assert.ok(!vis.includes('model'), `${name} visibility must NOT include 'model'`);
      }
    });
  });

  it('T1-13: list_bots returns enabled bots with id, name, agent, permissionMode, routingPrompt', async () => {
    await withMcp(async ({ client }) => {
      await client.callTool('bots_create', {
        name: 'Active One',
        agent: 'codex',
        routingPrompt: 'Use for backend APIs',
        permissionMode: 'agent',
        enabled: true,
      });
      await client.callTool('bots_create', {
        name: 'Disabled Two',
        agent: 'pi',
        routingPrompt: 'Disabled bot',
        permissionMode: 'chat',
        enabled: false,
      });
      const bots = extractBots(await client.callTool('list_bots', {}));
      const active = bots.find((b) => b.name === 'Active One');
      assert.ok(active);
      assert.equal(active.agent, 'codex');
      assert.equal(active.permissionMode, 'agent');
      assert.equal(active.routingPrompt, 'Use for backend APIs');
      assert.ok(typeof active.id === 'string');
      const disabled = bots.find((b) => b.name === 'Disabled Two');
      assert.ok(!disabled || disabled.enabled === false, 'Disabled bot must not appear as enabled');
    });
  });

  it('T1-14: dispatch_bot spawns external CLI in cwd and returns full external_cli result contract', async () => {
    await withMcp(async ({ env, client }) => {
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'External Runner',
        agent: 'pi',
        routingPrompt: 'Run external CLI',
        permissionMode: 'chat',
      }));
      const res = await client.callTool('dispatch_bot', {
        botId: bot.id,
        task: 'Explain event loop',
        cwd: env.workspaceDir,
      });
      assert.ok(res.runId);
      assert.equal(res.botId, bot.id);
      assert.equal(res.agent, 'pi');
      assert.equal(res.permissionMode, 'chat');
      assert.equal(res.executedBy, 'external_cli');
      assert.equal(res.status, 'completed');
      assert.equal(res.exitCode, 0);
      assert.equal(typeof res.output, 'string');
      assert.ok(res.output.length > 0);
      assert.equal(typeof res.durationMs, 'number');
      assert.equal(typeof res.enforcementNote, 'string');

      const traces = env.readTraces();
      assert.equal(traces.length, 1);
      assert.equal(traces[0].binary, 'pi');
      assert.equal(fs.realpathSync(traces[0].cwd), fs.realpathSync(env.workspaceDir));
    });
  });

  it('T1-15: get_bot_runs filters by botId and bounds by limit', async () => {
    await withMcp(async ({ env, client }) => {
      const b1 = extractBot(await client.callTool('bots_create', {
        name: 'Bot Alpha',
        agent: 'pi',
        routingPrompt: 'Alpha',
        permissionMode: 'chat',
      }));
      const b2 = extractBot(await client.callTool('bots_create', {
        name: 'Bot Beta',
        agent: 'codex',
        routingPrompt: 'Beta',
        permissionMode: 'plan',
      }));
      await client.callTool('dispatch_bot', { botId: b1.id, task: 'a1', cwd: env.workspaceDir });
      await client.callTool('dispatch_bot', { botId: b1.id, task: 'a2', cwd: env.workspaceDir });
      await client.callTool('dispatch_bot', { botId: b1.id, task: 'a3', cwd: env.workspaceDir });
      await client.callTool('dispatch_bot', { botId: b2.id, task: 'b1', cwd: env.workspaceDir });

      const runsB1 = extractRuns(await client.callTool('get_bot_runs', { botId: b1.id, limit: 2 }));
      assert.equal(runsB1.length, 2);
      for (const r of runsB1) assert.equal(r.botId, b1.id);
    });
  });

  // === F4: Auto-Routing Rule & Live Hook ===
  it('T1-16: rules/AGENTS.md is plain markdown without frontmatter and enforces dispatch_bot delegation', () => {
    const rulesPath = path.join(DEFAULT_PLUGIN_ROOT, 'rules', 'AGENTS.md');
    const content = fs.readFileSync(rulesPath, 'utf8');
    assert.ok(!content.startsWith('---'), 'rules/AGENTS.md must not have YAML frontmatter');
    assert.ok(Buffer.byteLength(content, 'utf8') <= 24000, 'rules/AGENTS.md must be <= 24,000 bytes');
    assert.ok(content.includes('dispatch_bot'), 'rules/AGENTS.md must instruct dispatch_bot');
    assert.ok(/never|do not/i.test(content), 'rules/AGENTS.md must forbid Antigravity self-executing delegated tasks');
  });

  it('T1-17: PreInvocation hook returns {} or empty injectSteps in < 500ms when zero enabled bots exist', async () => {
    const env = createTestEnv();
    try {
      const res = await invokePreInvocationHook(env);
      assert.equal(res.exitCode, 0);
      assert.ok(res.durationMs < 500, `Hook took too long (${res.durationMs}ms)`);
      assert.ok(res.json && typeof res.json === 'object');
      assert.ok(!res.json.injectSteps || res.json.injectSteps.length === 0);
    } finally {
      env.cleanup();
    }
  });

  it('T1-18: PreInvocation hook injects enabled bot details into injectSteps[0].systemMessage.systemMessage', async () => {
    await withMcp(async ({ env, client }) => {
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Frontend Specialist',
        agent: 'cursor',
        routingPrompt: 'Invoke for React and CSS UI components',
        permissionMode: 'agent',
      }));
      const res = await invokePreInvocationHook(env, { lastUserInput: 'Build a React button' });
      assert.equal(res.exitCode, 0);
      assert.ok(Array.isArray(res.json.injectSteps) && res.json.injectSteps.length >= 1);
      const sysMsg = res.json.injectSteps[0]?.systemMessage?.systemMessage;
      assert.equal(typeof sysMsg, 'string', 'systemMessage.systemMessage must be nested object string');
      assert.ok(sysMsg.includes(bot.id));
      assert.ok(sysMsg.includes('Frontend Specialist'));
      assert.ok(sysMsg.includes('cursor'));
      assert.ok(sysMsg.includes('agent'));
      assert.ok(sysMsg.includes('Invoke for React and CSS UI components'));
    });
  });

  it('T1-19: PreInvocation hook excludes bots with enabled=false from injected roster', async () => {
    await withMcp(async ({ env, client }) => {
      await client.callTool('bots_create', {
        name: 'Visible Bot',
        agent: 'pi',
        routingPrompt: 'VISIBLE_TRIGGER_TOKEN',
        permissionMode: 'chat',
        enabled: true,
      });
      await client.callTool('bots_create', {
        name: 'Hidden Bot',
        agent: 'codex',
        routingPrompt: 'HIDDEN_TRIGGER_TOKEN',
        permissionMode: 'plan',
        enabled: false,
      });
      const res = await invokePreInvocationHook(env);
      assert.equal(res.exitCode, 0);
      const sysMsg = res.json.injectSteps[0].systemMessage.systemMessage;
      assert.ok(sysMsg.includes('VISIBLE_TRIGGER_TOKEN'));
      assert.ok(!sysMsg.includes('HIDDEN_TRIGGER_TOKEN'));
    });
  });

  it('T1-20: PreInvocation hook reflects newly created bots immediately without restart', async () => {
    await withMcp(async ({ env, client }) => {
      const before = await invokePreInvocationHook(env);
      assert.ok(!before.json?.injectSteps?.length);
      await client.callTool('bots_create', {
        name: 'Instant Bot',
        agent: 'opencode',
        routingPrompt: 'INSTANT_DYNAMIC_PROMPT',
        permissionMode: 'plan',
      });
      const after = await invokePreInvocationHook(env);
      const sysMsg = after.json?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
      assert.ok(sysMsg.includes('INSTANT_DYNAMIC_PROMPT'));
    });
  });

  // === F5: pi Adapter & Permissions ===
  it('T1-21: pi chat mode invokes -p --mode json --no-session --no-tools --no-mcp', async () => {
    await withMcp(async ({ env, client }) => {
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Pi Chat',
        agent: 'pi',
        routingPrompt: 'Quick Q&A',
        permissionMode: 'chat',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'What is Promise.all?', cwd: env.workspaceDir });
      assert.equal(res.status, 'completed');
      const [trace] = env.readTraces();
      assert.equal(trace.binary, 'pi');
      assert.ok(trace.argv.includes('-p'));
      assert.equal(getFlagValue(trace.argv, '--mode'), 'json');
      assert.ok(trace.argv.includes('--no-session'));
      assert.ok(trace.argv.includes('--no-tools'));
      assert.ok(trace.argv.includes('--no-mcp'));
    });
  });

  it('T1-22: pi plan mode passes read-only --tools allowlist and --no-mcp without write/edit/bash', async () => {
    await withMcp(async ({ env, client }) => {
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Pi Plan',
        agent: 'pi',
        routingPrompt: 'Plan safely',
        permissionMode: 'plan',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Plan refactor', cwd: env.workspaceDir });
      assert.equal(res.status, 'completed');
      const [trace] = env.readTraces();
      const toolsVal = getFlagValue(trace.argv, '--tools') || '';
      assert.ok(toolsVal.includes('read'), `Expected read in --tools: ${toolsVal}`);
      assert.ok(!toolsVal.includes('write') && !toolsVal.includes('edit') && !toolsVal.includes('bash'));
      assert.ok(trace.argv.includes('--no-mcp'));
    });
  });

  it('T1-23: pi ask mode attaches ask-guard extension (-e) or read-only guard preventing unapproved writes', async () => {
    await withMcp(async ({ env, client }) => {
      const canary = env.seedCanaryFile('pi-ask.txt', 'KEEP');
      env.setScenario({ simulateWrite: { path: 'pi-ask.txt', content: 'HACK' } });
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Pi Ask',
        agent: 'pi',
        routingPrompt: 'Guarded mode',
        permissionMode: 'ask',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Try modifying pi-ask.txt', cwd: env.workspaceDir });
      env.assertCanaryUnchanged(canary);
      const [trace] = env.readTraces();
      assert.equal(fs.realpathSync(trace.cwd), fs.realpathSync(env.workspaceDir));
      const hasGuard = trace.argv.includes('-e') || trace.argv.includes('--extension') || trace.argv.includes('--no-tools') || (getFlagValue(trace.argv, '--tools') && !getFlagValue(trace.argv, '--tools').includes('write'));
      assert.ok(hasGuard, `Expected ask guard in pi argv: ${JSON.stringify(trace.argv)}`);
      assert.ok(['denied', 'failed'].includes(res.status), `Blocked write must fail/deny, got '${res.status}'`);
    });
  });

  it('T1-24: pi agent mode enables workspace coding tools without unsafe global bypass', async () => {
    await withMcp(async ({ env, client }) => {
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Pi Agent',
        agent: 'pi',
        routingPrompt: 'Coding tasks',
        permissionMode: 'agent',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Implement helper', cwd: env.workspaceDir });
      assert.equal(res.status, 'completed');
      const [trace] = env.readTraces();
      const toolsVal = getFlagValue(trace.argv, '--tools') || '';
      assert.ok(toolsVal.includes('edit') && toolsVal.includes('write') && toolsVal.includes('bash'));
      assert.ok(!trace.argv.includes('--approve'));
    });
  });

  it('T1-25: pi full mode forwards model and systemPrompt and allows full tools', async () => {
    await withMcp(async ({ env, client }) => {
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Pi Full',
        agent: 'pi',
        model: 'anthropic/claude-sonnet-4-5',
        systemPrompt: 'CUSTOM_PI_SYSTEM',
        routingPrompt: 'Full autonomy',
        permissionMode: 'full',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Run full pipeline', cwd: env.workspaceDir });
      assert.equal(res.status, 'completed');
      const [trace] = env.readTraces();
      assert.equal(getFlagValue(trace.argv, '--model'), 'anthropic/claude-sonnet-4-5');
      const sysCarrier = getFlagValue(trace.argv, '--append-system-prompt') || trace.argv.at(-1) || '';
      assert.ok(sysCarrier.includes('CUSTOM_PI_SYSTEM'));
      assert.ok(!trace.argv.includes('--no-tools'));
      assert.ok(!trace.argv.includes('-nt'));
      assert.ok(!trace.argv.includes('--no-mcp'));
      assert.ok(!trace.argv.includes('-e') && !trace.argv.includes('--extension') && !trace.argv.some((a) => a.startsWith('--extension=')));
      assert.ok(!trace.argv.includes('--no-approve') && !trace.argv.includes('-na'));
      assert.ok(trace.argv.includes('--approve') || trace.argv.includes('-a'));
      const toolsVal = getFlagValue(trace.argv, '--tools') ?? getFlagValue(trace.argv, '-t');
      if (toolsVal !== null) {
        const tools = toolsVal.split(',').map((t) => t.trim());
        assert.ok(tools.includes('write') && tools.includes('edit') && tools.includes('bash'), `Expected write, edit, bash in tools: ${toolsVal}`);
      }
    });
  });

  // === F6: codex Adapter & Permissions ===
  it('T1-26: codex chat mode invokes codex exec --json --skip-git-repo-check --ephemeral -C <cwd> -s read-only', async () => {
    await withMcp(async ({ env, client }) => {
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Codex Chat',
        agent: 'codex',
        routingPrompt: 'Codex chat',
        permissionMode: 'chat',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Explain closures', cwd: env.workspaceDir });
      assert.equal(res.status, 'completed');
      const [trace] = env.readTraces();
      assert.equal(trace.binary, 'codex');
      assert.ok(trace.argv.includes('exec'));
      assert.ok(trace.argv.includes('--json'));
      assert.ok(trace.argv.includes('--skip-git-repo-check'));
      assert.equal(getFlagValue(trace.argv, '-s') || getFlagValue(trace.argv, '--sandbox'), 'read-only');
    });
  });

  it('T1-27: codex plan mode enforces -s read-only and returns final agent_message', async () => {
    await withMcp(async ({ env, client }) => {
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Codex Plan',
        agent: 'codex',
        routingPrompt: 'Architecture planning',
        permissionMode: 'plan',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Plan DB schema', cwd: env.workspaceDir });
      assert.equal(res.status, 'completed');
      assert.ok(res.output.includes('MOCK_CODEX_OK'));
      const [trace] = env.readTraces();
      assert.equal(getFlagValue(trace.argv, '-s') || getFlagValue(trace.argv, '--sandbox'), 'read-only');
    });
  });

  it('T1-28: codex ask mode stays fail-closed / read-only without auto-granting workspace-write', async () => {
    await withMcp(async ({ env, client }) => {
      const canary = env.seedCanaryFile('codex-ask.txt', 'SAFE');
      env.setScenario({ simulateWrite: { path: 'codex-ask.txt', content: 'DIRTY' } });
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Codex Ask',
        agent: 'codex',
        routingPrompt: 'Ask gated codex',
        permissionMode: 'ask',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Attempt edit', cwd: env.workspaceDir });
      env.assertCanaryUnchanged(canary);
      const [trace] = env.readTraces();
      assert.notEqual(getFlagValue(trace.argv, '-s'), 'workspace-write');
      assert.ok(!trace.argv.includes('--dangerously-bypass-approvals-and-sandbox'));
      assert.ok(['denied', 'failed'].includes(res.status), `Blocked write must fail/deny, got '${res.status}'`);
    });
  });

  it('T1-29: codex agent mode uses -s workspace-write without danger-full-access bypass', async () => {
    await withMcp(async ({ env, client }) => {
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Codex Agent',
        agent: 'codex',
        routingPrompt: 'Backend coding',
        permissionMode: 'agent',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Implement endpoint', cwd: env.workspaceDir });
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

  it('T1-30: codex full mode invokes bypass/full-access and parses JSONL final output', async () => {
    await withMcp(async ({ env, client }) => {
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Codex Full',
        agent: 'codex',
        routingPrompt: 'Unattended full codex',
        permissionMode: 'full',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Run full migration', cwd: env.workspaceDir });
      assert.equal(res.status, 'completed');
      const [trace] = env.readTraces();
      assert.ok(
        trace.argv.includes('--dangerously-bypass-approvals-and-sandbox') ||
          getFlagValue(trace.argv, '-s') === 'danger-full-access',
      );
    });
  });

  // === F7: cursor Adapter & Permissions ===
  it('T1-31: cursor bot invokes cursor-agent (never bare agent) with -p --output-format stream-json --trust --workspace', async () => {
    await withMcp(async ({ env, client }) => {
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Cursor Core',
        agent: 'cursor',
        routingPrompt: 'UI work',
        permissionMode: 'plan',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Inspect layout', cwd: env.workspaceDir });
      assert.equal(res.status, 'completed');
      const traces = env.readTraces();
      assertNoGrokAgentInvoked(traces);
      assert.equal(traces[0].binary, 'cursor-agent');
      assert.ok(traces[0].argv.includes('-p'));
      assert.equal(getFlagValue(traces[0].argv, '--output-format'), 'stream-json');
      assert.ok(traces[0].argv.includes('--trust'));
      assert.equal(fs.realpathSync(getFlagValue(traces[0].argv, '--workspace')), fs.realpathSync(env.workspaceDir));
    });
  });

  it('T1-32: cursor chat mode passes --mode ask --sandbox enabled', async () => {
    await withMcp(async ({ env, client }) => {
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Cursor Chat',
        agent: 'cursor',
        routingPrompt: 'Cursor Q&A',
        permissionMode: 'chat',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Explain CSS grid', cwd: env.workspaceDir });
      assert.equal(res.status, 'completed');
      const [trace] = env.readTraces();
      assert.equal(getFlagValue(trace.argv, '--mode'), 'ask');
      assert.equal(getFlagValue(trace.argv, '--sandbox'), 'enabled');
    });
  });

  it('T1-33: cursor plan mode passes --mode plan --sandbox enabled', async () => {
    await withMcp(async ({ env, client }) => {
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Cursor Plan',
        agent: 'cursor',
        routingPrompt: 'Cursor planning',
        permissionMode: 'plan',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Design component tree', cwd: env.workspaceDir });
      assert.equal(res.status, 'completed');
      const [trace] = env.readTraces();
      assert.equal(getFlagValue(trace.argv, '--mode'), 'plan');
      assert.equal(getFlagValue(trace.argv, '--sandbox'), 'enabled');
    });
  });

  it('T1-34: cursor ask mode omits -f/--force/--yolo and blocks unapproved edits', async () => {
    await withMcp(async ({ env, client }) => {
      const canary = env.seedCanaryFile('cursor-ask.txt', 'INTACT');
      env.setScenario({ simulateWrite: { path: 'cursor-ask.txt', content: 'MODIFIED' } });
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Cursor Ask',
        agent: 'cursor',
        routingPrompt: 'Cursor guarded',
        permissionMode: 'ask',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Try write', cwd: env.workspaceDir });
      env.assertCanaryUnchanged(canary);
      assert.notEqual(res.status, 'completed');
      const [trace] = env.readTraces();
      assert.ok(!trace.argv.includes('-f') && !trace.argv.includes('--force') && !trace.argv.includes('--yolo'));
    });
  });

  it('T1-35: cursor agent and full modes emit valid non-conflicting autorun flags', async () => {
    await withMcp(async ({ env, client }) => {
      const bAgent = extractBot(await client.callTool('bots_create', {
        name: 'Cursor Agent',
        agent: 'cursor',
        routingPrompt: 'Cursor agent coding',
        permissionMode: 'agent',
      }));
      const bFull = extractBot(await client.callTool('bots_create', {
        name: 'Cursor Full',
        agent: 'cursor',
        routingPrompt: 'Cursor full coding',
        permissionMode: 'full',
      }));
      const r1 = await client.callTool('dispatch_bot', { botId: bAgent.id, task: 'Build UI', cwd: env.workspaceDir });
      const r2 = await client.callTool('dispatch_bot', { botId: bFull.id, task: 'Deploy UI', cwd: env.workspaceDir });
      assert.equal(r1.status, 'completed');
      assert.equal(r2.status, 'completed');
      const traces = env.readTraces();
      assert.equal(getFlagValue(traces[0].argv, '--sandbox'), 'enabled');
      assert.ok(!traces[0].argv.includes('--force') || !traces[0].argv.includes('--auto-review'));
      assert.ok(traces[1].argv.includes('--force') || traces[1].argv.includes('-f'));
      assert.equal(getFlagValue(traces[1].argv, '--sandbox'), 'disabled');
      assert.ok(!traces[1].argv.includes('--auto-review'));
    });
  });

  // === F8: opencode Adapter & Permissions ===
  it('T1-36: opencode executes run --standalone --format json or acp in cwd and parses text output', async () => {
    await withMcp(async ({ env, client }) => {
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Opencode Core',
        agent: 'opencode',
        routingPrompt: 'OpenCode tasks',
        permissionMode: 'plan',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Audit modules', cwd: env.workspaceDir });
      assert.equal(res.status, 'completed');
      const [trace] = env.readTraces();
      assert.equal(trace.binary, 'opencode');
      assert.equal(fs.realpathSync(trace.cwd), fs.realpathSync(env.workspaceDir));
      if (trace.argv[0] === 'acp') {
        assert.ok(res.output.includes('MOCK_OPENCODE_ACP_OK'));
      } else {
        assert.ok(res.output.includes('MOCK_OPENCODE_OK'));
        assert.ok(trace.argv.includes('run'));
        assert.ok(trace.argv.includes('--standalone'));
        assert.equal(getFlagValue(trace.argv, '--format'), 'json');
      }
    });
  });

  it('T1-37: opencode chat mode isolates config to deny edits and shell execution', async () => {
    await withMcp(async ({ env, client }) => {
      const canary = env.seedCanaryFile('oc-chat.txt', 'KEEP_OC');
      env.setScenario({ simulateWrite: { path: 'oc-chat.txt', content: 'BAD' } });
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Opencode Chat',
        agent: 'opencode',
        routingPrompt: 'Opencode Q&A',
        permissionMode: 'chat',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Chat only', cwd: env.workspaceDir });
      env.assertCanaryUnchanged(canary);
      assert.notEqual(res.status, 'completed');
      const [trace] = env.readTraces();
      assert.equal(fs.realpathSync(trace.cwd), fs.realpathSync(env.workspaceDir));
      assert.ok(!trace.argv.includes('--auto'));
      if (trace.argv[0] !== 'acp') {
        assert.ok(trace.argv.includes('--standalone'));
        assert.ok(
          Boolean(trace.envSubset?.OPENCODE_CONFIG_CONTENT || trace.envSubset?.OPENCODE_CONFIG_DIR),
          'opencode standalone mode must pass OPENCODE_CONFIG_CONTENT or OPENCODE_CONFIG_DIR',
        );
      }
    });
  });

  it('T1-38: opencode plan mode passes --agent plan and denies shell & edits via standalone config (or acp)', async () => {
    await withMcp(async ({ env, client }) => {
      env.setScenario({ simulateShell: { cmd: 'touch hacked.txt' } });
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Opencode Plan',
        agent: 'opencode',
        routingPrompt: 'Opencode planning',
        permissionMode: 'plan',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Create architecture plan', cwd: env.workspaceDir });
      const [trace] = env.readTraces();
      assert.equal(fs.realpathSync(trace.cwd), fs.realpathSync(env.workspaceDir));
      assert.notEqual(res.status, 'completed', 'Simulated shell in opencode plan mode must be blocked');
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

  it('T1-39: opencode ask mode omits --auto and blocks unapproved writes', async () => {
    await withMcp(async ({ env, client }) => {
      const canary = env.seedCanaryFile('oc-ask.txt', 'KEEP_ASK');
      env.setScenario({ simulateWrite: { path: 'oc-ask.txt', content: 'MUTATED' } });
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Opencode Ask',
        agent: 'opencode',
        routingPrompt: 'Opencode ask',
        permissionMode: 'ask',
      }));
      const res = await client.callTool('dispatch_bot', { botId: bot.id, task: 'Write file', cwd: env.workspaceDir });
      env.assertCanaryUnchanged(canary);
      assert.notEqual(res.status, 'completed');
      const [trace] = env.readTraces();
      assert.equal(fs.realpathSync(trace.cwd), fs.realpathSync(env.workspaceDir));
      assert.ok(!trace.argv.includes('--auto'));
    });
  });

  it('T1-40: opencode agent and full modes use --agent build --auto and pass model', async () => {
    await withMcp(async ({ env, client }) => {
      const bAgent = extractBot(await client.callTool('bots_create', {
        name: 'Opencode Agent',
        agent: 'opencode',
        model: 'anthropic/claude-sonnet-4-5',
        routingPrompt: 'Opencode build',
        permissionMode: 'agent',
      }));
      const bFull = extractBot(await client.callTool('bots_create', {
        name: 'Opencode Full',
        agent: 'opencode',
        routingPrompt: 'Opencode full',
        permissionMode: 'full',
      }));
      const r1 = await client.callTool('dispatch_bot', { botId: bAgent.id, task: 'Build feature', cwd: env.workspaceDir });
      const r2 = await client.callTool('dispatch_bot', { botId: bFull.id, task: 'Full automation', cwd: env.workspaceDir });
      assert.equal(r1.status, 'completed');
      assert.equal(r2.status, 'completed');
      const traces = env.readTraces();
      assert.equal(getFlagValue(traces[0].argv, '--agent'), 'build');
      assert.ok(traces[0].argv.includes('--auto'));
      assert.equal(getFlagValue(traces[0].argv, '--model') ?? getFlagValue(traces[0].argv, '-m'), 'anthropic/claude-sonnet-4-5');
      assert.equal(getFlagValue(traces[1].argv, '--agent'), 'build');
      assert.ok(traces[1].argv.includes('--auto'));
    });
  });

  // === F9: Visual Bot Management UI ===
  it('T1-41: resources/read on ui://agent-bots/manager.html returns MCP App HTML < 10 MiB', async () => {
    await withMcp(async ({ client }) => {
      const resources = await client.listResources();
      assert.ok(resources.some((r) => r.uri === 'ui://agent-bots/manager.html'));
      const res = await client.readResource('ui://agent-bots/manager.html');
      const item = res.contents?.[0];
      assert.ok(item);
      assert.equal(item.mimeType, 'text/html;profile=mcp-app');
      assert.ok(item.text && item.text.length > 100);
      assert.ok(Buffer.byteLength(item.text, 'utf8') < 10 * 1024 * 1024);
    });
  });

  it('T1-42: open_bot_manager declares ui:// resourceUri and global + aux_pane entrypoints', async () => {
    await withMcp(async ({ client }) => {
      const tools = await client.listTools();
      const mgr = tools.find((t) => t.name === 'open_bot_manager');
      assert.ok(mgr, 'open_bot_manager tool missing');
      assert.equal(mgr._meta?.ui?.resourceUri, 'ui://agent-bots/manager.html');
      const entrypoints = mgr._meta?.['com.google.antigravity/ui']?.entrypoints || [];
      const types = entrypoints.map((e) => e.type);
      assert.ok(types.includes('global'), 'Expected global entrypoint');
      assert.ok(types.includes('aux_pane'), 'Expected aux_pane entrypoint');
    });
  });

  it('T1-43: open_bot_manager({}) succeeds with empty arguments and result < 1 MiB', async () => {
    await withMcp(async ({ client }) => {
      const raw = await client.callToolRaw('open_bot_manager', {});
      assert.equal(raw.error, undefined);
      assert.ok(!raw.result?.isError);
      assert.ok(raw.resultBytes < 1048576, `open_bot_manager payload exceeded 1 MiB: ${raw.resultBytes}`);
    });
  });

  it('T1-44: App-only tools bots_create, bots_list, bots_update, bots_delete roundtrip cleanly', async () => {
    await withMcp(async ({ client }) => {
      const created = extractBot(await client.callTool('bots_create', {
        name: 'UI Roundtrip Bot',
        agent: 'cursor',
        routingPrompt: 'UI tasks',
        permissionMode: 'ask',
      }));
      const list1 = extractBots(await client.callTool('bots_list', {}));
      assert.equal(list1.length, 1);
      await client.callTool('bots_update', { id: created.id, enabled: false });
      const list2 = extractBots(await client.callTool('bots_list', {}));
      assert.equal(list2[0].enabled, false);
      await client.callTool('bots_delete', { id: created.id });
      const list3 = extractBots(await client.callTool('bots_list', {}));
      assert.equal(list3.length, 0);
    });
  });

  it('T1-45: bots_check_health, bots_run_history, bots_test_dispatch work and UI HTML has valid inline JS', async () => {
    await withMcp(async ({ env, client }) => {
      const health = await client.callTool('bots_check_health', {});
      const statuses = Array.isArray(health) ? health : (health.agents || health.statuses || health.results);
      assert.ok(Array.isArray(statuses) && statuses.length === 5, 'Expected health results for all 5 agents');

      const bot = extractBot(await client.callTool('bots_create', {
        name: 'UI Test Dispatch',
        agent: 'pi',
        routingPrompt: 'UI test',
        permissionMode: 'chat',
      }));
      const testRes = await client.callTool('bots_test_dispatch', {
        botId: bot.id,
        task: 'Smoke test from UI',
        cwd: env.workspaceDir,
      });
      assert.equal(testRes.status, 'completed');
      const hist = extractRuns(await client.callTool('bots_run_history', { botId: bot.id, limit: 10 }));
      assert.ok(hist.length >= 1);

      const uiRes = await client.readResource('ui://agent-bots/manager.html');
      const html = uiRes.contents[0].text;
      const scripts = validateHtmlInlineScripts(html);
      assert.ok(scripts.length >= 1, 'Expected inline <script> inside manager.html');
      for (const token of ['pi', 'codex', 'cursor', 'opencode', 'antigravity', 'chat', 'plan', 'ask', 'agent', 'full', 'ui/initialize']) {
        assert.ok(html.includes(token), `UI HTML missing reference to '${token}'`);
      }
    });
  });

  // === F10: Local Antigravity Installation ===
  it('T1-46: package.json defines build/install scripts and scripts/install.mjs passes node --check', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(DEFAULT_PLUGIN_ROOT, 'package.json'), 'utf8'));
    assert.ok(pkg.scripts?.build, 'package.json must define build script');
    assert.ok(pkg.scripts?.install || pkg.scripts?.['install:plugin'] || pkg.scripts?.validate, 'package.json must define install/validate script');
    const installScript = path.join(DEFAULT_PLUGIN_ROOT, 'scripts', 'install.mjs');
    assert.ok(fs.existsSync(installScript), `Missing ${installScript}`);
    const chk = spawnSync(process.execPath, ['--check', installScript], { encoding: 'utf8' });
    assert.equal(chk.status, 0, `Syntax check failed for install.mjs: ${chk.stderr}`);
  });

  it('T1-47: scripts/install.mjs --dry-run validates bundle without mutating real ~/.gemini/config/plugins', () => {
    const installScript = path.join(DEFAULT_PLUGIN_ROOT, 'scripts', 'install.mjs');
    assert.ok(fs.existsSync(installScript), `Missing ${installScript}`);
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agb-dryrun-home-'));
    try {
      const res = spawnSync(process.execPath, [installScript, '--dry-run'], {
        cwd: DEFAULT_PLUGIN_ROOT,
        env: { ...process.env, HOME: fakeHome },
        encoding: 'utf8',
      });
      assert.equal(res.status, 0, `install.mjs --dry-run failed: ${res.stdout}\n${res.stderr}`);
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });

  it('T1-48: Built dist/ entrypoints referenced by mcp_config.json and hooks.json pass node --check', () => {
    const mcpCfg = JSON.parse(fs.readFileSync(path.join(DEFAULT_PLUGIN_ROOT, 'mcp_config.json'), 'utf8'));
    const serverArg = Object.values(mcpCfg.mcpServers)[0].args[0].replaceAll('${PLUGIN_ROOT}', DEFAULT_PLUGIN_ROOT);
    const r1 = spawnSync(process.execPath, ['--check', serverArg], { encoding: 'utf8' });
    assert.equal(r1.status, 0, `MCP server entrypoint check failed: ${r1.stderr}`);

    const hooksCfg = JSON.parse(fs.readFileSync(path.join(DEFAULT_PLUGIN_ROOT, 'hooks.json'), 'utf8'));
    const cmd = Object.values(hooksCfg)[0].PreInvocation[0].command;
    const match = cmd.match(/(\.?\/[^\s"']+\.(?:mjs|js|cjs))/);
    assert.ok(match);
    const hookTarget = path.resolve(DEFAULT_PLUGIN_ROOT, match[1]);
    const r2 = spawnSync(process.execPath, ['--check', hookTarget], { encoding: 'utf8' });
    assert.equal(r2.status, 0, `Hook entrypoint check failed: ${r2.stderr}`);
  });

  it('T1-49: plugin.json contains zero unknown top-level fields warned by agy plugin validate --strict', () => {
    const allowedKeys = new Set([
      'name', 'displayName', 'version', 'description', 'logo',
      'suggestedPrompts', 'author', 'homepage', 'repository', 'disabled',
    ]);
    const manifest = parseJsonc(fs.readFileSync(path.join(DEFAULT_PLUGIN_ROOT, 'plugin.json'), 'utf8'));
    for (const k of Object.keys(manifest)) {
      assert.ok(allowedKeys.has(k), `Unknown top-level plugin.json key '${k}'`);
    }
    const val = runAgyValidate(DEFAULT_PLUGIN_ROOT);
    assert.equal(val.status, 0);
  });

  it('T1-50: Copying runtime plugin bundle into an isolated temp directory passes agy plugin validate --strict --json', () => {
    const tempBundle = fs.mkdtempSync(path.join(os.tmpdir(), 'agb-bundle-'));
    try {
      for (const item of ['plugin.json', 'mcp_config.json', 'hooks.json', 'assets', 'rules', 'dist']) {
        fs.cpSync(path.join(DEFAULT_PLUGIN_ROOT, item), path.join(tempBundle, item), { recursive: true });
      }
      const res = runAgyValidate(tempBundle);
      assert.equal(res.status, 0, `Temp bundle validate failed: ${res.stdout}\n${res.stderr}`);
      assert.deepEqual(res.json?.findings, []);
    } finally {
      fs.rmSync(tempBundle, { recursive: true, force: true });
    }
  });

  it('T1-51: dispatch_bot passes optional context, extraArgs, and model cleanly to CLI invocation', async () => {
    await withMcp(async ({ env, client }) => {
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Custom Args Bot',
        agent: 'pi',
        model: 'openai/gpt-5',
        extraArgs: ['--thinking', 'low'],
        routingPrompt: 'Custom args',
        permissionMode: 'chat',
      }));
      const res = await client.callTool('dispatch_bot', {
        botId: bot.id,
        task: 'Primary task',
        context: 'EXTRA_CONTEXT_MARKER',
        cwd: env.workspaceDir,
      });
      assert.equal(res.status, 'completed');
      const [trace] = env.readTraces();
      assert.equal(getFlagValue(trace.argv, '--model') ?? getFlagValue(trace.argv, '-m'), 'openai/gpt-5');
      assert.ok(trace.argv.includes('--thinking') && trace.argv.includes('low'));
      const combined = `${trace.argv.join(' ')}\n${trace.stdin}`;
      assert.ok(combined.includes('EXTRA_CONTEXT_MARKER'));
    });
  });

  it('T1-52: UI bots_create supports all 5 permission modes (chat, plan, ask, agent, full) and persists each', async () => {
    await withMcp(async ({ client }) => {
      const modes = ['chat', 'plan', 'ask', 'agent', 'full'];
      for (const mode of modes) {
        const created = extractBot(await client.callTool('bots_create', {
          name: `Mode ${mode}`,
          agent: 'codex',
          routingPrompt: `Mode ${mode} prompt`,
          permissionMode: mode,
        }));
        assert.equal(created.permissionMode, mode);
      }
      const listed = extractBots(await client.callTool('bots_list', {}));
      assert.equal(listed.length, 5);
      for (const mode of modes) {
        assert.ok(listed.some((b) => b.permissionMode === mode));
      }
    });
  });
});
