import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { createDefaultAdapterRegistry } from '../../../src/adapters/index.ts';
import type { CommandRunner } from '../../../src/adapters/interface.ts';
import { resolvePiGuardPath } from '../../../src/adapters/pi.ts';
import { BotRouter } from '../../../src/mcp/router.ts';
import { AGENT_TYPES } from '../../../src/shared/types.ts';
import { BotStore } from '../../../src/store/bot-store.ts';

describe('Default AdapterRegistry & BotRouter M2 Integration', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agent-bots-m2-reg-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('registers all 5 adapters in createDefaultAdapterRegistry and dispatches through BotRouter', async () => {
    const registry = createDefaultAdapterRegistry();
    assert.deepEqual(registry.list(), [...AGENT_TYPES]);

    const store = new BotStore({ dataDir: tmpDir });
    const mockRunner: CommandRunner = async (spec) => {
      if (spec.cmd.includes('pi')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            type: 'message_end',
            message: { role: 'assistant', content: [{ type: 'text', text: 'from-pi' }], stopReason: 'stop' },
          }),
          stderr: '',
          timedOut: false,
        };
      }
      if (spec.cmd.includes('codex')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            type: 'item.completed',
            item: { id: '1', type: 'agent_message', text: 'from-codex' },
          }),
          stderr: '',
          timedOut: false,
        };
      }
      if (spec.cmd.includes('cursor-agent')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'from-cursor' }),
          stderr: '',
          timedOut: false,
        };
      }
      if (spec.cmd.includes('opencode')) {
        return {
          exitCode: 1,
          stdout: '',
          stderr: '! permission requested: edit (foo.ts); auto-rejecting\n',
          timedOut: false,
        };
      }
      if (spec.cmd.includes('agy')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'from-agy' } }),
          stderr: '',
          timedOut: false,
        };
      }
      if (spec.cmd.includes('claude')) {
        return {
          exitCode: 0,
          stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'from-claude' }),
          stderr: '',
          timedOut: false,
        };
      }
      return { exitCode: 1, stdout: '', stderr: 'unexpected cmd', timedOut: false };
    };

    const router = new BotRouter({ store, registry, runner: mockRunner });

    const piBot = await store.createBot({
      name: 'Pi Bot',
      agent: 'pi',
      routingPrompt: 'Pi tasks',
      permissionMode: 'chat',
      extraArgs: ['--auth-token', 'secret-val'],
    });
    const codexBot = await store.createBot({
      name: 'Codex Bot',
      agent: 'codex',
      routingPrompt: 'Codex tasks',
      permissionMode: 'plan',
    });
    const cursorBot = await store.createBot({
      name: 'Cursor Bot',
      agent: 'cursor',
      routingPrompt: 'Cursor tasks',
      permissionMode: 'agent',
    });
    const opencodeBot = await store.createBot({
      name: 'OpenCode Ask Bot',
      agent: 'opencode',
      routingPrompt: 'OpenCode tasks',
      permissionMode: 'ask',
    });
    const agyBot = await store.createBot({
      name: 'Antigravity Bot',
      agent: 'antigravity',
      routingPrompt: 'Antigravity tasks',
      permissionMode: 'plan',
    });
    const claudeBot = await store.createBot({
      name: 'Claude Bot',
      agent: 'claude',
      routingPrompt: 'Claude tasks',
      permissionMode: 'agent',
    });

    const piRes = await router.dispatchBot({ botId: piBot.id, task: 'hello', cwd: tmpDir });
    assert.equal(piRes.isError, false);
    assert.equal(piRes.result.status, 'completed');
    assert.equal(piRes.result.output, 'from-pi');

    const codexRes = await router.dispatchBot({ botId: codexBot.id, task: 'plan', cwd: tmpDir });
    assert.equal(codexRes.isError, false);
    assert.equal(codexRes.result.output, 'from-codex');

    const cursorRes = await router.dispatchBot({ botId: cursorBot.id, task: 'edit', cwd: tmpDir });
    assert.equal(cursorRes.isError, false);
    assert.equal(cursorRes.result.output, 'from-cursor');

    const opencodeRes = await router.dispatchBot({ botId: opencodeBot.id, task: 'edit', cwd: tmpDir });
    assert.equal(opencodeRes.isError, false);
    assert.equal(opencodeRes.result.status, 'denied');

    const agyRes = await router.dispatchBot({ botId: agyBot.id, task: 'plan', cwd: tmpDir });
    assert.equal(agyRes.isError, false);
    assert.equal(agyRes.result.status, 'completed');
    assert.equal(agyRes.result.output, 'from-agy');

    const claudeRes = await router.dispatchBot({ botId: claudeBot.id, task: 'code', cwd: tmpDir });
    assert.equal(claudeRes.isError, false);
    assert.equal(claudeRes.result.status, 'completed');
    assert.equal(claudeRes.result.output, 'from-claude');

    const runs = await store.listRuns();
    assert.equal(runs.length, 6);
    const piRun = runs.find((r) => r.botId === piBot.id);
    assert.ok(piRun);
    assert.ok(!piRun.commandPreview.includes('secret-val'));
  });

  it('builds and loads dist/adapters/pi-ask-guard.mjs cleanly', async () => {
    const guardPath = resolvePiGuardPath();
    assert.ok(existsSync(guardPath), `Expected guard file at ${guardPath}`);

    const distGuard = path.resolve(process.cwd(), 'dist/adapters/pi-ask-guard.mjs');
    assert.ok(existsSync(distGuard), 'Expected bundled dist/adapters/pi-ask-guard.mjs');
    const mod = await import(pathToFileURL(distGuard).href);
    assert.equal(typeof mod.default, 'function');
  });
});
