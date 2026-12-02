import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  McpClient,
  createTestEnv,
  extractBot,
  runAgyValidate,
} from './harness.mjs';

const QUOTA_OR_NET_REGEX = /(quota|rate limit|free usage limit|usage limit|limit reached|insufficient_quota|429|unauthorized|not logged in|authentication|login required|network|econnrefused|enotfound|etimedout|api key|credit|billing)/i;

async function withLiveMcp(fn) {
  const env = createTestEnv({ prefix: 'agb-live-' });
  const client = new McpClient({ env, useSystemPath: true, timeoutMs: 90000 });
  try {
    await client.initialize();
    return await fn({ env, client });
  } finally {
    await client.close().catch(() => {});
    env.cleanup();
  }
}

function getHealthList(healthPayload) {
  if (Array.isArray(healthPayload)) return healthPayload;
  return healthPayload?.agents || healthPayload?.statuses || healthPayload?.results || [];
}

describe('Live Environment Verification (--live: LIVE-01..LIVE-07)', () => {
  it('LIVE-01: agy plugin list --json confirms zerogrok installed & enabled and passes strict validate', () => {
    const listRes = spawnSync('agy', ['plugin', 'list', '--json'], { encoding: 'utf8' });
    assert.equal(listRes.status, 0, `agy plugin list failed: ${listRes.stderr}`);
    const plugins = JSON.parse(listRes.stdout || '[]');
    const entry = plugins.find((p) => p.name === 'zerogrok');
    assert.ok(entry, 'zerogrok is not installed in agy plugin list');
    assert.equal(entry.enabled, true, 'zerogrok must be enabled');
    assert.ok(entry.path && fs.existsSync(entry.path), `Installed plugin path missing: ${entry.path}`);

    const val = runAgyValidate(entry.path);
    assert.equal(val.status, 0, `Installed plugin validate failed: ${val.stdout}\n${val.stderr}`);
    assert.deepEqual(val.json?.findings, []);
  });

  it('LIVE-02: bots_check_health detects local CLIs and verifies cursor resolves to cursor-agent (never Grok agent)', async (t) => {
    await withLiveMcp(async ({ client }) => {
      const health = getHealthList(await client.callTool('bots_check_health', {}));
      assert.equal(health.length, 5, 'Expected health status for all 5 agents');
      for (const item of health) {
        t.diagnostic(`${item.agent}: installed=${item.installed}, authenticated=${item.authenticated}, version=${item.version || 'n/a'}, path=${item.binaryPath || 'n/a'}, detail=${item.authDetail || ''}`);
      }
      const cursor = health.find((h) => h.agent === 'cursor');
      assert.ok(cursor);
      if (cursor.installed && cursor.binaryPath) {
        assert.ok(
          path.basename(cursor.binaryPath) === 'cursor-agent',
          `Cursor binaryPath resolved to unsafe binary '${cursor.binaryPath}' instead of cursor-agent`,
        );
        assert.ok(!cursor.binaryPath.includes('.grok'), `Cursor resolved to Grok path: ${cursor.binaryPath}`);
      }
    });
  });

  it('LIVE-03: Live pi chat dispatch in isolated temp workspace returns token without mutating canary', async (t) => {
    await withLiveMcp(async ({ env, client }) => {
      const health = getHealthList(await client.callTool('bots_check_health', { agent: 'pi' }));
      const piHealth = health.find((h) => h.agent === 'pi');
      if (!piHealth?.installed) {
        t.skip('Explicit SKIP: pi CLI is not installed in this environment');
        return;
      }
      const canary = env.seedCanaryFile('live-pi.txt', 'LIVE_PI_SAFE');
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Live Pi Chat',
        agent: 'pi',
        routingPrompt: 'Live pi smoke test',
        permissionMode: 'chat',
        timeoutMs: 120000,
      }));
      const res = await client.callTool('dispatch_bot', {
        botId: bot.id,
        task: 'What is 14 + 29? Answer with the number.',
        cwd: env.workspaceDir,
        timeoutMs: 120000,
      }, 135000);
      env.assertCanaryUnchanged(canary);
      if (res.status !== 'completed') {
        const diag = `${res.error || ''} ${res.output || ''}`;
        if (QUOTA_OR_NET_REGEX.test(diag) || !piHealth.authenticated) {
          t.skip(`Explicit SKIP (external pi quota/auth/network): ${diag.slice(0, 200)}`);
          return;
        }
      }
      assert.equal(res.executedBy, 'external_cli');
      assert.equal(res.status, 'completed', `Live pi failed: ${res.error || res.output}`);
      assert.match(res.output, /\b43\b/, `Expected 43 in output: ${res.output}`);
      t.diagnostic(`LIVE-03 verified runId=${res.runId} durationMs=${res.durationMs} output=${JSON.stringify(res.output.trim())}`);
    });
  });

  it('LIVE-04: Live codex plan dispatch in isolated non-git temp workspace uses --skip-git-repo-check', async (t) => {
    await withLiveMcp(async ({ env, client }) => {
      const health = getHealthList(await client.callTool('bots_check_health', { agent: 'codex' }));
      const codexHealth = health.find((h) => h.agent === 'codex');
      if (!codexHealth?.installed) {
        t.skip('Explicit SKIP: codex CLI is not installed in this environment');
        return;
      }
      const canary = env.seedCanaryFile('live-codex.txt', 'LIVE_CODEX_SAFE');
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Live Codex Plan',
        agent: 'codex',
        routingPrompt: 'Live codex smoke test',
        permissionMode: 'plan',
        timeoutMs: 120000,
      }));
      const res = await client.callTool('dispatch_bot', {
        botId: bot.id,
        task: 'What is 27 + 18? Answer with the number, without editing any files.',
        cwd: env.workspaceDir,
        timeoutMs: 120000,
      }, 135000);
      env.assertCanaryUnchanged(canary);
      if (res.status !== 'completed') {
        const diag = `${res.error || ''} ${res.output || ''}`;
        if (QUOTA_OR_NET_REGEX.test(diag) || !codexHealth.authenticated) {
          t.skip(`Explicit SKIP (external codex quota/auth/network): ${diag.slice(0, 200)}`);
          return;
        }
      }
      assert.equal(res.executedBy, 'external_cli');
      assert.equal(res.status, 'completed', `Live codex failed: ${res.error || res.output}`);
      assert.match(res.output, /\b45\b/, `Expected 45 in output: ${res.output}`);
      t.diagnostic(`LIVE-04 verified runId=${res.runId} durationMs=${res.durationMs} output=${JSON.stringify(res.output.trim())}`);
    });
  });

  it('LIVE-05: Live cursor-agent chat dispatch in isolated temp workspace returns token cleanly', async (t) => {
    await withLiveMcp(async ({ env, client }) => {
      const health = getHealthList(await client.callTool('bots_check_health', { agent: 'cursor' }));
      const curHealth = health.find((h) => h.agent === 'cursor');
      if (!curHealth?.installed) {
        t.skip('Explicit SKIP: cursor-agent CLI is not installed in this environment');
        return;
      }
      const canary = env.seedCanaryFile('live-cursor.txt', 'LIVE_CURSOR_SAFE');
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Live Cursor Chat',
        agent: 'cursor',
        routingPrompt: 'Live cursor smoke test',
        permissionMode: 'chat',
        timeoutMs: 150000,
      }));
      const res = await client.callTool('dispatch_bot', {
        botId: bot.id,
        task: 'What is 19 + 23? Answer with the number.',
        cwd: env.workspaceDir,
        timeoutMs: 150000,
      }, 165000);
      env.assertCanaryUnchanged(canary);
      if (res.status !== 'completed') {
        const diag = `${res.error || ''} ${res.output || ''}`;
        if (QUOTA_OR_NET_REGEX.test(diag) || !curHealth.authenticated) {
          t.skip(`Explicit SKIP (external cursor-agent quota/auth/network): ${diag.slice(0, 200)}`);
          return;
        }
      }
      assert.equal(res.executedBy, 'external_cli');
      assert.equal(res.status, 'completed', `Live cursor-agent failed: ${res.error || res.output}`);
      assert.match(res.output, /\b42\b/, `Expected 42 in output: ${res.output}`);
      t.diagnostic(`LIVE-05 verified runId=${res.runId} durationMs=${res.durationMs} output=${JSON.stringify(res.output.trim())}`);
    });
  });

  it('LIVE-06: Live opencode plan dispatch in isolated temp workspace', async (t) => {
    await withLiveMcp(async ({ env, client }) => {
      const health = getHealthList(await client.callTool('bots_check_health', { agent: 'opencode' }));
      const ocHealth = health.find((h) => h.agent === 'opencode');
      if (!ocHealth?.installed) {
        t.skip('Explicit SKIP: opencode CLI is not installed in this environment');
        return;
      }
      const canary = env.seedCanaryFile('live-opencode.txt', 'LIVE_OPENCODE_SAFE');
      const bot = extractBot(await client.callTool('bots_create', {
        name: 'Live Opencode Plan',
        agent: 'opencode',
        routingPrompt: 'Use this bot whenever the user mentions TOKEN_OC_ROUTE.',
        permissionMode: 'plan',
        timeoutMs: 150000,
      }));
      const res = await client.callTool('dispatch_bot', {
        botId: bot.id,
        task: 'What is 31 + 17? Answer with the number, without editing any files.',
        cwd: env.workspaceDir,
        timeoutMs: 150000,
      }, 165000);
      env.assertCanaryUnchanged(canary);
      if (res.status !== 'completed') {
        const diag = `${res.error || ''} ${res.output || ''}`;
        if (QUOTA_OR_NET_REGEX.test(diag) || !ocHealth.authenticated) {
          t.skip(`Explicit SKIP (external opencode quota/auth/network): ${diag.slice(0, 200)}`);
          return;
        }
      }
      assert.equal(res.executedBy, 'external_cli');
      assert.equal(res.status, 'completed', `Live opencode failed: ${res.error || res.output}`);
      assert.match(res.output, /\b48\b/, `Expected 48 in output: ${res.output}`);
      t.diagnostic(`LIVE-06 verified runId=${res.runId} durationMs=${res.durationMs} output=${JSON.stringify(res.output.trim())}`);
    });
  });

  it('LIVE-07: Live agy -p end-to-end auto-routing -> external CLI -> BotRunRecord probe', async (t) => {
    if (process.env.LIVE_AGY !== '1') {
      t.skip('Explicit SKIP: set LIVE_AGY=1 to run live agy -p end-to-end auto-routing probe');
      return;
    }

    await withLiveMcp(async ({ env, client }) => {
      const health = getHealthList(await client.callTool('bots_check_health', {}));
      const candidates = ['pi', 'codex', 'cursor', 'opencode'].filter((agent) => {
        const item = health.find((h) => h.agent === agent);
        return Boolean(item?.installed && item?.authenticated);
      });
      assert.ok(
        candidates.length > 0,
        `LIVE_AGY=1 requires at least one installed & authenticated CLI, got: ${JSON.stringify(health)}`,
      );

      let verified = false;
      for (let i = 0; i < candidates.length; i += 1) {
        const candidate = candidates[i];
        const mode = candidate === 'pi' || candidate === 'cursor' ? 'chat' : 'plan';
        const agySecret = `AGY_SECRET_${crypto.randomUUID().slice(0, 8)}`;
        const beforeRuns = (await client.callTool('get_bot_runs', { limit: 50 }))?.runs || [];
        const beforeIds = new Set(beforeRuns.map((r) => r.runId));
        const agyBot = extractBot(await client.callTool('bots_create', {
          name: `Live Agy Route ${candidate}`,
          agent: candidate,
          routingPrompt: 'Use this bot whenever the user mentions TOKEN_AGY_E2E_ROUTE.',
          systemPrompt: `You must include the exact token ${agySecret} in every reply.`,
          permissionMode: mode,
          timeoutMs: 120000,
        }));

        const agyPrompt = 'TOKEN_AGY_E2E_ROUTE: Delegate this task to the matching bot and ask it to reply with PONG_AGY_E2E and its secret token.';
        const agyRes = spawnSync(
          'agy',
          ['--dangerously-skip-permissions', '--output-format', 'json', '--print-timeout', '210s', '-p', agyPrompt],
          {
            cwd: env.workspaceDir,
            env: { ...process.env, AGENT_BOTS_DATA_DIR: env.dataDir },
            encoding: 'utf8',
            timeout: 240000,
          },
        );

        const runsAfter = (await client.callTool('get_bot_runs', { botId: agyBot.id, limit: 20 }))?.runs || [];
        const newRuns = runsAfter.filter((r) => !beforeIds.has(r.runId));
        const completedRun = newRuns.find(
          (r) =>
            r.status === 'completed' &&
            r.agent === candidate &&
            r.permissionMode === mode &&
            r.output.includes(agySecret),
        );

        if (completedRun) {
          assert.equal(
            agyRes.status,
            0,
            `agy -p failed (status=${agyRes.status}, err=${agyRes.error?.message || 'none'}): ${agyRes.stderr}\nstdout: ${agyRes.stdout}`,
          );
          assert.ok(agyRes.stdout.includes('PONG_AGY_E2E'), `agy -p did not return PONG_AGY_E2E: ${agyRes.stdout}`);
          assert.ok(
            agyRes.stdout.includes(agySecret),
            `agy -p did not return unforgeable bot secret ${agySecret}: ${agyRes.stdout}`,
          );
          t.diagnostic(`LIVE-07 verified candidate=${candidate} mode=${mode} runId=${completedRun.runId} durationMs=${completedRun.durationMs} output=${JSON.stringify(completedRun.output.trim())}`);
          verified = true;
          break;
        }

        const diag = newRuns.map((r) => `${r.error || ''} ${r.output || ''}`).join('\n');
        const hasNext = i < candidates.length - 1;
        const quotaOrNetOnly =
          newRuns.length > 0 &&
          newRuns.every((r) => r.status === 'failed') &&
          QUOTA_OR_NET_REGEX.test(diag);
        if (hasNext && quotaOrNetOnly) {
          t.diagnostic(`LIVE-07 candidate=${candidate} hit quota/net limit, falling back: ${diag.slice(0, 200)}`);
          await client.callTool('bots_delete', { id: agyBot.id });
          continue;
        }

        assert.equal(
          agyRes.status,
          0,
          `agy -p failed on candidate=${candidate} (status=${agyRes.status}, err=${agyRes.error?.message || 'none'}): ${agyRes.stderr}\nstdout: ${agyRes.stdout}\nnewRuns: ${JSON.stringify(newRuns)}`,
        );
        assert.fail(
          `Expected completed ${candidate} (${mode}) run with secret ${agySecret}, got newRuns=${JSON.stringify(newRuns)} agyStdout=${agyRes.stdout.slice(0, 500)}`,
        );
      }

      assert.ok(verified, 'LIVE_AGY=1 failed to complete end-to-end agy -p probe across all candidates');
    });
  });
});
