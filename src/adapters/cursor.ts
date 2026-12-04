import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { resolveDataDir } from '../shared/plugin-data.ts';
import type {
  AdapterMcpBridgeSpec,
  AgentModelOption,
  AgentOptionChoice,
  AgentOptionsCatalog,
  BotConfig,
  CursorParamMeta,
  HealthStatus,
  PermissionMode,
} from '../shared/types.ts';
import {
  buildCapabilities,
  buildPrompt,
  defaultCommandRunner,
  formatCommandPreview,
  isBlockedFlagToken,
  resolveBinaryPath,
  sanitizeExtraArgs,
  splitJsonLines,
  stripAnsi,
  type AgentAdapter,
  type CommandRunner,
  type ExecuteRequest,
  type ExecuteResult,
  type InvocationSpec,
} from './interface.ts';

const CURSOR_FALLBACK_PATHS = [
  path.join(os.homedir(), '.local/bin/cursor-agent'),
  '/opt/homebrew/bin/cursor-agent',
  '/usr/local/bin/cursor-agent',
];

const CURSOR_VALUE_FLAGS = new Set([
  '--output-format',
  '--workspace',
  '--model',
  '--system-prompt',
  '--sandbox',
  '--mode',
  '--resume',
  '--api-key',
  '-H',
  '--header',
  '-e',
  '--endpoint',
  '--add-dir',
  '--plugin-dir',
  '-w',
  '--worktree',
  '--worktree-base',
]);

const CURSOR_COMMON_BLOCKED_FLAGS = [
  '-p',
  '--print',
  '--output-format',
  '--trust',
  '--workspace',
  '--model',
  '--system-prompt',
  '--sandbox',
  '--mode',
  '--plan',
  '--resume',
  '--continue',
  '--',
];

const CURSOR_NON_FULL_BLOCKED_FLAGS = new Set([
  ...CURSOR_COMMON_BLOCKED_FLAGS,
  '-f',
  '--force',
  '--yolo',
  '--approve-mcps',
  '--auto-review',
  '--add-dir',
  '--plugin-dir',
  '-w',
  '--worktree',
  '--worktree-base',
  '--endpoint',
  '-e',
]);

const CURSOR_FULL_BLOCKED_FLAGS = new Set([
  ...CURSOR_COMMON_BLOCKED_FLAGS,
  '--auto-review',
]);

const CURSOR_DENIAL_PATTERN =
  /approval required|requires? (?:explicit )?(?:user )?approval|permission denied|workspace_readonly|read-only|sandbox(?:ed)? .*?(?:denied|blocked|not permitted)|cannot (?:write|edit|modify|execute)|action (?:blocked|denied|rejected)/i;

const CURSOR_CAPABILITIES = buildCapabilities({
  chat: 'cursor-agent -p --mode ask --sandbox enabled (workspace_readonly + Q&A framing)',
  plan: 'cursor-agent -p --mode plan --sandbox enabled (read-only planning)',
  ask: 'cursor-agent -p --mode ask --sandbox enabled (fail-closed denied on blocked mutations)',
  agent: 'cursor-agent -p --sandbox enabled --auto-review (strips --force/--yolo)',
  full: 'cursor-agent -p --force --yolo --approve-mcps --sandbox disabled (strips --auto-review)',
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const CURSOR_EFFORT_ORDER = ['none', 'minimal', 'low', 'default', 'medium', 'high', 'xhigh', 'max'] as const;
const CURSOR_EFFORT_SUFFIX_RE = /^(.*)-(none|minimal|low|medium|high|xhigh|max)$/;

function cleanCursorDisplayName(raw: string): string {
  return raw
    .replace(/[\u200B-\u200D\uFEFF]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function parseCursorModelsOutput(stdout: string): AgentModelOption[] {
  const cleaned = stripAnsi(stdout).replace(/[\u200B-\u200D\uFEFF]/g, '');
  const lines = cleaned.split(/\r?\n/);

  interface CursorRow {
    id: string;
    displayName: string;
    baseId: string;
    effort: string;
    speed: 'standard' | 'fast';
  }

  const groups = new Map<string, CursorRow[]>();
  const groupOrder: string[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || /^available models$/i.test(line)) continue;
    const sepIdx = line.indexOf(' - ');
    if (sepIdx <= 0) continue;
    const id = line.slice(0, sepIdx).trim();
    const displayName = cleanCursorDisplayName(line.slice(sepIdx + 3));
    if (!id || /\s/.test(id)) continue;

    let stem = id;
    let speed: 'standard' | 'fast' = 'standard';
    if (stem.endsWith('-fast') && stem.length > '-fast'.length) {
      stem = stem.slice(0, -'-fast'.length);
      speed = 'fast';
    }

    let baseId = stem;
    let effort = 'default';
    const effortMatch = CURSOR_EFFORT_SUFFIX_RE.exec(stem);
    if (effortMatch && effortMatch[1]) {
      baseId = effortMatch[1];
      effort = effortMatch[2];
    }

    let bucket = groups.get(baseId);
    if (!bucket) {
      bucket = [];
      groups.set(baseId, bucket);
      groupOrder.push(baseId);
    }
    if (!bucket.some((r) => r.id === id)) {
      bucket.push({ id, displayName, baseId, effort, speed });
    }
  }

  const models: AgentModelOption[] = [];
  for (const baseId of groupOrder) {
    const rows = groups.get(baseId)!;
    if (rows.length === 1) {
      const row = rows[0];
      if (row.effort === 'default' && row.speed === 'standard') {
        models.push({
          id: row.id,
          label: row.displayName ? `${row.id} — ${row.displayName}` : row.id,
          provider: 'cursor',
          reasoningEfforts: [],
          speedModes: [],
        });
        continue;
      }
    }

    const variantModelIds: Record<string, string> = {};
    const effortSet = new Set<string>();
    const speedSet = new Set<'standard' | 'fast'>();

    for (const row of rows) {
      variantModelIds[`${row.effort}|${row.speed}`] = row.id;
      effortSet.add(row.effort);
      speedSet.add(row.speed);
    }

    const reasoningEfforts = CURSOR_EFFORT_ORDER.filter((e) => effortSet.has(e));
    const hasOnlyDefaultEffort = reasoningEfforts.length === 1 && reasoningEfforts[0] === 'default';
    const effectiveEfforts = hasOnlyDefaultEffort ? [] : [...reasoningEfforts];

    const speedModes: AgentOptionChoice[] = [];
    if (speedSet.has('standard')) {
      speedModes.push({ value: 'standard', label: 'Standard' });
    }
    if (speedSet.has('fast')) {
      speedModes.push({ value: 'fast', label: 'Fast' });
    }
    const effectiveSpeeds = speedModes.length > 1 || (speedModes.length === 1 && speedModes[0].value === 'fast')
      ? speedModes
      : [];

    const defaultRow =
      rows.find((r) => r.effort === 'default' && r.speed === 'standard') ??
      rows.find((r) => r.speed === 'standard') ??
      rows[0];

    const baseDisplay = cleanCursorDisplayName(
      defaultRow.displayName
        .replace(/\b(Extra High|Low|Medium|High|None|Minimal|Max|Fast)\b/gi, '')
        .replace(/\(\s*default\s*\)/gi, ''),
    );

    models.push({
      id: defaultRow.id,
      label: baseDisplay ? `${baseId} — ${baseDisplay}` : baseId,
      provider: 'cursor',
      reasoningEfforts: effectiveEfforts,
      ...(effectiveEfforts.length > 0 ? { defaultReasoningEffort: defaultRow.effort } : {}),
      speedModes: effectiveSpeeds,
      variantModelIds,
    });
  }

  return models;
}

export interface CursorParamEntry {
  id: string;
  contextWindows: AgentOptionChoice[];
  defaultContextWindow?: string;
  cursorParamMeta: CursorParamMeta;
}

interface CursorParamCacheFile {
  version: 1;
  updatedAt: string;
  source: 'cursor-agent acp';
  entries: CursorParamEntry[];
}

const EFFORT_PARAM_IDS = new Set(['effort', 'reasoning_effort', 'reasoning']);

function stripCursorVariantSuffixes(modelId: string): string {
  return modelId
    .replace(/(?<=.)-fast$/, '')
    .replace(/(?<=.)-thinking$/, '')
    .replace(/(?<=.)-(?:none|minimal|low|medium|high|xhigh|extra-high|max)$/, '')
    .replace(/(?<=.)-thinking$/, '');
}

function normalizeCursorLookupKeys(rawModelId: string): string[] {
  const trimmed = rawModelId.trim();
  if (!trimmed) return [];
  const base = stripCursorVariantSuffixes(trimmed);
  const candidates = [
    base,
    base.replace(/^cursor-/, ''),
    base.replace(/^claude-(\d+)\.(\d+)-(opus|sonnet|haiku)$/, 'claude-$3-$1-$2'),
    trimmed,
  ];
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    keys.push(candidate);
  }
  return keys;
}

function parseContextChoices(rawOptions: readonly unknown[]): AgentOptionChoice[] {
  const choices: AgentOptionChoice[] = [];
  const seen = new Set<string>();
  for (const opt of rawOptions) {
    const val =
      typeof opt === 'string'
        ? opt.trim()
        : isRecord(opt) && typeof opt.value === 'string'
          ? opt.value.trim()
          : '';
    if (!val || seen.has(val)) continue;
    seen.add(val);
    const rawName = isRecord(opt)
      ? typeof opt.name === 'string'
        ? opt.name
        : typeof opt.displayName === 'string'
          ? opt.displayName
          : ''
      : '';
    const cleaned = cleanCursorDisplayName(rawName);
    const fallbackLabel = /^(\d+(?:\.\d+)?)([km])$/i.test(val) ? val.toUpperCase() : val;
    choices.push({ value: val, label: cleaned || fallbackLabel });
  }
  return choices;
}

function extractCursorParamEntry(
  id: string,
  paramItems: readonly unknown[],
  optionsKey: 'options' | 'values',
): CursorParamEntry | undefined {
  let contextWindows: AgentOptionChoice[] = [];
  let defaultContextWindow: string | undefined;
  let effortParamId: string | undefined;
  let hasFastParam = false;
  let hasThinkingParam = false;

  for (const item of paramItems) {
    if (!isRecord(item)) continue;
    const pid = typeof item.id === 'string' ? item.id.trim() : '';
    if (!pid) continue;
    if (pid === 'context' && contextWindows.length === 0) {
      const rawOptions = Array.isArray(item[optionsKey]) ? (item[optionsKey] as unknown[]) : [];
      contextWindows = parseContextChoices(rawOptions);
      if (contextWindows.length > 0) {
        const currentVal = typeof item.currentValue === 'string' ? item.currentValue.trim() : '';
        defaultContextWindow =
          currentVal && contextWindows.some((w) => w.value === currentVal)
            ? currentVal
            : contextWindows[0]?.value;
      }
    } else if (!effortParamId && EFFORT_PARAM_IDS.has(pid)) {
      effortParamId = pid;
    } else if (pid === 'fast') {
      hasFastParam = true;
    } else if (pid === 'thinking') {
      hasThinkingParam = true;
    }
  }

  if (contextWindows.length < 2 && !effortParamId && !hasFastParam && !hasThinkingParam) {
    return undefined;
  }

  const cursorParamMeta: CursorParamMeta = {
    baseModelId: id,
    ...(contextWindows.length >= 2 ? { contextParamId: 'context' } : {}),
    ...(effortParamId ? { effortParamId } : {}),
    ...(hasFastParam ? { hasFastParam: true } : {}),
    ...(hasThinkingParam ? { hasThinkingParam: true } : {}),
  };

  return {
    id,
    contextWindows,
    ...(defaultContextWindow ? { defaultContextWindow } : {}),
    cursorParamMeta,
  };
}

export function parseCursorAcpModelsResponse(raw: unknown): CursorParamEntry[] {
  const items = Array.isArray(raw)
    ? raw
    : isRecord(raw) && Array.isArray(raw.models)
      ? raw.models
      : [];

  const entries: CursorParamEntry[] = [];
  for (const item of items) {
    if (!isRecord(item) || !Array.isArray(item.configOptions)) continue;
    const id =
      (typeof item.value === 'string' && item.value.trim()) ||
      (typeof item.id === 'string' && item.id.trim()) ||
      '';
    if (!id) continue;
    const entry = extractCursorParamEntry(id, item.configOptions, 'options');
    if (entry) entries.push(entry);
  }
  return entries;
}

export function enrichCursorModelsWithParamEntries(
  models: readonly AgentModelOption[],
  entries: readonly CursorParamEntry[],
): AgentModelOption[] {
  if (entries.length === 0) return [...models];
  const byId = new Map(entries.map((entry) => [entry.id, entry]));

  return models.map((model) => {
    const baseKey =
      (model.variantModelIds && (model.variantModelIds['default|standard'] || model.id)) || model.id;
    const lookupKeys = [
      ...normalizeCursorLookupKeys(baseKey),
      ...normalizeCursorLookupKeys(model.id),
    ];

    let entry: CursorParamEntry | undefined;
    for (const key of lookupKeys) {
      entry = byId.get(key);
      if (entry) break;
    }

    if (!entry || entry.contextWindows.length < 2) {
      return model;
    }

    return {
      ...model,
      contextWindows: entry.contextWindows,
      ...(entry.defaultContextWindow ? { defaultContextWindow: entry.defaultContextWindow } : {}),
      cursorParamMeta: entry.cursorParamMeta,
    };
  });
}

function parsePiModelsStoreEntries(rawModelsStoreJson: string): CursorParamEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawModelsStoreJson);
  } catch {
    return [];
  }
  if (!isRecord(parsed) || !isRecord(parsed.cursor) || !Array.isArray(parsed.cursor.models)) {
    return [];
  }

  const entries: CursorParamEntry[] = [];
  for (const item of parsed.cursor.models) {
    if (!isRecord(item) || typeof item.id !== 'string') continue;
    const id = item.id.trim();
    if (!id) continue;
    const params = Array.isArray(item.cursorParameters)
      ? item.cursorParameters
      : Array.isArray(item.parameters)
        ? item.parameters
        : [];
    const entry = extractCursorParamEntry(id, params, 'values');
    if (entry) entries.push(entry);
  }
  return entries;
}

export function enrichCursorModelsWithParameters(
  models: readonly AgentModelOption[],
  rawModelsStoreJson: string,
): AgentModelOption[] {
  const entries = parsePiModelsStoreEntries(rawModelsStoreJson);
  return enrichCursorModelsWithParamEntries(models, entries);
}

let cachedParamEntriesById = new Map<string, CursorParamEntry>();
let diskCacheLoaded = false;
let loadedCachePath: string | undefined;

function setCachedParamEntries(entries: readonly CursorParamEntry[], cachePath?: string): void {
  cachedParamEntriesById = new Map(entries.map((entry) => [entry.id, entry]));
  if (cachePath !== undefined) {
    diskCacheLoaded = true;
    loadedCachePath = cachePath;
  }
}

export function getCursorParamCachePath(dataDir = resolveDataDir()): string {
  return path.join(dataDir, 'cursor-param-cache.json');
}

export function writeCursorParamCache(
  entries: readonly CursorParamEntry[],
  cachePath = getCursorParamCachePath(),
): void {
  if (!entries.some((entry) => entry.contextWindows.length >= 2)) return;
  const payload: CursorParamCacheFile = {
    version: 1,
    updatedAt: new Date().toISOString(),
    source: 'cursor-agent acp',
    entries: [...entries],
  };
  const tmpPath = `${cachePath}.${randomUUID()}.tmp`;
  try {
    mkdirSync(path.dirname(cachePath), { recursive: true });
    writeFileSync(tmpPath, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmpPath, cachePath);
  } catch {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Ignore cleanup failures on read-only or restricted filesystems
    }
  }
}

export function readCursorParamCache(cachePath = getCursorParamCachePath()): CursorParamEntry[] | undefined {
  let raw: string;
  try {
    raw = readFileSync(cachePath, 'utf8');
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.entries)) {
    return undefined;
  }

  const valid: CursorParamEntry[] = [];
  for (const item of parsed.entries) {
    if (!isRecord(item) || typeof item.id !== 'string' || !item.id.trim()) continue;
    if (!isRecord(item.cursorParamMeta) || typeof item.cursorParamMeta.baseModelId !== 'string') continue;
    const baseModelId = item.cursorParamMeta.baseModelId.trim();
    if (!baseModelId) continue;

    const contextWindows: AgentOptionChoice[] = [];
    if (Array.isArray(item.contextWindows)) {
      for (const cw of item.contextWindows) {
        if (isRecord(cw) && typeof cw.value === 'string' && cw.value.trim() && typeof cw.label === 'string') {
          contextWindows.push({
            value: cw.value.trim(),
            label: cleanCursorDisplayName(cw.label) || cw.value.trim(),
          });
        }
      }
    }

    const meta: CursorParamMeta = {
      baseModelId,
      ...(typeof item.cursorParamMeta.contextParamId === 'string' && item.cursorParamMeta.contextParamId.trim()
        ? { contextParamId: item.cursorParamMeta.contextParamId.trim() }
        : {}),
      ...(typeof item.cursorParamMeta.effortParamId === 'string' && item.cursorParamMeta.effortParamId.trim()
        ? { effortParamId: item.cursorParamMeta.effortParamId.trim() }
        : {}),
      ...(item.cursorParamMeta.hasFastParam === true ? { hasFastParam: true } : {}),
      ...(item.cursorParamMeta.hasThinkingParam === true ? { hasThinkingParam: true } : {}),
    };

    const defaultCw =
      typeof item.defaultContextWindow === 'string' && item.defaultContextWindow.trim()
        ? item.defaultContextWindow.trim()
        : undefined;

    valid.push({
      id: item.id.trim(),
      contextWindows,
      ...(defaultCw ? { defaultContextWindow: defaultCw } : {}),
      cursorParamMeta: meta,
    });
  }

  return valid.length > 0 ? valid : undefined;
}

export function lookupCachedCursorParamMeta(
  rawModelId: string,
  cachePath?: string,
): CursorParamMeta | undefined {
  const resolvedPath = cachePath ?? getCursorParamCachePath();
  if (!diskCacheLoaded || loadedCachePath !== resolvedPath) {
    diskCacheLoaded = true;
    loadedCachePath = resolvedPath;
    const diskEntries = readCursorParamCache(resolvedPath);
    cachedParamEntriesById = new Map((diskEntries ?? []).map((entry) => [entry.id, entry]));
  }

  for (const key of normalizeCursorLookupKeys(rawModelId)) {
    const entry = cachedParamEntriesById.get(key);
    if (entry) return entry.cursorParamMeta;
  }
  return undefined;
}

export async function fetchCursorAcpModels(
  cmd: string,
  timeoutMs = 15_000,
): Promise<CursorParamEntry[]> {
  let child: ReturnType<typeof spawn> | undefined;
  let timeoutId: ReturnType<typeof setTimeout> | undefined;

  const cleanup = () => {
    if (timeoutId !== undefined) {
      clearTimeout(timeoutId);
      timeoutId = undefined;
    }
    if (!child) return;
    try {
      child.stdin?.end();
    } catch {
      // Ignore stdin close errors
    }
    if (child.exitCode === null && child.signalCode === null) {
      const target = child;
      const killGroup = (sig: NodeJS.Signals) => {
        if (target.pid && process.platform !== 'win32') {
          try {
            process.kill(-target.pid, sig);
            return;
          } catch {
            // Fall back to direct child kill if group signal fails
          }
        }
        try {
          target.kill(sig);
        } catch {
          // Ignore if child already exited
        }
      };
      killGroup('SIGTERM');
      const sigkillTimer = setTimeout(() => {
        if (target.exitCode === null && target.signalCode === null) {
          killGroup('SIGKILL');
        }
      }, 500);
      sigkillTimer.unref();
      target.once('exit', () => clearTimeout(sigkillTimer));
    }
  };

  try {
    return await new Promise<CursorParamEntry[]>((resolve) => {
      let settled = false;
      const finish = (entries: CursorParamEntry[]) => {
        if (settled) return;
        settled = true;
        resolve(entries);
      };

      try {
        child = spawn(cmd, ['acp'], {
          cwd: process.cwd(),
          env: process.env,
          stdio: ['pipe', 'pipe', 'pipe'],
          shell: false,
          detached: process.platform !== 'win32',
        });
      } catch {
        finish([]);
        return;
      }

      timeoutId = setTimeout(() => finish([]), timeoutMs);

      const sendRequest = (id: number, method: string, params: Record<string, unknown>) => {
        if (!child?.stdin || child.stdin.destroyed || !child.stdin.writable) {
          finish([]);
          return;
        }
        try {
          child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        } catch {
          finish([]);
        }
      };

      let expectedId = 1;
      let stdoutBuf = '';

      const handleLine = (rawLine: string) => {
        if (settled) return;
        const line = rawLine.trim();
        if (!line) return;
        let msg: unknown;
        try {
          msg = JSON.parse(line);
        } catch {
          finish([]);
          return;
        }
        if (!isRecord(msg) || msg.id !== expectedId) return;
        if (msg.error !== undefined) {
          finish([]);
          return;
        }
        if (expectedId === 1) {
          expectedId = 2;
          sendRequest(2, 'authenticate', { methodId: 'cursor_login' });
        } else if (expectedId === 2) {
          expectedId = 3;
          sendRequest(3, 'cursor/list_available_models', {});
        } else if (expectedId === 3) {
          finish(parseCursorAcpModelsResponse(msg.result));
        }
      };

      child.on('error', () => finish([]));
      child.stdin?.on('error', () => finish([]));
      child.stderr?.resume();
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        if (settled) return;
        stdoutBuf += chunk;
        let nlIdx = stdoutBuf.indexOf('\n');
        while (nlIdx !== -1) {
          const line = stdoutBuf.slice(0, nlIdx);
          stdoutBuf = stdoutBuf.slice(nlIdx + 1);
          handleLine(line);
          if (settled) return;
          nlIdx = stdoutBuf.indexOf('\n');
        }
      });
      child.stdout?.on('end', () => {
        if (!settled && stdoutBuf.trim()) {
          handleLine(stdoutBuf);
          stdoutBuf = '';
        }
      });
      child.on('close', () => finish([]));

      sendRequest(1, 'initialize', { protocolVersion: 1, clientCapabilities: {} });
    });
  } finally {
    cleanup();
  }
}

function readLocalCursorStoreJson(): string | undefined {
  const piAgentDir = process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), '.pi', 'agent');
  try {
    return readFileSync(path.join(piAgentDir, 'models-store.json'), 'utf8');
  } catch {
    return undefined;
  }
}

const CURSOR_VALUE_SHORT_OPTS = new Set(['e', 'w', 'H', 'm']);

function sanitizeCursorExtraArgs(
  extraArgs: readonly string[] | undefined,
  mode: PermissionMode,
): string[] {
  if (!extraArgs || extraArgs.length === 0) return [];
  const blocked = mode === 'full' ? CURSOR_FULL_BLOCKED_FLAGS : CURSOR_NON_FULL_BLOCKED_FLAGS;
  const blockedShortOpts = mode === 'full' ? new Set(['p']) : new Set(['f', 'p', 'e', 'w']);
  const preFiltered: string[] = [];

  for (let i = 0; i < extraArgs.length; i += 1) {
    const arg = extraArgs[i];
    if (arg.startsWith('--')) {
      preFiltered.push(arg);
      continue;
    }
    const match = /^-([a-zA-Z]+)(.*)$/.exec(arg);
    if (match) {
      const [, letters, rest] = match;
      const traversed: string[] = [];
      let stoppedOnValue = false;
      for (const ch of letters) {
        traversed.push(ch);
        if (CURSOR_VALUE_SHORT_OPTS.has(ch)) {
          stoppedOnValue = true;
          break;
        }
      }
      if (traversed.some((ch) => blockedShortOpts.has(ch))) {
        const next = extraArgs[i + 1];
        if (
          rest === '' &&
          stoppedOnValue &&
          next !== undefined &&
          !next.startsWith('-') &&
          !isBlockedFlagToken(next, blocked)
        ) {
          i += 1;
        }
        continue;
      }
    }
    preFiltered.push(arg);
  }

  return sanitizeExtraArgs(preFiltered, blocked, CURSOR_VALUE_FLAGS);
}

function extractAssistantText(message: unknown): string {
  if (!isRecord(message)) return '';
  const content = message.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text);
    }
  }
  return parts.join('');
}

export function resolveCursorModelArg(
  bot: Pick<BotConfig, 'model' | 'contextWindow' | 'reasoningEffort' | 'speedMode'>,
  paramMeta?: CursorParamMeta,
): string | undefined {
  const model = bot.model?.trim();
  if (!model) return undefined;
  if (model.includes('[') && model.includes(']')) {
    return model;
  }

  const ctx = bot.contextWindow?.trim();
  const effort = bot.reasoningEffort?.trim();
  const speed = bot.speedMode?.trim();

  if (ctx) {
    const hadThinkingSuffix = /(?:^|-)thinking(?:-|$)/.test(model);
    const baseId = paramMeta?.baseModelId || stripCursorVariantSuffixes(model);
    const parts = [`${paramMeta?.contextParamId ?? 'context'}=${ctx}`];
    if (paramMeta?.hasThinkingParam) {
      if (effort === 'none' || effort === 'off') {
        parts.push('thinking=false');
      } else if (hadThinkingSuffix) {
        parts.push('thinking=true');
      } else {
        parts.push('thinking=false');
      }
    }
    if (effort && effort !== 'default') {
      const effortKey = paramMeta?.effortParamId ?? 'reasoning_effort';
      parts.push(`${effortKey}=${effort}`);
    }
    if ((speed === 'fast' || speed === 'standard') && (!paramMeta || paramMeta.hasFastParam)) {
      parts.push(`fast=${speed === 'fast' ? 'true' : 'false'}`);
    }
    return `${baseId}[${parts.join(',')}]`;
  }

  let stem = model;
  let hasFast = false;
  if (stem.endsWith('-fast') && stem.length > '-fast'.length) {
    stem = stem.slice(0, -'-fast'.length);
    hasFast = true;
  }
  const hasEffort = CURSOR_EFFORT_SUFFIX_RE.test(stem);
  if (!hasEffort && effort && effort !== 'default' && effort !== 'standard') {
    stem = `${stem}-${effort}`;
  }
  if (speed === 'fast' || (hasFast && speed !== 'standard')) {
    stem = `${stem}-fast`;
  }
  return stem;
}

export interface DiscoverCursorOptionsDeps {
  fetchAcpModels?: (cmd: string) => Promise<CursorParamEntry[]>;
  cachePath?: string;
  readModelsStore?: () => string | undefined;
}

function hasRichContextParams(entries: readonly CursorParamEntry[] | undefined): boolean {
  return Boolean(entries && entries.some((entry) => entry.contextWindows.length >= 2));
}

export async function discoverCursorOptions(
  runner: CommandRunner = defaultCommandRunner,
  deps?: DiscoverCursorOptionsDeps,
): Promise<AgentOptionsCatalog> {
  const binaryPath = resolveBinaryPath(['cursor-agent'], CURSOR_FALLBACK_PATHS);
  if (!binaryPath && runner === defaultCommandRunner) {
    return {
      agent: 'cursor',
      source: 'cursor-agent models',
      models: [],
      supportsReasoningEffort: true,
      reasoningNote: 'Mapped to verified variant IDs from cursor-agent models.',
      supportsSpeedMode: true,
      speedNote: 'Mapped to verified -fast variant IDs from cursor-agent models.',
      error: 'cursor-agent binary not found in PATH or standard locations',
    };
  }

  const cmd = binaryPath ?? 'cursor-agent';
  const allowExternalParamLookup = runner === defaultCommandRunner || Boolean(deps);
  const acpPromise = allowExternalParamLookup
    ? (deps?.fetchAcpModels
        ? deps.fetchAcpModels(cmd).catch(() => [])
        : runner === defaultCommandRunner
          ? fetchCursorAcpModels(cmd)
          : Promise.resolve([]))
    : Promise.resolve([]);

  const [res, acpEntries] = await Promise.all([
    runner({
      cmd,
      args: ['models'],
      cwd: process.cwd(),
      timeoutMs: 20_000,
    }),
    acpPromise,
  ]);

  let models = parseCursorModelsOutput(res.stdout);
  if (models.length > 0 && allowExternalParamLookup) {
    const cachePath = deps?.cachePath ?? getCursorParamCachePath();
    let selectedEntries: CursorParamEntry[] | undefined;

    if (hasRichContextParams(acpEntries)) {
      writeCursorParamCache(acpEntries, cachePath);
      selectedEntries = acpEntries;
    } else {
      const cachedEntries = readCursorParamCache(cachePath);
      if (cachedEntries && hasRichContextParams(cachedEntries)) {
        selectedEntries = cachedEntries;
      } else {
        const storeJson = deps?.readModelsStore
          ? deps.readModelsStore()
          : runner === defaultCommandRunner
            ? readLocalCursorStoreJson()
            : undefined;
        const piEntries = storeJson ? parsePiModelsStoreEntries(storeJson) : [];
        if (hasRichContextParams(piEntries)) {
          selectedEntries = piEntries;
        } else if (cachedEntries && cachedEntries.length > 0) {
          selectedEntries = cachedEntries;
        }
      }
    }

    if (selectedEntries) {
      setCachedParamEntries(selectedEntries, cachePath);
      models = enrichCursorModelsWithParamEntries(models, selectedEntries);
    }
  }

  const errText =
    res.timedOut || res.exitCode !== 0
      ? stripAnsi(res.stderr || res.stdout).trim() || `cursor-agent models failed (exit ${res.exitCode})`
      : undefined;

  return {
    agent: 'cursor',
    source: 'cursor-agent models',
    models,
    ...(models.some((m) => m.id === 'auto') ? { defaultModel: 'auto' } : {}),
    supportsContextWindow: models.some((m) => (m.contextWindows?.length ?? 0) >= 2),
    contextNote: 'Passed via parameterized --model "<id>[context=<tier>,...]" overrides.',
    supportsReasoningEffort: true,
    reasoningNote: 'Resolved directly to verified variant model IDs returned by cursor-agent models.',
    supportsSpeedMode: true,
    speedNote: 'Resolved directly to verified -fast variant model IDs when available.',
    ...(errText && models.length === 0 ? { error: errText } : {}),
  };
}

export const cursorAdapter: AgentAdapter = {
  agent: 'cursor',
  mcpBridgeModes: ['agent', 'full'],

  async checkHealth(runner = defaultCommandRunner): Promise<HealthStatus> {
    // Explicitly resolve cursor-agent only; never fall back to bare `agent` (Grok CLI).
    const binaryPath = resolveBinaryPath(['cursor-agent'], CURSOR_FALLBACK_PATHS);
    if (!binaryPath && runner === defaultCommandRunner) {
      return {
        agent: 'cursor',
        installed: false,
        authenticated: false,
        authDetail: 'cursor-agent binary not found in PATH or standard locations',
        capabilities: CURSOR_CAPABILITIES,
      };
    }

    const cmd = binaryPath ?? 'cursor-agent';
    const cwd = process.cwd();
    const versionRes = await runner({
      cmd,
      args: ['--version'],
      cwd,
      timeoutMs: 10_000,
    });

    if (versionRes.timedOut || versionRes.exitCode !== 0) {
      return {
        agent: 'cursor',
        installed: false,
        ...(binaryPath ? { binaryPath } : {}),
        authenticated: false,
        authDetail:
          stripAnsi(versionRes.stderr || versionRes.stdout).trim() ||
          'cursor-agent --version failed',
        capabilities: CURSOR_CAPABILITIES,
      };
    }

    const version = stripAnsi(versionRes.stdout).trim().split(/\r?\n/)[0] || undefined;
    const statusRes = await runner({
      cmd,
      args: ['status'],
      cwd,
      timeoutMs: 10_000,
    });

    const combined = stripAnsi(`${statusRes.stdout}\n${statusRes.stderr}`).trim();
    const unauthenticated =
      /not logged in|unauthenticated|partially authenticated|login required|authentication required/i.test(
        combined,
      );
    const hasApiKey = runner === defaultCommandRunner && Boolean(process.env.CURSOR_API_KEY?.trim());
    const authenticated =
      hasApiKey ||
      (!unauthenticated && statusRes.exitCode === 0 && /logged in|authenticated/i.test(combined));

    const authDetail =
      hasApiKey && (unauthenticated || !combined)
        ? 'Authenticated via CURSOR_API_KEY'
        : combined || 'Not logged in';

    return {
      agent: 'cursor',
      installed: true,
      binaryPath: binaryPath ?? cmd,
      ...(version ? { version } : {}),
      authenticated,
      authDetail,
      capabilities: CURSOR_CAPABILITIES,
    };
  },

  async discoverOptions(runner = defaultCommandRunner): Promise<AgentOptionsCatalog> {
    return discoverCursorOptions(runner);
  },

  buildInvocation(
    bot: BotConfig,
    req: { task: string; cwd: string; context?: string; mcpBridge?: AdapterMcpBridgeSpec },
  ): InvocationSpec {
    // Never resolve bare `agent` — always target `cursor-agent`.
    const cmd = resolveBinaryPath(['cursor-agent'], CURSOR_FALLBACK_PATHS) ?? 'cursor-agent';
    const args: string[] = [
      '-p',
      '--output-format',
      'stream-json',
      '--trust',
      '--workspace',
      req.cwd,
    ];

    const meta = bot.model ? lookupCachedCursorParamMeta(bot.model) : undefined;
    const modelArg = resolveCursorModelArg(bot, meta);
    if (modelArg) {
      args.push('--model', modelArg);
    }

    const extra = sanitizeCursorExtraArgs(bot.extraArgs, bot.permissionMode);

    let modePreamble: string | undefined;
    let enforcementNote: string;

    switch (bot.permissionMode) {
      case 'chat':
        args.push('--mode', 'ask', '--sandbox', 'enabled');
        modePreamble =
          'Chat mode: pure conversation / Q&A only. Do not modify files, run shell commands, or invoke mutating tools.';
        enforcementNote = 'cursor:chat (--mode ask --sandbox enabled)';
        break;
      case 'plan':
        args.push('--mode', 'plan', '--sandbox', 'enabled');
        modePreamble =
          'Plan mode: read-only exploration and planning only. Do not edit files or run mutating commands.';
        enforcementNote = 'cursor:plan (--mode plan --sandbox enabled)';
        break;
      case 'ask':
        args.push('--mode', 'ask', '--sandbox', 'enabled');
        modePreamble =
          'Ask mode: read-only inspection is permitted, but any file write, edit, or shell execution requires explicit user approval.';
        enforcementNote = 'cursor:ask (--mode ask --sandbox enabled, fail-closed)';
        break;
      case 'agent':
        args.push('--sandbox', 'enabled', '--auto-review');
        enforcementNote = 'cursor:agent (--sandbox enabled --auto-review)';
        break;
      case 'full':
        args.push('--force', '--yolo', '--approve-mcps', '--sandbox', 'disabled');
        enforcementNote = 'cursor:full (--force --yolo --approve-mcps --sandbox disabled)';
        break;
    }

    if (extra.length > 0) {
      args.push(...extra);
    }

    let cleanup: (() => Promise<void>) | undefined;
    const bridge =
      req.mcpBridge && (bot.permissionMode === 'agent' || bot.permissionMode === 'full')
        ? req.mcpBridge
        : undefined;
    if (bridge) {
      const tmpPluginDir = mkdtempSync(path.join(os.tmpdir(), 'zg-cursor-mcp-'));
      try {
        mkdirSync(path.join(tmpPluginDir, '.cursor-plugin'), { recursive: true, mode: 0o700 });
        writeFileSync(
          path.join(tmpPluginDir, '.cursor-plugin', 'plugin.json'),
          JSON.stringify({ name: 'zerogrok', version: '0.1.2', description: 'ZeroGrok peer bridge' }, null, 2),
          { encoding: 'utf8', mode: 0o600 },
        );
        writeFileSync(
          path.join(tmpPluginDir, '.mcp.json'),
          JSON.stringify(
            {
              mcpServers: {
                [bridge.serverName]: {
                  url: bridge.url,
                  headers: { Authorization: `Bearer ${bridge.token}` },
                },
              },
            },
            null,
            2,
          ),
          { encoding: 'utf8', mode: 0o600 },
        );
      } catch (err) {
        rmSync(tmpPluginDir, { recursive: true, force: true });
        throw err;
      }
      if (!args.includes('--approve-mcps')) {
        args.push('--approve-mcps');
      }
      args.push('--plugin-dir', tmpPluginDir);
      enforcementNote = `${enforcementNote} + ${bridge.serverName}-mcp`;
      cleanup = async () => {
        await rm(tmpPluginDir, { recursive: true, force: true }).catch(() => {});
      };
    }

    // cursor-agent --system-prompt expects a file path, so pass systemPrompt inline in prompt text.
    const prompt = buildPrompt(req.task, bot.systemPrompt, req.context, modePreamble);
    args.push('--', prompt);

    return {
      cmd,
      args,
      cwd: req.cwd,
      env: { ZEROGROK_CHILD_RUN: '1' },
      ...(cleanup ? { cleanup } : {}),
      enforcementNote,
    };
  },

  async execute(
    bot: BotConfig,
    req: ExecuteRequest,
    runner = defaultCommandRunner,
  ): Promise<ExecuteResult> {
    const inv = this.buildInvocation(bot, req);
    const commandPreview = formatCommandPreview(inv.cmd, inv.args);

    let res;
    try {
      res = await runner({
        cmd: inv.cmd,
        args: inv.args,
        cwd: inv.cwd,
        env: inv.env,
        stdin: inv.stdin,
        timeoutMs: bot.timeoutMs,
        signal: req.signal,
      });
    } finally {
      await inv.cleanup?.();
    }

    const { events, nonJsonLines } = splitJsonLines(res.stdout);
    const assistantTexts: string[] = [];
    let resultText: string | undefined;
    let resultIsError = false;
    let resultSubtype: string | undefined;
    const errorDetails: string[] = [];
    const topErrors: string[] = [];

    for (const event of events) {
      const type = event.type;
      if (type === 'assistant') {
        const text = extractAssistantText(event.message);
        if (text) assistantTexts.push(text);
      } else if (type === 'result') {
        if (typeof event.result === 'string' && event.result.trim()) {
          resultText = event.result;
        }
        if (event.is_error === true) {
          resultIsError = true;
        }
        if (typeof event.subtype === 'string') {
          resultSubtype = event.subtype;
        }
      } else if (type === 'error') {
        const msg =
          (typeof event.message === 'string' && event.message) ||
          (isRecord(event.error) && typeof event.error.message === 'string' && event.error.message) ||
          '';
        if (msg.trim()) {
          topErrors.push(msg.trim());
          errorDetails.push(msg.trim());
        }
      } else if (type === 'tool_call' && event.subtype === 'completed' && isRecord(event.tool_call)) {
        const err = event.tool_call.error;
        if (typeof err === 'string' && err.trim()) {
          errorDetails.push(err.trim());
        }
        for (const val of Object.values(event.tool_call)) {
          if (!isRecord(val) || !isRecord(val.result) || val.result.error === undefined) continue;
          const nested = val.result.error;
          const nestedMsg =
            typeof nested === 'string'
              ? nested.trim()
              : isRecord(nested) && typeof nested.message === 'string'
                ? nested.message.trim()
                : '';
          if (nestedMsg) errorDetails.push(nestedMsg);
        }
      }
    }

    const outputCandidate =
      resultText ?? (assistantTexts.join('\n') || nonJsonLines.join('\n') || res.stderr.trim());
    const combinedFailureText = [
      ...errorDetails,
      res.stderr.trim(),
      resultIsError ? outputCandidate : '',
    ]
      .filter(Boolean)
      .join('\n');

    const isGuardedMode =
      bot.permissionMode === 'ask' || bot.permissionMode === 'plan' || bot.permissionMode === 'chat';
    const hasError =
      res.exitCode !== 0 || resultIsError || resultSubtype === 'error' || errorDetails.length > 0;
    const isDenied =
      (isGuardedMode && hasError && CURSOR_DENIAL_PATTERN.test(combinedFailureText)) ||
      (bot.permissionMode === 'ask' &&
        (CURSOR_DENIAL_PATTERN.test(combinedFailureText) ||
          (hasError && /requires? (?:explicit )?(?:user )?approval|approval required/i.test(outputCandidate))));

    let status: ExecuteResult['status'];
    if (res.timedOut) {
      status = 'timeout';
    } else if (req.signal?.aborted) {
      status = 'cancelled';
    } else if (isDenied) {
      status = 'denied';
    } else if (res.exitCode !== 0 || resultIsError || resultSubtype === 'error' || topErrors.length > 0) {
      status = 'failed';
    } else {
      status = 'completed';
    }

    let output = outputCandidate;
    if ((status === 'failed' || status === 'denied') && combinedFailureText && !output.includes(combinedFailureText)) {
      output = [output, combinedFailureText].filter(Boolean).join('\n\n');
    }

    return {
      status,
      output: output.trim(),
      stderr: res.stderr,
      exitCode: res.exitCode,
      commandPreview,
      enforcementNote: inv.enforcementNote,
      eventsCount: events.length,
    };
  },
};
