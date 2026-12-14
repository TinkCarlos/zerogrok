import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { describe, it } from 'node:test';
import { codexAdapter } from '../../../src/adapters/codex.ts';
import { piAdapter } from '../../../src/adapters/pi.ts';
import { WarmRpcPool } from '../../../src/mcp/warm-pool.ts';
import type { BotConfig } from '../../../src/shared/types.ts';

function makeBot(agent: 'codex' | 'pi', overrides: Partial<BotConfig> = {}): BotConfig {
  const now = new Date().toISOString();
  return {
    id: `${agent}-warm`,
    name: `Warm ${agent}`,
    agent,
    routingPrompt: 'Route',
    permissionMode: 'plan',
    enabled: true,
    warmPool: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('WarmRpcPool & Model B sessionPersistence / resume', () => {
  it('reuses codex app-server across turns, enforces plan approval denial, scrubs env, and disposes cleanly', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'zg-warm-codex-'));
    const prevAnthropic = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'sk-ant-should-be-scrubbed';
    try {
      const mockCodex = path.join(tmpDir, 'mock-codex.mjs');
      await writeFile(
        mockCodex,
        `#!/usr/bin/env node
let turnCount = 0;
let buf = '';
process.stdin.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  const lines = buf.split('\\n');
  buf = lines.pop() ?? '';
  for (const raw of lines) {
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }) + '\\n');
    } else if (msg.method === 'thread/start') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-1' } } }) + '\\n');
    } else if (msg.method === 'turn/start') {
      turnCount += 1;
      const tid = 'turn-' + turnCount;
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: tid } } }) + '\\n');
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'turn/started', params: { turn: { id: tid } } }) + '\\n');
      if (turnCount === 1) {
        const leaked = Boolean(process.env.ANTHROPIC_API_KEY);
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          method: 'item/agentMessage/delta',
          params: { delta: 'pid=' + process.pid + ';turn=1;leaked=' + leaked }
        }) + '\\n');
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { usage: { input_tokens: 10, output_tokens: 5 } } }) + '\\n');
      } else {
        // Turn 2 asks for file change approval -> plan mode must decline!
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: 777,
          method: 'item/fileChange/requestApproval',
          params: { itemId: 'fc-1' }
        }) + '\\n');
        setTimeout(() => {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { usage: { input_tokens: 12, output_tokens: 4 } } }) + '\\n');
        }, 20);
      }
    }
  }
});
`,
      );
      await chmod(mockCodex, 0o755);

      const pool = new WarmRpcPool({ codexCmd: mockCodex, codexIdleTtlMs: 250 });
      const bot = makeBot('codex', { permissionMode: 'plan' });

      const r1 = await pool.executeTurn(bot, { task: 'Turn 1', cwd: tmpDir });
      assert.ok(r1 !== null);
      assert.equal(r1.exitCode, 0);
      assert.ok(r1.stdout.includes('turn=1;leaked=false'));
      assert.equal(pool.size(), 1);

      const r2 = await pool.executeTurn(bot, { task: 'Turn 2', cwd: tmpDir });
      assert.ok(r2 !== null);
      assert.equal(r2.exitCode, 1, 'plan mode approval decline must yield non-zero exitCode');
      assert.ok(r2.stdout.includes('"status":"declined"'), 'Codex plan decline must emit declined item');

      // Idle TTL eviction cleans up pooled worker automatically.
      await delay(380);
      assert.equal(pool.size(), 0);
      pool.disposeAll();
    } finally {
      if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevAnthropic;
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('reuses pi --mode rpc across turns and supports abort + disposeAll', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'zg-warm-pi-'));
    const mockPi = path.join(tmpDir, 'mock-pi.mjs');
    const pool = new WarmRpcPool({ piCmd: mockPi, piIdleTtlMs: 60_000 });
    try {
      await writeFile(
        mockPi,
        `#!/usr/bin/env node
let buf = '';
let count = 0;
process.stdin.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  const lines = buf.split('\\n');
  buf = lines.pop() ?? '';
  for (const raw of lines) {
    if (!raw.trim()) continue;
    const msg = JSON.parse(raw);
    if (msg.type === 'get_state') {
      process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', command: 'get_state', success: true, data: {} }) + '\\n');
    } else if (msg.type === 'prompt') {
      count += 1;
      process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', command: 'prompt', success: true }) + '\\n');
      if (msg.message.includes('HANG')) return;
      process.stdout.write(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'pi-turn-' + count }] }, args: process.argv.slice(2) }) + '\\n');
      process.stdout.write(JSON.stringify({ type: 'agent_end' }) + '\\n');
    } else if (msg.type === 'abort') {
      process.stdout.write(JSON.stringify({ id: msg.id, type: 'response', command: 'abort', success: true }) + '\\n');
    }
  }
});
`,
      );
      await chmod(mockPi, 0o755);

      const bot = makeBot('pi', { permissionMode: 'agent' });

      const r1 = await pool.executeTurn(bot, { task: 'First', cwd: tmpDir });
      assert.equal(r1?.exitCode, 0);
      assert.ok(r1?.stdout.includes('pi-turn-1'));
      assert.match(r1.stdout, /"--no-approve"/);
      assert.doesNotMatch(r1.stdout, /"--no-extensions"/);

      const r2 = await pool.executeTurn(bot, { task: 'Second', cwd: tmpDir });
      assert.equal(r2?.exitCode, 0);
      assert.ok(r2?.stdout.includes('pi-turn-2'));
      assert.equal(pool.size(), 1);

      const ac = new AbortController();
      const p3 = pool.executeTurn(bot, { task: 'HANG', cwd: tmpDir, signal: ac.signal });
      setTimeout(() => ac.abort(), 30);
      const r3 = await p3;
      assert.equal(r3?.exitCode, null);
      assert.equal(pool.size(), 0);
    } finally {
      pool.disposeAll();
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('builds sessionPersistence and buildResumeInvocation args for codex and pi', () => {
    const now = new Date().toISOString();
    const codexBot = {
      id: 'c-persist',
      name: 'Codex Persist',
      agent: 'codex' as const,
      routingPrompt: 'Route',
      permissionMode: 'agent' as const,
      enabled: true,
      sessionPersistence: true,
      createdAt: now,
      updatedAt: now,
    };
    const codexInit = codexAdapter.buildInvocation(codexBot, { task: 'Start', cwd: '/tmp/w' });
    assert.ok(!codexInit.args.includes('--ephemeral'));
    const codexResume = codexAdapter.buildResumeInvocation!(codexBot, {
      task: 'Continue',
      cwd: '/tmp/w',
      sessionId: 'thr-abc',
    });
    assert.equal(codexResume.args[0], 'exec');
    assert.equal(codexResume.args[1], 'resume');
    assert.equal(codexResume.args[2], 'thr-abc');

    const piBot = {
      id: 'pi-persist',
      name: 'Pi Persist',
      agent: 'pi' as const,
      routingPrompt: 'Route',
      permissionMode: 'plan' as const,
      enabled: true,
      sessionPersistence: true,
      createdAt: now,
      updatedAt: now,
    };
    const piInit = piAdapter.buildInvocation(piBot, { task: 'Start', cwd: '/tmp/w' });
    assert.ok(piInit.args.includes('--session-dir'));
    assert.ok(!piInit.args.includes('--no-session'));
    const piResume = piAdapter.buildResumeInvocation!(piBot, {
      task: 'Continue',
      cwd: '/tmp/w',
      sessionId: 'sess-xyz',
    });
    assert.ok(piResume.args.includes('--session-dir'));
    assert.ok(piResume.args.includes('--session'));
    assert.ok(piResume.args.includes('sess-xyz'));

    // WarmRpcPool must exclude pi chat/plan/ask modes so pi-ask-guard always runs.
    assert.equal(
      WarmRpcPool.isEligible(makeBot('pi', { permissionMode: 'chat' }), { hasMcpBridge: false, useZerogrokd: false }),
      false,
    );
    assert.equal(
      WarmRpcPool.isEligible(makeBot('pi', { permissionMode: 'plan' }), { hasMcpBridge: false, useZerogrokd: false }),
      false,
    );
    assert.equal(
      WarmRpcPool.isEligible(makeBot('pi', { permissionMode: 'agent' }), { hasMcpBridge: false, useZerogrokd: false }),
      true,
    );
  });

  it('removes abort listener on failed turn/start so stale signal cannot evict replacement worker', async (t) => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agb-warm-abort-'));
    t.after(async () => rm(tmpDir, { recursive: true, force: true }));

    const mockCodex = path.join(tmpDir, 'mock-codex-fail-once');
    const spawnLog = path.join(tmpDir, 'spawns.log');
    await writeFile(
      mockCodex,
      `#!/usr/bin/env node
const fs = require('node:fs');
const readline = require('node:readline');
fs.appendFileSync(${JSON.stringify(spawnLog)}, 'spawn\\n');
const count = fs.readFileSync(${JSON.stringify(spawnLog)}, 'utf8').trim().split('\\n').length;
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { ok: true } }));
  } else if (msg.method === 'thread/start') {
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'thr-' + count } } }));
  } else if (msg.method === 'turn/start') {
    if (count === 1) {
      console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'turn start failed' } }));
      return;
    }
    console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn-' + count } } }));
    console.log(JSON.stringify({ jsonrpc: '2.0', method: 'turn/started', params: { turn: { id: 'turn-' + count } } }));
    setTimeout(() => {
      console.log(JSON.stringify({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'healthy-reply' } }));
      console.log(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { usage: { input_tokens: 10, output_tokens: 5 } } }));
    }, 20);
  }
});
`,
      { mode: 0o755 },
    );

    const pool = new WarmRpcPool({ codexCmd: mockCodex, codexIdleTtlMs: 30_000 });
    t.after(async () => pool.disposeAll());
    const bot = makeBot('codex');

    const ac1 = new AbortController();
    const res1 = await pool.executeTurn(bot, { task: 'fail turn 1', cwd: tmpDir, signal: ac1.signal });
    assert.equal(res1?.exitCode, 1);

    // Respawn healthy worker under the same pool key.
    const res2 = await pool.executeTurn(bot, { task: 'succeed turn 2', cwd: tmpDir });
    assert.equal(res2?.exitCode, 0);
    assert.ok(res2?.stdout.includes('healthy-reply'));
    assert.equal(pool.size(), 1);

    // Aborting turn 1's stale signal must NOT evict turn 2's healthy worker.
    ac1.abort();
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(pool.size(), 1, 'stale turn-1 abort signal must not evict replacement worker');

    // Calling executeTurn with an already-aborted signal must settle promptly and evict worker.
    const preAborted = new AbortController();
    preAborted.abort();
    const res3 = await pool.executeTurn(bot, { task: 'pre-aborted', cwd: tmpDir, signal: preAborted.signal });
    assert.equal(res3?.exitCode, null);
    assert.match(res3?.stderr ?? '', /aborted/i);
    assert.equal(pool.size(), 0, 'pre-aborted turn must settle and evict worker without hanging');
  });

  it('excludes unsupported cliCommand/extraArgs/Codex tuning and terminates spawning worker on disposeAll during handshake', async (t) => {
    assert.equal(
      WarmRpcPool.isEligible(makeBot('codex', { cliCommand: '/custom/codex' }), { hasMcpBridge: false, useZerogrokd: false }),
      false,
    );
    assert.equal(
      WarmRpcPool.isEligible(makeBot('pi', { permissionMode: 'agent', extraArgs: ['--thinking', 'low'] }), { hasMcpBridge: false, useZerogrokd: false }),
      false,
    );
    assert.equal(
      WarmRpcPool.isEligible(makeBot('codex', { reasoningEffort: 'high' }), { hasMcpBridge: false, useZerogrokd: false }),
      false,
    );

    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agb-warm-dispose-'));
    t.after(async () => rm(tmpDir, { recursive: true, force: true }));
    const pidFile = path.join(tmpDir, 'child.pid');
    const mockStalledCodex = path.join(tmpDir, 'mock-codex-hang');
    await writeFile(
      mockStalledCodex,
      `#!/usr/bin/env node
const fs = require('node:fs');
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');
setInterval(() => {}, 1000);
`,
      { mode: 0o755 },
    );

    const pool = new WarmRpcPool({ codexCmd: mockStalledCodex, initTimeoutMs: 5_000 });
    const turnP = pool.executeTurn(makeBot('codex'), { task: 'hang init', cwd: tmpDir });
    let childPid = 0;
    for (let i = 0; i < 40; i += 1) {
      try {
        childPid = Number((await import('node:fs/promises').then((m) => m.readFile(pidFile, 'utf8'))).trim());
        if (childPid > 0) break;
      } catch {
        // retry
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(childPid > 0, 'child must have spawned before disposeAll');

    pool.disposeAll();
    const turnRes = await turnP;
    assert.equal(turnRes, null, 'disposeAll during handshake must settle executeTurn as null');
    assert.equal(pool.size(), 0);

    let alive = true;
    for (let i = 0; i < 30; i += 1) {
      try {
        process.kill(childPid, 0);
        await new Promise((r) => setTimeout(r, 20));
      } catch {
        alive = false;
        break;
      }
    }
    assert.equal(alive, false, 'spawning child process must be killed by disposeAll');
  });
});
