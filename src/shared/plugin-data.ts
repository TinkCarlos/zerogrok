import { createHash } from 'node:crypto';
import { lstatSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { normalizeSingleLine } from './conversation-ls.ts';
import {
  DEFAULT_MAX_CONCURRENT_GLOBAL,
  DEFAULT_MAX_CONCURRENT_PER_BOT,
  DEFAULT_MAX_CONCURRENT_PER_ENGINE,
  DEFAULT_MAX_RUNS_RETAINED,
  MAX_CONCURRENT_ENGINE_LIMIT,
  MAX_CONCURRENT_GLOBAL_LIMIT,
  MAX_CONCURRENT_PER_BOT_LIMIT,
  MAX_RUNS_RETAINED,
  MIN_RUNS_RETAINED,
  type PluginSettings,
  type ResolvedPluginSettings,
} from './types.ts';

function cleanCandidatePath(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (/^\$\{[^}]+\}$/.test(trimmed)) return undefined;
  return path.resolve(trimmed);
}

function readCliDataDir(argv: readonly string[]): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg.startsWith('--data-dir=')) {
      return cleanCandidatePath(arg.slice('--data-dir='.length));
    }
    if (arg === '--data-dir' && i + 1 < argv.length) {
      return cleanCandidatePath(argv[i + 1]);
    }
  }
  return undefined;
}

export function resolveDataDir(
  explicitDir?: string,
  argv: readonly string[] = process.argv,
): string {
  return (
    cleanCandidatePath(explicitDir) ??
    cleanCandidatePath(process.env.AGENT_BOTS_DATA_DIR) ??
    readCliDataDir(argv) ??
    cleanCandidatePath(process.env.AGENT_BOTS_PLUGIN_DATA) ??
    cleanCandidatePath(process.env.PLUGIN_DATA) ??
    path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'zerogrok')
  );
}

function validIntInRange(value: unknown, min: number, max: number): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
    ? value
    : undefined;
}

function parsePositiveEnvInt(raw: string | undefined): number | undefined {
  const num = Number(raw);
  return Number.isSafeInteger(num) && num > 0 ? num : undefined;
}

export function readPluginSettings(dataDir: string): PluginSettings {
  const settingsPath = path.join(dataDir, 'settings.json');
  let raw: string;
  try {
    raw = readFileSync(settingsPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      try {
        lstatSync(settingsPath);
      } catch (statError) {
        if ((statError as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, pluginEnabled: true };
      }
    }
    return { version: 1, pluginEnabled: false, settingsError: `Cannot read settings.json: ${(err as NodeJS.ErrnoException).code ?? 'I/O error'}.` };
  }
  try {
    const data = JSON.parse(raw) as Record<string, unknown>;
    if (data?.version === 1 && typeof data.pluginEnabled === 'boolean') {
      const settings: PluginSettings = { version: 1, pluginEnabled: data.pluginEnabled };
      if (typeof data.autoUpdate === 'boolean') settings.autoUpdate = data.autoUpdate;
      const maxPerBot = validIntInRange(data.maxConcurrentPerBot, 1, MAX_CONCURRENT_PER_BOT_LIMIT);
      if (maxPerBot !== undefined) settings.maxConcurrentPerBot = maxPerBot;
      const maxGlobal = validIntInRange(data.maxConcurrentGlobal, 1, MAX_CONCURRENT_GLOBAL_LIMIT);
      if (maxGlobal !== undefined) settings.maxConcurrentGlobal = maxGlobal;
      const maxEngine = validIntInRange(data.maxConcurrentPerEngine, 1, MAX_CONCURRENT_ENGINE_LIMIT);
      if (maxEngine !== undefined) settings.maxConcurrentPerEngine = maxEngine;
      const maxRuns = validIntInRange(data.maxRunsRetained, MIN_RUNS_RETAINED, MAX_RUNS_RETAINED);
      if (maxRuns !== undefined) settings.maxRunsRetained = maxRuns;
      if (typeof data.onboardingCompletedAt === 'string' && data.onboardingCompletedAt.trim()) {
        settings.onboardingCompletedAt = data.onboardingCompletedAt.trim();
      }
      if (typeof data.onboardingDismissed === 'boolean') {
        settings.onboardingDismissed = data.onboardingDismissed;
      }
      return settings;
    }
  } catch {
    return { version: 1, pluginEnabled: false, settingsError: 'settings.json contains invalid JSON.' };
  }
  return { version: 1, pluginEnabled: false, settingsError: 'settings.json must contain version 1 and a boolean pluginEnabled.' };
}

export function resolveEffectivePluginSettings(settings: PluginSettings): ResolvedPluginSettings {
  const envPerBot = parsePositiveEnvInt(process.env.ZEROGROK_MAX_CONCURRENT_RUNS_PER_BOT);
  const envGlobal = parsePositiveEnvInt(process.env.ZEROGROK_MAX_CONCURRENT_RUNS);
  const envEngine = parsePositiveEnvInt(process.env.ZEROGROK_MAX_CONCURRENT_RUNS_PER_ENGINE);

  const botLimit = Math.min(
    MAX_CONCURRENT_PER_BOT_LIMIT,
    envPerBot ?? settings.maxConcurrentPerBot ?? DEFAULT_MAX_CONCURRENT_PER_BOT,
  );
  const globalLimit = envGlobal ?? settings.maxConcurrentGlobal ?? DEFAULT_MAX_CONCURRENT_GLOBAL;
  const engineLimit = envEngine ?? settings.maxConcurrentPerEngine ?? DEFAULT_MAX_CONCURRENT_PER_ENGINE;

  return {
    pluginEnabled: settings.pluginEnabled,
    autoUpdate: settings.autoUpdate ?? false,
    maxConcurrentPerBot: botLimit,
    maxConcurrentGlobal: globalLimit,
    maxConcurrentPerEngine: engineLimit,
    maxRunsRetained: settings.maxRunsRetained ?? DEFAULT_MAX_RUNS_RETAINED,
    ...(settings.onboardingCompletedAt ? { onboardingCompletedAt: settings.onboardingCompletedAt } : {}),
    ...(settings.onboardingDismissed !== undefined ? { onboardingDismissed: settings.onboardingDismissed } : {}),
    envOverrides: {
      maxConcurrentPerBot: envPerBot !== undefined,
      maxConcurrentGlobal: envGlobal !== undefined,
      maxConcurrentPerEngine: envEngine !== undefined,
    },
    ...(settings.settingsError ? { settingsError: settings.settingsError } : {}),
  };
}

export const CONVERSATION_TITLES_CACHE_FILE = 'conversation-titles.json';
export const CONVERSATION_CANCEL_SIGNAL_PREFIX = 'cancel-signal.';

export function conversationHookStateFileName(conversationId: string): string {
  return `sha256+${createHash('sha256').update(conversationId, 'utf16le').digest('hex')}.json`;
}

export function conversationCancelSignalFileName(conversationId: string): string {
  return `${CONVERSATION_CANCEL_SIGNAL_PREFIX}${createHash('sha256').update(conversationId, 'utf16le').digest('hex')}.json`;
}

export function readConversationWorkspace(dataDir: string, conversationId: string): string | undefined {
  const id = conversationId.trim();
  if (!id) return undefined;
  try {
    const raw = readFileSync(path.join(dataDir, '.hook-state', conversationHookStateFileName(id)), 'utf8');
    const parsed = JSON.parse(raw) as { workspacePath?: unknown };
    if (typeof parsed?.workspacePath === 'string') {
      const trimmed = parsed.workspacePath.trim();
      if (trimmed && path.isAbsolute(trimmed)) return path.resolve(trimmed);
    }
  } catch {}
  return undefined;
}

export function readConversationTitleIndex(dataDir: string): Record<string, string> {
  const index: Record<string, string> = Object.create(null) as Record<string, string>;
  try {
    const raw = readFileSync(path.join(dataDir, '.hook-state', CONVERSATION_TITLES_CACHE_FILE), 'utf8');
    const parsed = JSON.parse(raw) as { titles?: unknown };
    if (parsed?.titles && typeof parsed.titles === 'object' && !Array.isArray(parsed.titles)) {
      for (const [id, rawTitle] of Object.entries(parsed.titles as Record<string, unknown>)) {
        if (!id) continue;
        const title = normalizeSingleLine(rawTitle);
        if (title) index[id] = title;
      }
    }
  } catch {}
  return index;
}

export function readConversationTitle(
  dataDir: string,
  conversationId: string,
  preloadedIndex?: Record<string, string>,
): string | undefined {
  const id = conversationId.trim();
  if (!id) return undefined;
  const hookStateDir = path.join(dataDir, '.hook-state');
  try {
    const raw = readFileSync(path.join(hookStateDir, conversationHookStateFileName(id)), 'utf8');
    const parsed = JSON.parse(raw) as { title?: unknown };
    const singleTitle = normalizeSingleLine(parsed?.title);
    if (singleTitle) return singleTitle;
  } catch {}
  const index = preloadedIndex ?? readConversationTitleIndex(dataDir);
  if (Object.prototype.hasOwnProperty.call(index, id)) {
    return normalizeSingleLine(index[id]);
  }
  return undefined;
}
