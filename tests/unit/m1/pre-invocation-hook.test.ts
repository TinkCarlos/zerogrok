import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  conversationHookStateFileName,
  readConversationTitle,
  readConversationWorkspace,
} from '../../../src/shared/plugin-data.ts';
import { BotStore } from '../../../src/store/bot-store.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const HOOK_PATH = path.join(REPO_ROOT, 'dist/hooks/pre-invocation.mjs');

function runHook(
  dataDir: string,
  stdinPayload: string,
  extraEnv?: Record<string, string>,
): Promise<{ code: number | null; stdout: string; stderr: string; durationMs: number }> {
  return new Promise((resolve) => {
    const start = performance.now();
    const cleanEnv = { ...process.env };
    delete cleanEnv.ANTIGRAVITY_CONVERSATION_ID;
    delete cleanEnv.ANTIGRAVITY_LS_ADDRESS;
    delete cleanEnv.ANTIGRAVITY_CSRF_TOKEN;
    delete cleanEnv.ZEROGROK_DISABLE_CONVERSATION_TITLES;
    const child = spawn(process.execPath, [HOOK_PATH], {
      cwd: REPO_ROOT,
      env: { ...cleanEnv, ...extraEnv, AGENT_BOTS_DATA_DIR: dataDir },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => out.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => err.push(chunk));
    child.on('close', (code) => {
      resolve({
        code,
        stdout: Buffer.concat(out).toString('utf8').trim(),
        stderr: Buffer.concat(err).toString('utf8').trim(),
        durationMs: performance.now() - start,
      });
    });
    child.stdin.end(stdinPayload);
  });
}

describe('PreInvocation Hook (dist/hooks/pre-invocation.mjs)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agent-bots-hook-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('keeps the hook safe on missing or corrupt bots.json', async () => {
    const missing = await runHook(tmpDir, '{"conversationId":"c1"}');
    assert.equal(missing.code, 0);
    assert.deepEqual(JSON.parse(missing.stdout), {});

    await writeFile(path.join(tmpDir, 'bots.json'), '{broken');
    const corrupt = await runHook(tmpDir, 'not-json');
    assert.equal(corrupt.code, 0);
    assert.match(JSON.parse(corrupt.stdout).injectSteps[0].systemMessage.systemMessage, /0 enabled bots/);
  });

  it('returns {} when only disabled bots exist', async () => {
    await writeFile(
      path.join(tmpDir, 'bots.json'),
      JSON.stringify({
        version: 1,
        bots: [
          {
            id: 'off-bot',
            name: 'Off Bot',
            agent: 'pi',
            permissionMode: 'chat',
            routingPrompt: 'Do not inject',
            enabled: false,
          },
        ],
      }),
    );

    const res = await runHook(tmpDir, '{"conversationId":"disabled-roster"}');
    assert.equal(res.code, 0);
    assert.deepEqual(JSON.parse(res.stdout), {});
  });

  it('injects deterministically sorted roster and deduplicates per conversationId', async () => {
    await writeFile(
      path.join(tmpDir, 'bots.json'),
      JSON.stringify({
        version: 1,
        bots: [
          {
            id: 'z-bot',
            name: 'Z Bot',
            agent: 'codex',
            permissionMode: 'agent',
            routingPrompt: 'Handle backend changes',
            enabled: true,
          },
          {
            id: 'a-bot',
            name: 'A Bot',
            agent: 'pi',
            permissionMode: 'plan',
            routingPrompt: 'Read-only exploration',
            enabled: true,
          },
        ],
      }),
    );

    const first = await runHook(tmpDir, JSON.stringify({ conversationId: 'conv-123' }));
    assert.equal(first.code, 0);
    assert.ok(first.durationMs < 500, `Expected <500ms cold hook latency, got ${first.durationMs}ms`);
    const parsed1 = JSON.parse(first.stdout);
    const msg1: string = parsed1.injectSteps[0].systemMessage.systemMessage;
    assert.ok(msg1.indexOf('id: a-bot') < msg1.indexOf('id: z-bot'));
    assert.ok(msg1.includes('when_to_use: Read-only exploration'));
    assert.doesNotMatch(msg1, /MANDATORY/);
    assert.match(msg1, /selective/i);
    assert.match(msg1, /do not force dispatch_bot/i);
    assert.match(msg1, /complex/i);
    assert.match(msg1, /severe/i);
    assert.match(msg1, /invoke_subagent/);
    assert.match(msg1, /exit_plan_mode/);
    assert.match(msg1, /Resume selective ZeroGrok routing rules/);

    // Unchanged roster for same conversationId -> {}
    const second = await runHook(tmpDir, JSON.stringify({ conversationId: 'conv-123' }));
    assert.equal(second.code, 0);
    assert.deepEqual(JSON.parse(second.stdout), {});

    // Updated roster -> injects updated message
    await writeFile(
      path.join(tmpDir, 'bots.json'),
      JSON.stringify({
        version: 1,
        bots: [
          {
            id: 'a-bot',
            name: 'A Bot',
            agent: 'pi',
            permissionMode: 'chat',
            routingPrompt: 'Updated chat prompt',
            enabled: true,
          },
        ],
      }),
    );
    const third = await runHook(tmpDir, JSON.stringify({ conversationId: 'conv-123' }));
    assert.equal(third.code, 0);
    const parsed3 = JSON.parse(third.stdout);
    assert.ok(parsed3.injectSteps[0].systemMessage.systemMessage.includes('Updated chat prompt'));

    // Disabling all bots notifies once then returns {}
    await writeFile(path.join(tmpDir, 'bots.json'), JSON.stringify({ version: 1, bots: [] }));
    const cleared = await runHook(tmpDir, JSON.stringify({ conversationId: 'conv-123' }));
    assert.equal(cleared.code, 0);
    assert.match(
      JSON.parse(cleared.stdout).injectSteps[0].systemMessage.systemMessage,
      /0 enabled bots/,
    );
    const afterCleared = await runHook(tmpDir, JSON.stringify({ conversationId: 'conv-123' }));
    assert.deepEqual(JSON.parse(afterCleared.stdout), {});
  });

  it('deduplicates off, settings error, empty and roster states and resumes each conversation', async () => {
    const settings = path.join(tmpDir, 'settings.json');
    const invoke = async (conversationId?: string) => {
      const { stdout } = await runHook(tmpDir, JSON.stringify({ conversationId }));
      return JSON.parse(stdout).injectSteps?.[0].systemMessage.systemMessage ?? '';
    };
    assert.equal(await invoke('empty'), '');
    await writeFile(path.join(tmpDir, 'bots.json'), JSON.stringify([{
      id: 'first', name: 'First', agent: 'codex', permissionMode: 'full',
      routingPrompt: 'Help', enabled: true,
    }]));
    assert.match(await invoke('roster'), /id: first/);
    await writeFile(settings, JSON.stringify({ version: 1, pluginEnabled: false }));
    for (const id of ['empty', 'roster', 'new']) {
      assert.match(await invoke(id), /disabled by the user.*directly in Antigravity/);
      assert.equal(await invoke(id), '');
    }
    assert.match(await invoke(), /disabled by the user/);
    assert.match(await invoke(), /disabled by the user/);

    await writeFile(settings, '{broken');
    assert.match(await invoke('empty'), /settings are unavailable/);
    assert.equal(await invoke('empty'), '');
    await writeFile(settings, JSON.stringify({ version: 1, pluginEnabled: true }));
    assert.match(await invoke('roster'), /enabled[\s\S]*id: first/);
    assert.equal(await invoke('roster'), '');
    await rm(path.join(tmpDir, 'bots.json'));
    assert.match(await invoke('empty'), /enabled again[\s\S]*0 enabled bots/);
    assert.equal(await invoke('empty'), '');
    assert.match(await invoke(), /enabled[\s\S]*0 enabled bots/);
  });

  it('keeps separate hook state for conversation IDs with the same sanitized or truncated name', async () => {
    await writeFile(path.join(tmpDir, 'settings.json'), '{"version":1,"pluginEnabled":false}');
    const prefix = 'x'.repeat(128);
    for (const conversationId of ['a/b', 'a?b', prefix + '1', prefix + '2']) {
      const payload = JSON.stringify({ conversationId });
      const first = await runHook(tmpDir, payload);
      assert.match(first.stdout, /disabled by the user/);
      const again = await runHook(tmpDir, payload);
      assert.deepEqual(JSON.parse(again.stdout), {});
    }
  });

  it('refreshes potentially stale conversations with legacy hook state when the roster is empty', async () => {
    const stateDir = path.join(tmpDir, '.hook-state');
    await mkdir(stateDir);
    for (const [legacyKey, digest, count] of [
      ['paused', 'OFF', 0],
      ['recent_roster', 'ON_ROSTER(fixture)', 1],
    ] as const) {
      await writeFile(path.join(stateDir, `${legacyKey}.json`), JSON.stringify({ digest, count }));
    }
    for (const conversationId of ['paused', 'recent/roster', 'recent?roster']) {
      const payload = JSON.stringify({ conversationId });
      const first = await runHook(tmpDir, payload);
      assert.match(first.stdout, /Resume selective ZeroGrok routing rules only when an enabled bot matches/);
      assert.match(first.stdout, /0 enabled bots.*Pause delegation/);
      assert.deepEqual(JSON.parse((await runHook(tmpDir, payload)).stdout), {});
    }
    const fresh = await runHook(tmpDir, '{"conversationId":"new-session"}');
    assert.deepEqual(JSON.parse(fresh.stdout), {});
  });

  it('falls back to session_id and ANTIGRAVITY_CONVERSATION_ID for deduplication', async () => {
    await writeFile(
      path.join(tmpDir, 'bots.json'),
      JSON.stringify({
        version: 1,
        bots: [
          {
            id: 'fallback-bot',
            name: 'Fallback Bot',
            agent: 'pi',
            permissionMode: 'plan',
            routingPrompt: 'Fallback test',
            enabled: true,
          },
        ],
      }),
    );

    const first = await runHook(tmpDir, JSON.stringify({ session_id: 'sess-xyz' }));
    assert.equal(first.code, 0);
    assert.ok(JSON.parse(first.stdout).injectSteps);

    const deduped = await runHook(tmpDir, '{}', { ANTIGRAVITY_CONVERSATION_ID: 'sess-xyz' });
    assert.equal(deduped.code, 0);
    assert.deepEqual(JSON.parse(deduped.stdout), {});
  });

  it('includes antigravity bots in roster and suppresses routing when ZEROGROK_CHILD_RUN=1', async () => {
    await writeFile(
      path.join(tmpDir, 'bots.json'),
      JSON.stringify({
        version: 1,
        bots: [
          {
            id: 'agy-worker',
            name: 'Agy Worker',
            agent: 'antigravity',
            permissionMode: 'agent',
            routingPrompt: 'Antigravity tasks',
            enabled: true,
          },
        ],
      }),
    );

    const normal = await runHook(tmpDir, JSON.stringify({ conversationId: 'conv-parent' }));
    assert.equal(normal.code, 0);
    const normalMsg: string = JSON.parse(normal.stdout).injectSteps[0].systemMessage.systemMessage;
    assert.match(normalMsg, /Current conversationId: conv-parent/);
    assert.match(normalMsg, /id: agy-worker \| name: Agy Worker \| agent: antigravity \| mode: agent/);

    const childFirst = await runHook(
      tmpDir,
      JSON.stringify({ conversationId: 'conv-child' }),
      { ZEROGROK_CHILD_RUN: '1' },
    );
    assert.equal(childFirst.code, 0);
    const childMsg: string = JSON.parse(childFirst.stdout).injectSteps[0].systemMessage.systemMessage;
    assert.match(childMsg, /ZeroGrok child execution active/);
    assert.ok(!childMsg.includes('agy-worker'));

    const childSecond = await runHook(
      tmpDir,
      JSON.stringify({ conversationId: 'conv-child' }),
      { ZEROGROK_CHILD_RUN: '1' },
    );
    assert.equal(childSecond.code, 0);
    assert.deepEqual(JSON.parse(childSecond.stdout), {});
  });

  it('records absolute workspacePath from stdin (including silent backfill on unchanged digest) without polluting on relative cwd or ZEROGROK_CHILD_RUN=1', async () => {
    const first = await runHook(tmpDir, JSON.stringify({ conversationId: 'conv-ws', cwd: 'relative/subpath' }));
    assert.equal(first.code, 0);
    assert.equal(readConversationWorkspace(tmpDir, 'conv-ws'), undefined);

    const hostWorkspace = path.join(tmpDir, 'projects', '测试');
    const second = await runHook(
      tmpDir,
      JSON.stringify({ conversationId: 'conv-ws', workspacePaths: [hostWorkspace] }),
    );
    assert.equal(second.code, 0);
    assert.deepEqual(JSON.parse(second.stdout), {}, 'Unchanged digest keeps stdout deduplicated');
    assert.equal(readConversationWorkspace(tmpDir, 'conv-ws'), hostWorkspace);

    const child = await runHook(
      tmpDir,
      JSON.stringify({ conversationId: 'conv-ws', cwd: path.join(tmpDir, 'child-sandbox') }),
      { ZEROGROK_CHILD_RUN: '1' },
    );
    assert.equal(child.code, 0);
    assert.equal(readConversationWorkspace(tmpDir, 'conv-ws'), hostWorkspace);
  });

  it('stays synchronous without contacting LS and preserves pre-existing hook-state title', async () => {
    let hits = 0;
    const server = http.createServer((_req, res) => {
      hits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ conversations: [] }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');

    try {
      const stateDir = path.join(tmpDir, '.hook-state');
      await mkdir(stateDir, { recursive: true });
      await writeFile(
        path.join(stateDir, conversationHookStateFileName('conv-keep-title')),
        JSON.stringify({ digest: 'ON_EMPTY', count: 0, title: '  Preserved\nTitle  ' }),
        'utf8',
      );
      await writeFile(
        path.join(tmpDir, 'bots.json'),
        JSON.stringify({
          version: 1,
          bots: [
            {
              id: 'worker-bot',
              name: 'Worker Bot',
              agent: 'pi',
              permissionMode: 'plan',
              routingPrompt: 'Test routing',
              enabled: true,
            },
          ],
        }),
      );

      const hostWs = path.join(tmpDir, 'repo');
      const res = await runHook(
        tmpDir,
        JSON.stringify({ conversationId: 'conv-keep-title', workspacePaths: [hostWs] }),
        {
          ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${addr.port}`,
          ANTIGRAVITY_CSRF_TOKEN: 'unused-token',
        },
      );
      assert.equal(res.code, 0);
      assert.equal(res.stderr, '');
      assert.equal(hits, 0, 'PreInvocation hook must not issue async LS requests');
      assert.equal(readConversationTitle(tmpDir, 'conv-keep-title'), 'Preserved Title');
      assert.equal(readConversationWorkspace(tmpDir, 'conv-keep-title'), hostWs);

      const childRes = await runHook(
        tmpDir,
        JSON.stringify({ conversationId: 'conv-keep-title' }),
        { ZEROGROK_CHILD_RUN: '1' },
      );
      assert.equal(childRes.code, 0);
      assert.equal(readConversationTitle(tmpDir, 'conv-keep-title'), 'Preserved Title');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('includes extra_models and multi-model policy in roster when configured while remaining compatible with single-model bots', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    await store.createBot({
      id: 'reviewer',
      name: 'Code Reviewer',
      agent: 'antigravity',
      model: 'gemini-4-carbon-high',
      extraModels: [
        { agent: 'codex', model: 'gpt-6.1-terra', reasoningEffort: 'xhigh', contextWindow: '200k' },
        { agent: 'pi' },
      ],
      routingPrompt: 'Review code',
      permissionMode: 'plan',
    });

    const res = await runHook(tmpDir, JSON.stringify({ conversationId: 'conv-extra-models' }));
    assert.equal(res.code, 0);
    const out = JSON.parse(res.stdout) as { injectSteps?: Array<{ systemMessage?: { systemMessage?: string } }> };
    const msg = out.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
    assert.match(msg, /extra_models: codex\/gpt-6\.1-terra \(xhigh, 200k\), pi\/default/);
    assert.match(msg, /Multi-model policy: normal tasks MUST run single-model/);
  });
});
