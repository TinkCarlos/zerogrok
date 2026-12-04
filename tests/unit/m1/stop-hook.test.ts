import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { conversationCancelSignalFileName } from '../../../src/shared/plugin-data.ts';
import { BotStore } from '../../../src/store/bot-store.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const STOP_HOOK_PATH = path.join(REPO_ROOT, 'dist/hooks/stop.mjs');

function runStopHook(
  stdinPayload: unknown,
  opts: { dataDir: string; extraEnv?: Record<string, string | undefined> },
) {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    AGENT_BOTS_DATA_DIR: opts.dataDir,
    ...opts.extraEnv,
  };
  delete env.ZEROGROK_CHILD_RUN;
  if (opts.extraEnv && 'ZEROGROK_CHILD_RUN' in opts.extraEnv && opts.extraEnv.ZEROGROK_CHILD_RUN !== undefined) {
    env.ZEROGROK_CHILD_RUN = opts.extraEnv.ZEROGROK_CHILD_RUN;
  }
  return spawnSync(process.execPath, [STOP_HOOK_PATH], {
    input: typeof stdinPayload === 'string' ? stdinPayload : JSON.stringify(stdinPayload),
    env,
    encoding: 'utf8',
    timeout: 4_000,
  });
}

describe('Stop Hook (dist/hooks/stop.mjs)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agb-stop-hook-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('ignores non-cancel Stop reasons like NO_TOOL_CALL and ignores ZEROGROK_CHILD_RUN=1', () => {
    const convId = 'conv-stop-noop';
    const signalPath = path.join(tmpDir, '.hook-state', conversationCancelSignalFileName(convId));

    const normalRes = runStopHook(
      { conversationId: convId, terminationReason: 'NO_TOOL_CALL' },
      { dataDir: tmpDir },
    );
    assert.equal(normalRes.status, 0);
    assert.equal(normalRes.stdout.trim(), '{}');
    assert.equal(existsSync(signalPath), false);

    const childRes = runStopHook(
      { conversationId: convId, terminationReason: 'USER_CANCELED' },
      { dataDir: tmpDir, extraEnv: { ZEROGROK_CHILD_RUN: '1' } },
    );
    assert.equal(childRes.status, 0);
    assert.equal(childRes.stdout.trim(), '{}');
    assert.equal(existsSync(signalPath), false);
  });

  it('writes cancel signal file and kills matching conversation process on USER_CANCELED without touching other conversations', {
    skip: process.platform === 'win32',
    timeout: 8_000,
  }, async (t) => {
    const convA = 'conv-hook-a';
    const convB = 'conv-hook-b';

    const procA = spawn(process.execPath, ['-e', "console.log('A'); setInterval(() => {}, 1000);"], {
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const procB = spawn(process.execPath, ['-e', "console.log('B'); setInterval(() => {}, 1000);"], {
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    t.after(() => {
      for (const pid of [procA.pid, procB.pid]) {
        if (pid) {
          try { process.kill(-pid, 'SIGKILL'); } catch {}
        }
      }
    });
    await Promise.all([
      new Promise<void>((resolve) => procA.stdout?.once('data', () => resolve())),
      new Promise<void>((resolve) => procB.stdout?.once('data', () => resolve())),
    ]);

    const cwdA = path.join(tmpDir, 'cwd-a');
    const cwdB = path.join(tmpDir, 'cwd-b');
    await Promise.all([mkdir(cwdA), mkdir(cwdB)]);

    const store = new BotStore({ dataDir: tmpDir });
    await store.createBot({
      id: 'hook-worker',
      name: 'Hook Worker',
      agent: 'pi',
      permissionMode: 'full',
      routingPrompt: 'Worker',
    });
    await store.appendRun({
      runId: '11111111-1111-4111-8111-111111111111',
      conversationId: convA,
      botId: 'hook-worker',
      botName: 'Hook Worker',
      agent: 'pi',
      permissionMode: 'full',
      cwd: cwdA,
      task: 'task A',
      status: 'running',
      pid: procA.pid,
      exitCode: null,
      output: '',
      commandPreview: 'node',
      startedAt: new Date().toISOString(),
    });
    await store.appendRun({
      runId: '22222222-2222-4222-8222-222222222222',
      conversationId: convB,
      botId: 'hook-worker',
      botName: 'Hook Worker',
      agent: 'pi',
      permissionMode: 'full',
      cwd: cwdB,
      task: 'task B',
      status: 'running',
      pid: procB.pid,
      exitCode: null,
      output: '',
      commandPreview: 'node',
      startedAt: new Date().toISOString(),
    });

    const res = runStopHook(
      { conversationId: convA, terminationReason: 'EXECUTOR_TERMINATION_REASON_USER_CANCELED' },
      { dataDir: tmpDir },
    );
    assert.equal(res.status, 0);
    assert.equal(res.stdout.trim(), '{}');

    const signalPath = path.join(tmpDir, '.hook-state', conversationCancelSignalFileName(convA));
    assert.equal(existsSync(signalPath), true);
    const signalJson = JSON.parse(await readFile(signalPath, 'utf8')) as {
      conversationId: string;
      reason: string;
    };
    assert.equal(signalJson.conversationId, convA);
    assert.equal(signalJson.reason, 'user_canceled');

    const deadline = Date.now() + 2_000;
    let aliveA = true;
    while (Date.now() < deadline) {
      try {
        process.kill(procA.pid!, 0);
        await new Promise((r) => setTimeout(r, 30));
      } catch {
        aliveA = false;
        break;
      }
    }
    assert.equal(aliveA, false, 'convA process must be terminated immediately by Stop hook');

    let aliveB = true;
    try {
      process.kill(procB.pid!, 0);
    } catch {
      aliveB = false;
    }
    assert.equal(aliveB, true, 'convB process must remain untouched');
  });
});
