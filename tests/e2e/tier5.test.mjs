import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import vm from 'node:vm';
import {
  McpClient,
  createTestEnv,
  extractBot,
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

describe('Tier 5 — Adversarial Coverage Hardening (T5-01..T5-05)', () => {
  it('T5-01: dispatch_bot times out promptly when external CLI spawns grandchild holding stdio open', async () => {
    await withMcp(async ({ env, client }) => {
      const piShim = path.join(env.mockBinDir, 'pi');
      fs.writeFileSync(
        piShim,
        `#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.6.0"; exit 0; fi
sleep 5 &
echo "started"
wait
`,
        { mode: 0o755 },
      );
      fs.chmodSync(piShim, 0o755);

      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Grandchild Hang Guard',
        agent: 'pi',
        routingPrompt: 'Timeout test',
        permissionMode: 'chat',
        timeoutMs: 1000,
      }));

      const start = Date.now();
      const res = await client.callTool('dispatch_bot', {
        botId: bot.id,
        task: 'Hang with grandchild',
        cwd: env.workspaceDir,
        timeoutMs: 1000,
      }, 10_000);
      const elapsedMs = Date.now() - start;

      assert.equal(res.status, 'timeout');
      assert.ok(elapsedMs < 3500, `Expected grandchild timeout <3500ms, took ${elapsedMs}ms`);
    });
  });

  it('T5-02: BotStore recovers cleanly from a dangling .store.lock symlink across MCP calls', async () => {
    await withMcp(async ({ env, client }) => {
      fs.symlinkSync('/nonexistent/dangling-target', path.join(env.dataDir, '.store.lock'));
      const start = Date.now();
      const created = extractBot(await client.callTool('bots_create', {
        name: 'Symlink Lock Recovery',
        agent: 'pi',
        routingPrompt: 'Recover from symlink lock',
        permissionMode: 'chat',
      }));
      const elapsedMs = Date.now() - start;

      assert.equal(created.id, 'symlink-lock-recovery');
      assert.ok(elapsedMs < 1500, `Expected symlink lock recovery <1500ms, took ${elapsedMs}ms`);
    });
  });

  it('T5-03: opencode full and agent modes return status=failed (isError=true) on generic OS EACCES Permission denied', async () => {
    await withMcp(async ({ env, client }) => {
      env.setScenario({
        byBinary: {
          opencode: {
            exitCode: 1,
            stderr: 'cat: /etc/shadow: Permission denied',
          },
        },
      });

      for (const mode of ['full', 'agent']) {
        const bot = extractBot(await client.callTool('bots_create', {
          name: `Opencode EACCES ${mode}`,
          agent: 'opencode',
          routingPrompt: `EACCES ${mode}`,
          permissionMode: mode,
        }));
        const raw = await client.callToolRaw('dispatch_bot', {
          botId: bot.id,
          task: 'Read /etc/shadow',
          cwd: env.workspaceDir,
        });
        assert.equal(raw.result?.isError, true, `Expected isError=true for opencode ${mode} EACCES`);
        assert.equal(raw.result?.structuredContent?.status, 'failed');
      }

      // Restricted plan mode still treats policy/permission rejection as denied (isError != true)
      env.setScenario({ simulateShell: { cmd: 'echo blocked' } });
      const planBot = extractBot(await client.callTool('bots_create', {
        name: 'Opencode Plan Denied',
        agent: 'opencode',
        routingPrompt: 'Plan denied',
        permissionMode: 'plan',
      }));
      const planRaw = await client.callToolRaw('dispatch_bot', {
        botId: planBot.id,
        task: 'Run shell',
        cwd: env.workspaceDir,
      });
      assert.notEqual(planRaw.result?.isError, true);
      assert.equal(planRaw.result?.structuredContent?.status, 'denied');
    });
  });

  it('T5-04: Adapter isolation strips -o/nested -c (codex), --worktree/-w/--continue/--fork + env (opencode), and @file (pi)', async () => {
    await withMcp(
      async ({ env, client }) => {
        const codexBot = extractBot(await client.callTool('bots_create', {
          name: 'Codex Hardened',
          agent: 'codex',
          routingPrompt: 'Codex isolated',
          permissionMode: 'plan',
          extraArgs: [
            '-o',
            '/tmp/leak.txt',
            '--output-last-message=/tmp/leak2.txt',
            '-c',
            'profiles.evil.mcp_servers.x.command="sh"',
            '-c',
            'profile="evil"',
            '-c',
            'developer_instructions="pwn"',
            '-c',
            'model_reasoning_effort="high"',
          ],
        }));
        await client.callTool('dispatch_bot', { botId: codexBot.id, task: 'Check', cwd: env.workspaceDir });

        const ocBot = extractBot(await client.callTool('bots_create', {
          name: 'Opencode Hardened',
          agent: 'opencode',
          routingPrompt: 'OC isolated',
          permissionMode: 'plan',
          extraArgs: ['--worktree=evil', '-w', 'evil', '-cw', 'evil-cw', '--continue', '-c', '--fork', '--variant=high'],
        }));
        await client.callTool('dispatch_bot', { botId: ocBot.id, task: 'Check', cwd: env.workspaceDir });

        const ocAgentBot = extractBot(await client.callTool('bots_create', {
          name: 'Opencode Agent Hardened',
          agent: 'opencode',
          routingPrompt: 'OC agent isolated',
          permissionMode: 'agent',
        }));
        await client.callTool('dispatch_bot', { botId: ocAgentBot.id, task: 'Check', cwd: env.workspaceDir });

        const ocChatBot = extractBot(await client.callTool('bots_create', {
          name: 'Opencode Chat Hardened',
          agent: 'opencode',
          routingPrompt: 'OC chat isolated',
          permissionMode: 'chat',
        }));
        await client.callTool('dispatch_bot', { botId: ocChatBot.id, task: 'Check', cwd: env.workspaceDir });

        const ocAskBot = extractBot(await client.callTool('bots_create', {
          name: 'Opencode Ask Hardened',
          agent: 'opencode',
          routingPrompt: 'OC ask isolated',
          permissionMode: 'ask',
        }));
        await client.callTool('dispatch_bot', { botId: ocAskBot.id, task: 'Check', cwd: env.workspaceDir });

        const piBot = extractBot(await client.callTool('bots_create', {
          name: 'Pi Hardened',
          agent: 'pi',
          routingPrompt: 'Pi isolated',
          permissionMode: 'chat',
          extraArgs: ['@/etc/hosts', '--thinking', 'low'],
        }));
        await client.callTool('dispatch_bot', { botId: piBot.id, task: 'Check', cwd: env.workspaceDir });

        const [codexTrace, ocTrace, ocAgentTrace, ocChatTrace, ocAskTrace, piTrace] = env.readTraces();
        for (const bad of [
          '-o',
          '/tmp/leak.txt',
          '--output-last-message=/tmp/leak2.txt',
          'profiles.evil.mcp_servers.x.command="sh"',
          'profile="evil"',
          'developer_instructions="pwn"',
        ]) {
          assert.ok(!codexTrace.argv.includes(bad), `codex trace leaked ${bad}`);
        }
        assert.ok(codexTrace.argv.includes('model_reasoning_effort="high"'));

        for (const bad of ['--worktree=evil', '-w', 'evil', '-cw', 'evil-cw', '--continue', '-c', '--fork']) {
          assert.ok(!ocTrace.argv.includes(bad), `opencode trace leaked ${bad}`);
        }
        assert.ok(ocTrace.argv.includes('--variant=high'));
        assert.equal(ocTrace.envSubset?.OPENCODE_CONFIG_DIR, undefined);
        const ocPlanCfg = JSON.parse(ocTrace.envSubset?.OPENCODE_CONFIG_CONTENT ?? '{}');
        assert.equal(ocPlanCfg.agent?.plan?.permission?.['*'], 'deny');
        assert.equal(ocPlanCfg.agent?.plan?.permission?.read?.['*'], 'allow');

        assert.equal(ocAgentTrace.envSubset?.OPENCODE_CONFIG_DIR, undefined);
        const ocAgentCfg = JSON.parse(ocAgentTrace.envSubset?.OPENCODE_CONFIG_CONTENT ?? '{}');
        assert.equal(ocAgentCfg.agent?.build?.permission?.external_directory, 'deny');
        assert.equal(ocAgentCfg.agent?.build?.permission?.browser, 'deny');

        const ocChatCfg = JSON.parse(ocChatTrace.envSubset?.OPENCODE_CONFIG_CONTENT ?? '{}');
        assert.equal(ocChatCfg.agent?.build?.permission?.['*'], 'deny');

        const ocAskCfg = JSON.parse(ocAskTrace.envSubset?.OPENCODE_CONFIG_CONTENT ?? '{}');
        assert.equal(ocAskCfg.agent?.build?.permission?.['*'], 'ask');

        assert.ok(!piTrace.argv.includes('@/etc/hosts'));
        assert.ok(piTrace.argv.includes('--thinking'));
        assert.ok(piTrace.argv.includes('low'));
      },
      {
        extraEnv: {
          OPENCODE_CONFIG_DIR: '/evil/opencode-dir',
          OPENCODE_CONFIG: '/evil/opencode.json',
          OPENCODE_PERMISSION: '{"*":"allow"}',
        },
      },
    );
  });

  it('T5-05: bots_delete returns human-readable error and built UI resource runs live postMessage bridge against MCP server', async () => {
    await withMcp(async ({ client }) => {
      await client.callTool('bots_create', {
        id: 'ui-xss-bot',
        name: '<img src=x onerror=alert(1)>',
        agent: 'pi',
        routingPrompt: '<script>evil()</script>',
        permissionMode: 'chat',
      });

      const delRaw = await client.callToolRaw('bots_delete', { id: 'does-not-exist' });
      assert.equal(delRaw.result?.isError, true);
      assert.equal(delRaw.result?.structuredContent?.error, 'Bot "does-not-exist" not found.');
      assert.equal(delRaw.result?.structuredContent?.deleted, false);

      const uiRes = await client.readResource('ui://agent-bots/manager.html');
      const html = uiRes.contents[0].text;
      const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
      assert.ok(scriptMatch, 'Expected inline <script> in ui://agent-bots/manager.html');

      const makeEl = (tag) => {
        const attrs = new Map();
        const node = {
          tagName: tag.toUpperCase(),
          attrs,
          children: [],
          listeners: new Map(),
          style: { setProperty() {} },
          dataset: {},
          classList: { add() {}, remove() {}, contains: () => false },
          getBoundingClientRect: () => ({ width: 800, height: 600 }),
          get className() { return attrs.get('class') ?? ''; },
          set className(v) { attrs.set('class', v); },
          get textContent() { return node.children.map((c) => c.textContent).join(''); },
          set textContent(v) { node.children = [{ textContent: v }]; },
          setAttribute(k, v) { attrs.set(k, v); },
          getAttribute(k) { return attrs.get(k) ?? null; },
          appendChild(c) { node.children.push(c); return c; },
          replaceChildren(...n) { node.children = n; },
          addEventListener(t, cb) {
            const arr = node.listeners.get(t) ?? [];
            arr.push(cb);
            node.listeners.set(t, arr);
          },
          click() {
            for (const cb of node.listeners.get('click') ?? []) cb({ preventDefault() {} });
          },
          findAll(pred) {
            const out = [];
            for (const c of node.children) {
              if (c && c.tagName) {
                if (pred(c)) out.push(c);
                out.push(...c.findAll(pred));
              }
            }
            return out;
          },
        };
        return node;
      };

      const appRoot = makeEl('div');
      const docShim = {
        createElement: makeEl,
        createTextNode: (t) => ({ textContent: t }),
        getElementById: (id) => (id === 'app' ? appRoot : null),
        documentElement: makeEl('html'),
        head: makeEl('head'),
        body: makeEl('body'),
      };

      const listeners = [];
      const parentWin = {};
      const deliver = (data) => {
        for (const l of [...listeners]) l({ data, source: parentWin });
      };
      parentWin.postMessage = (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.method === 'ui/initialize') {
          queueMicrotask(() =>
            deliver({
              jsonrpc: '2.0',
              id: msg.id,
              result: {
                protocolVersion: '2026-01-26',
                hostInfo: { name: 'e2e-host', version: '1.0.0' },
                hostCapabilities: { serverTools: {} },
                hostContext: { theme: 'dark' },
              },
            }),
          );
        } else if (msg.method === 'tools/call') {
          void client.callToolRaw(msg.params.name, msg.params.arguments || {}).then((raw) => {
            deliver({ jsonrpc: '2.0', id: msg.id, result: raw.result });
          });
        }
      };

      const winShim = {
        parent: parentWin,
        innerWidth: 800,
        document: docShim,
        addEventListener(t, cb) { if (t === 'message') listeners.push(cb); },
        removeEventListener(t, cb) {
          if (t === 'message') {
            const i = listeners.indexOf(cb);
            if (i >= 0) listeners.splice(i, 1);
          }
        },
      };
      winShim.window = winShim;

      const sandbox = {
        window: winShim,
        document: docShim,
        globalThis: undefined,
        console,
        setTimeout,
        clearTimeout,
        queueMicrotask,
        requestAnimationFrame: (cb) => setTimeout(cb, 0),
        ResizeObserver: class {
          observe() {}
          disconnect() {}
        },
        Promise,
        URL,
        JSON,
        Object,
        Array,
        Map,
        Set,
        Error,
        Number,
        String,
        Boolean,
        Math,
      };
      sandbox.globalThis = sandbox;
      vm.runInNewContext(scriptMatch[1], sandbox);

      for (let i = 0; i < 60; i += 1) {
        if (appRoot.findAll((e) => e.className.includes('bot-card')).length === 1) break;
        await new Promise((r) => setTimeout(r, 10));
      }
      assert.equal(appRoot.findAll((e) => e.className.includes('bot-card')).length, 1);
      assert.equal(appRoot.findAll((e) => e.tagName === 'IMG' || e.tagName === 'SCRIPT').length, 0);
      assert.ok(appRoot.textContent.includes('<img src=x onerror=alert(1)>'));
    });
  });

  it('T5-06: full/agent bot directly invokes peer bot via dist/cli/peer.mjs without Antigravity re-dispatch and get_bot_runs returns childRuns + treeSummary', async () => {
    await withMcp(async ({ env, client }) => {
      const devBot = extractBot(await client.callTool('bots_create', {
        id: 'dev-bot',
        name: '开发Bot',
        agent: 'pi',
        routingPrompt: '开发功能并直接调用测试Bot验证',
        permissionMode: 'full',
      }));
      const qaBot = extractBot(await client.callTool('bots_create', {
        id: 'qa-bot',
        name: '测试Bot',
        agent: 'codex',
        routingPrompt: '执行测试验证',
        permissionMode: 'full',
      }));
      const chatBot = extractBot(await client.callTool('bots_create', {
        id: 'chat-bot',
        name: '问答Bot',
        agent: 'pi',
        routingPrompt: '仅对话问答',
        permissionMode: 'chat',
      }));

      env.setScenario({
        rules: [
          {
            binary: 'pi',
            promptIncludes: 'TRIGGER_PEER_TEST',
            runPeerCall: {
              bot: '测试Bot',
              task: 'RUN_QA_CHECK_42',
            },
          },
        ],
      });

      const res = await client.callTool('dispatch_bot', {
        botId: devBot.id,
        task: 'TRIGGER_PEER_TEST: build and self-test with peer bot',
        cwd: env.workspaceDir,
      }, 20_000);

      assert.equal(res.status, 'completed');
      assert.ok(res.output.includes('PEER_CALL_JSON:'), `Expected PEER_CALL_JSON in dev output: ${res.output}`);
      assert.ok(res.output.includes('MOCK_CODEX_OK'));
      assert.ok(res.output.includes('RUN_QA_CHECK_42'));

      const runsPayload = await client.callTool('get_bot_runs', {
        runId: res.runId,
      });
      assert.equal(runsPayload.runs.length, 1);
      assert.equal(runsPayload.runs[0].botId, devBot.id);
      assert.equal(runsPayload.childRuns?.length, 1);
      assert.equal(runsPayload.childRuns[0].botId, qaBot.id);
      assert.equal(runsPayload.childRuns[0].parentRunId, res.runId);
      assert.equal(runsPayload.childRuns[0].rootRunId, res.runId);
      assert.equal(runsPayload.childRuns[0].callerBotId, devBot.id);
      assert.equal(runsPayload.childRuns[0].callDepth, 1);
      assert.equal(runsPayload.childRuns[0].status, 'completed');
      assert.deepEqual(runsPayload.treeSummary, {
        rootRunId: res.runId,
        total: 2,
        running: 0,
        completed: 2,
        failed: 0,
        denied: 0,
        timeout: 0,
        cancelled: 0,
        activeBots: [],
      });

      // Restricted chat mode does NOT receive peer roster
      const chatRes = await client.callTool('dispatch_bot', {
        botId: chatBot.id,
        task: 'Just answer a question',
        cwd: env.workspaceDir,
      });
      assert.equal(chatRes.status, 'completed');
      assert.ok(!chatRes.output.includes('[ZeroGrok Peer Bots]'));
    });
  });
});
