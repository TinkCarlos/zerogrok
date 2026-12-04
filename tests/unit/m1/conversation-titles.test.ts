import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  ConversationTitleResolver,
  normalizeSingleLine,
  parseLoopbackLsOrigin,
  type ConversationTitleResolverLike,
} from '../../../src/mcp/conversation-titles.ts';
import { shouldAutoEnableConversationTitles } from '../../../src/mcp/runtime.ts';
import { createBotMcpServer } from '../../../src/mcp/server.ts';
import {
  CONVERSATION_TITLES_CACHE_FILE,
  conversationHookStateFileName,
  readConversationTitle,
  readConversationTitleIndex,
} from '../../../src/shared/plugin-data.ts';
import { ALL_PROJECTS, type ProjectRunTree } from '../../../src/shared/run-projects.ts';
import type { BotRunRecord, DiagnosticsReport } from '../../../src/shared/types.ts';
import { BotStore } from '../../../src/store/bot-store.ts';

function makeRun(runId: string, patch: Partial<BotRunRecord> = {}): BotRunRecord {
  return {
    runId,
    botId: 'worker',
    botName: 'Worker Bot',
    agent: 'pi',
    permissionMode: 'agent',
    cwd: '/workspace/demo',
    commandPreview: 'pi',
    output: '',
    task: 'demo task',
    startedAt: '2026-12-03T08:00:00.000Z',
    status: 'completed',
    exitCode: 0,
    ...patch,
  };
}

async function makeTempDir(t: TestContext, prefix = 'zerogrok-conv-titles-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

test('ListConversations prioritizes annotations.title over state.summary, normalizes whitespace, caches 20s TTL, and deduplicates concurrent requests', async () => {
  let nowMs = 1_000_000;
  let listCalls = 0;
  let listPayloadVersion = 1;
  const capturedRequests: Array<{ url: string; headers: Headers; body: unknown }> = [];
  const token = 'CSRF_SECRET_DO_NOT_LEAK_001';

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    capturedRequests.push({ url, headers, body });

    if (url.endsWith('/ListConversations')) {
      listCalls += 1;
      await new Promise((resolve) => setTimeout(resolve, 15));
      if (listPayloadVersion === 1) {
        return jsonResponse({
          conversations: [
            {
              id: 'conv-1',
              annotations: { title: '  Renamed\n\tTitle  ' },
              state: { summary: 'Ignored summary' },
            },
            {
              id: 'conv-2',
              annotations: { title: '   \n\t  ' },
              state: { summary: 'Auto\n  Generated\tSummary' },
            },
          ],
        });
      }
      return jsonResponse({
        conversations: [
          {
            id: 'conv-1',
            annotations: { title: 'Updated Title V2' },
            state: { summary: 'Old summary' },
          },
        ],
      });
    }
    return jsonResponse({}, 404);
  };

  const resolver = new ConversationTitleResolver({
    env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:42001', ANTIGRAVITY_CSRF_TOKEN: token },
    fetchImpl,
    now: () => nowMs,
  });

  // Concurrent calls share a single in-flight ListConversations request
  const [r1, r2] = await Promise.all([
    resolver.resolveTitles(['conv-1', 'conv-2', 'conv-1']),
    resolver.resolveTitles(['conv-2', 'conv-1']),
  ]);

  assert.equal(listCalls, 1);
  assert.equal(r1.get('conv-1'), 'Renamed Title');
  assert.equal(r1.get('conv-2'), 'Auto Generated Summary');
  assert.equal(r2.get('conv-1'), 'Renamed Title');
  assert.equal(r2.get('conv-2'), 'Auto Generated Summary');

  // Verify exact Connect protocol contract
  assert.equal(capturedRequests.length, 1);
  assert.equal(
    capturedRequests[0].url,
    'http://127.0.0.1:42001/product.v1.ConversationService/ListConversations',
  );
  assert.equal(capturedRequests[0].headers.get('content-type'), 'application/json');
  assert.equal(capturedRequests[0].headers.get('connect-protocol-version'), '1');
  assert.equal(capturedRequests[0].headers.get('x-antigravity-csrf-token'), token);
  assert.deepEqual(capturedRequests[0].body, { pageSize: 100, includeArchived: true });

  // Within 20s TTL -> zero additional network requests
  nowMs += 19_999;
  const cached = await resolver.resolveTitles(['conv-1', 'conv-2']);
  assert.equal(listCalls, 1);
  assert.equal(cached.get('conv-1'), 'Renamed Title');

  // At 20s TTL boundary -> refreshes and updates cached title
  listPayloadVersion = 2;
  nowMs += 1;
  const refreshed = await resolver.resolveTitles(['conv-1']);
  assert.equal(listCalls, 2);
  assert.equal(refreshed.get('conv-1'), 'Updated Title V2');

  const diag = resolver.getDiagnostics();
  assert.deepEqual(diag, {
    envAvailable: true,
    enabled: true,
    cachedCount: 2,
    lastFetchOk: true,
  });
  assert.ok(!JSON.stringify(diag).includes(token));
  assert.equal(normalizeSingleLine('  a \n\t b  '), 'a b');
  assert.equal(normalizeSingleLine('  \n\t '), undefined);
});

test('missing IDs fall back to GetConversation (max 12 per refresh), deduplicate concurrent lookups, and honor 60s negative cache', async () => {
  let nowMs = 2_000_000;
  let listCalls = 0;
  const getCalls: string[] = [];
  let allowM2 = false;

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as { conversationId?: string } : {};
    if (url.endsWith('/ListConversations')) {
      listCalls += 1;
      return jsonResponse({
        conversations: [{ id: 'c-listed', state: { summary: 'Listed Title' } }],
      });
    }
    if (url.endsWith('/GetConversation')) {
      const convId = body.conversationId ?? '';
      getCalls.push(convId);
      await new Promise((resolve) => setTimeout(resolve, 10));
      if (convId === 'm-0') {
        return jsonResponse({ id: 'm-0', annotations: { title: 'Direct Found' } });
      }
      if (convId === 'm-1') {
        return jsonResponse({ conversation: { id: 'm-1', state: { summary: 'Wrapped Found' } } });
      }
      if (convId === 'm-2' && allowM2) {
        return jsonResponse({ id: 'm-2', annotations: { title: 'Recovered After TTL' } });
      }
      if (convId === 'm-3') {
        return jsonResponse({ id: 'm-3', annotations: { title: '   ' }, state: { summary: '' } });
      }
      return jsonResponse({ code: 'not_found' }, 404);
    }
    return jsonResponse({}, 404);
  };

  const resolver = new ConversationTitleResolver({
    env: { ANTIGRAVITY_LS_ADDRESS: 'localhost:42002', ANTIGRAVITY_CSRF_TOKEN: 'tok-2' },
    fetchImpl,
    now: () => nowMs,
  });

  const ids = ['c-listed', ...Array.from({ length: 15 }, (_, i) => `m-${i}`)];
  const [resA, resB] = await Promise.all([
    resolver.resolveTitles(ids),
    resolver.resolveTitles(['m-0', 'm-2']),
  ]);

  assert.equal(listCalls, 1);
  // Capped at 12 missing IDs (m-0..m-11); m-12..m-14 are not fetched on this refresh; m-0 and m-2 deduplicated
  assert.equal(getCalls.length, 12);
  assert.ok(!getCalls.includes('m-12'));
  assert.equal(resA.get('c-listed'), 'Listed Title');
  assert.equal(resA.get('m-0'), 'Direct Found');
  assert.equal(resA.get('m-1'), 'Wrapped Found');
  assert.equal(resA.get('m-2'), undefined);
  assert.equal(resA.get('m-3'), undefined);
  assert.equal(resB.get('m-0'), 'Direct Found');
  assert.equal(resolver.getDiagnostics().lastFetchOk, true);

  // Advance past 20s list TTL but stay within 60s negative cache TTL
  nowMs += 25_000;
  allowM2 = true;
  const beforeNegExpiry = await resolver.resolveTitles(['c-listed', 'm-2', 'm-3']);
  assert.equal(listCalls, 2);
  assert.equal(getCalls.length, 12, 'Negatively cached IDs must not be refetched before 60s');
  assert.equal(beforeNegExpiry.get('m-2'), undefined);

  // Advance past 60s negative cache TTL
  nowMs += 36_000;
  const afterNegExpiry = await resolver.resolveTitles(['m-2']);
  assert.equal(getCalls.filter((id) => id === 'm-2').length, 2);
  assert.equal(afterNegExpiry.get('m-2'), 'Recovered After TTL');
});

test('blocks non-loopback ANTIGRAVITY_LS_ADDRESS without sending requests or leaking CSRF token', async () => {
  const token = 'TOP_SECRET_CSRF_TOKEN_XYZ';
  let fetchCalls = 0;
  const fetchImpl: typeof fetch = async () => {
    fetchCalls += 1;
    return jsonResponse({});
  };

  assert.equal(parseLoopbackLsOrigin('127.0.0.1:42000').origin, 'http://127.0.0.1:42000');
  assert.equal(parseLoopbackLsOrigin('localhost:42000').origin, 'http://localhost:42000');
  assert.equal(parseLoopbackLsOrigin('[::1]:42000').origin, 'http://[::1]:42000');
  assert.equal(parseLoopbackLsOrigin('http://127.0.0.1:42000').origin, 'http://127.0.0.1:42000');

  const blockedAddresses = [
    'evil.example.com:42000',
    '192.168.1.50:42000',
    '127.0.0.1.evil.com:42000',
    'localhost.evil.com:42000',
    '127.0.0.1@evil.com:42000',
    'https://127.0.0.1:42000',
    '127.0.0.1:42000/extra',
    '0177.0.0.1:42000',
    '0.0.0.0:42000',
  ];

  for (const addr of blockedAddresses) {
    const resolver = new ConversationTitleResolver({
      env: { ANTIGRAVITY_LS_ADDRESS: addr, ANTIGRAVITY_CSRF_TOKEN: token },
      fetchImpl,
    });
    const titles = await resolver.resolveTitles(['conv-1']);
    assert.equal(titles.size, 0, `Expected empty result for blocked address ${addr}`);
    const diag = resolver.getDiagnostics();
    assert.equal(diag.envAvailable, false, `envAvailable must be false for ${addr}`);
    assert.equal(diag.lastFetchOk, false, `lastFetchOk must be false for ${addr}`);
    assert.ok(diag.lastError, `Expected safe lastError for ${addr}`);
    assert.ok(!JSON.stringify(diag).includes(token), 'CSRF token must never appear in diagnostics');
  }

  assert.equal(fetchCalls, 0, 'Non-loopback addresses must never trigger fetch');

  // Verify real fetch never follows HTTP redirects (prevents forwarding CSRF token off loopback)
  let targetHits = 0;
  const redirectTarget = http.createServer((_req, res) => {
    targetHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ conversations: [{ id: 'conv-1', annotations: { title: 'Redirected' } }] }));
  });
  await new Promise<void>((resolve) => redirectTarget.listen(0, '127.0.0.1', () => resolve()));
  const targetAddr = redirectTarget.address();
  assert.ok(targetAddr && typeof targetAddr === 'object');

  const redirector = http.createServer((_req, res) => {
    res.writeHead(307, { Location: `http://127.0.0.1:${targetAddr.port}/product.v1.ConversationService/ListConversations` });
    res.end();
  });
  await new Promise<void>((resolve) => redirector.listen(0, '127.0.0.1', () => resolve()));
  const redirAddr = redirector.address();
  assert.ok(redirAddr && typeof redirAddr === 'object');
  try {
    const redirectResolver = new ConversationTitleResolver({
      env: { ANTIGRAVITY_LS_ADDRESS: `127.0.0.1:${redirAddr.port}`, ANTIGRAVITY_CSRF_TOKEN: token },
    });
    const redirectedTitles = await redirectResolver.resolveTitles(['conv-1']);
    assert.equal(redirectedTitles.size, 0);
    assert.equal(targetHits, 0, '307 redirect must never be followed');
    const redirDiag = redirectResolver.getDiagnostics();
    assert.equal(redirDiag.lastFetchOk, false);
    assert.equal(redirDiag.lastError, 'HTTP 307');
    assert.ok(!JSON.stringify(redirDiag).includes(token));
  } finally {
    await Promise.all([
      new Promise<void>((resolve) => redirector.close(() => resolve())),
      new Promise<void>((resolve) => redirectTarget.close(() => resolve())),
    ]);
  }
});

test('degrades silently on network error, HTTP 500, invalid JSON, and timeout while preserving stale cache', async () => {
  let nowMs = 3_000_000;
  let mode: 'ok' | 'network' | 'http500' | 'badjson' | 'timeout' = 'ok';
  const token = 'SECRET_TOKEN_SHOULD_STAY_HIDDEN';

  const fetchImpl: typeof fetch = async (_input, init) => {
    if (mode === 'ok') {
      return jsonResponse({
        conversations: [{ id: 'conv-stale', annotations: { title: 'Stale Cached Title' } }],
      });
    }
    if (mode === 'network') {
      const err = new Error(`ECONNREFUSED leaked ${token}`) as NodeJS.ErrnoException;
      err.code = 'ECONNREFUSED';
      throw err;
    }
    if (mode === 'http500') {
      return new Response(`Internal error echoing ${token}`, { status: 500 });
    }
    if (mode === 'badjson') {
      return new Response('{broken-json', { status: 200 });
    }
    // timeout mode: wait until AbortSignal fires
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const abortErr = new Error('aborted');
        abortErr.name = 'AbortError';
        reject(abortErr);
      });
    });
  };

  const resolver = new ConversationTitleResolver({
    env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:42003', ANTIGRAVITY_CSRF_TOKEN: token },
    fetchImpl,
    now: () => nowMs,
    listTimeoutMs: 30,
  });

  const initial = await resolver.resolveTitles(['conv-stale']);
  assert.equal(initial.get('conv-stale'), 'Stale Cached Title');

  for (const [nextMode, expectedError] of [
    ['network', 'network_error:ECONNREFUSED'],
    ['http500', 'HTTP 500'],
    ['badjson', 'invalid_json'],
    ['timeout', 'timeout'],
  ] as const) {
    mode = nextMode;
    nowMs += 25_000;
    const result = await resolver.resolveTitles(['conv-stale', 'conv-missing']);
    assert.equal(result.get('conv-stale'), 'Stale Cached Title', `Stale title preserved on ${nextMode}`);
    assert.equal(result.get('conv-missing'), undefined);
    const diag = resolver.getDiagnostics();
    assert.equal(diag.lastFetchOk, false);
    assert.equal(diag.lastError, expectedError);
    assert.ok(!JSON.stringify(diag).includes(token), `Token must not leak on ${nextMode}`);
  }
});

test('readConversationTitle reads normalized title from .hook-state (single-session priority + batch index) and acts as secondary fallback', async (t) => {
  const dir = await makeTempDir(t);
  const stateDir = path.join(dir, '.hook-state');
  await mkdir(stateDir, { recursive: true });

  await writeFile(
    path.join(stateDir, conversationHookStateFileName('conv-hook')),
    JSON.stringify({ digest: 'ON_ROSTER(x)', count: 1, title: '  Hook\n\tFallback   Title  ' }),
  );
  await writeFile(
    path.join(stateDir, conversationHookStateFileName('conv-blank')),
    JSON.stringify({ digest: 'ON_ROSTER(x)', count: 1, title: '   \n\t  ' }),
  );
  await writeFile(
    path.join(stateDir, conversationHookStateFileName('conv-bad')),
    '{not-valid-json',
  );
  await writeFile(
    path.join(stateDir, CONVERSATION_TITLES_CACHE_FILE),
    JSON.stringify({
      updatedAtMs: Date.now(),
      titles: {
        'conv-hook': 'Older Batch Title',
        'conv-blank': '  Batch\nRecovered  Title  ',
        'conv-bad': 'Batch Fallback For Corrupt Single',
        'conv-index-only': '  Indexed\tHistorical  Title ',
      },
    }),
  );

  assert.equal(readConversationTitle(dir, 'conv-hook'), 'Hook Fallback Title', 'Per-conversation title wins over batch index');
  assert.equal(readConversationTitle(dir, 'conv-blank'), 'Batch Recovered Title', 'Blank per-conversation title falls back to batch index');
  assert.equal(readConversationTitle(dir, 'conv-bad'), 'Batch Fallback For Corrupt Single', 'Corrupt per-conversation file falls back to batch index');
  assert.equal(readConversationTitle(dir, 'conv-index-only'), 'Indexed Historical Title');
  assert.equal(readConversationTitle(dir, 'conv-absent'), undefined);
  assert.equal(readConversationTitle(dir, 'toString'), undefined);
  assert.equal(readConversationTitle(dir, '   '), undefined);

  // Without LS env, resolver falls back to hookTitleFallback
  const envlessResolver = new ConversationTitleResolver({ env: {} });
  const fallbackOnly = await envlessResolver.resolveTitles(['conv-hook', 'conv-index-only', 'conv-absent'], {
    hookTitleFallback: (id) => readConversationTitle(dir, id),
  });
  assert.equal(fallbackOnly.get('conv-hook'), 'Hook Fallback Title');
  assert.equal(fallbackOnly.get('conv-index-only'), 'Indexed Historical Title');
  assert.equal(fallbackOnly.get('conv-absent'), undefined);
  assert.equal(envlessResolver.getDiagnostics().envAvailable, false);
  assert.equal(envlessResolver.getDiagnostics().cachedCount, 0);

  // When LS returns a title, LS takes precedence over hookTitleFallback
  const lsResolver = new ConversationTitleResolver({
    env: { ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:42004', ANTIGRAVITY_CSRF_TOKEN: 'tok-4' },
    fetchImpl: async () => jsonResponse({
      conversations: [{ id: 'conv-hook', annotations: { title: 'LS Authoritative Title' } }],
    }),
  });
  const fromLs = await lsResolver.resolveTitles(['conv-hook', 'conv-index-only'], {
    hookTitleFallback: (id) => readConversationTitle(dir, id),
  });
  assert.equal(fromLs.get('conv-hook'), 'LS Authoritative Title');
  assert.equal(fromLs.get('conv-index-only'), 'Indexed Historical Title');
});

test('readConversationTitleIndex loads batch index once and readConversationTitle reuses preloadedIndex without re-reading batch cache', async (t) => {
  const dir = await makeTempDir(t);
  const stateDir = path.join(dir, '.hook-state');
  await mkdir(stateDir, { recursive: true });

  // Missing cache file returns safe empty null-prototype object
  const emptyIndex = readConversationTitleIndex(dir);
  assert.deepEqual(Object.keys(emptyIndex), []);
  assert.equal(readConversationTitle(dir, 'toString', emptyIndex), undefined);

  await writeFile(
    path.join(stateDir, conversationHookStateFileName('conv-single-override')),
    JSON.stringify({ digest: 'ON_ROSTER(x)', count: 1, title: '  Per-Session\nOverride  ' }),
  );
  const cachePath = path.join(stateDir, CONVERSATION_TITLES_CACHE_FILE);
  await writeFile(
    cachePath,
    JSON.stringify({
      updatedAtMs: Date.now(),
      titles: {
        'conv-single-override': 'Batch Version Should Lose',
        'conv-batch-a': '  Batch\tTitle  A  ',
        'conv-batch-b': 'Batch Title B',
        'conv-blank': '   \n\t  ',
        'conv-non-string': 42,
      },
    }),
  );

  const preloaded = readConversationTitleIndex(dir);
  assert.deepEqual({ ...preloaded }, {
    'conv-single-override': 'Batch Version Should Lose',
    'conv-batch-a': 'Batch Title A',
    'conv-batch-b': 'Batch Title B',
  });

  // Delete the batch cache file on disk: lookups using preloadedIndex must NOT re-read conversation-titles.json,
  // while single-session files are still read on demand and take precedence.
  await rm(cachePath, { force: true });
  assert.equal(readConversationTitle(dir, 'conv-single-override', preloaded), 'Per-Session Override');
  assert.equal(readConversationTitle(dir, 'conv-batch-a', preloaded), 'Batch Title A');
  assert.equal(readConversationTitle(dir, 'conv-batch-b', preloaded), 'Batch Title B');
  assert.equal(readConversationTitle(dir, 'conv-missing', preloaded), undefined);
  assert.equal(readConversationTitle(dir, 'toString', preloaded), undefined);

  // Passing an explicit empty preloadedIndex must not fall back to reading disk even when batch cache exists again
  await writeFile(
    cachePath,
    JSON.stringify({ updatedAtMs: Date.now(), titles: { 'conv-batch-a': 'Disk Only Title' } }),
  );
  assert.equal(readConversationTitle(dir, 'conv-batch-a', {}), undefined);
  assert.equal(readConversationTitle(dir, 'conv-mem', { 'conv-mem': '  Normalized\tMem  ' }), 'Normalized Mem');
  assert.equal(readConversationTitle(dir, 'toString', {}), undefined);

  // Corrupt batch cache returns empty index without throwing
  await writeFile(cachePath, '{corrupt-json');
  assert.deepEqual(Object.keys(readConversationTitleIndex(dir)), []);
});

test('runtime isolates temp directories from real LS, wires mock resolver into trees[], caps batch to 24 recent IDs, and exposes safe diagnostics', async (t) => {
  const dir = await makeTempDir(t);
  const realPluginDir = path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'zerogrok');

  // Direct gating checks
  assert.equal(shouldAutoEnableConversationTitles({}, dir, {}), false);
  assert.equal(shouldAutoEnableConversationTitles({}, realPluginDir, {}), true);
  assert.equal(
    shouldAutoEnableConversationTitles({ store: new BotStore({ dataDir: dir }) }, realPluginDir, {}),
    false,
  );
  assert.equal(
    shouldAutoEnableConversationTitles({}, realPluginDir, { ZEROGROK_DISABLE_CONVERSATION_TITLES: '1' }),
    false,
  );
  assert.equal(
    shouldAutoEnableConversationTitles({}, dir, { ZEROGROK_ENABLE_CONVERSATION_TITLES: '1' }),
    true,
  );
  assert.equal(
    shouldAutoEnableConversationTitles(
      { conversationTitleResolver: false },
      realPluginDir,
      { ZEROGROK_ENABLE_CONVERSATION_TITLES: '1' },
    ),
    false,
  );

  // Spin up a real loopback HTTP server and point process.env at it; isolated temp dataDir must NOT connect
  let realLsHits = 0;
  const fakeLs = http.createServer((_req, res) => {
    realLsHits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ conversations: [{ id: 'conv-iso', annotations: { title: 'Should Never Fetch' } }] }));
  });
  await new Promise<void>((resolve) => fakeLs.listen(0, '127.0.0.1', () => resolve()));
  t.after(() => new Promise<void>((resolve) => fakeLs.close(() => resolve())));
  const addr = fakeLs.address();
  assert.ok(addr && typeof addr === 'object');

  const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  const prevEnable = process.env.ZEROGROK_ENABLE_CONVERSATION_TITLES;
  const prevDisable = process.env.ZEROGROK_DISABLE_CONVERSATION_TITLES;
  const envToken = 'REAL_ENV_CSRF_TOKEN_NEVER_LEAK';
  process.env.ANTIGRAVITY_LS_ADDRESS = `127.0.0.1:${addr.port}`;
  process.env.ANTIGRAVITY_CSRF_TOKEN = envToken;
  delete process.env.ZEROGROK_ENABLE_CONVERSATION_TITLES;
  delete process.env.ZEROGROK_DISABLE_CONVERSATION_TITLES;
  t.after(() => {
    if (prevAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
    if (prevToken === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_CSRF_TOKEN = prevToken;
    if (prevEnable === undefined) delete process.env.ZEROGROK_ENABLE_CONVERSATION_TITLES;
    else process.env.ZEROGROK_ENABLE_CONVERSATION_TITLES = prevEnable;
    if (prevDisable === undefined) delete process.env.ZEROGROK_DISABLE_CONVERSATION_TITLES;
    else process.env.ZEROGROK_DISABLE_CONVERSATION_TITLES = prevDisable;
  });

  const isoDataDir = path.join(dir, 'iso');
  const isoStore = new BotStore({ dataDir: isoDataDir });
  await isoStore.appendRun(makeRun('r-iso', { projectId: '/proj/iso', conversationId: 'conv-iso' }));

  const { server: isoServer } = createBotMcpServer({ dataDir: isoDataDir });
  const isoClient = new Client({ name: 'iso-title-check', version: '1' });
  const [isoCt, isoSt] = InMemoryTransport.createLinkedPair();
  await Promise.all([isoServer.connect(isoSt), isoClient.connect(isoCt)]);
  t.after(async () => {
    await isoClient.close();
    await isoServer.close();
  });

  const isoHist = (await isoClient.callTool({
    name: 'bots_run_history',
    arguments: { projectId: ALL_PROJECTS },
  })).structuredContent as { trees: ProjectRunTree[] };
  assert.equal(realLsHits, 0, 'Isolated temp dataDir must never contact local LS');
  assert.equal(isoHist.trees[0]?.conversationTitle, undefined);

  const isoDiag = (await isoClient.callTool({
    name: 'bots_diagnose',
    arguments: { runGc: false },
  })).structuredContent as DiagnosticsReport;
  assert.deepEqual(isoDiag.conversationTitles, {
    envAvailable: true,
    enabled: false,
    cachedCount: 0,
    lastFetchOk: null,
  });
  assert.ok(!JSON.stringify(isoDiag).includes(envToken));

  // Explicit mock resolver populates conversationTitle in both bots_run_history and get_bot_runs,
  // limits batch resolution to the 24 most recently active unique conversationIds, and skips when runId/rootRunId is set.
  const store = new BotStore({ dataDir: path.join(dir, 'mocked') });
  for (let i = 0; i < 26; i += 1) {
    const minute = String(i).padStart(2, '0');
    await store.appendRun(makeRun(`run-${i}`, {
      projectId: '/proj/main',
      conversationId: `conv-${i}`,
      startedAt: `2026-12-03T10:${minute}:00.000Z`,
      lastActivityAt: `2026-12-03T10:${minute}:30.000Z`,
      finishedAt: `2026-12-03T10:${minute}:30.000Z`,
    }));
  }
  await store.appendRun(makeRun('run-no-conv', {
    projectId: '/proj/main',
    startedAt: '2026-12-03T11:00:00.000Z',
    lastActivityAt: '2026-12-03T11:00:00.000Z',
    finishedAt: '2026-12-03T11:00:00.000Z',
  }));

  const resolverCalls: string[][] = [];
  const mockResolver: ConversationTitleResolverLike = {
    async resolveTitles(ids) {
      resolverCalls.push([...ids]);
      return new Map(ids.map((id) => [id, `  Title\nfor ${id}  `]));
    },
    getDiagnostics() {
      return {
        envAvailable: true,
        enabled: true,
        cachedCount: 24,
        lastFetchOk: true,
      };
    },
  };

  const { server } = createBotMcpServer({
    store,
    conversationIndex: false,
    conversationTitleResolver: mockResolver,
  });
  const client = new Client({ name: 'mock-title-check', version: '1' });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  t.after(async () => {
    await client.close();
    await server.close();
  });

  for (const toolName of ['bots_run_history', 'get_bot_runs'] as const) {
    const res = (await client.callTool({
      name: toolName,
      arguments: { projectId: '/proj/main' },
    })).structuredContent as { trees: ProjectRunTree[] };

    const latestConvTree = res.trees.find((tree) => tree.conversationId === 'conv-25');
    const oldestResolvedTree = res.trees.find((tree) => tree.conversationId === 'conv-2');
    const beyondCapTree = res.trees.find((tree) => tree.conversationId === 'conv-0');
    const plainTree = res.trees.find((tree) => tree.rootRunId === 'run-no-conv');

    assert.equal(latestConvTree?.conversationTitle, 'Title for conv-25', `${toolName} returns normalized title`);
    assert.equal(oldestResolvedTree?.conversationTitle, 'Title for conv-2');
    assert.equal(beyondCapTree?.conversationTitle, undefined, 'Trees beyond top 24 recent conversations are skipped');
    assert.equal(plainTree?.conversationTitle, undefined);
  }

  assert.equal(resolverCalls.length, 2);
  assert.equal(resolverCalls[0].length, 24);
  assert.equal(resolverCalls[0][0], 'conv-25');
  assert.equal(resolverCalls[0][23], 'conv-2');

  // Queries that do not return trees (runId or rootRunId) must skip resolveTitles
  await client.callTool({ name: 'get_bot_runs', arguments: { runId: 'run-25' } });
  await client.callTool({ name: 'bots_run_history', arguments: { projectId: '/proj/main', rootRunId: 'conv:conv-25' } });
  assert.equal(resolverCalls.length, 2, 'resolveTitles must not run when response omits trees');

  const diag = (await client.callTool({
    name: 'bots_diagnose',
    arguments: { runGc: false },
  })).structuredContent as DiagnosticsReport;
  assert.deepEqual(diag.conversationTitles, {
    envAvailable: true,
    enabled: true,
    cachedCount: 24,
    lastFetchOk: true,
  });
});

test('runtime resolves hook-cached conversationTitle in get_bot_runs and bots_run_history even when LS env is absent (envAvailable: false)', async (t) => {
  const dir = await makeTempDir(t);
  const stateDir = path.join(dir, '.hook-state');
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    path.join(stateDir, conversationHookStateFileName('conv-single')),
    JSON.stringify({ digest: 'ON_ROSTER(x)', count: 1, title: '  Single\nLatest  Title  ' }),
  );
  await writeFile(
    path.join(stateDir, CONVERSATION_TITLES_CACHE_FILE),
    JSON.stringify({
      updatedAtMs: Date.now(),
      titles: {
        'conv-single': 'Stale Batch Title',
        'conv-batch': 'Historical\tBatch Title',
      },
    }),
  );

  const store = new BotStore({ dataDir: dir });
  await store.appendRun(makeRun('r-single', { projectId: '/proj/hook', conversationId: 'conv-single' }));
  await store.appendRun(makeRun('r-batch', { projectId: '/proj/hook', conversationId: 'conv-batch' }));

  const prevAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
  const prevToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
  const prevEnable = process.env.ZEROGROK_ENABLE_CONVERSATION_TITLES;
  const prevDisable = process.env.ZEROGROK_DISABLE_CONVERSATION_TITLES;
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  delete process.env.ANTIGRAVITY_CSRF_TOKEN;
  delete process.env.ZEROGROK_ENABLE_CONVERSATION_TITLES;
  delete process.env.ZEROGROK_DISABLE_CONVERSATION_TITLES;
  t.after(() => {
    if (prevAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prevAddr;
    if (prevToken === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    else process.env.ANTIGRAVITY_CSRF_TOKEN = prevToken;
    if (prevEnable === undefined) delete process.env.ZEROGROK_ENABLE_CONVERSATION_TITLES;
    else process.env.ZEROGROK_ENABLE_CONVERSATION_TITLES = prevEnable;
    if (prevDisable === undefined) delete process.env.ZEROGROK_DISABLE_CONVERSATION_TITLES;
    else process.env.ZEROGROK_DISABLE_CONVERSATION_TITLES = prevDisable;
  });

  // Case A: envAvailable=false with LS enabled (mirrors real plugin dataDir without LS env in MCP server)
  process.env.ZEROGROK_ENABLE_CONVERSATION_TITLES = '1';
  const { server: enabledServer } = createBotMcpServer({ dataDir: dir });
  const enabledClient = new Client({ name: 'hook-fallback-enabled', version: '1' });
  const [ctA, stA] = InMemoryTransport.createLinkedPair();
  await Promise.all([enabledServer.connect(stA), enabledClient.connect(ctA)]);
  t.after(async () => {
    await enabledClient.close();
    await enabledServer.close();
  });

  for (const toolName of ['get_bot_runs', 'bots_run_history'] as const) {
    const res = (await enabledClient.callTool({
      name: toolName,
      arguments: { projectId: '/proj/hook' },
    })).structuredContent as { trees: ProjectRunTree[] };
    assert.equal(res.trees.find((tr) => tr.conversationId === 'conv-single')?.conversationTitle, 'Single Latest Title');
    assert.equal(res.trees.find((tr) => tr.conversationId === 'conv-batch')?.conversationTitle, 'Historical Batch Title');
  }
  const diagA = (await enabledClient.callTool({
    name: 'bots_diagnose',
    arguments: { runGc: false },
  })).structuredContent as DiagnosticsReport;
  assert.deepEqual(diagA.conversationTitles, {
    envAvailable: false,
    enabled: true,
    cachedCount: 0,
    lastFetchOk: null,
  });

  // Case B: custom AGENT_BOTS_DATA_DIR (LS auto-enable false, envAvailable=false) still reads local hook cache
  delete process.env.ZEROGROK_ENABLE_CONVERSATION_TITLES;
  const { server: customDirServer } = createBotMcpServer({ dataDir: dir });
  const customDirClient = new Client({ name: 'hook-fallback-custom-dir', version: '1' });
  const [ctB, stB] = InMemoryTransport.createLinkedPair();
  await Promise.all([customDirServer.connect(stB), customDirClient.connect(ctB)]);
  t.after(async () => {
    await customDirClient.close();
    await customDirServer.close();
  });

  const resB = (await customDirClient.callTool({
    name: 'get_bot_runs',
    arguments: { projectId: '/proj/hook' },
  })).structuredContent as { trees: ProjectRunTree[] };
  assert.equal(resB.trees.find((tr) => tr.conversationId === 'conv-single')?.conversationTitle, 'Single Latest Title');
  assert.equal(resB.trees.find((tr) => tr.conversationId === 'conv-batch')?.conversationTitle, 'Historical Batch Title');

  // Case C: explicit disable suppresses even hook cache fallback
  const { server: disabledServer } = createBotMcpServer({ dataDir: dir, conversationTitleResolver: false });
  const disabledClient = new Client({ name: 'hook-fallback-disabled', version: '1' });
  const [ctC, stC] = InMemoryTransport.createLinkedPair();
  await Promise.all([disabledServer.connect(stC), disabledClient.connect(ctC)]);
  t.after(async () => {
    await disabledClient.close();
    await disabledServer.close();
  });
  const resC = (await disabledClient.callTool({
    name: 'get_bot_runs',
    arguments: { projectId: '/proj/hook' },
  })).structuredContent as { trees: ProjectRunTree[] };
  assert.equal(resC.trees.find((tr) => tr.conversationId === 'conv-single')?.conversationTitle, undefined);
  assert.equal(resC.trees.find((tr) => tr.conversationId === 'conv-batch')?.conversationTitle, undefined);
});
