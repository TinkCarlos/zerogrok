import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { normalizeSingleLine } from '../shared/conversation-ls.ts';
import { CONVERSATION_TITLES_CACHE_FILE } from '../shared/plugin-data.ts';
import type { BotConfig, BotRunRecord } from '../shared/types.ts';
import { normalizeBotRecord, normalizeRunRecord } from '../shared/validation.ts';
import {
  defaultAntigravityAppDataDir,
  isValidConversationId,
  resolveConversationRunningBots,
  TranscriptHintsCache,
  type OverviewPayload,
} from './conversation-runs.ts';
import { getOverviewWidgetSource } from './widget-source.ts';

export interface OverviewBridgeOptions {
  dataDir: string;
  version: string;
  portFile?: string;
  appDataDir?: string;
  widgetSource?: string;
  allowHttpTargets?: boolean;
  activeIntervalMs?: number;
  idleIntervalMs?: number;
  hostAddress?: string;
  isPidAlive?: (pid: number | undefined) => boolean;
  onConversationStop?: (conversationId: string, source?: string) => void | Promise<void>;
}

export interface HostConversationSnapshot {
  conversationId: string;
  seq: number;
  updatedAtMs: number;
  rootRunId?: string;
}

interface CdpTarget {
  id: string;
  type: string;
  url: string;
  title?: string;
  webSocketDebuggerUrl?: string;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface AttachedTargetClient {
  id: string;
  url: string;
  origin: string;
  endpoint: string;
  socket: WebSocket;
  conversationId: string;
  lastSentPayloadJson?: string;
  needsReinject: boolean;
  seq: number;
  pending: Map<number, PendingRpc>;
  closed: boolean;
}

const HUB_TITLE_RE = /(?:(?:^| - |\(\d+\) )Antigravity(?:\s*(?:\([^)]+\)|\[[^\]]+\]))?|(?:\s|^)(?:\((?:SSH|WSL):\s*[^)]+\)|\[(?:SSH|WSL):\s*[^\]]+\]))$/;
const HUB_PATH_RE = /^\/(?:c\/[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}|powertools|customizations|automations)(?:\/|$)/;
const DEFAULT_ACTIVE_INTERVAL_MS = 1_500;
const DEFAULT_IDLE_INTERVAL_MS = 3_000;
const RPC_TIMEOUT_MS = 5_000;
const MAX_CONVERSATION_TITLES = 2_000;
const MAX_CONVERSATION_TITLE_LENGTH = 200;
const TITLE_FLUSH_DEBOUNCE_MS = 500;
const PLACEHOLDER_TITLES = new Set([
  'new conversation',
  'new chat',
  'untitled',
  'untitled conversation',
  'loading',
  'thinking',
  'generating',
  '新对话',
  '新建对话',
  '新建会话',
  '未命名',
  '未命名对话',
  '未命名会话',
]);

function isPlaceholderConversationTitle(title: string): boolean {
  const check = (value: string): boolean => {
    const normalized = value.replace(/(?:\.{2,}|…)+$/g, '').trim().toLowerCase();
    return !normalized || PLACEHOLDER_TITLES.has(normalized);
  };
  if (check(title)) return true;
  const firstSegment = title.split(/\s+(?:-|—|–)\s+/)[0] ?? '';
  return check(firstSegment);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

export function resolveDefaultDevToolsPortFile(
  options: { platform?: NodeJS.Platform; env?: NodeJS.ProcessEnv; home?: string } = {},
): string {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const home = options.home ?? os.homedir();
  const explicit = env.ANTIGRAVITY_CDP_PORT_FILE || env.AGY_BROWSER_ACTIVE_PORT_FILE;
  if (explicit?.trim()) return explicit.trim();

  if (env.ANTIGRAVITY_USER_DATA_DIR?.trim()) {
    return path.join(env.ANTIGRAVITY_USER_DATA_DIR.trim(), 'DevToolsActivePort');
  }
  if (platform === 'win32') {
    const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.win32.join(appData, 'Antigravity', 'DevToolsActivePort');
  }
  if (platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
  }
  return path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'Antigravity', 'DevToolsActivePort');
}

export function extractConversationIdFromUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    const match = url.pathname.match(/^\/c\/([a-zA-Z0-9_-]+)/);
    if (match?.[1] && isValidConversationId(match[1])) {
      return match[1];
    }
  } catch {}
  return '';
}

export function isAntigravityHubTarget(target: CdpTarget, allowHttpTargets = true): boolean {
  if (!target || target.type !== 'page' || !target.webSocketDebuggerUrl) return false;
  try {
    const url = new URL(target.url);
    const allowedProtocol = url.protocol === 'https:' || (allowHttpTargets && url.protocol === 'http:');
    if (!allowedProtocol) return false;
    if (!['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return false;
    return HUB_TITLE_RE.test(target.title || '') || HUB_PATH_RE.test(url.pathname);
  } catch {
    return false;
  }
}

function statStamp(filePath: string): string {
  try {
    const st = statSync(filePath);
    return st.isFile() ? `${Math.trunc(st.mtimeMs)}:${st.size}` : 'missing';
  } catch {
    return 'missing';
  }
}

export class OverviewCdpBridge {
  private readonly instanceId: string;
  private readonly dataDir: string;
  private readonly version: string;
  private readonly portFile: string;
  private readonly widgetSource: string;
  private readonly hasCustomWidgetSource: boolean;
  private readonly allowHttpTargets: boolean;
  private readonly activeIntervalMs: number;
  private readonly idleIntervalMs: number;
  private readonly hostAddress: string;
  private readonly isPidAlive?: (pid: number | undefined) => boolean;
  private readonly onConversationStop?: (conversationId: string, source?: string) => void | Promise<void>;
  private readonly hintsCache: TranscriptHintsCache;

  private readonly clients = new Map<string, AttachedTargetClient>();
  private readonly conversationTitles = new Map<string, string>();
  private readonly conversationWaiters = new Set<{
    afterSeq: number;
    afterConversationId?: string;
    resolve: (snapshot: HostConversationSnapshot | undefined) => void;
    cleanup: () => void;
  }>();
  private conversationSeq = 0;
  private activeHostConversation: HostConversationSnapshot | undefined;
  private botsCache: { stamp: string; data: BotConfig[] } = { stamp: '', data: [] };
  private runsCache: { stamp: string; data: BotRunRecord[] } = { stamp: '', data: [] };
  private started = false;
  private stopped = false;
  private polling = false;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private wakeTimer: ReturnType<typeof setTimeout> | null = null;
  private titleFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private titlesDirty = false;
  private hasActiveItems = false;

  constructor(options: OverviewBridgeOptions) {
    this.instanceId = randomUUID();
    this.dataDir = options.dataDir;
    this.version = options.version;
    this.portFile = options.portFile ?? resolveDefaultDevToolsPortFile();
    this.hasCustomWidgetSource = options.widgetSource !== undefined;
    this.widgetSource = options.widgetSource ?? getOverviewWidgetSource(options.version, this.instanceId);
    this.allowHttpTargets = options.allowHttpTargets ?? true;
    this.activeIntervalMs = options.activeIntervalMs ?? DEFAULT_ACTIVE_INTERVAL_MS;
    this.idleIntervalMs = options.idleIntervalMs ?? DEFAULT_IDLE_INTERVAL_MS;
    this.hostAddress = options.hostAddress ?? '127.0.0.1';
    this.isPidAlive = options.isPidAlive;
    this.onConversationStop = options.onConversationStop;
    this.hintsCache = new TranscriptHintsCache({
      appDataDir: options.appDataDir ?? defaultAntigravityAppDataDir(),
    });
    this.loadConversationTitlesCache();
  }

  start(): void {
    if (this.stopped || this.started || !this.widgetSource) return;
    this.started = true;
    this.scheduleNextPoll(0);
  }

  notifyChange(): void {
    if (this.stopped || !this.started || !this.widgetSource) return;
    if (this.wakeTimer !== null) return;
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      void this.runCycle();
    }, 50);
    this.wakeTimer.unref?.();
  }

  getHostConversation(): HostConversationSnapshot | undefined {
    return this.activeHostConversation ? { ...this.activeHostConversation } : undefined;
  }

  getConversationTitle(conversationId: string): string | undefined {
    const id = conversationId.trim();
    if (!id) return undefined;
    return this.conversationTitles.get(id);
  }

  private setConversationTitleEntry(id: string, title: string): boolean {
    if (this.conversationTitles.get(id) === title) return false;
    if (this.conversationTitles.has(id)) {
      this.conversationTitles.delete(id);
    }
    this.conversationTitles.set(id, title);
    while (this.conversationTitles.size > MAX_CONVERSATION_TITLES) {
      const oldestKey = this.conversationTitles.keys().next().value;
      if (oldestKey === undefined) break;
      this.conversationTitles.delete(oldestKey);
    }
    return true;
  }

  private loadConversationTitlesCache(): void {
    try {
      const cachePath = path.join(this.dataDir, '.hook-state', CONVERSATION_TITLES_CACHE_FILE);
      const raw = readFileSync(cachePath, 'utf8');
      const parsed = JSON.parse(raw) as { titles?: unknown };
      if (!isPlainObject(parsed?.titles)) return;
      let pruned = false;
      for (const [id, rawTitle] of Object.entries(parsed.titles)) {
        if (!isValidConversationId(id)) {
          pruned = true;
          continue;
        }
        const title = normalizeSingleLine(rawTitle);
        if (!title || title.length > MAX_CONVERSATION_TITLE_LENGTH || isPlaceholderConversationTitle(title)) {
          pruned = true;
          continue;
        }
        this.setConversationTitleEntry(id, title);
      }
      if (pruned) {
        this.titlesDirty = true;
        this.scheduleConversationTitlesFlush();
      }
    } catch {
      // Missing or corrupt cache -> start empty.
    }
  }

  private scheduleConversationTitlesFlush(): void {
    if (this.stopped) return;
    if (this.titleFlushTimer !== null) {
      clearTimeout(this.titleFlushTimer);
    }
    this.titleFlushTimer = setTimeout(() => {
      this.titleFlushTimer = null;
      this.flushConversationTitles();
    }, TITLE_FLUSH_DEBOUNCE_MS);
    this.titleFlushTimer.unref?.();
  }

  private flushConversationTitles(): void {
    if (!this.titlesDirty) return;
    this.titlesDirty = false;
    const stateDir = path.join(this.dataDir, '.hook-state');
    const cachePath = path.join(stateDir, CONVERSATION_TITLES_CACHE_FILE);
    const tmpPath = path.join(
      stateDir,
      `.${CONVERSATION_TITLES_CACHE_FILE}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`,
    );
    try {
      mkdirSync(stateDir, { recursive: true });
      const titles: Record<string, string> = Object.create(null) as Record<string, string>;
      for (const [id, title] of this.conversationTitles) {
        titles[id] = title;
      }
      writeFileSync(tmpPath, JSON.stringify({ updatedAtMs: Date.now(), titles }), {
        encoding: 'utf8',
        mode: 0o600,
      });
      try {
        renameSync(tmpPath, cachePath);
      } catch {
        try { unlinkSync(tmpPath); } catch {}
      }
    } catch {
      // Best-effort cache write; never fail the CDP bridge.
    }
  }

  waitForConversationChange(
    afterSeq: number,
    waitMs: number,
    signal?: AbortSignal,
    afterConversationId?: string,
  ): Promise<HostConversationSnapshot | undefined> {
    const matchesImmediate = Boolean(
      this.activeHostConversation &&
      (this.activeHostConversation.seq !== afterSeq ||
        (afterConversationId !== undefined && this.activeHostConversation.conversationId !== afterConversationId)),
    );
    if (
      this.stopped ||
      signal?.aborted ||
      matchesImmediate ||
      waitMs <= 0
    ) {
      return Promise.resolve(this.getHostConversation());
    }
    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | null = null;
      const onAbort = () => finish();
      const entry = {
        afterSeq,
        ...(afterConversationId !== undefined ? { afterConversationId } : {}),
        resolve: (snapshot: HostConversationSnapshot | undefined) => {
          if (settled) return;
          settled = true;
          entry.cleanup();
          resolve(snapshot);
        },
        cleanup: () => {
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          signal?.removeEventListener('abort', onAbort);
          this.conversationWaiters.delete(entry);
        },
      };
      const finish = () => entry.resolve(this.getHostConversation());
      timer = setTimeout(finish, waitMs);
      timer.unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
      this.conversationWaiters.add(entry);
    });
  }

  private recordHostConversation(
    conversationId: string,
    options: { forceBump?: boolean; rootRunId?: string } = {},
  ): void {
    const nextId = isValidConversationId(conversationId) ? conversationId : '';
    const nextRoot = options.rootRunId?.trim() || undefined;
    const prev = this.activeHostConversation;
    const changed =
      !prev ||
      prev.conversationId !== nextId ||
      Boolean(options.forceBump) ||
      (nextRoot !== undefined && prev.rootRunId !== nextRoot);
    if (!changed) return;

    this.activeHostConversation = {
      conversationId: nextId,
      seq: ++this.conversationSeq,
      updatedAtMs: Date.now(),
      ...(nextRoot ? { rootRunId: nextRoot } : {}),
    };
    const snapshot = this.getHostConversation();
    for (const waiter of Array.from(this.conversationWaiters)) {
      if (
        waiter.afterSeq !== this.conversationSeq ||
        (waiter.afterConversationId !== undefined && waiter.afterConversationId !== nextId)
      ) {
        waiter.resolve(snapshot);
      }
    }
  }

  async dispose(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    const current = this.getHostConversation();
    for (const waiter of Array.from(this.conversationWaiters)) {
      waiter.resolve(current);
    }
    this.conversationWaiters.clear();
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.wakeTimer !== null) {
      clearTimeout(this.wakeTimer);
      this.wakeTimer = null;
    }
    if (this.titleFlushTimer !== null) {
      clearTimeout(this.titleFlushTimer);
      this.titleFlushTimer = null;
    }
    if (this.titlesDirty) {
      this.flushConversationTitles();
    }
    const closing = [...this.clients.values()].map(async (client) => {
      try {
        await Promise.race([
          this.sendRpc(client, 'Runtime.evaluate', {
            expression: `try{const o=globalThis.__zeroGrokOverview;if(o&&(!o.ownerId||o.ownerId===${JSON.stringify(this.instanceId)}))globalThis.__zeroGrokOverview?.dispose?.();}catch(_e){/* ignore page dispose RPC errors */}`,
          }),
          new Promise((resolve) => setTimeout(resolve, 400).unref?.()),
        ]);
      } catch {}
      this.closeClient(client);
    });
    this.clients.clear();
    await Promise.allSettled(closing);
    if (this.titleFlushTimer !== null) {
      clearTimeout(this.titleFlushTimer);
      this.titleFlushTimer = null;
    }
    if (this.titlesDirty) {
      this.flushConversationTitles();
    }
  }

  private scheduleNextPoll(delayMs: number): void {
    if (this.stopped) return;
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
    }
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.runCycle();
    }, delayMs);
    this.pollTimer.unref?.();
  }

  private async runCycle(): Promise<void> {
    if (this.stopped || this.polling) return;
    this.polling = true;
    try {
      await this.syncTargets();
      await this.pushAllClients();
    } catch {
      // Never propagate background CDP poll failures to MCP stdio.
    } finally {
      this.polling = false;
      if (!this.stopped) {
        this.scheduleNextPoll(this.hasActiveItems ? this.activeIntervalMs : this.idleIntervalMs);
      }
    }
  }

  private readPort(): number | null {
    try {
      const firstLine = readFileSync(this.portFile, 'utf8').split(/\r?\n/)[0]?.trim();
      const port = Number(firstLine);
      return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : null;
    } catch {
      return null;
    }
  }

  private async syncTargets(): Promise<void> {
    const port = this.readPort();
    if (!port) {
      this.closeMissingTargets(new Set());
      return;
    }

    const res = await fetch(`http://${this.hostAddress}:${port}/json/list`, {
      signal: AbortSignal.timeout(3_000),
    });
    if (!res.ok) return;
    const rawTargets = await res.json();
    if (!Array.isArray(rawTargets)) return;

    const hubs = (rawTargets as CdpTarget[]).filter((t) => isAntigravityHubTarget(t, this.allowHttpTargets));
    const activeIds = new Set(hubs.map((t) => t.id));
    this.closeMissingTargets(activeIds);

    for (const target of hubs) {
      if (this.stopped) break;
      let origin = '';
      try {
        origin = new URL(target.url).origin;
      } catch {
        continue;
      }
      const existing = this.clients.get(target.id);
      if (
        existing &&
        (existing.closed ||
          existing.origin !== origin ||
          existing.endpoint !== target.webSocketDebuggerUrl)
      ) {
        this.closeClient(existing);
        this.clients.delete(target.id);
      }
      const attached = this.clients.get(target.id);
      if (attached) {
        if (target.url !== attached.url) {
          attached.url = target.url;
          const targetConvId = extractConversationIdFromUrl(target.url);
          if (targetConvId !== attached.conversationId) {
            attached.conversationId = targetConvId;
            this.recordHostConversation(targetConvId);
            attached.lastSentPayloadJson = undefined;
          }
        }
        continue;
      }
      try {
        await this.attachTarget(target, origin);
      } catch {
        const broken = this.clients.get(target.id);
        if (broken) {
          this.closeClient(broken);
          this.clients.delete(target.id);
        }
      }
    }
  }

  private closeMissingTargets(activeIds: Set<string>): void {
    for (const [id, client] of this.clients) {
      if (!activeIds.has(id) || client.closed) {
        this.closeClient(client);
        this.clients.delete(id);
      }
    }
  }

  private async attachTarget(target: CdpTarget, origin: string): Promise<void> {
    const endpoint = target.webSocketDebuggerUrl;
    if (!endpoint) return;

    const socket = await new Promise<WebSocket>((resolve, reject) => {
      const ws = new WebSocket(endpoint);
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(new Error('CDP WebSocket connect timeout'));
      }, 4_000);
      timer.unref?.();
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve(ws);
      });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('CDP WebSocket connect error'));
      });
    });

    if (this.stopped) {
      try { socket.close(); } catch {}
      return;
    }

    const client: AttachedTargetClient = {
      id: target.id,
      url: target.url,
      origin,
      endpoint,
      socket,
      conversationId: extractConversationIdFromUrl(target.url),
      needsReinject: false,
      seq: 0,
      pending: new Map(),
      closed: false,
    };

    socket.addEventListener('close', () => {
      client.closed = true;
      for (const p of client.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error('CDP socket closed'));
      }
      client.pending.clear();
    });

    socket.addEventListener('message', (event) => {
      let msg: { id?: number; result?: unknown; error?: { message?: string }; method?: string; params?: Record<string, unknown> };
      try {
        msg = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (typeof msg.id === 'number') {
        const p = client.pending.get(msg.id);
        if (!p) return;
        clearTimeout(p.timer);
        client.pending.delete(msg.id);
        if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
        else p.resolve(msg.result);
        return;
      }
      if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__zeroGrokOverviewHost') {
        this.handleHostBinding(client, String(msg.params.payload || ''));
      }
    });

    this.clients.set(target.id, client);
    if (client.conversationId && !this.activeHostConversation) {
      this.recordHostConversation(client.conversationId);
    }

    await this.sendRpc(client, 'Runtime.enable');
    await this.sendRpc(client, 'Runtime.addBinding', { name: '__zeroGrokOverviewHost' });
    await this.sendRpc(client, 'Page.enable').catch(() => {});
    await this.sendRpc(client, 'Page.addScriptToEvaluateOnNewDocument', {
      source: this.widgetSource,
    }).catch(() => {});
    await this.sendRpc(client, 'Runtime.evaluate', {
      expression: this.widgetSource,
    });
  }

  private handleHostBinding(client: AttachedTargetClient, rawPayload: string): void {
    let parsed: {
      type?: unknown;
      conversationId?: unknown;
      force?: unknown;
      rootRunId?: unknown;
      titles?: unknown;
      source?: unknown;
    };
    try {
      parsed = JSON.parse(rawPayload) as typeof parsed;
    } catch {
      return;
    }
    if (parsed.type === 'conversation') {
      const nextId = typeof parsed.conversationId === 'string' && isValidConversationId(parsed.conversationId)
        ? parsed.conversationId
        : '';
      client.conversationId = nextId;
      this.recordHostConversation(nextId, parsed.force === true ? { forceBump: true } : {});
      client.lastSentPayloadJson = undefined;
      void this.pushAllClientsForClient(client);
    } else if (parsed.type === 'open_manager') {
      const nextId = typeof parsed.conversationId === 'string' && isValidConversationId(parsed.conversationId)
        ? parsed.conversationId
        : client.conversationId;
      const rootRunId = typeof parsed.rootRunId === 'string' ? parsed.rootRunId.trim() : undefined;
      if (nextId || rootRunId) {
        this.recordHostConversation(nextId, { forceBump: true, rootRunId });
      }
    } else if (parsed.type === 'conversation_titles') {
      if (!isPlainObject(parsed.titles)) return;
      let changed = false;
      for (const [id, rawTitle] of Object.entries(parsed.titles)) {
        if (!isValidConversationId(id)) continue;
        const title = normalizeSingleLine(rawTitle);
        if (!title || title.length > MAX_CONVERSATION_TITLE_LENGTH || isPlaceholderConversationTitle(title)) continue;
        if (this.setConversationTitleEntry(id, title)) {
          changed = true;
        }
      }
      if (changed) {
        this.titlesDirty = true;
        this.scheduleConversationTitlesFlush();
      }
    } else if (parsed.type === 'conversation_stop') {
      const convId = typeof parsed.conversationId === 'string' && isValidConversationId(parsed.conversationId.trim())
        ? parsed.conversationId.trim()
        : '';
      if (!convId) return;
      const source = typeof parsed.source === 'string' && parsed.source.trim()
        ? parsed.source.trim().slice(0, 64)
        : undefined;
      void Promise.resolve(this.onConversationStop?.(convId, source))
        .catch(() => {})
        .finally(() => this.notifyChange());
    }
  }

  private sendRpc(client: AttachedTargetClient, method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    if (client.closed || client.socket.readyState !== WebSocket.OPEN) {
      return Promise.reject(new Error('CDP socket not open'));
    }
    return new Promise((resolve, reject) => {
      const id = ++client.seq;
      const timer = setTimeout(() => {
        client.pending.delete(id);
        reject(new Error(`${method} timeout`));
      }, RPC_TIMEOUT_MS);
      timer.unref?.();
      client.pending.set(id, { resolve, reject, timer });
      try {
        client.socket.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        client.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private closeClient(client: AttachedTargetClient): void {
    client.closed = true;
    for (const p of client.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('CDP client disposed'));
    }
    client.pending.clear();
    try { client.socket.close(); } catch {}
  }

  private async readBotsAndRuns(): Promise<{ bots: BotConfig[]; runs: BotRunRecord[] }> {
    const botsPath = path.join(this.dataDir, 'bots.json');
    const runsPath = path.join(this.dataDir, 'runs.json');

    const botsStamp = statStamp(botsPath);
    if (botsStamp !== this.botsCache.stamp) {
      if (botsStamp === 'missing') {
        this.botsCache = { stamp: botsStamp, data: [] };
      } else {
        try {
          const parsed = JSON.parse(await readFile(botsPath, 'utf8'));
          const rawList = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.bots) ? parsed.bots : [];
          const bots: BotConfig[] = [];
          for (const entry of rawList) {
            const bot = normalizeBotRecord(entry);
            if (bot) bots.push(bot);
          }
          this.botsCache = { stamp: botsStamp, data: bots };
        } catch {}
      }
    }

    const runsStamp = statStamp(runsPath);
    if (runsStamp !== this.runsCache.stamp) {
      if (runsStamp === 'missing') {
        this.runsCache = { stamp: runsStamp, data: [] };
      } else {
        try {
          const parsed = JSON.parse(await readFile(runsPath, 'utf8'));
          const rawList = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.runs) ? parsed.runs : [];
          const runs: BotRunRecord[] = [];
          for (const entry of rawList) {
            const run = normalizeRunRecord(entry);
            if (run) runs.push(run);
          }
          this.runsCache = { stamp: runsStamp, data: runs };
        } catch {}
      }
    }

    return { bots: this.botsCache.data, runs: this.runsCache.data };
  }

  private async pushAllClients(): Promise<void> {
    if (this.clients.size === 0) {
      this.hasActiveItems = false;
      return;
    }
    const snapshot = await this.readBotsAndRuns();
    let anyActive = false;
    for (const client of this.clients.values()) {
      if (this.stopped || client.closed) continue;
      const activeCount = await this.pushClientWithSnapshot(client, snapshot);
      if (activeCount > 0) anyActive = true;
    }
    this.hasActiveItems = anyActive;
  }

  private async pushAllClientsForClient(client: AttachedTargetClient): Promise<void> {
    if (this.stopped || client.closed) return;
    const snapshot = await this.readBotsAndRuns();
    const activeCount = await this.pushClientWithSnapshot(client, snapshot);
    if (activeCount > 0) this.hasActiveItems = true;
  }

  private async pushClientWithSnapshot(
    client: AttachedTargetClient,
    snapshot: { bots: BotConfig[]; runs: BotRunRecord[] },
  ): Promise<number> {
    const hints = await this.hintsCache.readHints(client.conversationId);
    const items = resolveConversationRunningBots({
      conversationId: client.conversationId,
      bots: snapshot.bots,
      runs: snapshot.runs,
      hints,
      ...(this.isPidAlive ? { isPidAlive: this.isPidAlive } : {}),
    });

    const stablePayloadJson = JSON.stringify({
      conversationId: client.conversationId,
      items: items.map(({ elapsedMs: _elapsed, ...rest }) => rest),
    });

    const ownerOkExpr = this.hasCustomWidgetSource ? 'true' : 'Boolean(o.ownerId)';

    if (!client.needsReinject && client.lastSentPayloadJson === stablePayloadJson) {
      try {
        const aliveRes = (await this.sendRpc(client, 'Runtime.evaluate', {
          expression: `(() => { const o = globalThis.__zeroGrokOverview; return Boolean(o && !o.isDisposed?.() && ${ownerOkExpr}); })()`,
          returnByValue: true,
        })) as { result?: { value?: unknown } } | undefined;
        if (aliveRes?.result?.value !== false) {
          return items.length;
        }
        client.needsReinject = true;
      } catch {
        return items.length;
      }
    }

    if (client.needsReinject) {
      await this.sendRpc(client, 'Runtime.evaluate', { expression: this.widgetSource }).catch(() => {});
      client.needsReinject = false;
    }

    const payload: OverviewPayload = {
      conversationId: client.conversationId,
      updatedAt: new Date().toISOString(),
      items,
    };

    try {
      const evalRes = (await this.sendRpc(client, 'Runtime.evaluate', {
        expression: `(() => { const o = globalThis.__zeroGrokOverview; if (!o || o.isDisposed?.() || !(${ownerOkExpr})) return false; o.update(${JSON.stringify(payload)}); return true; })()`,
        returnByValue: true,
      })) as { result?: { value?: unknown } } | undefined;

      if (evalRes?.result?.value === false) {
        client.needsReinject = true;
        await this.sendRpc(client, 'Runtime.evaluate', { expression: this.widgetSource });
        await this.sendRpc(client, 'Runtime.evaluate', {
          expression: `globalThis.__zeroGrokOverview?.update(${JSON.stringify(payload)})`,
        });
        client.needsReinject = false;
      }
      client.lastSentPayloadJson = stablePayloadJson;
    } catch {
      client.lastSentPayloadJson = undefined;
    }

    return items.length;
  }
}
