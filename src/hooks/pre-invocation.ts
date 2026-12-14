import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import {
  conversationHookStateFileName,
  readPluginSettings,
  resolveDataDir,
} from '../shared/plugin-data.ts';

const VALID_AGENTS = new Set(['pi', 'codex', 'cursor', 'opencode', 'antigravity', 'claude', 'acp']);
const VALID_MODES = new Set(['chat', 'plan', 'ask', 'agent', 'full']);
const BOT_ID_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

interface HookBotSummary {
  id: string;
  name: string;
  agent: string;
  model?: string;
  extraModels?: string[];
  permissionMode: string;
  routingPrompt: string;
}

interface HookState {
  digest: string;
  count: number;
  workspacePath?: string;
  title?: string;
}

function extractHookWorkspacePath(stdin: Record<string, unknown>): string | undefined {
  const candidates = [
    ...(Array.isArray(stdin.workspacePaths) ? stdin.workspacePaths : []),
    stdin.cwd,
  ];
  for (const raw of candidates) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (trimmed && path.isAbsolute(trimmed)) return path.resolve(trimmed);
  }
  return undefined;
}

function readStdinJson(): Record<string, unknown> {
  try {
    const raw = readFileSync(0, 'utf8').trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function readEnabledBots(botsPath: string): HookBotSummary[] {
  let raw: string;
  try {
    raw = readFileSync(botsPath, 'utf8');
  } catch {
    return [];
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }

  const list = Array.isArray(parsed)
    ? parsed
    : parsed && typeof parsed === 'object' && Array.isArray((parsed as { bots?: unknown }).bots)
      ? (parsed as { bots: unknown[] }).bots
      : [];

  const bots: HookBotSummary[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const b = item as Record<string, unknown>;
    if (b.enabled !== true) continue;
    if (
      typeof b.id !== 'string' ||
      !BOT_ID_REGEX.test(b.id) ||
      typeof b.name !== 'string' ||
      !b.name.trim() ||
      typeof b.agent !== 'string' ||
      !VALID_AGENTS.has(b.agent) ||
      typeof b.permissionMode !== 'string' ||
      !VALID_MODES.has(b.permissionMode) ||
      typeof b.routingPrompt !== 'string' ||
      !b.routingPrompt.trim()
    ) {
      continue;
    }
    const model = typeof b.model === 'string' && b.model.trim() ? b.model.trim() : undefined;
    const extraModels = Array.isArray(b.extraModels)
      ? b.extraModels
          .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
          .filter((item) => typeof item.agent === 'string' && VALID_AGENTS.has(item.agent))
          .slice(0, 4)
          .map((item) => {
            const m = typeof item.model === 'string' && item.model.trim() ? item.model.trim() : 'default';
            const base = `${item.agent}/${m}`;
            const opts = [item.reasoningEffort, item.contextWindow, item.speedMode]
              .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
              .map((v) => v.trim());
            return opts.length > 0 ? `${base} (${opts.join(', ')})` : base;
          })
      : undefined;
    bots.push({
      id: b.id,
      name: b.name.trim(),
      agent: b.agent,
      ...(model ? { model } : {}),
      ...(extraModels && extraModels.length > 0 ? { extraModels } : {}),
      permissionMode: b.permissionMode,
      routingPrompt: b.routingPrompt.trim(),
    });
  }

  bots.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  return bots;
}

function formatRosterMessage(bots: readonly HookBotSummary[], conversationId?: string): string {
  const lines = [
    'Active Antigravity Agent Bots (selective delegation):',
    'Do not force dispatch_bot on simple or routine tasks; handle them directly in Antigravity by default.',
    'Delegate via dispatch_bot when an enabled bot matches and the task involves complex development, a severe or wide-impact bug, an explicit request for ZeroGrok or a configured bot/agent, or a clear quality or speed gain from using that bot.',
    'In Plan Mode, include dispatch_bot steps in exit_plan_mode only when those criteria apply; plan direct execution otherwise.',
    'Once delegated, use dispatch_bot without faking results, self-executing, substituting invoke_subagent, or bypassing the bot\'s permissionMode.',
  ];
  if (conversationId) {
    lines.push(`Current conversationId: ${conversationId} (pass conversationId in dispatch_bot so all bots in this conversation appear in one run graph).`);
  }
  if (bots.some((b) => b.extraModels?.length)) {
    lines.push('Multi-model policy: normal tasks MUST run single-model (default); ONLY for important tasks pass multiModel=true (or models=[...]) on ONE dispatch_bot call to run multiple models on the exact same task (different models of the same bot on different tasks is strictly forbidden).');
  }
  for (const bot of bots) {
    const modelPart = bot.model ? ` (${bot.model})` : '';
    const extraPart = bot.extraModels?.length ? ` | extra_models: ${bot.extraModels.join(', ')}` : '';
    lines.push(
      `- id: ${bot.id} | name: ${bot.name} | agent: ${bot.agent}${modelPart} | mode: ${bot.permissionMode}${extraPart}`,
    );
    lines.push(`  when_to_use: ${bot.routingPrompt}`);
  }
  return lines.join('\n');
}

function readHookState(statePath: string): HookState | undefined {
  try {
    const raw = readFileSync(statePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<HookState>;
    if (typeof parsed.digest === 'string' && typeof parsed.count === 'number') {
      const ws = typeof parsed.workspacePath === 'string' && path.isAbsolute(parsed.workspacePath.trim())
        ? path.resolve(parsed.workspacePath.trim())
        : undefined;
      const title = typeof parsed.title === 'string'
        ? parsed.title.replace(/\s+/g, ' ').trim() || undefined
        : undefined;
      return {
        digest: parsed.digest,
        count: parsed.count,
        ...(ws ? { workspacePath: ws } : {}),
        ...(title ? { title } : {}),
      };
    }
  } catch {
    // Missing or corrupt cache state -> treat as uncached.
  }
  return undefined;
}

function writeHookState(stateDir: string, statePath: string, state: HookState): void {
  try {
    mkdirSync(stateDir, { recursive: true });
    const tmpPath = path.join(stateDir, `.${path.basename(statePath)}.${process.pid}.tmp`);
    writeFileSync(tmpPath, JSON.stringify(state), { encoding: 'utf8', mode: 0o600 });
    try {
      renameSync(tmpPath, statePath);
    } catch {
      unlinkSync(tmpPath);
    }
  } catch {
    // Best-effort cache write; never fail the hook.
  }
}

function emitSystemMessage(message: string): void {
  process.stdout.write(
    JSON.stringify({
      injectSteps: [{ systemMessage: { systemMessage: message } }],
    }) + '\n',
  );
}

function run(): void {
  const stdin = readStdinJson();
  const dataDir = resolveDataDir();
  const rawConversationId = [
    stdin.conversationId,
    stdin.conversation_id,
    stdin.sessionId,
    stdin.session_id,
    process.env.ANTIGRAVITY_CONVERSATION_ID,
  ].find((v): v is string => typeof v === 'string' && v.trim().length > 0);
  const conversationId = rawConversationId?.trim();

  if (process.env.ZEROGROK_CHILD_RUN === '1') {
    const childMessage =
      'ZeroGrok child execution active: pause ZeroGrok delegation. Execute your assigned task directly; do not re-dispatch through Antigravity.';
    if (conversationId) {
      const stateDir = path.join(dataDir, '.hook-state');
      const statePath = path.join(stateDir, conversationHookStateFileName(conversationId));
      const prev = readHookState(statePath);
      if (prev?.digest === 'CHILD_RUN') {
        process.stdout.write('{}\n');
        return;
      }
      writeHookState(stateDir, statePath, {
        digest: 'CHILD_RUN',
        count: 0,
        ...(prev?.workspacePath ? { workspacePath: prev.workspacePath } : {}),
        ...(prev?.title ? { title: prev.title } : {}),
      });
    }
    emitSystemMessage(childMessage);
    return;
  }

  const workspacePath = extractHookWorkspacePath(stdin);
  const settings = readPluginSettings(dataDir);
  const bots = settings.pluginEnabled ? readEnabledBots(path.join(dataDir, 'bots.json')) : [];

  const roster = bots.length > 0
    ? formatRosterMessage(bots, conversationId)
    : 'Active Agent Bots updated: 0 enabled bots. Pause delegation and handle requests directly in Antigravity.';
  const digest = settings.settingsError ? 'SETTINGS_ERROR' : !settings.pluginEnabled ? 'OFF'
    : bots.length === 0 ? 'ON_EMPTY' : `ON_ROSTER(${createHash('sha256').update(roster).digest('hex')})`;
  let message = roster;
  if (!settings.pluginEnabled) {
    const reason = settings.settingsError
      ? `ZeroGrok plugin is disabled because its settings are unavailable. ${settings.settingsError}`
      : 'ZeroGrok plugin has been disabled by the user.';
    message = `${reason} Pause ZeroGrok delegation. Handle new requests directly in Antigravity. Existing task results remain available.`;
  } else if (bots.length > 0) {
    message = `ZeroGrok plugin is enabled. Resume selective ZeroGrok routing rules.\n${roster}`;
  } else if (!conversationId) {
    message = `ZeroGrok plugin is enabled.\n${roster}`;
  }

  if (conversationId) {
    const stateDir = path.join(dataDir, '.hook-state');
    const statePath = path.join(stateDir, conversationHookStateFileName(conversationId));
    const prev = readHookState(statePath);
    const nextWorkspace = workspacePath ?? prev?.workspacePath;
    if (prev?.digest === digest) {
      if (nextWorkspace && prev.workspacePath !== nextWorkspace) {
        writeHookState(stateDir, statePath, { ...prev, workspacePath: nextWorkspace });
      }
      process.stdout.write('{}\n');
      return;
    }

    writeHookState(stateDir, statePath, {
      digest,
      count: bots.length,
      ...(nextWorkspace ? { workspacePath: nextWorkspace } : {}),
      ...(prev?.title ? { title: prev.title } : {}),
    });
    if (digest === 'ON_EMPTY') {
      const wasPaused = prev && ['OFF', 'SETTINGS_ERROR'].includes(prev.digest);
      // A legacy key may be shared. Its presence only prompts a refresh, never deduplication.
      const legacyKey = !prev ? conversationId.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 128) : undefined;
      const upgrading = legacyKey !== undefined && existsSync(path.join(stateDir, `${legacyKey}.json`));
      if (wasPaused || upgrading) {
        const enabled = wasPaused ? 'enabled again' : 'enabled';
        message = `ZeroGrok plugin is ${enabled}. Resume selective ZeroGrok routing rules only when an enabled bot matches.\n${roster}`;
      } else if (!prev?.count) {
        process.stdout.write('{}\n');
        return;
      }
    }
  }

  emitSystemMessage(message);
}

try {
  run();
} catch {
  process.stdout.write('{}\n');
}
