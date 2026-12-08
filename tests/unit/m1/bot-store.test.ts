import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, readlink, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  CONVERSATION_TITLES_CACHE_FILE,
  conversationHookStateFileName,
  resolveEffectivePluginSettings,
} from '../../../src/shared/plugin-data.ts';
import type { AgentOptionsCatalog, BotRunRecord } from '../../../src/shared/types.ts';
import { BotStore, RunAdmissionError } from '../../../src/store/bot-store.ts';

describe('BotStore', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agent-bots-store-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('persists CRUD across reloads and supports clearing optional fields', async () => {
    const store1 = new BotStore({ dataDir: tmpDir });
    const created = await store1.createBot({
      name: 'Codex Builder',
      agent: 'codex',
      model: 'gpt-5-codex',
      contextWindow: '872000',
      reasoningEffort: 'xhigh',
      speedMode: 'priority',
      routingPrompt: 'Delegate backend coding tasks',
      systemPrompt: 'Write concise tests',
      permissionMode: 'agent',
      allowedPeerIds: ['qa-bot', 'qa-bot'],
      timeoutMs: 45_000,
      extraArgs: ['--profile', 'fast'],
    });
    assert.equal(created.id, 'codex-builder');
    assert.deepEqual(created.allowedPeerIds, ['qa-bot']);
    assert.equal(created.contextWindow, '872000');
    assert.equal(created.reasoningEffort, 'xhigh');
    assert.equal(created.speedMode, 'priority');
    assert.equal(created.enabled, true);

    const store2 = new BotStore({ dataDir: tmpDir });
    const loaded = await store2.getBot('codex-builder');
    assert.deepEqual(loaded, created);

    const updated = await store2.updateBot({
      id: 'codex-builder',
      model: null,
      contextWindow: null,
      reasoningEffort: null,
      speedMode: '',
      systemPrompt: '',
      timeoutMs: null,
      extraArgs: [],
      allowedPeerIds: null,
      enabled: false,
      permissionMode: 'plan',
    });
    assert.equal(updated.allowedPeerIds, undefined);
    assert.equal(updated.model, undefined);
    assert.equal(updated.contextWindow, undefined);
    assert.equal(updated.reasoningEffort, undefined);
    assert.equal(updated.speedMode, undefined);
    assert.equal(updated.systemPrompt, undefined);
    assert.equal(updated.timeoutMs, undefined);
    assert.equal(updated.extraArgs, undefined);
    assert.equal(updated.enabled, false);
    assert.equal(updated.permissionMode, 'plan');

    assert.equal(await store2.deleteBot('codex-builder'), true);
    assert.equal(await store2.deleteBot('codex-builder'), false);
    assert.deepEqual(await store2.listBots(), []);
  });

  it('rejects duplicate ids and case-insensitive duplicate names', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    await store.createBot({
      id: 'my-bot',
      name: 'Alpha Bot',
      agent: 'pi',
      routingPrompt: 'Prompt A',
      permissionMode: 'chat',
    });
    await store.createBot({
      id: 'second-bot',
      name: 'Beta Bot',
      agent: 'cursor',
      routingPrompt: 'Prompt B',
      permissionMode: 'plan',
    });

    await assert.rejects(
      () =>
        store.createBot({
          id: 'my-bot',
          name: 'Gamma Bot',
          agent: 'opencode',
          routingPrompt: 'Prompt C',
          permissionMode: 'ask',
        }),
      /already exists/,
    );

    await assert.rejects(
      () =>
        store.createBot({
          id: 'alpha-copy',
          name: 'alpha bot',
          agent: 'opencode',
          routingPrompt: 'Prompt C',
          permissionMode: 'ask',
        }),
      /already exists/,
    );

    await assert.rejects(
      () =>
        store.updateBot({
          id: 'second-bot',
          name: 'ALPHA BOT',
        }),
      /already exists/,
    );
  });

  it('serializes concurrent writes without losing records', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    await Promise.all(
      Array.from({ length: 10 }, (_, idx) =>
        store.createBot({
          name: `Worker ${idx}`,
          agent: 'pi',
          routingPrompt: `Task ${idx}`,
          permissionMode: 'agent',
        }),
      ),
    );

    const bots = await store.listBots();
    assert.equal(bots.length, 10);
  });

  it('serializes concurrent createBot writes across independent BotStore instances without lost updates', async () => {
    const store1 = new BotStore({ dataDir: tmpDir });
    const store2 = new BotStore({ dataDir: tmpDir });

    await Promise.all([
      ...Array.from({ length: 5 }, (_, idx) =>
        store1.createBot({
          id: `s1-bot-${idx}`,
          name: `Store1 Bot ${idx}`,
          agent: 'pi',
          routingPrompt: `S1 Task ${idx}`,
          permissionMode: 'chat',
        }),
      ),
      ...Array.from({ length: 5 }, (_, idx) =>
        store2.createBot({
          id: `s2-bot-${idx}`,
          name: `Store2 Bot ${idx}`,
          agent: 'codex',
          routingPrompt: `S2 Task ${idx}`,
          permissionMode: 'agent',
        }),
      ),
    ]);

    const verifier = new BotStore({ dataDir: tmpDir });
    const bots = await verifier.listBots();
    assert.equal(bots.length, 10);
    const ids = new Set(bots.map((b) => b.id));
    for (let idx = 0; idx < 5; idx++) {
      assert.ok(ids.has(`s1-bot-${idx}`), `Missing s1-bot-${idx}`);
      assert.ok(ids.has(`s2-bot-${idx}`), `Missing s2-bot-${idx}`);
    }
    const entries = await readdir(tmpDir);
    assert.ok(!entries.includes('.store.lock'), 'Expected advisory lockfile to be cleaned up');
  });

  it('drops invalid records individually and quarantines corrupt JSON files', async () => {
    await writeFile(
      path.join(tmpDir, 'bots.json'),
      JSON.stringify({
        version: 1,
        bots: [
          {
            id: 'valid-bot',
            name: 'Valid Bot',
            agent: 'pi',
            routingPrompt: 'Valid',
            permissionMode: 'chat',
            enabled: true,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
          { id: 'BAD ID', name: 'Broken', agent: 'unknown' },
        ],
      }),
    );

    const store = new BotStore({ dataDir: tmpDir });
    const bots = await store.listBots();
    assert.equal(bots.length, 1);
    assert.equal(bots[0].id, 'valid-bot');

    await writeFile(path.join(tmpDir, 'bots.json'), '{not-valid-json');
    const afterCorrupt = await store.listBots();
    assert.deepEqual(afterCorrupt, []);
    const entries = await readdir(tmpDir);
    assert.ok(entries.some((name) => name.startsWith('bots.json.corrupt.')));
  });

  it('enforces maxRuns retention and 256 KiB stored text cap', async () => {
    const store = new BotStore({ dataDir: tmpDir, maxRuns: 3 });
    const hugeOutput = 'x'.repeat(300 * 1024);

    for (let i = 0; i < 5; i++) {
      const rec: BotRunRecord = {
        runId: `run-${i}`,
        botId: 'b1',
        botName: 'B1',
        agent: 'codex',
        permissionMode: 'agent',
        cwd: tmpDir,
        task: `task-${i}`,
        status: 'completed',
        exitCode: 0,
        output: i === 4 ? hugeOutput : `ok-${i}`,
        commandPreview: 'codex exec',
        startedAt: `2026-01-01T00:00:0${i}.000Z`,
      };
      await store.appendRun(rec);
    }

    const runs = await store.listRuns();
    assert.equal(runs.length, 3);
    assert.deepEqual(
      runs.map((r) => r.runId),
      ['run-4', 'run-3', 'run-2'],
    );
    assert.ok(Buffer.byteLength(runs[0].output, 'utf8') <= 256 * 1024);

    const diskJson = JSON.parse(await readFile(path.join(tmpDir, 'runs.json'), 'utf8'));
    assert.equal(diskJson.runs.length, 3);
  });

  it('recovers cleanly from a dangling .store.lock symlink without infinite spin', async () => {
    const lockPath = path.join(tmpDir, '.store.lock');
    await symlink('/nonexistent/dangling-target', lockPath);

    const store = new BotStore({ dataDir: tmpDir });
    const start = Date.now();
    const created = await store.createBot({
      name: 'Dangling Recovery',
      agent: 'pi',
      routingPrompt: 'Recover from symlink lock',
      permissionMode: 'chat',
    });
    const elapsedMs = Date.now() - start;
    assert.equal(created.id, 'dangling-recovery');
    assert.ok(elapsedMs < 1000, `Expected recovery < 1000ms, took ${elapsedMs}ms`);
  });

  it('persists independent plugin settings and preserves corrupt or unavailable settings', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    const settingsPath = path.join(tmpDir, 'settings.json');
    assert.deepEqual(store.getPluginSettings(), { version: 1, pluginEnabled: true });
    await store.setLocale('zh');
    await store.setPluginEnabled(false);
    assert.equal(new BotStore({ dataDir: tmpDir }).getPluginSettings().pluginEnabled, false);
    assert.equal((await stat(settingsPath)).mode & 0o777, 0o600);
    assert.equal(await store.getLocale(), 'zh');
    for (const invalid of ['{invalid', '{"version":1,"pluginEnabled":"true"}', '{"version":2,"pluginEnabled":true}']) {
      await writeFile(settingsPath, invalid);
      assert.equal(store.getPluginSettings().pluginEnabled, false);
      assert.match(store.getPluginSettings().settingsError ?? '', /settings.json/);
      await assert.rejects(store.setPluginEnabled(true), { code: 'settings_unavailable', message: /settings.json/ });
      assert.equal(await readFile(settingsPath, 'utf8'), invalid);
    }
    await rm(settingsPath);
    await symlink(path.join(tmpDir, 'missing-settings.json'), settingsPath);
    assert.equal(store.getPluginSettings().pluginEnabled, false);
    assert.match(store.getPluginSettings().settingsError ?? '', /Cannot read settings.json/);
  });

  it('bulk-updates only changed records in one write and leaves invalid bot files intact', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    const botsPath = path.join(tmpDir, 'bots.json');
    assert.deepEqual(await store.setAllBotsEnabled(false), { bots: [], changedCount: 0, enabledCount: 0, total: 0 });
    const config = { agent: 'codex' as const, permissionMode: 'full' as const, routingPrompt: 'Test' };
    const first = await store.createBot({ ...config, name: 'First' });
    const second = await store.createBot({ ...config, name: 'Second', enabled: false });
    const raw = JSON.parse(await readFile(botsPath, 'utf8'));
    raw.bots[0].updatedAt = '2020-01-01T00:00:00Z';
    raw.bots[1].extraMetadata = 'preserved';
    await writeFile(botsPath, JSON.stringify(raw));
    const result = await store.setAllBotsEnabled(false);
    assert.deepEqual([result.total, result.enabledCount, result.changedCount], [2, 0, 1]);
    assert.equal(result.bots[0].id, first.id);
    assert.notEqual(result.bots[0].updatedAt, raw.bots[0].updatedAt);
    assert.deepEqual(result.bots[1], second);
    const after = await readFile(botsPath, 'utf8');
    assert.equal(JSON.parse(after).bots[1].extraMetadata, 'preserved');
    const inode = (await stat(botsPath)).ino;
    assert.equal((await store.setAllBotsEnabled(false)).changedCount, 0);
    assert.equal((await stat(botsPath)).ino, inode);
    assert.equal(await readFile(botsPath, 'utf8'), after);
    assert.equal((await store.setAllBotsEnabled(true)).enabledCount, 2);

    for (const invalid of ['{invalid', JSON.stringify({ version: 1, bots: [first, {}] })]) {
      await writeFile(botsPath, invalid);
      await assert.rejects(store.setAllBotsEnabled(false), /bots.json/);
      assert.equal(await readFile(botsPath, 'utf8'), invalid);
    }
  });

  it('rejects a dangling bots.json symlink during bulk updates without replacing it', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    const botsPath = path.join(tmpDir, 'bots.json');
    const missingTarget = path.join(tmpDir, 'missing-bots.json');
    await symlink(missingTarget, botsPath);

    await assert.rejects(store.setAllBotsEnabled(false), /bots\.json.*dangling symbolic link/);
    assert.equal(await readlink(botsPath), missingTarget);
    await assert.rejects(readFile(missingTarget), { code: 'ENOENT' });
  });

  it('persists UI locale preferences across reloads and quarantines corrupt ui-prefs.json', async () => {
    const store1 = new BotStore({ dataDir: tmpDir });
    assert.equal(await store1.getLocale(), undefined);

    assert.equal(await store1.setLocale('zh'), 'zh');
    const store2 = new BotStore({ dataDir: tmpDir });
    assert.equal(await store2.getLocale(), 'zh');

    assert.equal(await store2.setLocale('en'), 'en');
    const store3 = new BotStore({ dataDir: tmpDir });
    assert.equal(await store3.getLocale(), 'en');

    await writeFile(path.join(tmpDir, 'ui-prefs.json'), '{broken-json', 'utf8');
    assert.equal(await store3.getLocale(), undefined);
    const entries = await readdir(tmpDir);
    assert.ok(entries.some((name) => name.startsWith('ui-prefs.json.corrupt.')));
  });

  it('persists valid per-agent options catalogs, skips invalid/empty ones, and quarantines corrupt cache files', async () => {
    const store1 = new BotStore({ dataDir: tmpDir });
    const cachePath = path.join(tmpDir, 'agent-options-cache.json');
    assert.equal(await store1.getAgentOptionsCatalog('pi'), undefined);

    const piCatalog: AgentOptionsCatalog = {
      agent: 'pi',
      source: 'pi --list-models',
      models: [{ id: 'gemini-neon', label: 'Gemini Neon' }],
      supportsReasoningEffort: true,
      supportsSpeedMode: false,
    };
    const codexCatalog: AgentOptionsCatalog = {
      agent: 'codex',
      source: '~/.codex/models_cache.json',
      models: [{ id: 'gpt-5-codex', label: 'GPT-5 Codex' }],
      supportsReasoningEffort: true,
      supportsSpeedMode: true,
    };

    await Promise.all([
      store1.saveAgentOptionsCatalog('pi', piCatalog),
      store1.saveAgentOptionsCatalog('codex', codexCatalog),
    ]);
    assert.equal((await stat(cachePath)).mode & 0o777, 0o600);

    const store2 = new BotStore({ dataDir: tmpDir });
    assert.deepEqual(await store2.getAgentOptionsCatalog('pi'), piCatalog);
    assert.deepEqual(await store2.getAgentOptionsCatalog('codex'), codexCatalog);

    // Reject empty or errored catalogs without overwriting existing saved entries
    await store2.saveAgentOptionsCatalog('pi', { ...piCatalog, models: [] });
    await store2.saveAgentOptionsCatalog('pi', { ...piCatalog, error: 'probe failed' });
    assert.deepEqual(await store2.getAgentOptionsCatalog('pi'), piCatalog);

    // Corrupt file gets quarantined
    await writeFile(cachePath, '{corrupt-cache', 'utf8');
    assert.equal(await store2.getAgentOptionsCatalog('pi'), undefined);
    const entries = await readdir(tmpDir);
    assert.ok(entries.some((name) => name.startsWith('agent-options-cache.json.corrupt.')));
  });

  it('automatically removes auxiliary output/event files when old run trees are evicted', async () => {
    const store = new BotStore({ dataDir: tmpDir, maxRuns: 2 });
    const bot = await store.createBot({
      name: 'GC Worker',
      agent: 'pi',
      permissionMode: 'plan',
      routingPrompt: 'test',
    });

    const outputsDir = path.join(tmpDir, 'run-outputs');
    const eventsDir = path.join(tmpDir, 'run-events');
    await mkdir(outputsDir, { recursive: true });
    await mkdir(eventsDir, { recursive: true });

    for (const [idx, runId] of ['run-old', 'run-mid', 'run-new'].entries()) {
      await store.appendRun({
        runId,
        botId: bot.id,
        botName: bot.name,
        agent: bot.agent,
        permissionMode: bot.permissionMode,
        cwd: tmpDir,
        task: `Task ${idx}`,
        status: 'completed',
        exitCode: 0,
        output: 'ok',
        commandPreview: 'pi -p',
        startedAt: `2026-11-30T0${idx}:00:00.000Z`,
        finishedAt: `2026-11-30T0${idx}:00:10.000Z`,
      });
      await writeFile(path.join(outputsDir, `${runId}.txt`), `out-${runId}`, 'utf8');
      await writeFile(path.join(eventsDir, `${runId}.jsonl`), `{"seq":1}\n`, 'utf8');
    }

    assert.equal(await store.getRun('run-old'), undefined);
    await assert.rejects(stat(path.join(outputsDir, 'run-old.txt')), { code: 'ENOENT' });
    await assert.rejects(stat(path.join(eventsDir, 'run-old.jsonl')), { code: 'ENOENT' });
    assert.equal(await readFile(path.join(outputsDir, 'run-new.txt'), 'utf8'), 'out-run-new');
    assert.equal(await readFile(path.join(eventsDir, 'run-new.jsonl'), 'utf8'), '{"seq":1}\n');
  });

  it('supports dry-run inspection and cleanup of orphan auxiliary files via gcAuxiliaryFiles', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    const bot = await store.createBot({
      name: 'GC Inspector',
      agent: 'pi',
      permissionMode: 'plan',
      routingPrompt: 'test',
    });
    await store.appendRun({
      runId: 'run-keep',
      conversationId: 'conv-retained',
      botId: bot.id,
      botName: bot.name,
      agent: bot.agent,
      permissionMode: bot.permissionMode,
      cwd: tmpDir,
      task: 'Keep me',
      status: 'completed',
      exitCode: 0,
      output: 'ok',
      commandPreview: 'pi -p',
      startedAt: '2026-11-30T01:00:00.000Z',
    });

    const outputsDir = path.join(tmpDir, 'run-outputs');
    const eventsDir = path.join(tmpDir, 'run-events');
    const hookDir = path.join(tmpDir, '.hook-state');
    await mkdir(outputsDir, { recursive: true });
    await mkdir(eventsDir, { recursive: true });
    await mkdir(hookDir, { recursive: true });

    await writeFile(path.join(outputsDir, 'run-keep.txt'), 'kept', 'utf8');
    await writeFile(path.join(outputsDir, 'run-orphan.txt'), 'orphan-output', 'utf8');
    await writeFile(path.join(eventsDir, 'run-orphan.jsonl'), '{"seq":1}\n', 'utf8');
    await writeFile(path.join(hookDir, 'conv-fresh.json'), '{}', 'utf8');
    const retainedHook = path.join(hookDir, conversationHookStateFileName('conv-retained'));
    await writeFile(retainedHook, '{"digest":"OFF","count":0,"workspacePath":"/workspace/retained"}', 'utf8');
    const titlesIndex = path.join(hookDir, CONVERSATION_TITLES_CACHE_FILE);
    await writeFile(titlesIndex, '{"updatedAtMs":1,"titles":{"conv-old":"Retained Batch Title"}}', 'utf8');
    const staleHook = path.join(hookDir, 'conv-stale.json');
    await writeFile(staleHook, '{"digest":"old"}', 'utf8');
    const oldTime = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000);
    await utimes(retainedHook, oldTime, oldTime);
    await utimes(titlesIndex, oldTime, oldTime);
    await utimes(staleHook, oldTime, oldTime);

    const dry = await store.gcAuxiliaryFiles({ dryRun: true });
    assert.equal(dry.removedOutputs, 1);
    assert.equal(dry.removedEvents, 1);
    assert.equal(dry.removedHookStates, 1);
    assert.ok(dry.freedBytes > 0);
    assert.ok(dry.remainingBytes >= 4);
    assert.equal(await readFile(path.join(outputsDir, 'run-orphan.txt'), 'utf8'), 'orphan-output');

    const cleaned = await store.gcAuxiliaryFiles({ dryRun: false });
    assert.equal(cleaned.removedOutputs, 1);
    assert.equal(cleaned.removedEvents, 1);
    assert.equal(cleaned.removedHookStates, 1);
    await assert.rejects(stat(path.join(outputsDir, 'run-orphan.txt')), { code: 'ENOENT' });
    await assert.rejects(stat(path.join(eventsDir, 'run-orphan.jsonl')), { code: 'ENOENT' });
    await assert.rejects(stat(staleHook), { code: 'ENOENT' });
    assert.equal(await readFile(path.join(outputsDir, 'run-keep.txt'), 'utf8'), 'kept');
    assert.equal(await readFile(path.join(hookDir, 'conv-fresh.json'), 'utf8'), '{}');
    assert.ok((await readFile(retainedHook, 'utf8')).includes('/workspace/retained'));
    assert.ok((await readFile(titlesIndex, 'utf8')).includes('Retained Batch Title'));
  });

  it('reclaims stale dead-PID lock using configurable staleLockMs/lockTimeoutMs gradient without timing out', async () => {
    const store = new BotStore({
      dataDir: tmpDir,
      staleLockMs: 30,
      lockTimeoutMs: 400,
    });
    await mkdir(tmpDir, { recursive: true });
    const lockPath = path.join(tmpDir, '.store.lock');
    await writeFile(
      lockPath,
      JSON.stringify({ pid: 999_999, token: 'dead-lock-token', createdAt: Date.now() - 100 }),
      { encoding: 'utf8', mode: 0o600 },
    );

    const statusBefore = await store.getLockStatus();
    assert.equal(statusBefore.exists, true);

    const created = await store.createBot({
      name: 'Lock Gradient Bot',
      agent: 'pi',
      permissionMode: 'plan',
      routingPrompt: 'test lock gradient',
    });
    assert.equal(created.id, 'lock-gradient-bot');
    const statusAfter = await store.getLockStatus();
    assert.equal(statusAfter.exists, false);
  });

  it('preserves locale and theme independently in ui-prefs.json and preserves new settings across setPluginEnabled', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    assert.equal(resolveEffectivePluginSettings(store.getPluginSettings()).maxRunsRetained, 500);
    await store.setLocale('zh');
    await store.setTheme('dark');
    assert.deepEqual(await store.getUiPrefs(), { locale: 'zh', theme: 'dark' });

    await store.setLocale('en');
    assert.deepEqual(await store.getUiPrefs(), { locale: 'en', theme: 'dark' });

    await store.updatePluginSettings({
      autoUpdate: true,
      maxConcurrentPerBot: 2,
      maxConcurrentGlobal: 6,
      maxConcurrentPerEngine: 3,
      maxRunsRetained: 25,
    });
    await store.setPluginEnabled(false);
    const loaded = store.getPluginSettings();
    assert.equal(loaded.pluginEnabled, false);
    assert.equal(loaded.autoUpdate, true);
    assert.equal(loaded.maxConcurrentPerBot, 2);
    assert.equal(loaded.maxConcurrentGlobal, 6);
    assert.equal(loaded.maxConcurrentPerEngine, 3);
    assert.equal(loaded.maxRunsRetained, 25);
  });

  it('enforces configured concurrency limits and maxRunsRetained from settings.json', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    await store.updatePluginSettings({ maxConcurrentPerBot: 1, maxRunsRetained: 20 });

    await store.appendRun({
      runId: 'run-active-1',
      botId: 'codex-bot',
      botName: 'Codex Bot',
      agent: 'codex',
      permissionMode: 'plan',
      cwd: tmpDir,
      task: 'first',
      status: 'running',
      exitCode: null,
      output: '',
      commandPreview: 'codex',
      startedAt: new Date().toISOString(),
      pid: process.pid,
    });

    await assert.rejects(
      store.appendRun({
        runId: 'run-active-2',
        botId: 'codex-bot',
        botName: 'Codex Bot',
        agent: 'codex',
        permissionMode: 'plan',
        cwd: tmpDir,
        task: 'second',
        status: 'running',
        exitCode: null,
        output: '',
        commandPreview: 'codex',
        startedAt: new Date().toISOString(),
        pid: process.pid,
      }),
      /bot_limit: codex-bot has 1\/1 active runs/,
    );

    await store.updateRun('run-active-1', { status: 'completed', exitCode: 0, finishedAt: new Date().toISOString() });

    for (let i = 0; i < 24; i += 1) {
      await store.appendRun({
        runId: `hist-${i}`,
        botId: 'codex-bot',
        botName: 'Codex Bot',
        agent: 'codex',
        permissionMode: 'plan',
        cwd: tmpDir,
        task: `task-${i}`,
        status: 'completed',
        exitCode: 0,
        output: 'ok',
        commandPreview: 'codex',
        startedAt: new Date(Date.now() - (30 - i) * 1000).toISOString(),
        finishedAt: new Date(Date.now() - (30 - i) * 1000).toISOString(),
      });
    }
    const retained = await store.listRuns();
    assert.equal(retained.length, 20);

    await store.updatePluginSettings({ maxRunsRetained: 5000 });
    assert.equal(store.getPluginSettings().maxRunsRetained, 5000);
    await assert.rejects(store.updatePluginSettings({ maxRunsRetained: 5001 }), /between 20 and 5000/);
  });

  it('validates, persists, and clears cross-engine extraModels on bots', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    const bot = await store.createBot({
      id: 'reviewer',
      name: 'Code Reviewer',
      agent: 'antigravity',
      model: 'gemini-4-carbon-high',
      reasoningEffort: 'high',
      extraModels: [
        { agent: 'codex', model: 'gpt-6.1-terra', reasoningEffort: 'xhigh', contextWindow: '872000' },
        { agent: 'pi', model: 'openai/gpt-6.2-sol' },
      ],
      routingPrompt: 'Review code',
      permissionMode: 'plan',
    });
    assert.equal(bot.extraModels?.length, 2);
    assert.equal(bot.extraModels?.[0].agent, 'codex');

    await assert.rejects(
      store.createBot({
        id: 'dup-primary',
        name: 'Dup Primary',
        agent: 'codex',
        model: 'gpt-5',
        extraModels: [{ agent: 'codex', model: 'gpt-5' }],
        routingPrompt: 'Dup',
        permissionMode: 'plan',
      }),
      /duplicates the bot primary model/,
    );

    await assert.rejects(
      store.updateBot({
        id: 'reviewer',
        model: 'gpt-6.1-terra',
        agent: 'codex',
        reasoningEffort: 'xhigh',
        contextWindow: '872000',
      }),
      /duplicates the bot primary model/,
    );

    await assert.rejects(
      store.updateBot({
        id: 'reviewer',
        extraModels: [
          { agent: 'codex', model: 'm1' },
          { agent: 'codex', model: 'm2' },
          { agent: 'pi', model: 'm3' },
          { agent: 'cursor', model: 'm4' },
          { agent: 'opencode', model: 'm5' },
        ],
      }),
      /at most 4 extra models/,
    );

    const cleared = await store.updateBot({ id: 'reviewer', extraModels: null });
    assert.equal(cleared.extraModels, undefined);
  });

  it('enforces multi_model_task_mismatch before bot_limit while preserving same-model and same-task multi-model concurrency', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    await store.createBot({
      id: 'rev',
      name: 'Reviewer',
      agent: 'codex',
      model: 'm1',
      extraModels: [{ agent: 'pi', model: 'm2' }],
      routingPrompt: 'Review',
      permissionMode: 'plan',
    });

    const baseRecord = (over: Partial<BotRunRecord>): BotRunRecord => ({
      runId: `run-${Math.random().toString(16).slice(2)}`,
      botId: 'rev',
      botName: 'Reviewer',
      agent: 'codex',
      permissionMode: 'plan',
      cwd: tmpDir,
      task: 'task-1',
      status: 'running',
      exitCode: null,
      output: '',
      commandPreview: 'codex',
      ownerPid: process.pid,
      startedAt: new Date().toISOString(),
      modelProfileKey: 'codex:m1',
      ...over,
    });

    // 1. Same bot + same primary model + different tasks is still allowed
    const rSame1 = await store.appendRun(baseRecord({ runId: 'same-1', task: 'subtask-a' }));
    const rSame2 = await store.appendRun(baseRecord({ runId: 'same-2', task: 'subtask-b' }));
    assert.equal(rSame1.runId, 'same-1');
    assert.equal(rSame2.runId, 'same-2');

    // 2. Different model on different task MUST fail with multi_model_task_mismatch (even before bot_limit)
    await assert.rejects(
      store.appendRun(baseRecord({ runId: 'diff-1', agent: 'pi', modelProfileKey: 'pi:m2', task: 'other-task' })),
      (err: unknown) => err instanceof RunAdmissionError && err.code === 'multi_model_task_mismatch',
    );

    // Finish primary runs
    await store.updateRun('same-1', { status: 'completed', exitCode: 0 });
    await store.updateRun('same-2', { status: 'completed', exitCode: 0 });

    // 3. Same bot + different models on the EXACT SAME multiModelGroupId + multiModelTaskHash succeeds atomically
    const admitted = await store.appendRunsAtomic([
      baseRecord({
        runId: 'mm-1',
        agent: 'codex',
        modelProfileKey: 'codex:m1',
        multiModelGroupId: 'grp-1',
        multiModelTaskHash: 'hash-same',
        task: 'review-x',
      }),
      baseRecord({
        runId: 'mm-2',
        agent: 'pi',
        modelProfileKey: 'pi:m2',
        multiModelGroupId: 'grp-1',
        multiModelTaskHash: 'hash-same',
        task: 'review-x',
      }),
    ]);
    assert.equal(admitted.length, 2);

    // 4. Another task using a different group or different task hash while mm-1/mm-2 are running is rejected atomically
    await assert.rejects(
      store.appendRunsAtomic([
        baseRecord({
          runId: 'bad-batch-1',
          agent: 'codex',
          modelProfileKey: 'codex:m1',
          multiModelGroupId: 'grp-2',
          multiModelTaskHash: 'hash-other',
          task: 'review-y',
        }),
        baseRecord({
          runId: 'bad-batch-2',
          agent: 'pi',
          modelProfileKey: 'pi:m2',
          multiModelGroupId: 'grp-2',
          multiModelTaskHash: 'hash-other',
          task: 'review-y',
        }),
      ]),
      (err: unknown) => err instanceof RunAdmissionError && err.code === 'multi_model_task_mismatch',
    );
    assert.equal(await store.getRun('bad-batch-1'), undefined);
    assert.equal(await store.getRun('bad-batch-2'), undefined);
  });

  it('stat-validates cached reads against caller mutation, external writes, and file removal', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    const bot = await store.createBot({
      id: 'cache-bot',
      name: 'Cache Bot',
      agent: 'codex',
      routingPrompt: 'initial',
      permissionMode: 'plan',
    });
    const run = await store.appendRun({
      runId: 'cache-run-1',
      botId: bot.id,
      botName: bot.name,
      agent: 'codex',
      permissionMode: 'plan',
      cwd: tmpDir,
      task: 'check cache',
      status: 'running',
      exitCode: null,
      output: 'initial-output',
      commandPreview: 'codex',
      startedAt: new Date().toISOString(),
    });

    // 1. Caller mutation of returned records must not poison subsequent cached reads.
    const r1 = await store.getRun(run.runId);
    assert.ok(r1);
    r1.output = 'mutated-by-caller';
    const r2 = await store.getRun(run.runId);
    assert.equal(r2?.output, 'initial-output');

    const b1 = await store.getBot(bot.id);
    assert.ok(b1);
    b1.routingPrompt = 'mutated-prompt';
    assert.equal((await store.getBot(bot.id))?.routingPrompt, 'initial');

    // 2. External cross-process write via another BotStore instance invalidates cache immediately.
    const externalStore = new BotStore({ dataDir: tmpDir });
    await externalStore.updateRun(run.runId, { status: 'completed', output: 'external-done' });
    const afterExternal = await store.getRun(run.runId);
    assert.equal(afterExternal?.status, 'completed');
    assert.equal(afterExternal?.output, 'external-done');

    await externalStore.updateBot({ id: bot.id, routingPrompt: 'external-prompt' });
    assert.equal((await store.getBot(bot.id))?.routingPrompt, 'external-prompt');

    // 3. Direct removal of runs.json invalidates cache cleanly.
    const { unlink } = await import('node:fs/promises');
    await unlink(path.join(tmpDir, 'runs.json'));
    assert.equal(await store.getRun(run.runId), undefined);
    assert.deepEqual(await store.listRuns(), []);
  });
});
