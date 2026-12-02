import { lstatSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { PluginSettings } from './types.ts';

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
    const data = JSON.parse(raw);
    if (data?.version === 1 && typeof data.pluginEnabled === 'boolean') {
      return { version: 1, pluginEnabled: data.pluginEnabled };
    }
  } catch {
    return { version: 1, pluginEnabled: false, settingsError: 'settings.json contains invalid JSON.' };
  }
  return { version: 1, pluginEnabled: false, settingsError: 'settings.json must contain version 1 and a boolean pluginEnabled.' };
}
