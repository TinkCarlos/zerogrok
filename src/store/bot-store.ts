import crypto from 'node:crypto';
import { realpathSync } from 'node:fs';
import { link, lstat, mkdir, open, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { getDirectoryIdentity, resolveProjectPath } from '../shared/project-path.ts';
import { deadRunPatch, isProcessAlive, STALE_NO_PID_MS } from '../shared/run-liveness.ts';
import { compareRunTime, groupRunsByRoot, resolveTreeProject, UNATTRIBUTED_PROJECT } from '../shared/run-projects.ts';
import {
  CONVERSATION_CANCEL_SIGNAL_PREFIX,
  CONVERSATION_TITLES_CACHE_FILE,
  conversationHookStateFileName,
  readPluginSettings,
  resolveEffectivePluginSettings,
} from '../shared/plugin-data.ts';
import {
  AGENT_TYPES,
  DEFAULT_MAX_CONCURRENT_GLOBAL,
  DEFAULT_MAX_CONCURRENT_PER_BOT,
  DEFAULT_MAX_CONCURRENT_PER_ENGINE,
  DEFAULT_MAX_RUNS_RETAINED,
  MAX_CONCURRENT_ENGINE_LIMIT,
  MAX_CONCURRENT_GLOBAL_LIMIT,
  MAX_CONCURRENT_PER_BOT_LIMIT,
  MAX_RUNS_RETAINED,
  MIN_RUNS_RETAINED,
  UI_LOCALES,
  UI_THEMES,
  modelProfileKey,
  type AgentOptionsCatalog,
  type AgentType,
  type BotConfig,
  type BotCreateInput,
  type BotRunRecord,
  type BotUpdateInput,
  type PluginSettings,
  type PluginSettingsUpdateInput,
  type UiLocale,
  type UiPrefs,
  type UiTheme,
} from '../shared/types.ts';
import { sanitizeTelemetry } from '../mcp/telemetry.ts';
import {
  BOT_ID_REGEX,
  BotConfigSchema,
  BotCreateSchema,
  BotUpdateSchema,
  normalizeBotRecord,
  normalizeRunRecord,
  resolveDataDir,
  slugifyBotId,
  truncateUtf8,
} from '../shared/validation.ts';

const DEFAULT_MAX_RUNS = DEFAULT_MAX_RUNS_RETAINED;
export const MAX_CONCURRENT_RUNS_PER_BOT = MAX_CONCURRENT_PER_BOT_LIMIT;
const DEFAULT_MAX_CONCURRENT_RUNS = DEFAULT_MAX_CONCURRENT_GLOBAL;
const DEFAULT_MAX_CONCURRENT_RUNS_PER_ENGINE = DEFAULT_MAX_CONCURRENT_PER_ENGINE;
const MAX_STORED_TEXT_BYTES = 256 * 1024;
const LOCK_FILENAME = '.store.lock';
const LOCK_TIMEOUT_MS = 20_000;
const STALE_LOCK_MS = 10_000;
const DEFAULT_HOOK_STATE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const STALE_TMP_MAX_AGE_MS = 10 * 60 * 1000;

export interface AuxiliaryGcReport {
  removedOutputs: number;
  removedEvents: number;
  removedHookStates: number;
  freedBytes: number;
  remainingBytes: number;
}

export type RunAdmissionErrorCode = 'busy' | 'multi_model_task_mismatch';

export class RunAdmissionError extends Error {
  readonly code: RunAdmissionErrorCode;

  constructor(message: string, code?: RunAdmissionErrorCode) {
    super(message);
    this.code =
      code ?? (message.startsWith('multi_model_task_mismatch:') ? 'multi_model_task_mismatch' : 'busy');
  }
}

function concurrencyLimit(value: string | undefined, fallback: number): number {
  const limit = Number(value);
  return Number.isSafeInteger(limit) && limit > 0 ? limit : fallback;
}

function normalizeCwd(cwd: string): string {
  try { return realpathSync(cwd); } catch { return path.resolve(cwd); }
}

function canWrite(run: BotRunRecord): boolean {
  return run.permissionMode === 'agent' || run.permissionMode === 'full';
}

function describeRun(run: BotRunRecord): string {
  return `${run.botId} (${run.runId}, ${run.agent}:${run.permissionMode})`;
}

function describeOccupancy(runs: BotRunRecord[]): string {
  const shown = runs.slice(0, 8).map(describeRun).join(', ');
  return runs.length > 8 ? `${shown}, +${runs.length - 8} more` : shown;
}

function syncBlockingAncestors(record: BotRunRecord, active: BotRunRecord[]): Set<string> {
  const byId = new Map(active.map((run) => [run.runId, run]));
  const ancestors = new Set<string>();
  let current: BotRunRecord | undefined = record;
  // Stop at the first edge where the caller is not blocked waiting for its child.
  while (current?.syncPeerCall && current.parentRunId && !ancestors.has(current.parentRunId)) {
    ancestors.add(current.parentRunId);
    current = byId.get(current.parentRunId);
  }
  return ancestors;
}

function deriveRunModelProfileKey(run: Pick<BotRunRecord, 'agent' | 'modelProfileKey' | 'telemetry'>): string {
  return (
    run.modelProfileKey ||
    modelProfileKey({
      agent: run.agent,
      model: run.telemetry?.requestedModel,
      reasoningEffort: run.telemetry?.requestedReasoningEffort,
    })
  );
}

function busyReason(record: BotRunRecord, active: BotRunRecord[], settings?: PluginSettings): string | undefined {
  if (canWrite(record)) {
    const cwd = record.canonicalCwd;
    const exemptAncestors = syncBlockingAncestors(record, active);
    const holder = active.find((run) => {
      if (exemptAncestors.has(run.runId) || !canWrite(run) || !run.cwd) return false;
      // Concurrent CoW sandboxes write to isolated APFS clones and serialize 3-way merges in zerogrokd.
      if (record.isolationMode === 'cow' && run.isolationMode === 'cow') return false;
      return (
        (record.cwdIdentity !== undefined && run.cwdIdentity === record.cwdIdentity) ||
        (run.canonicalCwd ?? normalizeCwd(run.cwd)) === cwd
      );
    });
    if (holder) return `cwd_write_conflict: ${describeRun(holder)} is writing in "${cwd}". Run serially or pass an independent cwd.`;
  }
  const effective = settings ? resolveEffectivePluginSettings(settings) : undefined;
  const rawBotLimit = concurrencyLimit(
    process.env.ZEROGROK_MAX_CONCURRENT_RUNS_PER_BOT,
    effective?.maxConcurrentPerBot ?? MAX_CONCURRENT_RUNS_PER_BOT,
  );
  const botLimit = Math.min(MAX_CONCURRENT_RUNS_PER_BOT, rawBotLimit);
  const botRuns = active.filter(
    (run) =>
      run.botId === record.botId &&
      !(record.slotId && run.slotId === record.slotId && record.fromRunIds?.includes(run.runId)),
  );
  const recordProfileKey = deriveRunModelProfileKey(record);
  const mismatch = botRuns.find((run) => {
    const otherProfileKey = deriveRunModelProfileKey(run);
    if (otherProfileKey === recordProfileKey) return false;
    const sameMultiModelGroup = Boolean(
      record.multiModelGroupId &&
        run.multiModelGroupId &&
        record.multiModelGroupId === run.multiModelGroupId &&
        record.multiModelTaskHash &&
        run.multiModelTaskHash &&
        record.multiModelTaskHash === run.multiModelTaskHash,
    );
    return !sameMultiModelGroup;
  });
  if (mismatch) {
    const otherProfileKey = deriveRunModelProfileKey(mismatch);
    return `multi_model_task_mismatch: Bot "${record.botId}" cannot run different models (${otherProfileKey} vs ${recordProfileKey}) on different tasks concurrently. Occupied by ${describeRun(mismatch)}.`;
  }
  if (botRuns.length >= botLimit) {
    return `bot_limit: ${record.botId} has ${botRuns.length}/${botLimit} active runs (max ${MAX_CONCURRENT_RUNS_PER_BOT} concurrent instances per agent). Occupied by ${describeOccupancy(botRuns)}.`;
  }
  const globalLimit = concurrencyLimit(
    process.env.ZEROGROK_MAX_CONCURRENT_RUNS,
    effective?.maxConcurrentGlobal ?? DEFAULT_MAX_CONCURRENT_RUNS,
  );
  if (active.length >= globalLimit) {
    return `global_limit: ${active.length}/${globalLimit} active runs. Occupied by ${describeOccupancy(active)}.`;
  }
  const engineLimit = concurrencyLimit(
    process.env.ZEROGROK_MAX_CONCURRENT_RUNS_PER_ENGINE,
    effective?.maxConcurrentPerEngine ?? DEFAULT_MAX_CONCURRENT_RUNS_PER_ENGINE,
  );
  const engineRuns = active.filter((run) => run.agent === record.agent);
  if (engineRuns.length >= engineLimit) {
    return `engine_limit: ${record.agent} has ${engineRuns.length}/${engineLimit} active runs. Occupied by ${describeOccupancy(engineRuns)}.`;
  }
  return undefined;
}

interface LockOwner {
  pid: number;
  token: string;
  createdAt: number;
}

async function readLockOwner(lockPath: string): Promise<LockOwner | undefined> {
  try {
    const owner = JSON.parse(await readFile(lockPath, 'utf8')) as LockOwner;
    if (Number.isSafeInteger(owner.pid) && owner.pid > 0 &&
        typeof owner.token === 'string' && Number.isFinite(owner.createdAt)) return owner;
  } catch {}
  return undefined;
}

function processHasExited(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

async function staleLockIdentity(lockPath: string, staleLockMs = STALE_LOCK_MS): Promise<string | undefined> {
  try {
    const info = await lstat(lockPath);
    if (info.isSymbolicLink()) return `link:${info.ino}`;
    const owner = await readLockOwner(lockPath);
    if (owner && Date.now() - owner.createdAt >= staleLockMs && processHasExited(owner.pid)) {
      return owner.token;
    }
  } catch {}
  return undefined;
}

interface BotsFileShape {
  version: 1;
  bots: BotConfig[];
}

interface RunsFileShape {
  version: 1;
  runs: BotRunRecord[];
}

interface StatSignature {
  ino: bigint;
  size: bigint;
  mtimeNs: bigint;
  ctimeNs: bigint;
}

interface IndexedCache<T> {
  sig: StatSignature;
  items: T[];
  byId: Map<string, T>;
}

function statSigOf(st: { ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }): StatSignature {
  return { ino: st.ino, size: st.size, mtimeNs: st.mtimeNs, ctimeNs: st.ctimeNs };
}

function sameStatSig(a: StatSignature, b: StatSignature): boolean {
  return a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

function buildIndexedCache<T>(sig: StatSignature, items: T[], getId: (item: T) => string): IndexedCache<T> {
  // Round-trip through JSON so cached objects match on-disk JSON.parse (no undefined-valued own properties).
  const cloned = JSON.parse(JSON.stringify(items)) as T[];
  const byId = new Map<string, T>();
  for (const item of cloned) byId.set(getId(item), item);
  return { sig, items: cloned, byId };
}

function reconcileActiveRuns(runs: BotRunRecord[], nowMs: number): { active: BotRunRecord[]; reconciled: boolean } {
  const active: BotRunRecord[] = [];
  let reconciled = false;
  for (const [index, run] of runs.entries()) {
    if (run.status !== 'running') continue;
    if (isProcessAlive(run.pid ?? run.ownerPid)) {
      active.push(run);
      continue;
    }
    // A live owner may still save the result of a CLI that has already exited.
    if (run.pid !== undefined && isProcessAlive(run.ownerPid)) continue;
    if (
      run.pid === undefined &&
      run.ownerPid === undefined &&
      nowMs - Date.parse(run.startedAt) <= STALE_NO_PID_MS
    ) {
      continue;
    }
    runs[index] = { ...run, ...deadRunPatch(run, nowMs) };
    reconciled = true;
  }
  return { active, reconciled };
}

export class BotStore {
  readonly dataDir: string;
  private readonly botsPath: string;
  private readonly runsPath: string;
  private readonly prefsPath: string;
  private readonly optionsCachePath: string;
  private readonly maxRuns: number;
  private readonly explicitMaxRuns?: number;
  private readonly lockTimeoutMs: number;
  private readonly staleLockMs: number;
  private queue: Promise<unknown> = Promise.resolve();
  private botsCache: IndexedCache<BotConfig> | null = null;
  private runsCache: IndexedCache<BotRunRecord> | null = null;

  constructor(options: { dataDir?: string; maxRuns?: number; lockTimeoutMs?: number; staleLockMs?: number } = {}) {
    this.dataDir = resolveDataDir(options.dataDir);
    this.botsPath = path.join(this.dataDir, 'bots.json');
    this.runsPath = path.join(this.dataDir, 'runs.json');
    this.prefsPath = path.join(this.dataDir, 'ui-prefs.json');
    this.optionsCachePath = path.join(this.dataDir, 'agent-options-cache.json');
    this.explicitMaxRuns = options.maxRuns;
    this.maxRuns = options.maxRuns ?? DEFAULT_MAX_RUNS;
    this.lockTimeoutMs = options.lockTimeoutMs ?? LOCK_TIMEOUT_MS;
    this.staleLockMs = options.staleLockMs ?? STALE_LOCK_MS;
  }

  private enqueue<T>(op: () => Promise<T>): Promise<T> {
    const run = this.queue.then(op, op);
    // Keep internal queue settled so one failure never stalls later operations.
    this.queue = run.catch(() => {});
    return run;
  }

  private async withFileLock<T>(
    op: () => Promise<T>,
    lockPath = path.join(this.dataDir, LOCK_FILENAME),
    deadline = Date.now() + this.lockTimeoutMs,
  ): Promise<T> {
    await mkdir(this.dataDir, { recursive: true });
    const owner = { pid: process.pid, token: crypto.randomUUID(), createdAt: Date.now() };
    const candidate = `${lockPath}.${owner.token}.tmp`;
    await writeFile(candidate, JSON.stringify(owner), { flag: 'wx', mode: 0o600 });
    try {
      while (true) {
        try {
          await link(candidate, lockPath);
          break;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
          const stale = await staleLockIdentity(lockPath, this.staleLockMs);
          if (stale !== undefined) {
            // Reapers serialize and recheck so only one can unlink the expired owner.
            await this.withFileLock(async () => {
              if ((await staleLockIdentity(lockPath, this.staleLockMs)) === stale) {
                await unlink(lockPath).catch((unlinkErr) => {
                  if ((unlinkErr as NodeJS.ErrnoException).code !== 'ENOENT') throw unlinkErr;
                });
              }
            }, `${lockPath}.reap`, deadline);
            continue;
          }
          if (Date.now() >= deadline) {
            const owner = await readLockOwner(lockPath);
            const detail = owner ? ` (PID ${owner.pid})` : ' (legacy or unreadable lock; owner cannot be verified)';
            throw new Error(`Timed out acquiring BotStore lock at ${lockPath}${detail}`);
          }
          await new Promise((resolve) => setTimeout(resolve, 5 + Math.floor(Math.random() * 15)));
        }
      }
    } finally {
      await unlink(candidate).catch(() => {});
    }
    try {
      return await op();
    } finally {
      if ((await readLockOwner(lockPath))?.token === owner.token) await unlink(lockPath).catch(() => {});
    }
  }

  private enqueueWrite<T>(op: () => Promise<T>): Promise<T> {
    return this.enqueue(() => this.withFileLock(op));
  }

  private async atomicWriteJson(filePath: string, payload: unknown, compact = false): Promise<void> {
    await mkdir(this.dataDir, { recursive: true });
    const tmpPath = path.join(
      this.dataDir,
      `.${path.basename(filePath)}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`,
    );
    try {
      const serialized = compact ? JSON.stringify(payload) : `${JSON.stringify(payload, null, 2)}\n`;
      await writeFile(tmpPath, serialized, {
        encoding: 'utf8',
        mode: 0o600,
      });
      await rename(tmpPath, filePath);
    } catch (err) {
      await unlink(tmpPath).catch(() => {});
      throw err;
    }
  }

  private async readJsonObjectFile(filePath: string, invalidMessage: string): Promise<Record<string, unknown> | null> {
    let rawText: string;
    try {
      rawText = await readFile(filePath, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      await this.quarantineCorruptFile(filePath, err);
      return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      await this.quarantineCorruptFile(filePath, new Error(invalidMessage));
      return null;
    }
    return parsed as Record<string, unknown>;
  }

  private async loadIndexedCollection<T>(
    filePath: string,
    key: 'bots' | 'runs',
    getCache: () => IndexedCache<T> | null,
    setCache: (next: IndexedCache<T> | null) => void,
    normalize: (rawList: unknown[]) => T[],
    getId: (item: T) => string,
  ): Promise<IndexedCache<T>> {
    const empty: IndexedCache<T> = { sig: { ino: 0n, size: 0n, mtimeNs: 0n, ctimeNs: 0n }, items: [], byId: new Map() };
    let currentStat;
    try {
      currentStat = await stat(filePath, { bigint: true });
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        setCache(null);
        return empty;
      }
      throw err;
    }
    const existing = getCache();
    if (existing && sameStatSig(existing.sig, statSigOf(currentStat))) {
      return existing;
    }

    let rawText: string;
    let fileSig: StatSignature;
    let fh;
    try {
      fh = await open(filePath, 'r');
      const [fhStat, text] = await Promise.all([fh.stat({ bigint: true }), fh.readFile({ encoding: 'utf8' })]);
      fileSig = statSigOf(fhStat);
      rawText = text;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        setCache(null);
        return empty;
      }
      throw err;
    } finally {
      await fh?.close().catch(() => {});
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch (err) {
      setCache(null);
      await this.quarantineCorruptFile(filePath, err);
      return empty;
    }

    let rawList: unknown[] | undefined;
    if (Array.isArray(parsed)) {
      rawList = parsed;
    } else if (parsed && typeof parsed === 'object') {
      const candidate = (parsed as Record<string, unknown>)[key];
      if (Array.isArray(candidate)) rawList = candidate;
    }
    if (!rawList) {
      setCache(null);
      await this.quarantineCorruptFile(filePath, new Error(`Invalid ${key} file structure`));
      return empty;
    }

    const items = normalize(rawList);
    const byId = new Map<string, T>();
    for (const item of items) byId.set(getId(item), item);
    const next: IndexedCache<T> = { sig: fileSig, items, byId };
    setCache(next);
    return next;
  }

  private async quarantineCorruptFile(filePath: string, err: unknown): Promise<void> {
    const quarantinePath = `${filePath}.corrupt.${Date.now()}`;
    console.error(`[bot-store] Quarantining corrupt file ${filePath}:`, err);
    await rename(filePath, quarantinePath).catch(() => {});
  }

  private loadBotsCache(): Promise<IndexedCache<BotConfig>> {
    return this.loadIndexedCollection(
      this.botsPath,
      'bots',
      () => this.botsCache,
      (next) => { this.botsCache = next; },
      (rawList) => {
        const seenIds = new Set<string>();
        const seenNames = new Set<string>();
        const result: BotConfig[] = [];
        for (const item of rawList) {
          const bot = normalizeBotRecord(item);
          if (!bot) continue;
          const nameKey = bot.name.toLowerCase();
          if (seenIds.has(bot.id) || seenNames.has(nameKey)) continue;
          seenIds.add(bot.id);
          seenNames.add(nameKey);
          result.push(bot);
        }
        return result;
      },
      (b) => b.id,
    );
  }

  private async loadBotsInternal(): Promise<BotConfig[]> {
    const cache = await this.loadBotsCache();
    return cache.items.map((b) => structuredClone(b));
  }

  private async saveBotsInternal(bots: BotConfig[]): Promise<void> {
    const payload: BotsFileShape = { version: 1, bots };
    await this.atomicWriteJson(this.botsPath, payload);
    const st = await stat(this.botsPath, { bigint: true }).catch(() => null);
    this.botsCache = st ? buildIndexedCache(statSigOf(st), bots, (b) => b.id) : null;
  }

  private loadRunsCache(): Promise<IndexedCache<BotRunRecord>> {
    return this.loadIndexedCollection(
      this.runsPath,
      'runs',
      () => this.runsCache,
      (next) => { this.runsCache = next; },
      (rawList) => {
        const seenIds = new Set<string>();
        const result: BotRunRecord[] = [];
        for (const item of rawList) {
          const run = normalizeRunRecord(item);
          if (!run || seenIds.has(run.runId)) continue;
          seenIds.add(run.runId);
          result.push(run);
        }
        return result;
      },
      (r) => r.runId,
    );
  }

  private async loadRunsInternal(): Promise<BotRunRecord[]> {
    const cache = await this.loadRunsCache();
    return cache.items.map((r) => structuredClone(r));
  }

  private async saveRunsInternal(runs: BotRunRecord[]): Promise<void> {
    const effectiveMaxRuns = this.explicitMaxRuns ?? this.getPluginSettings().maxRunsRetained ?? this.maxRuns;
    let retainedCount = runs.length;
    const evicted = new Set<BotRunRecord>();
    if (retainedCount > effectiveMaxRuns) {
      const finishedTrees = [...groupRunsByRoot(runs).values()]
        .filter((tree) => tree.every((run) => run.status !== 'running'))
        .map((tree) => ({
          tree,
          endedAt: tree.map((run) => run.finishedAt ?? run.lastActivityAt ?? run.startedAt)
            .reduce((latest, at) => compareRunTime(at, latest) > 0 ? at : latest),
        }))
        .sort((a, b) => compareRunTime(a.endedAt, b.endedAt) ||
          runs.indexOf(b.tree[0]) - runs.indexOf(a.tree[0]));
      for (const { tree } of finishedTrees) {
        if (retainedCount <= effectiveMaxRuns) break;
        tree.forEach((run) => evicted.add(run));
        retainedCount -= tree.length;
      }
    }
    const retained = runs.filter((run) => !evicted.has(run));
    const payload: RunsFileShape = { version: 1, runs: retained };
    await this.atomicWriteJson(this.runsPath, payload, true);
    const st = await stat(this.runsPath, { bigint: true }).catch(() => null);
    this.runsCache = st ? buildIndexedCache(statSigOf(st), retained, (r) => r.runId) : null;
    if (evicted.size > 0) {
      await this.removeEvictedRunFiles(Array.from(evicted, (run) => run.runId));
    }
  }

  private async removeEvictedRunFiles(evictedRunIds: readonly string[]): Promise<void> {
    await Promise.all(
      evictedRunIds.flatMap((runId) => {
        if (!runId || runId.includes('/') || runId.includes('\\') || runId === '.' || runId === '..') {
          return [];
        }
        return [
          unlink(path.join(this.dataDir, 'run-outputs', `${runId}.txt`)).catch(() => {}),
          unlink(path.join(this.dataDir, 'run-events', `${runId}.jsonl`)).catch(() => {}),
        ];
      }),
    );
  }

  private sanitizeRun(record: BotRunRecord): BotRunRecord {
    return {
      ...record,
      output: truncateUtf8(record.output, MAX_STORED_TEXT_BYTES),
      ...(record.error !== undefined
        ? { error: truncateUtf8(record.error, MAX_STORED_TEXT_BYTES) }
        : {}),
      ...(record.lastProgress !== undefined
        ? { lastProgress: truncateUtf8(record.lastProgress, 1024) }
        : {}),
      ...(record.recentStderr !== undefined
        ? { recentStderr: truncateUtf8(record.recentStderr, 4096) }
        : {}),
      ...(record.telemetry !== undefined
        ? { telemetry: sanitizeTelemetry(record.telemetry) }
        : {}),
    };
  }

  private async loadPrefsInternal(): Promise<UiPrefs> {
    const parsed = await this.readJsonObjectFile(this.prefsPath, 'Invalid ui-prefs file structure');
    if (!parsed) return {};
    const prefs: UiPrefs = {};
    if (typeof parsed.locale === 'string' && (UI_LOCALES as readonly string[]).includes(parsed.locale)) {
      prefs.locale = parsed.locale as UiLocale;
    }
    if (typeof parsed.theme === 'string' && (UI_THEMES as readonly string[]).includes(parsed.theme)) {
      prefs.theme = parsed.theme as UiTheme;
    }
    return prefs;
  }

  async getUiPrefs(): Promise<UiPrefs> {
    return this.enqueue(() => this.loadPrefsInternal());
  }

  async getLocale(): Promise<UiLocale | undefined> {
    return this.enqueue(async () => {
      const prefs = await this.loadPrefsInternal();
      return prefs.locale;
    });
  }

  async setLocale(locale: UiLocale): Promise<UiLocale> {
    if (!(UI_LOCALES as readonly string[]).includes(locale)) {
      throw new Error(`Unsupported UI locale: "${String(locale)}"`);
    }
    return this.enqueueWrite(async () => {
      const current = await this.loadPrefsInternal();
      await this.atomicWriteJson(this.prefsPath, {
        version: 1,
        locale,
        ...(current.theme ? { theme: current.theme } : {}),
      });
      return locale;
    });
  }

  async getTheme(): Promise<UiTheme | undefined> {
    return this.enqueue(async () => {
      const prefs = await this.loadPrefsInternal();
      return prefs.theme;
    });
  }

  async setTheme(theme: UiTheme): Promise<UiTheme> {
    if (!(UI_THEMES as readonly string[]).includes(theme)) {
      throw new Error(`Unsupported UI theme: "${String(theme)}"`);
    }
    return this.enqueueWrite(async () => {
      const current = await this.loadPrefsInternal();
      await this.atomicWriteJson(this.prefsPath, {
        version: 1,
        ...(current.locale ? { locale: current.locale } : {}),
        theme,
      });
      return theme;
    });
  }

  private async loadAgentOptionsCacheInternal(): Promise<Partial<Record<AgentType, AgentOptionsCatalog>>> {
    const parsed = await this.readJsonObjectFile(this.optionsCachePath, 'Invalid agent-options-cache file structure');
    if (!parsed) return {};
    if (parsed.version !== 1 || !parsed.catalogs || typeof parsed.catalogs !== 'object' || Array.isArray(parsed.catalogs)) {
      await this.quarantineCorruptFile(this.optionsCachePath, new Error('Invalid agent-options-cache file structure'));
      return {};
    }
    const catalogs = parsed.catalogs as Record<string, unknown>;
    const result: Partial<Record<AgentType, AgentOptionsCatalog>> = {};
    for (const agent of AGENT_TYPES) {
      const entry = catalogs[agent];
      if (isValidCachedCatalog(agent, entry)) result[agent] = entry;
    }
    return result;
  }

  /** Return the persisted model catalog for an agent, if valid. */
  async getAgentOptionsCatalog(agent: AgentType): Promise<AgentOptionsCatalog | undefined> {
    return this.enqueue(async () => {
      const cache = await this.loadAgentOptionsCacheInternal();
      return cache[agent];
    });
  }

  /** Persist a valid non-empty, error-free model catalog for an agent. */
  async saveAgentOptionsCatalog(agent: AgentType, catalog: AgentOptionsCatalog): Promise<void> {
    if (!isValidCachedCatalog(agent, catalog)) return;
    await this.enqueueWrite(async () => {
      const cache = await this.loadAgentOptionsCacheInternal();
      cache[agent] = catalog;
      await this.atomicWriteJson(this.optionsCachePath, { version: 1, catalogs: cache });
    });
  }

  getPluginSettings(): PluginSettings {
    return readPluginSettings(this.dataDir);
  }

  async setPluginEnabled(enabled: boolean): Promise<PluginSettings> {
    return this.enqueueWrite(async () => {
      const current = this.getPluginSettings();
      if (current.settingsError) {
        throw Object.assign(new Error(current.settingsError), { code: 'settings_unavailable' });
      }
      const settings: PluginSettings = {
        ...current,
        version: 1,
        pluginEnabled: enabled,
      };
      delete settings.settingsError;
      await this.atomicWriteJson(path.join(this.dataDir, 'settings.json'), settings);
      return settings;
    });
  }

  async updatePluginSettings(patch: PluginSettingsUpdateInput): Promise<PluginSettings> {
    const assertIntRange = (name: string, val: unknown, min: number, max: number): number => {
      if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < min || val > max) {
        throw new Error(`${name} must be an integer between ${min} and ${max}.`);
      }
      return val;
    };
    if (patch.autoUpdate !== undefined && typeof patch.autoUpdate !== 'boolean') {
      throw new Error('autoUpdate must be a boolean.');
    }
    if (patch.maxConcurrentPerBot !== undefined) {
      assertIntRange('maxConcurrentPerBot', patch.maxConcurrentPerBot, 1, MAX_CONCURRENT_RUNS_PER_BOT);
    }
    if (patch.maxConcurrentGlobal !== undefined) {
      assertIntRange('maxConcurrentGlobal', patch.maxConcurrentGlobal, 1, MAX_CONCURRENT_GLOBAL_LIMIT);
    }
    if (patch.maxConcurrentPerEngine !== undefined) {
      assertIntRange('maxConcurrentPerEngine', patch.maxConcurrentPerEngine, 1, MAX_CONCURRENT_ENGINE_LIMIT);
    }
    if (patch.maxRunsRetained !== undefined) {
      assertIntRange('maxRunsRetained', patch.maxRunsRetained, MIN_RUNS_RETAINED, MAX_RUNS_RETAINED);
    }
    if (patch.onboardingCompletedAt !== undefined) {
      if (typeof patch.onboardingCompletedAt !== 'string' || !patch.onboardingCompletedAt.trim()) {
        throw new Error('onboardingCompletedAt must be a non-empty string.');
      }
    }
    if (patch.onboardingDismissed !== undefined && typeof patch.onboardingDismissed !== 'boolean') {
      throw new Error('onboardingDismissed must be a boolean.');
    }

    return this.enqueueWrite(async () => {
      const current = this.getPluginSettings();
      if (current.settingsError) {
        throw Object.assign(new Error(current.settingsError), { code: 'settings_unavailable' });
      }
      const next: PluginSettings = {
        ...current,
        version: 1,
        pluginEnabled: current.pluginEnabled,
        ...(patch.autoUpdate !== undefined ? { autoUpdate: patch.autoUpdate } : {}),
        ...(patch.maxConcurrentPerBot !== undefined ? { maxConcurrentPerBot: patch.maxConcurrentPerBot } : {}),
        ...(patch.maxConcurrentGlobal !== undefined ? { maxConcurrentGlobal: patch.maxConcurrentGlobal } : {}),
        ...(patch.maxConcurrentPerEngine !== undefined ? { maxConcurrentPerEngine: patch.maxConcurrentPerEngine } : {}),
        ...(patch.maxRunsRetained !== undefined ? { maxRunsRetained: patch.maxRunsRetained } : {}),
        ...(patch.onboardingCompletedAt !== undefined ? { onboardingCompletedAt: patch.onboardingCompletedAt.trim() } : {}),
        ...(patch.onboardingDismissed !== undefined ? { onboardingDismissed: patch.onboardingDismissed } : {}),
      };
      delete next.settingsError;
      await this.atomicWriteJson(path.join(this.dataDir, 'settings.json'), next);
      return next;
    });
  }

  async setAllBotsEnabled(enabled: boolean) {
    return this.enqueueWrite(async () => {
      let document: unknown;
      try {
        document = JSON.parse(await readFile(this.botsPath, 'utf8'));
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new Error('Cannot read bots.json for bulk update.', { cause: err });
        }
        const entry = await lstat(this.botsPath).catch((statError: NodeJS.ErrnoException) => {
          if (statError.code !== 'ENOENT') {
            throw new Error('Cannot inspect bots.json for bulk update.', { cause: statError });
          }
        });
        if (entry) {
          const reason = entry.isSymbolicLink() ? ' (dangling symbolic link)' : '';
          throw new Error(`Cannot read bots.json for bulk update${reason}.`, { cause: err });
        }
        document = [];
      }

      const envelope = document as { version?: unknown; bots?: unknown } | null;
      const rows = Array.isArray(document)
        ? document
        : envelope?.version === 1 || envelope?.version === undefined ? envelope?.bots : undefined;
      if (!Array.isArray(rows)) throw new Error('Invalid bots.json structure.');
      const ids = new Set<string>();
      const names = new Set<string>();
      let changedCount = 0;
      const updatedAt = new Date().toISOString();
      const bots = rows.map((row, index) => {
        const bot = normalizeBotRecord(row);
        if (!bot || ids.has(bot.id) || names.has(bot.name.toLowerCase())) {
          throw new Error(`Invalid or duplicate Bot at bots.json index ${index}.`);
        }
        ids.add(bot.id);
        names.add(bot.name.toLowerCase());
        if (bot.enabled === enabled) return bot;

        changedCount += 1;
        rows[index] = { ...row, enabled, updatedAt };
        return { ...bot, enabled, updatedAt };
      });
      if (changedCount > 0) {
        await this.atomicWriteJson(this.botsPath, document);
        this.botsCache = null;
      }
      return { bots, changedCount, enabledCount: enabled ? bots.length : 0, total: bots.length };
    });
  }

  async listBots(): Promise<BotConfig[]> {
    return this.enqueue(() => this.loadBotsInternal());
  }

  async getBot(id: string): Promise<BotConfig | undefined> {
    return this.enqueue(async () => {
      const hit = (await this.loadBotsCache()).byId.get(id);
      return hit ? structuredClone(hit) : undefined;
    });
  }

  async createBot(input: BotCreateInput): Promise<BotConfig> {
    const parsed = BotCreateSchema.parse(input);
    return this.enqueueWrite(async () => {
      const bots = await this.loadBotsInternal();
      const id = parsed.id ?? slugifyBotId(parsed.name);
      if (!BOT_ID_REGEX.test(id)) {
        throw new Error(`Invalid bot id: "${id}"`);
      }
      if (bots.some((b) => b.id === id)) {
        throw new Error(`Bot with id "${id}" already exists`);
      }
      const nameLower = parsed.name.toLowerCase();
      if (bots.some((b) => b.name.toLowerCase() === nameLower)) {
        throw new Error(`Bot with name "${parsed.name}" already exists`);
      }

      const now = new Date().toISOString();
      const bot: BotConfig = {
        id,
        name: parsed.name,
        agent: parsed.agent,
        ...(parsed.model ? { model: parsed.model } : {}),
        ...(parsed.contextWindow ? { contextWindow: parsed.contextWindow } : {}),
        ...(parsed.reasoningEffort ? { reasoningEffort: parsed.reasoningEffort } : {}),
        ...(parsed.speedMode ? { speedMode: parsed.speedMode } : {}),
        ...(parsed.extraModels?.length ? { extraModels: parsed.extraModels } : {}),
        routingPrompt: parsed.routingPrompt,
        ...(parsed.systemPrompt ? { systemPrompt: parsed.systemPrompt } : {}),
        permissionMode: parsed.permissionMode,
        ...(parsed.allowedPeerIds !== undefined ? { allowedPeerIds: parsed.allowedPeerIds } : {}),
        ...(parsed.fallbackBotIds !== undefined ? { fallbackBotIds: parsed.fallbackBotIds } : {}),
        enabled: parsed.enabled ?? true,
        ...(parsed.timeoutMs !== undefined ? { timeoutMs: parsed.timeoutMs } : {}),
        ...(parsed.idleTimeoutMs !== undefined ? { idleTimeoutMs: parsed.idleTimeoutMs } : {}),
        ...(parsed.extraArgs ? { extraArgs: parsed.extraArgs } : {}),
        ...(parsed.cliCommand ? { cliCommand: parsed.cliCommand } : {}),
        ...(parsed.useAcp !== undefined ? { useAcp: parsed.useAcp } : {}),
        ...(parsed.maxTotalTokens !== undefined ? { maxTotalTokens: parsed.maxTotalTokens } : {}),
        ...(parsed.tokenWarningThreshold !== undefined ? { tokenWarningThreshold: parsed.tokenWarningThreshold } : {}),
        ...(parsed.sessionPersistence !== undefined ? { sessionPersistence: parsed.sessionPersistence } : {}),
        ...(parsed.warmPool !== undefined ? { warmPool: parsed.warmPool } : {}),
        ...(parsed.seatbeltProfile !== undefined ? { seatbeltProfile: parsed.seatbeltProfile } : {}),
        createdAt: now,
        updatedAt: now,
      };

      bots.push(bot);
      await this.saveBotsInternal(bots);
      return bot;
    });
  }

  async updateBot(input: BotUpdateInput): Promise<BotConfig> {
    const parsed = BotUpdateSchema.parse(input);
    return this.enqueueWrite(async () => {
      const bots = await this.loadBotsInternal();
      const idx = bots.findIndex((b) => b.id === parsed.id);
      if (idx === -1) {
        throw new Error(`Bot "${parsed.id}" not found`);
      }
      const current = bots[idx];

      if (parsed.name !== undefined) {
        const nameLower = parsed.name.toLowerCase();
        if (bots.some((b) => b.id !== parsed.id && b.name.toLowerCase() === nameLower)) {
          throw new Error(`Bot with name "${parsed.name}" already exists`);
        }
      }

      const next: BotConfig = {
        ...current,
        ...(parsed.name !== undefined ? { name: parsed.name } : {}),
        ...(parsed.agent !== undefined ? { agent: parsed.agent } : {}),
        ...(parsed.routingPrompt !== undefined ? { routingPrompt: parsed.routingPrompt } : {}),
        ...(parsed.permissionMode !== undefined ? { permissionMode: parsed.permissionMode } : {}),
        ...(parsed.enabled !== undefined ? { enabled: parsed.enabled } : {}),
        updatedAt: new Date().toISOString(),
      };

      const clearableEmptyStringFields = [
        'model', 'contextWindow', 'reasoningEffort', 'speedMode', 'systemPrompt', 'cliCommand',
      ] as const;
      const clearableEmptyArrayFields = ['extraModels', 'extraArgs', 'fallbackBotIds'] as const;
      const clearableNullFields = [
        'timeoutMs', 'idleTimeoutMs', 'allowedPeerIds', 'useAcp',
        'maxTotalTokens', 'tokenWarningThreshold', 'sessionPersistence', 'warmPool', 'seatbeltProfile',
      ] as const;
      const nextMap = next as unknown as Record<string, unknown>;
      const parsedMap = parsed as unknown as Record<string, unknown>;
      for (const field of clearableEmptyStringFields) {
        if (parsedMap[field] === undefined) continue;
        if (parsedMap[field] === null || parsedMap[field] === '') delete nextMap[field];
        else nextMap[field] = parsedMap[field];
      }
      for (const field of clearableEmptyArrayFields) {
        if (parsedMap[field] === undefined) continue;
        if (parsedMap[field] === null || (Array.isArray(parsedMap[field]) && parsedMap[field].length === 0)) {
          delete nextMap[field];
        } else nextMap[field] = parsedMap[field];
      }
      for (const field of clearableNullFields) {
        if (parsedMap[field] === undefined) continue;
        if (parsedMap[field] === null) delete nextMap[field];
        else nextMap[field] = parsedMap[field];
      }

      const validated = BotConfigSchema.parse(next);
      bots[idx] = validated;
      await this.saveBotsInternal(bots);
      return validated;
    });
  }

  async deleteBot(id: string): Promise<boolean> {
    return this.enqueueWrite(async () => {
      const bots = await this.loadBotsInternal();
      const next = bots.filter((b) => b.id !== id);
      if (next.length === bots.length) return false;
      await this.saveBotsInternal(next);
      return true;
    });
  }

  async listRuns(filter: { botId?: string; runId?: string; limit?: number } = {}): Promise<BotRunRecord[]> {
    return this.enqueue(async () => {
      const cache = await this.loadRunsCache();
      if (filter.runId) {
        const hit = cache.byId.get(filter.runId);
        if (!hit || (filter.botId && hit.botId !== filter.botId) || filter.limit === 0) return [];
        return [structuredClone(hit)];
      }
      const filtered = filter.botId ? cache.items.filter((r) => r.botId === filter.botId) : cache.items;
      const limit = filter.limit !== undefined ? Math.max(0, filter.limit) : filtered.length;
      return filtered.slice(0, limit).map((r) => structuredClone(r));
    });
  }

  async getRun(runId: string): Promise<BotRunRecord | undefined> {
    return this.enqueue(async () => {
      const hit = (await this.loadRunsCache()).byId.get(runId);
      return hit ? structuredClone(hit) : undefined;
    });
  }

  async checkRunAdmission(
    record: BotRunRecord,
    checkAdmission?: (bots: BotConfig[], settings: PluginSettings) => void,
  ): Promise<void> {
    await this.enqueueWrite(async () => {
      const runs = await this.loadRunsInternal();
      const settings = this.getPluginSettings();
      if (checkAdmission) checkAdmission(await this.loadBotsInternal(), settings);
      if (record.status !== 'running') return;

      const { active, reconciled } = reconcileActiveRuns(runs, Date.now());
      const canonicalCwd = normalizeCwd(record.cwd);
      const attributed = { ...record, canonicalCwd, cwdIdentity: getDirectoryIdentity(canonicalCwd) };
      const reason = busyReason(attributed, active, settings);
      if (reason) {
        if (reconciled) await this.saveRunsInternal(runs);
        throw new RunAdmissionError(reason);
      }
      if (reconciled) {
        await this.saveRunsInternal(runs);
      }
    });
  }

  async appendRun(
    record: BotRunRecord,
    checkAdmission?: (bots: BotConfig[], settings: PluginSettings) => void,
  ): Promise<BotRunRecord> {
    const [saved] = await this.appendRunsAtomic([record], checkAdmission);
    return saved;
  }

  async appendRunsAtomic(
    records: readonly BotRunRecord[],
    checkAdmission?: (bots: BotConfig[], settings: PluginSettings) => void,
  ): Promise<BotRunRecord[]> {
    if (records.length === 0) return [];
    return this.enqueueWrite(async () => {
      const runs = await this.loadRunsInternal();
      const settings = this.getPluginSettings();
      if (checkAdmission) checkAdmission(await this.loadBotsInternal(), settings);

      const { active, reconciled } = reconcileActiveRuns(runs, Date.now());

      const admittedActive: BotRunRecord[] = [...active];
      const results: BotRunRecord[] = [];
      for (const record of records) {
        const existing = runs.find((run) => run.runId === record.runId);
        if (existing && existing.status !== 'running') {
          results.push(existing);
          continue;
        }
        let attributed = record;
        if (!existing && record.status === 'running') {
          const canonicalCwd = normalizeCwd(record.cwd);
          attributed = { ...record, canonicalCwd, cwdIdentity: getDirectoryIdentity(canonicalCwd) };
          const reason = busyReason(attributed, admittedActive, settings);
          if (reason) {
            if (reconciled) await this.saveRunsInternal(runs);
            throw new RunAdmissionError(reason);
          }
          admittedActive.push(attributed);
        }
        if (record.parentRunId) {
          const rootId = record.rootRunId ?? record.parentRunId;
          const tree = groupRunsByRoot(runs).get(rootId) ?? [record];
          const projectId = resolveTreeProject(rootId, tree, resolveProjectPath);
          attributed = {
            ...attributed,
            projectId: projectId === UNATTRIBUTED_PROJECT ? undefined : projectId,
            projectUnattributed: projectId === UNATTRIBUTED_PROJECT ? true : undefined,
          };
        }
        results.push(this.sanitizeRun(attributed));
      }

      const replacedIds = new Set(results.map((r) => r.runId));
      const next = [...[...results].reverse(), ...runs.filter((r) => !replacedIds.has(r.runId))];
      await this.saveRunsInternal(next);
      return results;
    });
  }

  async updateRun(
    runId: string,
    patch: Partial<Omit<BotRunRecord, 'runId'>>,
    updateWithChildren?: (current: BotRunRecord, children: readonly BotRunRecord[]) => Partial<BotRunRecord> | undefined,
  ): Promise<BotRunRecord | undefined> {
    return this.enqueueWrite(async () => {
      const runs = await this.loadRunsInternal();
      const idx = runs.findIndex((r) => r.runId === runId);
      if (idx === -1) return undefined;
      const current = runs[idx];
      if (current.status !== 'running') {
        const nextSuperseded = !current.supersededByRunId ? patch.supersededByRunId : undefined;
        const nextParent =
          patch.parentRunId && patch.parentRunId !== current.parentRunId ? patch.parentRunId : undefined;
        if (nextSuperseded || nextParent) {
          const updated = this.sanitizeRun({
            ...current,
            ...(nextSuperseded ? { supersededByRunId: nextSuperseded } : {}),
            ...(nextParent ? { parentRunId: nextParent } : {}),
            runId,
          });
          runs[idx] = updated;
          await this.saveRunsInternal(runs);
          return updated;
        }
        return current;
      }
      // Handoff decisions use the same direct-child snapshot that receives the write.
      const childPatch = updateWithChildren?.(current, runs.filter((run) => run.parentRunId === runId));
      const updated = this.sanitizeRun({
        ...current, ...patch, ...childPatch,
        ...(patch.status && patch.status !== 'running' && current.handoff?.source === 'mcp_tool'
          ? { handoff: current.handoff } : {}),
        runId,
      });
      runs[idx] = updated;
      await this.saveRunsInternal(runs);
      return updated;
    });
  }

  async getLockStatus(): Promise<{ exists: boolean; ageMs?: number; stale: boolean }> {
    try {
      const info = await lstat(path.join(this.dataDir, LOCK_FILENAME));
      const ageMs = Math.max(0, Date.now() - info.mtimeMs);
      return { exists: true, ageMs, stale: ageMs > this.staleLockMs };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        return { exists: false, stale: false };
      }
      throw err;
    }
  }

  async gcAuxiliaryFiles(opts?: {
    hookStateMaxAgeMs?: number;
    dryRun?: boolean;
  }): Promise<AuxiliaryGcReport> {
    const hookStateMaxAgeMs = opts?.hookStateMaxAgeMs ?? DEFAULT_HOOK_STATE_MAX_AGE_MS;
    const dryRun = Boolean(opts?.dryRun);
    const runs = await this.loadRunsInternal();
    const retainedRunIds = new Set(runs.map((run) => run.runId));
    const retainedHookStates = new Set([
      CONVERSATION_TITLES_CACHE_FILE,
      ...runs.flatMap((run) => (run.conversationId?.trim() ? [conversationHookStateFileName(run.conversationId.trim())] : [])),
    ]);
    const nowMs = Date.now();

    const report: AuxiliaryGcReport = {
      removedOutputs: 0,
      removedEvents: 0,
      removedHookStates: 0,
      freedBytes: 0,
      remainingBytes: 0,
    };

    const scanRunDir = async (dirName: 'run-outputs' | 'run-events', ext: '.txt' | '.jsonl') => {
      const dirPath = path.join(this.dataDir, dirName);
      let entries;
      try {
        entries = await readdir(dirPath, { withFileTypes: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
        throw err;
      }
      for (const entry of entries) {
        if (!entry.isFile()) continue;
        const fullPath = path.join(dirPath, entry.name);
        let fileInfo;
        try {
          fileInfo = await stat(fullPath);
        } catch {
          continue;
        }
        const isStaleTmp = entry.name.endsWith('.tmp') && nowMs - fileInfo.mtimeMs > STALE_TMP_MAX_AGE_MS;
        const isOrphanRun = entry.name.endsWith(ext) && !retainedRunIds.has(entry.name.slice(0, -ext.length));
        if (isStaleTmp || isOrphanRun) {
          if (!dryRun) {
            try {
              await unlink(fullPath);
            } catch {
              continue;
            }
          }
          if (dirName === 'run-outputs') report.removedOutputs += 1;
          else report.removedEvents += 1;
          report.freedBytes += fileInfo.size;
        } else {
          report.remainingBytes += fileInfo.size;
        }
      }
    };

    await scanRunDir('run-outputs', '.txt');
    await scanRunDir('run-events', '.jsonl');

    const hookDir = path.join(this.dataDir, '.hook-state');
    try {
      const hookEntries = await readdir(hookDir, { withFileTypes: true });
      for (const entry of hookEntries) {
        if (!entry.isFile()) continue;
        const fullPath = path.join(hookDir, entry.name);
        let fileInfo;
        try {
          fileInfo = await stat(fullPath);
        } catch {
          continue;
        }
        const ageMs = nowMs - fileInfo.mtimeMs;
        const isEphemeralHookFile =
          entry.name.endsWith('.tmp') || entry.name.startsWith(CONVERSATION_CANCEL_SIGNAL_PREFIX);
        const shouldRemove = isEphemeralHookFile
          ? ageMs > STALE_TMP_MAX_AGE_MS
          : ageMs > hookStateMaxAgeMs && !retainedHookStates.has(entry.name);
        if (shouldRemove) {
          if (!dryRun) {
            try {
              await unlink(fullPath);
            } catch {
              continue;
            }
          }
          report.removedHookStates += 1;
          report.freedBytes += fileInfo.size;
        } else {
          report.remainingBytes += fileInfo.size;
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }

    return report;
  }
}

function isValidCachedCatalog(agent: AgentType, value: unknown): value is AgentOptionsCatalog {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  if (obj.agent !== agent || typeof obj.source !== 'string' || obj.error) return false;
  if (!Array.isArray(obj.models) || obj.models.length === 0) return false;
  if (typeof obj.supportsReasoningEffort !== 'boolean' || typeof obj.supportsSpeedMode !== 'boolean') return false;
  return obj.models.every((m) => {
    if (!m || typeof m !== 'object' || Array.isArray(m)) return false;
    const item = m as Record<string, unknown>;
    return typeof item.id === 'string' && item.id.length > 0 && typeof item.label === 'string';
  });
}
