import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { AdapterRegistry } from '../../../src/adapters/index.ts';
import { buildCapabilities, type AgentAdapter } from '../../../src/adapters/interface.ts';
import { cursorAdapter } from '../../../src/adapters/cursor.ts';
import { opencodeAdapter } from '../../../src/adapters/opencode.ts';
import { collectCrossProviderScrubEnvKeys } from '../../../src/mcp/env-scrub.ts';
import { BotRouter } from '../../../src/mcp/router.ts';
import { BotStore } from '../../../src/store/bot-store.ts';
import type { BotConfig } from '../../../src/shared/types.ts';

describe('Cross-provider credential env scrubbing & P0 isolation', () => {
  it('scrubs non-OpenAI provider keys for codex while preserving OPENAI/CODEX and non-AI tokens', () => {
    const scrub = collectCrossProviderScrubEnvKeys({
      agent: 'codex',
      sourceEnv: {
        OPENAI_API_KEY: 'sk-openai',
        CODEX_API_KEY: 'sk-codex',
        ANTHROPIC_API_KEY: 'sk-ant',
        GEMINI_API_KEY: 'gm-key',
        CURSOR_API_KEY: 'cur-key',
        DEEPSEEK_API_KEY: 'ds-key',
        GITHUB_TOKEN: 'ghp-keep',
        HTTPS_PROXY: 'http://127.0.0.1:7890',
      },
    });
    assert.ok(scrub.includes('ANTHROPIC_API_KEY'));
    assert.ok(scrub.includes('GEMINI_API_KEY'));
    assert.ok(scrub.includes('CURSOR_API_KEY'));
    assert.ok(scrub.includes('DEEPSEEK_API_KEY'));
    assert.ok(!scrub.includes('OPENAI_API_KEY'));
    assert.ok(!scrub.includes('CODEX_API_KEY'));
    assert.ok(!scrub.includes('GITHUB_TOKEN'));
    assert.ok(!scrub.includes('HTTPS_PROXY'));
  });

  it('infers allowed provider from model prefix for pi/opencode and cliCommand for acp', () => {
    const piAnthropic = collectCrossProviderScrubEnvKeys({
      agent: 'pi',
      model: 'anthropic/claude-opus',
      sourceEnv: {
        ANTHROPIC_API_KEY: 'sk-ant',
        OPENAI_API_KEY: 'sk-openai',
        GEMINI_API_KEY: 'gm-key',
      },
    });
    assert.ok(!piAnthropic.includes('ANTHROPIC_API_KEY'));
    assert.ok(piAnthropic.includes('OPENAI_API_KEY'));
    assert.ok(piAnthropic.includes('GEMINI_API_KEY'));

    const acpClaude = collectCrossProviderScrubEnvKeys({
      agent: 'acp',
      cliCommand: 'claude-agent-acp',
      sourceEnv: {
        ANTHROPIC_API_KEY: 'sk-ant',
        OPENAI_API_KEY: 'sk-openai',
        GEMINI_API_KEY: 'gm-key',
      },
    });
    assert.ok(!acpClaude.includes('ANTHROPIC_API_KEY'));
    assert.ok(acpClaude.includes('OPENAI_API_KEY'));
    assert.ok(acpClaude.includes('GEMINI_API_KEY'));

    const nativeClaude = collectCrossProviderScrubEnvKeys({
      agent: 'claude',
      sourceEnv: {
        ANTHROPIC_API_KEY: 'sk-ant',
        OPENAI_API_KEY: 'sk-openai',
        GEMINI_API_KEY: 'gm-key',
      },
    });
    assert.ok(!nativeClaude.includes('ANTHROPIC_API_KEY'));
    assert.ok(nativeClaude.includes('OPENAI_API_KEY'));
    assert.ok(nativeClaude.includes('GEMINI_API_KEY'));

    const acpWithArgs = collectCrossProviderScrubEnvKeys({
      agent: 'acp',
      cliCommand: 'agy --stdio',
      sourceEnv: {
        GEMINI_API_KEY: 'gm-key',
        ANTHROPIC_API_KEY: 'sk-ant',
        OPENAI_API_KEY: 'sk-openai',
        CURSOR_API_KEY: 'cur-key',
      },
    });
    assert.ok(!acpWithArgs.includes('GEMINI_API_KEY'));
    assert.ok(acpWithArgs.includes('ANTHROPIC_API_KEY'));
    assert.ok(acpWithArgs.includes('OPENAI_API_KEY'));
    assert.ok(acpWithArgs.includes('CURSOR_API_KEY'));

    const acpGemini = collectCrossProviderScrubEnvKeys({
      agent: 'acp',
      cliCommand: 'gemini --experimental-acp',
      sourceEnv: {
        GEMINI_API_KEY: 'gm-key',
        ANTHROPIC_API_KEY: 'sk-ant',
      },
    });
    assert.ok(!acpGemini.includes('GEMINI_API_KEY'));
    assert.ok(acpGemini.includes('ANTHROPIC_API_KEY'));

    const piBareCursorSlug = collectCrossProviderScrubEnvKeys({
      agent: 'pi',
      model: 'claude-4.5-sonnet',
      sourceEnv: {
        CURSOR_API_KEY: 'cur-key',
        CURSOR_AUTH_TOKEN: 'cur-tok',
        ANTHROPIC_API_KEY: 'sk-ant',
        OPENAI_API_KEY: 'sk-openai',
      },
    });
    assert.ok(!piBareCursorSlug.includes('CURSOR_API_KEY'));
    assert.ok(!piBareCursorSlug.includes('CURSOR_AUTH_TOKEN'));
    assert.ok(piBareCursorSlug.includes('ANTHROPIC_API_KEY'));
    assert.ok(piBareCursorSlug.includes('OPENAI_API_KEY'));
  });

  it('never scrubs explicit env keys supplied by the adapter/caller', () => {
    const scrub = collectCrossProviderScrubEnvKeys({
      agent: 'cursor',
      explicitEnvKeys: ['OPENAI_API_KEY'],
    });
    assert.ok(!scrub.includes('OPENAI_API_KEY'));
    assert.ok(!scrub.includes('CURSOR_API_KEY'));
    assert.ok(scrub.includes('ANTHROPIC_API_KEY'));
  });

  it('sets ZEROGROK_CHILD_RUN=1 in cursor and opencode buildInvocation', () => {
    const now = new Date().toISOString();
    const baseBot = {
      id: 'b1',
      name: 'B1',
      routingPrompt: 'Route',
      permissionMode: 'plan' as const,
      enabled: true,
      createdAt: now,
      updatedAt: now,
    };
    const cursorInv = cursorAdapter.buildInvocation({ ...baseBot, agent: 'cursor' }, { task: 'Hi', cwd: '/tmp' });
    assert.equal(cursorInv.env?.ZEROGROK_CHILD_RUN, '1');
    const ocInv = opencodeAdapter.buildInvocation({ ...baseBot, agent: 'opencode' }, { task: 'Hi', cwd: '/tmp' });
    assert.equal(ocInv.env?.ZEROGROK_CHILD_RUN, '1');
  });

  it('orders static ZeroGrok context sections before dynamic per-run context and scrubs env on direct runner', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'zg-env-prefix-'));
    const prevAnthropic = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-leak-test';
    try {
      const store = new BotStore({ dataDir: tmpDir });
      const bot = await store.createBot({
        name: 'Codex Prefix',
        agent: 'codex',
        routingPrompt: 'Route to codex',
        permissionMode: 'plan',
      });

      let capturedContext = '';
      let capturedUnset: readonly string[] = [];
      const fakeAdapter: AgentAdapter = {
        agent: 'codex',
        buildInvocation(_b: BotConfig, req) {
          capturedContext = req.context ?? '';
          return {
            cmd: 'node',
            args: ['-e', ''],
            cwd: req.cwd,
            env: { ZEROGROK_CHILD_RUN: '1' },
            enforcementNote: 'codex:plan',
          };
        },
        async execute(b, req, runner) {
          const inv = this.buildInvocation(b, req);
          await runner?.({ cmd: inv.cmd, args: inv.args, cwd: inv.cwd, env: inv.env });
          return {
            status: 'completed',
            exitCode: 0,
            output: 'ok',
            stderr: '',
            commandPreview: 'node -e ""',
            enforcementNote: 'codex:plan',
          };
        },
        async checkHealth() {
          return {
            agent: 'codex',
            installed: true,
            authenticated: true,
            authDetail: 'ok',
            capabilities: buildCapabilities({
              chat: 'c',
              plan: 'p',
              ask: 'a',
              agent: 'g',
              full: 'f',
            }),
          };
        },
      };
      const registry = new AdapterRegistry();
      registry.register(fakeAdapter);
      const router = new BotRouter({
        store,
        registry,
        zerogrokd: false,
        runner: async (spec) => {
          capturedUnset = spec.unsetEnv ?? [];
          return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
        },
      });
      const res = await router.dispatchBot({
        botId: bot.id,
        task: 'Do work',
        cwd: tmpDir,
        context: 'DYNAMIC_CONTEXT_MARKER_999',
        waitMs: 5_000,
      });
      assert.equal(res.isError, false);
      const staticIdx = capturedContext.indexOf('[ZeroGrok Child Execution]');
      const dynamicIdx = capturedContext.indexOf('DYNAMIC_CONTEXT_MARKER_999');
      assert.ok(staticIdx >= 0, 'expected static child execution section');
      assert.ok(dynamicIdx > staticIdx, 'expected static ZeroGrok section before dynamic context');
      assert.ok(capturedUnset.includes('ANTHROPIC_API_KEY'));
      await router.shutdown();
    } finally {
      if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevAnthropic;
      await rm(tmpDir, { recursive: true, force: true });
    }
  });
});
