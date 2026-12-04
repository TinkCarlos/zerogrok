import { existsSync, readFileSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AdapterMcpBridgeSpec,
  AgentModelOption,
  AgentOptionChoice,
  AgentOptionsCatalog,
  BotConfig,
  HealthStatus,
  PermissionMode,
} from '../shared/types.ts';
import {
  buildCapabilities,
  buildPrompt,
  defaultCommandRunner,
  formatCommandPreview,
  isRealCommandRunner,
  resolveBinaryPath,
  sanitizeExtraArgs,
  splitJsonLines,
  stripAnsi,
  type AgentAdapter,
  type CommandRunner,
  type ExecuteRequest,
  isEmptyNativeResponse,
  type ExecuteResult,
  type InvocationSpec,
} from './interface.ts';

const PI_FALLBACK_PATHS = [
  '/opt/homebrew/bin/pi',
  '/usr/local/bin/pi',
  path.join(os.homedir(), '.local/bin/pi'),
];

const PI_VALUE_FLAGS = new Set([
  '--provider',
  '--model',
  '--api-key',
  '--system-prompt',
  '--append-system-prompt',
  '--mode',
  '--session',
  '--session-id',
  '--fork',
  '--session-dir',
  '-n',
  '--name',
  '--models',
  '-t',
  '--tools',
  '-xt',
  '--exclude-tools',
  '--thinking',
  '-e',
  '--extension',
  '--skill',
  '--prompt-template',
  '--theme',
  '--use-theme',
  '--tui-mode',
  '--no-tool',
  '--fff-mode',
  '--fff-frecency-db',
  '--fff-history-db',
]);

const PI_COMMON_BLOCKED_FLAGS = [
  '-p',
  '--print',
  '--mode',
  '--session',
  '--session-id',
  '--fork',
  '--no-session',
  '--session-dir',
  '-c',
  '--continue',
  '-r',
  '--resume',
  '-ne',
  '--no-extensions',
  '-nt',
  '--no-tools',
  '-nbt',
  '--no-builtin-tools',
  '-t',
  '--tools',
  '-xt',
  '--exclude-tools',
  '--no-mcp',
  '-na',
  '--no-approve',
  '-a',
  '--approve',
  '--model',
  '--export',
  '--',
];

const PI_GUARDED_BLOCKED_FLAGS = new Set([
  ...PI_COMMON_BLOCKED_FLAGS,
  '-e',
  '--extension',
]);

const PI_FULL_BLOCKED_FLAGS = new Set(PI_COMMON_BLOCKED_FLAGS);

const PI_CAPABILITIES = buildCapabilities({
  chat: '--no-tools --no-mcp --no-approve + pi-ask-guard (chat blocks all tools)',
  plan: '--tools read,grep,find,ls --no-mcp --no-approve + pi-ask-guard (read-only)',
  ask: '--tools read,bash,edit,write,grep,find,ls --no-mcp --no-approve + pi-ask-guard (fail-closed on mutations)',
  agent: '--tools read,bash,edit,write,grep,find,ls --no-approve (blocks untrusted project .pi/)',
  full: '--tools read,bash,edit,write,grep,find,ls --approve',
});

const PI_DENIAL_PATTERN = /\[(ASK_APPROVAL_REQUIRED|PLAN_WRITE_BLOCKED|CHAT_TOOL_BLOCKED)\]/;
const PI_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

interface PiCursorStoreEntry {
  contextWindows: AgentOptionChoice[];
  defaultContextWindow?: string;
  efforts?: string[];
}

function formatShortContextLabel(rawValue: string, displayName?: string): string {
  if (displayName && displayName.trim()) return displayName.trim();
  const m = /^(\d+(?:\.\d+)?)([km])$/i.exec(rawValue.trim());
  return m ? `${m[1]}${m[2].toUpperCase()}` : rawValue.trim();
}

export function parsePiCursorModelsStore(rawJson: string): Map<string, PiCursorStoreEntry> {
  const out = new Map<string, PiCursorStoreEntry>();
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return out;
  }
  if (!isRecord(parsed)) return out;
  const cursorNode = isRecord(parsed.cursor) ? parsed.cursor : undefined;
  const cursorModels = cursorNode && Array.isArray(cursorNode.models) ? cursorNode.models : [];

  for (const item of cursorModels) {
    if (!isRecord(item)) continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    if (!id) continue;
    const params = Array.isArray(item.cursorParameters)
      ? item.cursorParameters
      : Array.isArray(item.parameters)
        ? item.parameters
        : [];

    const contextWindows: AgentOptionChoice[] = [];
    let efforts: string[] | undefined;

    for (const p of params) {
      if (!isRecord(p)) continue;
      const pid = typeof p.id === 'string' ? p.id.trim() : '';
      const rawValues = Array.isArray(p.values) ? p.values : [];
      if (pid === 'context') {
        const seen = new Set<string>();
        for (const v of rawValues) {
          const val =
            typeof v === 'string'
              ? v.trim()
              : isRecord(v) && typeof v.value === 'string'
                ? v.value.trim()
                : '';
          if (!val || seen.has(val)) continue;
          seen.add(val);
          const disp = isRecord(v) && typeof v.displayName === 'string' ? v.displayName : undefined;
          contextWindows.push({ value: val, label: formatShortContextLabel(val, disp) });
        }
      } else if (pid === 'effort' || pid === 'reasoning_effort' || pid === 'reasoning') {
        const vals: string[] = [];
        for (const v of rawValues) {
          const rawVal =
            typeof v === 'string'
              ? v.trim()
              : isRecord(v) && typeof v.value === 'string'
                ? v.value.trim()
                : '';
          if (!rawVal) continue;
          const mapped = rawVal === 'extra-high' ? 'xhigh' : rawVal;
          if (!vals.includes(mapped)) vals.push(mapped);
        }
        if (vals.length > 0) efforts = vals;
      }
    }

    if (contextWindows.length > 0 || (efforts && efforts.length > 0)) {
      out.set(id, {
        contextWindows: contextWindows.length >= 2 ? contextWindows : [],
        ...(contextWindows.length >= 2 ? { defaultContextWindow: contextWindows[0].value } : {}),
        ...(efforts ? { efforts } : {}),
      });
    }
  }
  return out;
}

export function enrichPiModelsWithCursorStore(
  models: readonly AgentModelOption[],
  rawModelsStoreJson: string,
): AgentModelOption[] {
  const storeMap = parsePiCursorModelsStore(rawModelsStoreJson);
  if (storeMap.size === 0) return [...models];
  return models.map((m) => {
    if (m.provider !== 'cursor') return m;
    const shortId = m.id.startsWith('cursor/') ? m.id.slice('cursor/'.length) : m.id;
    const entry = storeMap.get(shortId);
    if (!entry) return m;
    return {
      ...m,
      ...(entry.contextWindows.length >= 2
        ? {
            contextWindows: entry.contextWindows,
            defaultContextWindow: entry.defaultContextWindow,
          }
        : {}),
      ...(entry.efforts && entry.efforts.length > 0 && (m.reasoningEfforts?.length ?? 0) > 0
        ? { reasoningEfforts: entry.efforts }
        : {}),
    };
  });
}

function readLocalPiModelsStoreJson(): string | undefined {
  const piAgentDir = process.env.PI_CODING_AGENT_DIR?.trim() || path.join(os.homedir(), '.pi', 'agent');
  try {
    return readFileSync(path.join(piAgentDir, 'models-store.json'), 'utf8');
  } catch {
    return undefined;
  }
}

export function parsePiListModels(stdout: string): AgentModelOption[] {
  const models: AgentModelOption[] = [];
  const seen = new Set<string>();
  const lines = stripAnsi(stdout).split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || /^provider\s+model\b/i.test(line) || /^(warning:|no models)/i.test(line)) {
      continue;
    }
    const cols = line.split(/\s+/);
    if (cols.length < 2) continue;
    const provider = cols[0];
    const modelId = cols[1];
    if (!provider || !modelId) continue;
    const fullId = `${provider}/${modelId}`;
    if (seen.has(fullId)) continue;
    seen.add(fullId);

    const contextWindow = cols[2] && /^\d/.test(cols[2]) ? cols[2] : undefined;
    const thinkingToken = cols[4]?.toLowerCase();
    const supportsThinking = thinkingToken === 'yes';

    models.push({
      id: fullId,
      label: contextWindow ? `${fullId} (${contextWindow})` : fullId,
      provider,
      ...(contextWindow ? { contextWindow } : {}),
      reasoningEfforts: supportsThinking ? [...PI_THINKING_LEVELS] : [],
    });
  }

  return models;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function extractTextBlocks(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (isRecord(item) && item.type === 'text' && typeof item.text === 'string') {
      parts.push(item.text);
    }
  }
  return parts.join('');
}

function extractToolResultText(result: unknown): string {
  if (typeof result === 'string') return result;
  if (isRecord(result)) {
    const contentText = extractTextBlocks(result.content);
    if (contentText) return contentText;
    if (typeof result.error === 'string') return result.error;
  }
  return '';
}

function readLocalPiAuthProviders(): string[] {
  const authPath = path.join(os.homedir(), '.pi', 'agent', 'auth.json');
  try {
    const raw = readFileSync(authPath, 'utf8');
    const parsed: unknown = JSON.parse(raw);
    if (!isRecord(parsed)) return [];
    return Object.entries(parsed)
      .filter(([, val]) => Boolean(val))
      .map(([key]) => key);
  } catch {
    return [];
  }
}

function sanitizePiExtraArgs(
  extraArgs: readonly string[] | undefined,
  mode: PermissionMode,
): string[] {
  const blocked = mode === 'full' ? PI_FULL_BLOCKED_FLAGS : PI_GUARDED_BLOCKED_FLAGS;
  const sanitized = sanitizeExtraArgs(extraArgs, blocked, PI_VALUE_FLAGS);
  if (mode !== 'chat' && mode !== 'plan' && mode !== 'ask') {
    return sanitized;
  }
  const out: string[] = [];
  for (let i = 0; i < sanitized.length; i += 1) {
    const arg = sanitized[i];
    if (PI_VALUE_FLAGS.has(arg) && i + 1 < sanitized.length) {
      out.push(arg, sanitized[i + 1]);
      i += 1;
      continue;
    }
    if (arg.trimStart().startsWith('@')) {
      continue;
    }
    out.push(arg);
  }
  return out;
}

export function resolvePiGuardPath(): string {
  const rawModuleFile = fileURLToPath(import.meta.url);
  let moduleFile = rawModuleFile;
  try {
    // Resolve file-level symlinks before dirname so symlinked server.mjs finds dist/adapters/pi-ask-guard.mjs.
    moduleFile = realpathSync(rawModuleFile);
  } catch {
    // Keep initial file path when realpath cannot resolve.
  }
  const moduleDir = path.dirname(moduleFile);
  const candidates = [
    path.resolve(moduleDir, './pi-ask-guard.mjs'),
    path.resolve(moduleDir, '../adapters/pi-ask-guard.mjs'),
    path.resolve(moduleDir, '../../dist/adapters/pi-ask-guard.mjs'),
    path.resolve(moduleDir, './pi-ask-guard.ts'),
  ];
  const found = candidates.find((candidate) => existsSync(candidate));
  if (!found) {
    throw new Error(`pi-ask-guard extension not found (checked: ${candidates.join(', ')})`);
  }
  return found;
}

export function resolvePiBridgePath(): string {
  const rawModuleFile = fileURLToPath(import.meta.url);
  let moduleFile = rawModuleFile;
  try {
    moduleFile = realpathSync(rawModuleFile);
  } catch {
    // Keep initial file path when realpath cannot resolve.
  }
  const moduleDir = path.dirname(moduleFile);
  const candidates = [
    path.resolve(moduleDir, './pi-bridge.mjs'),
    path.resolve(moduleDir, '../adapters/pi-bridge.mjs'),
    path.resolve(moduleDir, '../../dist/adapters/pi-bridge.mjs'),
    path.resolve(moduleDir, './pi-bridge.ts'),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[2];
}

function buildPiInvocationInternal(
  bot: BotConfig,
  req: { task: string; cwd: string; context?: string; mcpBridge?: AdapterMcpBridgeSpec },
  resumeSessionId?: string,
): InvocationSpec {
  const cmd = resolveBinaryPath(['pi'], PI_FALLBACK_PATHS) ?? 'pi';
  const sessionDir = path.join(os.tmpdir(), 'zg-pi-sessions', bot.id);
  const sessionArgs = resumeSessionId
    ? ['--session-dir', sessionDir, '--session', resumeSessionId]
    : bot.sessionPersistence === true
      ? ['--session-dir', sessionDir]
      : ['--no-session'];
  const args: string[] = ['-p', '--mode', 'json', ...sessionArgs];

  if (bot.model?.trim()) {
    args.push('--model', bot.model.trim());
  }
  if (bot.reasoningEffort?.trim()) {
    args.push('--thinking', bot.reasoningEffort.trim());
  }

  let extra = sanitizePiExtraArgs(bot.extraArgs, bot.permissionMode);
  if (bot.reasoningEffort?.trim()) {
    extra = sanitizeExtraArgs(extra, new Set(['--thinking']), PI_VALUE_FLAGS);
  }

  const requiresGuard =
    bot.permissionMode === 'chat' || bot.permissionMode === 'plan' || bot.permissionMode === 'ask';
  const guardPath = requiresGuard ? resolvePiGuardPath() : '';
  const bridge = bot.permissionMode !== 'chat' ? req.mcpBridge : undefined;
  const bridgePath = bridge ? resolvePiBridgePath() : undefined;
  let env: Record<string, string> = { ZEROGROK_CHILD_RUN: '1' };
  let modePreamble: string | undefined;
  let enforcementNote: string;

  switch (bot.permissionMode) {
    case 'chat':
      args.push('--no-tools', '--no-mcp', '--no-approve', '--no-extensions', '-e', guardPath);
      env = { ...env, PI_BOT_PERMISSION_MODE: 'chat' };
      modePreamble = 'Chat mode: pure conversation / Q&A only. Do not modify files or invoke any tools.';
      enforcementNote = 'pi:chat (--no-tools --no-mcp --no-approve --no-extensions + pi-ask-guard)';
      break;
    case 'plan':
      if (bridge && bridgePath) {
        args.push(
          '--tools',
          'read,grep,find,ls,mcp__zerogrok__*',
          '--no-approve',
          '--no-extensions',
          '-e',
          guardPath,
          '-e',
          bridgePath,
        );
        env = {
          ...env,
          PI_BOT_PERMISSION_MODE: 'plan',
          PI_BOT_ALLOWED_BRIDGE_TOOLS: bridge.allowedToolNames
            .map((t) => `mcp__zerogrok__${t}`)
            .join(','),
          ZEROGROK_BRIDGE_URL: bridge.url,
          ZEROGROK_BRIDGE_TOKEN: bridge.token,
          ZEROGROK_BRIDGE_TIMEOUT_SEC: String(bridge.timeoutSec),
        };
        enforcementNote = 'pi:plan (--tools read,grep,find,ls,mcp__zerogrok__* --no-approve --no-extensions + pi-ask-guard + zerogrok-mcp)';
      } else {
        args.push('--tools', 'read,grep,find,ls', '--no-mcp', '--no-approve', '--no-extensions', '-e', guardPath);
        env = { ...env, PI_BOT_PERMISSION_MODE: 'plan' };
        enforcementNote = 'pi:plan (--tools read,grep,find,ls --no-mcp --no-approve --no-extensions + pi-ask-guard)';
      }
      modePreamble =
        'Plan mode: read-only exploration and planning only. Do not edit files or execute mutating commands.';
      break;
    case 'ask':
      if (bridge && bridgePath) {
        args.push(
          '--tools',
          'read,bash,edit,write,grep,find,ls,mcp__zerogrok__*',
          '--no-approve',
          '--no-extensions',
          '-e',
          guardPath,
          '-e',
          bridgePath,
        );
        env = {
          ...env,
          PI_BOT_PERMISSION_MODE: 'ask',
          PI_BOT_ALLOWED_BRIDGE_TOOLS: bridge.allowedToolNames
            .map((t) => `mcp__zerogrok__${t}`)
            .join(','),
          ZEROGROK_BRIDGE_URL: bridge.url,
          ZEROGROK_BRIDGE_TOKEN: bridge.token,
          ZEROGROK_BRIDGE_TIMEOUT_SEC: String(bridge.timeoutSec),
        };
        enforcementNote = 'pi:ask (--no-approve --no-extensions + pi-ask-guard fail-closed + zerogrok-mcp)';
      } else {
        args.push(
          '--tools',
          'read,bash,edit,write,grep,find,ls',
          '--no-mcp',
          '--no-approve',
          '--no-extensions',
          '-e',
          guardPath,
        );
        env = { ...env, PI_BOT_PERMISSION_MODE: 'ask' };
        enforcementNote = 'pi:ask (--no-mcp --no-approve --no-extensions + pi-ask-guard fail-closed)';
      }
      modePreamble =
        'Ask mode: read-only tools are permitted, but any file edit, write, or shell command requires explicit user approval.';
      break;
    case 'agent':
      if (bridge && bridgePath) {
        args.push(
          '--tools',
          'read,bash,edit,write,grep,find,ls,mcp__zerogrok__*',
          '--no-approve',
          '--no-extensions',
          '-e',
          bridgePath,
        );
        env = {
          ...env,
          ZEROGROK_BRIDGE_URL: bridge.url,
          ZEROGROK_BRIDGE_TOKEN: bridge.token,
          ZEROGROK_BRIDGE_TIMEOUT_SEC: String(bridge.timeoutSec),
        };
        enforcementNote = 'pi:agent (--tools read,bash,edit,write,grep,find,ls,mcp__zerogrok__* --no-approve --no-extensions + zerogrok-mcp)';
      } else {
        args.push('--tools', 'read,bash,edit,write,grep,find,ls', '--no-approve', '--no-extensions');
        enforcementNote = 'pi:agent (--tools read,bash,edit,write,grep,find,ls --no-approve --no-extensions)';
      }
      break;
    case 'full':
      if (bridge && bridgePath) {
        args.push('--tools', 'read,bash,edit,write,grep,find,ls,mcp__zerogrok__*', '--approve', '-e', bridgePath);
        env = {
          ...env,
          ZEROGROK_BRIDGE_URL: bridge.url,
          ZEROGROK_BRIDGE_TOKEN: bridge.token,
          ZEROGROK_BRIDGE_TIMEOUT_SEC: String(bridge.timeoutSec),
        };
        enforcementNote = 'pi:full (--tools read,bash,edit,write,grep,find,ls,mcp__zerogrok__* --approve + zerogrok-mcp)';
      } else {
        args.push('--tools', 'read,bash,edit,write,grep,find,ls', '--approve');
        enforcementNote = 'pi:full (--tools read,bash,edit,write,grep,find,ls --approve)';
      }
      break;
  }

  if (extra.length > 0) {
    args.push(...extra);
  }

  const ctxWindow = bot.contextWindow?.trim();
  const modelTrimmed = bot.model?.trim() ?? '';
  if (ctxWindow && (!modelTrimmed || modelTrimmed.startsWith('cursor/') || !modelTrimmed.includes('/'))) {
    env = { ...env, PI_CURSOR_CONTEXT: ctxWindow };
  }

  const prompt = buildPrompt(req.task, bot.systemPrompt, req.context, modePreamble);
  args.push('--', prompt);

  return {
    cmd,
    args,
    cwd: req.cwd,
    env,
    enforcementNote,
  };
}

export const piAdapter: AgentAdapter = {
  agent: 'pi',
  mcpBridgeModes: ['plan', 'ask', 'agent', 'full'],

  async checkHealth(runner = defaultCommandRunner): Promise<HealthStatus> {
    const binaryPath = resolveBinaryPath(['pi'], PI_FALLBACK_PATHS);
    if (!binaryPath && isRealCommandRunner(runner)) {
      return {
        agent: 'pi',
        installed: false,
        authenticated: false,
        authDetail: 'pi binary not found in PATH or standard locations',
        capabilities: PI_CAPABILITIES,
      };
    }

    const cmd = binaryPath ?? 'pi';
    const cwd = process.cwd();
    const versionRes = await runner({
      cmd,
      args: ['--version'],
      cwd,
      timeoutMs: 10_000,
    });

    if (versionRes.timedOut || versionRes.exitCode !== 0) {
      return {
        agent: 'pi',
        installed: false,
        ...(binaryPath ? { binaryPath } : {}),
        authenticated: false,
        authDetail: stripAnsi(versionRes.stderr || versionRes.stdout).trim() || 'pi --version failed',
        capabilities: PI_CAPABILITIES,
      };
    }

    const version = stripAnsi(versionRes.stdout).trim().split(/\r?\n/)[0] || undefined;
    const modelsRes = await runner({
      cmd,
      args: ['--list-models'],
      cwd,
      timeoutMs: 15_000,
    });

    const combined = stripAnsi(`${modelsRes.stdout}\n${modelsRes.stderr}`);
    const noModelsWarning = /no models available|use \/login/i.test(combined);
    const modelLines = stripAnsi(modelsRes.stdout)
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(
        (line) =>
          line.length > 0 &&
          !/^provider\s+model\b/i.test(line) &&
          !/^(warning:|no models)/i.test(line),
      );

    const providers = Array.from(
      new Set(
        modelLines
          .map((line) => line.split(/\s+/)[0])
          .filter((p): p is string => Boolean(p)),
      ),
    );

    const localAuthKeys = isRealCommandRunner(runner) ? readLocalPiAuthProviders() : [];
    const hasModels = modelsRes.exitCode === 0 && !noModelsWarning && modelLines.length > 0;
    const authenticated = hasModels;

    let authDetail: string;
    if (authenticated) {
      const providerSummary = providers.length > 0 ? providers.join(', ') : localAuthKeys.join(', ');
      authDetail = providerSummary
        ? `Authenticated providers: ${providerSummary} (${modelLines.length} models)`
        : `${modelLines.length} models available`;
    } else if (noModelsWarning) {
      authDetail = 'No models available; run pi /login or configure provider auth';
    } else if (localAuthKeys.length > 0) {
      authDetail = `Auth keys present (${localAuthKeys.join(', ')}) but --list-models returned no models`;
    } else {
      authDetail = combined.trim() || 'No authenticated providers found';
    }

    return {
      agent: 'pi',
      installed: true,
      binaryPath: binaryPath ?? cmd,
      ...(version ? { version } : {}),
      authenticated,
      authDetail,
      capabilities: PI_CAPABILITIES,
    };
  },

  async discoverOptions(runner = defaultCommandRunner): Promise<AgentOptionsCatalog> {
    const binaryPath = resolveBinaryPath(['pi'], PI_FALLBACK_PATHS);
    if (!binaryPath && isRealCommandRunner(runner)) {
      return {
        agent: 'pi',
        source: 'pi --list-models',
        models: [],
        supportsReasoningEffort: true,
        defaultReasoningEfforts: [...PI_THINKING_LEVELS],
        reasoningNote: 'Supports --thinking <off|minimal|low|medium|high|xhigh|max> for thinking-capable models.',
        supportsSpeedMode: false,
        speedNote: 'Pi CLI does not expose a speed/service-tier mode flag.',
        error: 'pi binary not found in PATH or standard locations',
      };
    }

    const cmd = binaryPath ?? 'pi';
    const res = await runner({
      cmd,
      args: ['--list-models'],
      cwd: process.cwd(),
      timeoutMs: 15_000,
    });
    let models = parsePiListModels(res.stdout);
    const storeJson = isRealCommandRunner(runner) ? readLocalPiModelsStoreJson() : undefined;
    if (storeJson) {
      models = enrichPiModelsWithCursorStore(models, storeJson);
    }
    const errText =
      res.timedOut || res.exitCode !== 0
        ? stripAnsi(res.stderr || res.stdout).trim() || `pi --list-models failed (exit ${res.exitCode})`
        : undefined;

    return {
      agent: 'pi',
      source: 'pi --list-models',
      models,
      supportsContextWindow: models.some((m) => (m.contextWindows?.length ?? 0) >= 2),
      contextNote: 'Sets PI_CURSOR_CONTEXT=<tier> for cursor/* models offering multiple context tiers.',
      supportsReasoningEffort: true,
      defaultReasoningEfforts: [...PI_THINKING_LEVELS],
      reasoningNote: 'Uses --thinking <level>; models marked thinking=no ignore or do not need thinking levels.',
      supportsSpeedMode: false,
      speedNote: 'Pi CLI does not expose a speed/service-tier mode flag.',
      ...(errText && models.length === 0 ? { error: errText } : {}),
    };
  },

  buildInvocation(
    bot: BotConfig,
    req: { task: string; cwd: string; context?: string; mcpBridge?: AdapterMcpBridgeSpec },
  ): InvocationSpec {
    return buildPiInvocationInternal(bot, req);
  },

  buildResumeInvocation(
    bot: BotConfig,
    req: { task: string; cwd: string; context?: string; sessionId: string; mcpBridge?: AdapterMcpBridgeSpec },
  ): InvocationSpec {
    return buildPiInvocationInternal(bot, req, req.sessionId);
  },

  async execute(
    bot: BotConfig,
    req: ExecuteRequest,
    runner = defaultCommandRunner,
  ): Promise<ExecuteResult> {
    const inv =
      req.resumeSessionId?.trim() && this.buildResumeInvocation
        ? this.buildResumeInvocation(bot, { ...req, sessionId: req.resumeSessionId.trim() })
        : this.buildInvocation(bot, req);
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
    const assistantMessages: string[] = [];
    const deltaChunks: string[] = [];
    const textEndChunks: string[] = [];
    let stopErrorReason: string | undefined;
    let errorMessage: string | undefined;
    let deniedReason: string | undefined;
    let settledAborted = false;

    for (const event of events) {
      const type = event.type;
      if (type === 'message_end' && isRecord(event.message) && event.message.role === 'assistant') {
        const msg = event.message;
        const text = extractTextBlocks(msg.content);
        if (text) assistantMessages.push(text);

        const stopReason = typeof msg.stopReason === 'string' ? msg.stopReason : '';
        if (stopReason === 'error' || stopReason === 'aborted' || stopReason === 'length') {
          stopErrorReason = stopReason;
          if (typeof msg.errorMessage === 'string' && msg.errorMessage.trim()) {
            errorMessage = msg.errorMessage.trim();
          }
        }
      } else if (type === 'message_update' && isRecord(event.assistantMessageEvent)) {
        const ame = event.assistantMessageEvent;
        if (ame.type === 'text_delta' && typeof ame.delta === 'string') {
          deltaChunks.push(ame.delta);
        } else if (ame.type === 'text_end' && typeof ame.content === 'string') {
          textEndChunks.push(ame.content);
        }
      } else if (type === 'tool_execution_end' && event.isError === true) {
        const toolErr = extractToolResultText(event.result);
        if (PI_DENIAL_PATTERN.test(toolErr)) {
          deniedReason = toolErr;
        }
      } else if (type === 'agent_settled' && event.aborted === true) {
        settledAborted = true;
      }
    }

    if (!deniedReason && (bot.permissionMode === 'chat' || bot.permissionMode === 'plan' || bot.permissionMode === 'ask')) {
      const fallbackCombined = `${res.stderr}\n${nonJsonLines.join('\n')}`;
      if (PI_DENIAL_PATTERN.test(fallbackCombined)) {
        deniedReason = fallbackCombined.trim();
      }
    }

    let status: ExecuteResult['status'];
    if (res.timedOut) {
      status = 'timeout';
    } else if (req.signal?.aborted) {
      status = 'cancelled';
    } else if (deniedReason) {
      status = 'denied';
    } else if (res.exitCode !== 0 || stopErrorReason !== undefined || settledAborted) {
      status = 'failed';
    } else {
      status = 'completed';
    }

    const messageText =
      assistantMessages.length > 0
        ? assistantMessages.join('\n')
        : deltaChunks.length > 0
          ? deltaChunks.join('')
          : textEndChunks.join('\n');

    let output = messageText || nonJsonLines.join('\n');
    if (status === 'denied' && deniedReason && !output.includes(deniedReason)) {
      output = [output, deniedReason].filter(Boolean).join('\n\n');
    } else if (status === 'failed') {
      const failureDetail =
        errorMessage ||
        (stopErrorReason ? `pi ended with stopReason="${stopErrorReason}"` : '') ||
        (settledAborted ? 'pi agent execution aborted' : '') ||
        res.stderr.trim();
      if (failureDetail && !output.includes(failureDetail)) {
        output = [output, failureDetail].filter(Boolean).join('\n\n');
      }
    }

    return {
      status,
      output: output.trim(),
      stderr: res.stderr,
      exitCode: res.exitCode,
      commandPreview,
      enforcementNote: inv.enforcementNote,
      eventsCount: events.length,
      ...(status === 'failed' ? { emptyNativeResponse: isEmptyNativeResponse(errorMessage ?? res.stderr) } : {}),
    };
  },
};
