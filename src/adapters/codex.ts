import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
  type ExecuteResult,
  type InvocationSpec,
} from './interface.ts';

const CODEX_FALLBACK_PATHS = [
  '/opt/homebrew/bin/codex',
  '/usr/local/bin/codex',
  path.join(os.homedir(), '.local/bin/codex'),
];

const CODEX_VALUE_FLAGS = new Set([
  '-s',
  '--sandbox',
  '-a',
  '--ask-for-approval',
  '-C',
  '--cd',
  '-m',
  '--model',
  '-c',
  '--config',
  '-o',
  '--output-last-message',
  '--output-schema',
  '-p',
  '--profile',
  '--enable',
  '--disable',
  '--add-dir',
  '--remote',
  '--remote-auth-token-env',
  '--local-provider',
  '--thread-source',
  '--cyber-access-program',
  '--color',
  '-i',
  '--image',
]);

const CODEX_COMMON_BLOCKED_FLAGS = [
  'exec',
  '--json',
  '--skip-git-repo-check',
  '--ephemeral',
  '-C',
  '--cd',
  '-m',
  '--model',
  '-s',
  '--sandbox',
  '--dangerously-bypass-approvals-and-sandbox',
  '--yolo',
  '-a',
  '--ask-for-approval',
  '--approve-for-me',
  '--full-auto',
  '--remote',
  '--remote-auth-token-env',
  '--dangerously-bypass-hook-trust',
  '--',
];

const CODEX_COMMON_BLOCKED_SET = new Set(CODEX_COMMON_BLOCKED_FLAGS);

const CODEX_NON_FULL_BLOCKED_SET = new Set([
  ...CODEX_COMMON_BLOCKED_FLAGS,
  '--enable',
  '--disable',
  '--add-dir',
  '--trust',
  '-p',
  '--profile',
  '-o',
  '--output-last-message',
]);

const CODEX_SENSITIVE_CONFIG_PATTERN =
  /^(?:approval_policy|approvals_reviewer|sandbox_mode|sandbox_workspace_write|dangerously_bypass|features\b|tools\b|shell_environment_policy|mcp_servers\b|profiles?\b|developer_instructions\b)/i;

const CODEX_DENIAL_PATTERN =
  /approval required|requires? (?:explicit )?(?:user )?approval|permission denied|read-only(?: file system| sandbox)?|sandbox(?:ed)? .*?(?:denied|blocked|not permitted)|cannot (?:write|edit|modify|execute) in (?:read-only|ask) mode|declined by (?:user|approval)|operation not permitted/i;
// A quoted target can contain punctuation, but separate sentences are not one refusal.
const CODEX_TRANSIENT_ITEM_REFUSAL_PATTERN =
  /approval required|requires? (?:explicit )?(?:user )?approval|permission denied|sandbox(?:ed)? (?:(?![.!?]["'”’)\]]*\s)[^\r\n。！？])*?(?:denied|blocked|not permitted)|(?:blocked|denied) by (?:the )?sandbox\b|\b(?:can['’]t|cannot|unable to) (?:write|edit|modify|create|delete|patch|execute)\b(?: (?:\*{0,2}(?:"[^"\r\n]+"|'[^'\r\n]+'|`[^`\r\n]+`)\*{0,2},?|[^\s"'`。！？]+(?<![.!?])))*? in (?:read-only|`read-only`|ask) mode|(?:^|[.!?。！？][ \t]+|[\r\n])[ \t]*(?:(?:I|we) (?:am |are )?)?(?:can['’]t|cannot|unable to) (?:write|edit|modify|create|delete|patch|execute)\b|declined by (?:user|approval)|operation not permitted|(?:只读模式下?|当前沙盒[^\r\n.!?。！？]{0,8})(?:无法|不能|禁止)(?:写入|修改|编辑|创建|删除|执行)|无法(?:写入|修改|编辑|创建|删除|执行)|沙盒[^\r\n.!?。！？]*?(?:拒绝|禁止|拦截)|权限被拒|需要用户(?:明确)?(?:授权|批准|审批)/i;

const CODEX_CAPABILITIES = buildCapabilities({
  chat: 'codex exec -s read-only + Q&A framing (no edits/mutations)',
  plan: 'codex exec -s read-only + planning framing',
  ask: 'codex exec -s read-only -c approval_policy="on-request" (fail-closed denied on blocked mutations)',
  agent: 'codex exec --approve-for-me (implies workspace-write sandbox)',
  full: 'codex exec --dangerously-bypass-approvals-and-sandbox',
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const CODEX_DEFAULT_EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const CODEX_ADDITIONAL_SPEED_MAP: Record<string, AgentOptionChoice> = {
  fast: { value: 'priority', label: 'Fast (priority)', description: '2x speed, increased usage' },
  ultrafast: { value: 'ultrafast', label: 'Ultrafast (ultrafast)', description: 'Fastest latency tier' },
};

export function formatContextTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return String(tokens);
  if (tokens >= 1_000_000 && tokens % 100_000 === 0) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}K`;
  }
  return String(tokens);
}

export function parseContextTokenInt(raw: string): number | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isSafeInteger(n) && n > 0 ? n : null;
  }
  const m = /^(\d+(?:\.\d+)?)([km])$/i.exec(trimmed);
  if (!m) return null;
  const mult = m[2].toLowerCase() === 'm' ? 1_000_000 : 1_000;
  const val = Math.round(Number(m[1]) * mult);
  return Number.isSafeInteger(val) && val > 0 ? val : null;
}

export function parseCodexModelsCache(
  rawJson: string,
  configContextWindow?: number,
): AgentModelOption[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }

  const rawModels = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.models)
      ? parsed.models
      : [];

  const entries = rawModels.filter((item): item is Record<string, unknown> => isRecord(item));
  const hasVisibleList = entries.some((m) => m.visibility === 'list');
  const filtered = hasVisibleList ? entries.filter((m) => m.visibility === 'list') : entries;
  const sorted = [...filtered].sort((a, b) => {
    const pa = typeof a.priority === 'number' ? a.priority : Number.MAX_SAFE_INTEGER;
    const pb = typeof b.priority === 'number' ? b.priority : Number.MAX_SAFE_INTEGER;
    return pa - pb;
  });

  const result: AgentModelOption[] = [];
  const seen = new Set<string>();
  for (const m of sorted) {
    const slug = typeof m.slug === 'string' ? m.slug.trim() : '';
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);

    const displayName = typeof m.display_name === 'string' ? m.display_name.trim() : '';
    const label = displayName && displayName.toLowerCase() !== slug.toLowerCase()
      ? `${slug} — ${displayName}`
      : slug;

    const reasoningEfforts: string[] = [];
    if (Array.isArray(m.supported_reasoning_levels)) {
      for (const item of m.supported_reasoning_levels) {
        const effort =
          typeof item === 'string'
            ? item.trim()
            : isRecord(item) && typeof item.effort === 'string'
              ? item.effort.trim()
              : '';
        if (effort && !reasoningEfforts.includes(effort)) {
          reasoningEfforts.push(effort);
        }
      }
    }

    const defaultReasoningEffort =
      typeof m.default_reasoning_level === 'string' && m.default_reasoning_level.trim()
        ? m.default_reasoning_level.trim()
        : undefined;

    const speedModes: AgentOptionChoice[] = [];
    const seenTiers = new Set<string>();
    if (Array.isArray(m.service_tiers)) {
      for (const tier of m.service_tiers) {
        if (!isRecord(tier)) continue;
        const id = typeof tier.id === 'string' ? tier.id.trim() : '';
        if (!id || seenTiers.has(id)) continue;
        seenTiers.add(id);
        const name = typeof tier.name === 'string' && tier.name.trim() ? tier.name.trim() : id;
        const desc = typeof tier.description === 'string' && tier.description.trim() ? tier.description.trim() : undefined;
        speedModes.push({
          value: id,
          label: name.toLowerCase() === id.toLowerCase() ? name : `${name} (${id})`,
          ...(desc ? { description: desc } : {}),
        });
      }
    }
    if (speedModes.length === 0 && Array.isArray(m.additional_speed_tiers)) {
      for (const rawTier of m.additional_speed_tiers) {
        if (typeof rawTier !== 'string') continue;
        const mapped = CODEX_ADDITIONAL_SPEED_MAP[rawTier.trim().toLowerCase()];
        if (mapped && !seenTiers.has(mapped.value)) {
          seenTiers.add(mapped.value);
          speedModes.push(mapped);
        }
      }
    }
    if (speedModes.length > 0 && !seenTiers.has('default')) {
      speedModes.unshift({ value: 'default', label: 'Standard (default)' });
    }

    const contextWindows: AgentOptionChoice[] = [];
    const seenContexts = new Set<string>();
    const addContextChoice = (tokens: number, suffix?: string) => {
      if (!Number.isSafeInteger(tokens) || tokens <= 0) return;
      const val = String(tokens);
      if (seenContexts.has(val)) return;
      seenContexts.add(val);
      const formatted = formatContextTokens(tokens);
      contextWindows.push({
        value: val,
        label: suffix ? `${formatted} (${suffix})` : formatted,
      });
    };
    const baseCtx = typeof m.context_window === 'number' ? Math.round(m.context_window) : undefined;
    const maxCtx = typeof m.max_context_window === 'number' ? Math.round(m.max_context_window) : undefined;
    if (baseCtx && baseCtx > 0) {
      addContextChoice(baseCtx);
    }
    if (maxCtx && maxCtx > (baseCtx ?? 0)) {
      addContextChoice(maxCtx, 'max');
    }
    if (configContextWindow && configContextWindow > 0) {
      addContextChoice(configContextWindow, 'config');
    }

    result.push({
      id: slug,
      label,
      provider: 'openai',
      ...(contextWindows.length > 0 ? { contextWindows } : {}),
      ...(baseCtx && baseCtx > 0 ? { defaultContextWindow: String(baseCtx) } : {}),
      reasoningEfforts,
      ...(defaultReasoningEffort ? { defaultReasoningEffort } : {}),
      speedModes,
    });
  }
  return result;
}

function readCodexConfiguredMcpServers(codexHome: string): string[] {
  try {
    const raw = readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
    const names = new Set<string>();
    for (const m of raw.matchAll(/^\s*\[mcp_servers\.(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*\]/gm)) {
      const name = (m[1] ?? m[2] ?? m[3] ?? '').trim();
      if (name) names.add(name);
    }
    return Array.from(names);
  } catch {
    return [];
  }
}

function formatCodexTomlKey(name: string): string {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
}

function readCodexConfigDefaults(codexHome: string): {
  model?: string;
  reasoningEffort?: string;
  serviceTier?: string;
  contextWindow?: number;
} {
  try {
    const raw = readFileSync(path.join(codexHome, 'config.toml'), 'utf8');
    const model = /^\s*model\s*=\s*"([^"]+)"/m.exec(raw)?.[1]?.trim();
    const reasoningEffort = /^\s*model_reasoning_effort\s*=\s*"([^"]+)"/m.exec(raw)?.[1]?.trim();
    const serviceTier = /^\s*service_tier\s*=\s*"([^"]+)"/m.exec(raw)?.[1]?.trim();
    const ctxMatch = /^\s*model_context_window\s*=\s*(\d+)/m.exec(raw)?.[1];
    const contextWindow = ctxMatch ? Number(ctxMatch) : undefined;
    return {
      model,
      reasoningEffort,
      serviceTier,
      ...(contextWindow && Number.isSafeInteger(contextWindow) && contextWindow > 0 ? { contextWindow } : {}),
    };
  } catch {
    return {};
  }
}

function stripCodexConfigKey(extra: string[], keyName: string): string[] {
  const escapedKey = keyName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const keyPattern = new RegExp(`^['"]?${escapedKey}\\b`, 'i');
  const out: string[] = [];
  for (let i = 0; i < extra.length; i += 1) {
    const arg = extra[i];
    if (arg.startsWith('--config=') && keyPattern.test(arg.slice('--config='.length).trim())) {
      continue;
    }
    if (arg.startsWith('-c=') && keyPattern.test(arg.slice('-c='.length).trim())) {
      continue;
    }
    if (arg.startsWith('-c') && arg.length > 2 && keyPattern.test(arg.slice(2).trim())) {
      continue;
    }
    if ((arg === '-c' || arg === '--config') && i + 1 < extra.length) {
      if (keyPattern.test(extra[i + 1].trim())) {
        i += 1;
        continue;
      }
      out.push(arg, extra[i + 1]);
      i += 1;
      continue;
    }
    out.push(arg);
  }
  return out;
}

function isSensitiveCodexConfig(cfg: string): boolean {
  const normalized = cfg.trim().replace(/^['"]/, '');
  return (
    CODEX_SENSITIVE_CONFIG_PATTERN.test(normalized) ||
    /(?:approval_policy|approvals_reviewer|sandbox|mcp_servers|developer_instructions)/i.test(normalized)
  );
}

function sanitizeCodexExtraArgs(
  extraArgs: readonly string[] | undefined,
  mode: PermissionMode,
): string[] {
  const blocked = mode === 'full' ? CODEX_COMMON_BLOCKED_SET : CODEX_NON_FULL_BLOCKED_SET;
  const baseSanitized = sanitizeExtraArgs(extraArgs, blocked, CODEX_VALUE_FLAGS);

  const out: string[] = [];
  for (let i = 0; i < baseSanitized.length; i += 1) {
    const arg = baseSanitized[i];
    // Strip attached clap short-flag forms (-C/..., -m..., -s..., -a..., and -p/-o... in non-full modes).
    if (/^-(?:C|m|s|a)(?:=.*|.+)$/.test(arg)) {
      continue;
    }
    if (mode !== 'full' && /^-(?:p|o)(?:=.*|.+)$/.test(arg)) {
      continue;
    }
    if (mode === 'full') {
      out.push(arg);
      continue;
    }

    if (arg.startsWith('--config=')) {
      if (isSensitiveCodexConfig(arg.slice('--config='.length))) continue;
      out.push(arg);
      continue;
    }
    if (arg.startsWith('-c=')) {
      if (isSensitiveCodexConfig(arg.slice('-c='.length))) continue;
      out.push(arg);
      continue;
    }
    if (arg.startsWith('-c') && arg.length > 2) {
      if (isSensitiveCodexConfig(arg.slice(2))) continue;
      out.push(arg);
      continue;
    }
    if (arg === '-c' || arg === '--config') {
      const next = baseSanitized[i + 1];
      if (next === undefined) continue;
      if (isSensitiveCodexConfig(next)) {
        i += 1;
        continue;
      }
      out.push(arg, next);
      i += 1;
      continue;
    }
    out.push(arg);
  }
  return out;
}

function buildCodexInvocationInternal(
  bot: BotConfig,
  req: { task: string; cwd: string; context?: string; mcpBridge?: AdapterMcpBridgeSpec },
  resumeSessionId?: string,
): InvocationSpec {
  const cmd = resolveBinaryPath(['codex'], CODEX_FALLBACK_PATHS) ?? 'codex';
  const args: string[] = resumeSessionId
    ? ['exec', 'resume', resumeSessionId, '--json', '--skip-git-repo-check']
    : [
        'exec',
        '--json',
        '--skip-git-repo-check',
        ...(bot.sessionPersistence === true ? [] : ['--ephemeral']),
        '-C',
        req.cwd,
      ];

  if (bot.model?.trim()) {
    args.push('-m', bot.model.trim());
  }
  const ctxTokens = bot.contextWindow?.trim() ? parseContextTokenInt(bot.contextWindow) : null;
  if (ctxTokens) {
    args.push('-c', `model_context_window=${ctxTokens}`);
  }
  if (bot.reasoningEffort?.trim()) {
    args.push('-c', `model_reasoning_effort="${bot.reasoningEffort.trim()}"`);
  }
  if (bot.speedMode?.trim()) {
    args.push('-c', `service_tier="${bot.speedMode.trim()}"`);
  }

  let extra = sanitizeCodexExtraArgs(bot.extraArgs, bot.permissionMode);
  extra = stripCodexConfigKey(extra, 'features.hooks');
  if (ctxTokens) {
    extra = stripCodexConfigKey(extra, 'model_context_window');
  }
  if (bot.reasoningEffort?.trim()) {
    extra = stripCodexConfigKey(extra, 'model_reasoning_effort');
  }
  if (bot.speedMode?.trim()) {
    extra = stripCodexConfigKey(extra, 'service_tier');
  }
  if (extra.length > 0) {
    args.push(...extra);
  }

  let modePreamble: string | undefined;
  let enforcementNote: string;

  switch (bot.permissionMode) {
    case 'chat':
      args.push(...(resumeSessionId ? ['-c', 'sandbox_mode="read-only"'] : ['-s', 'read-only']));
      modePreamble =
        'Chat mode: pure conversation / Q&A only. Do not run shell commands, do not modify files, and do not perform workspace mutations.';
      enforcementNote = 'codex:chat (-s read-only + Q&A prompt framing)';
      break;
    case 'plan':
      args.push(...(resumeSessionId ? ['-c', 'sandbox_mode="read-only"'] : ['-s', 'read-only']));
      modePreamble =
        'Plan mode: read-only exploration and planning only. Do not modify files or execute mutating commands.';
      enforcementNote = 'codex:plan (-s read-only + planning prompt framing)';
      break;
    case 'ask':
      args.push(
        ...(resumeSessionId ? ['-c', 'sandbox_mode="read-only"'] : ['-s', 'read-only']),
        '-c',
        'approval_policy="on-request"',
      );
      modePreamble =
        'Ask mode: read-only inspection is allowed, but any file write, edit, or mutating command requires explicit user approval — fail closed if approval is unavailable.';
      enforcementNote = 'codex:ask (-s read-only -c approval_policy="on-request", fail-closed)';
      break;
    case 'agent':
      if (resumeSessionId) {
        args.push('-c', 'sandbox_mode="workspace-write"', '-c', 'approval_policy="on-request"');
      } else {
        args.push('--approve-for-me');
      }
      enforcementNote = 'codex:agent (--approve-for-me; implies workspace-write sandbox)';
      break;
    case 'full':
      args.push('--dangerously-bypass-approvals-and-sandbox');
      enforcementNote = 'codex:full (--dangerously-bypass-approvals-and-sandbox)';
      break;
  }

  const env: Record<string, string> = { ZEROGROK_CHILD_RUN: '1' };
  args.push('-c', 'features.hooks=false');
  const codexHome = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
  const configuredMcpServers = readCodexConfiguredMcpServers(codexHome);
  const bridge = bot.permissionMode !== 'chat' ? req.mcpBridge : undefined;
  const disableAllExternalMcp =
    bot.permissionMode === 'chat' ||
    bot.permissionMode === 'plan' ||
    bot.permissionMode === 'ask';
  if (disableAllExternalMcp) {
    for (const externalName of configuredMcpServers) {
      if (bridge && externalName === bridge.serverName) continue;
      args.push('-c', `mcp_servers.${formatCodexTomlKey(externalName)}.enabled=false`);
    }
  } else if (configuredMcpServers.includes('lmemory')) {
    args.push('-c', 'mcp_servers.lmemory.enabled=false');
  }
  if (bridge) {
    args.push(
      '-c',
      `mcp_servers.${bridge.serverName}.url=${JSON.stringify(bridge.url)}`,
      '-c',
      `mcp_servers.${bridge.serverName}.bearer_token_env_var=${JSON.stringify(bridge.tokenEnvVar)}`,
      '-c',
      `mcp_servers.${bridge.serverName}.tool_timeout_sec=${bridge.timeoutSec}`,
      '-c',
      `mcp_servers.${bridge.serverName}.enabled=true`,
    );
    env[bridge.tokenEnvVar] = bridge.token;
    enforcementNote = `${enforcementNote} + ${bridge.serverName}-mcp`;
  }

  // Pass prompt on stdin via '-' to avoid argv length limits and leading-dash parsing issues.
  args.push('-');
  const stdin = buildPrompt(req.task, bot.systemPrompt, req.context, modePreamble);

  return {
    cmd,
    args,
    cwd: req.cwd,
    env,
    stdin,
    enforcementNote,
  };
}

export const codexAdapter: AgentAdapter = {
  agent: 'codex',
  mcpBridgeModes: ['plan', 'ask', 'agent', 'full'],

  async checkHealth(runner = defaultCommandRunner): Promise<HealthStatus> {
    const binaryPath = resolveBinaryPath(['codex'], CODEX_FALLBACK_PATHS);
    if (!binaryPath && isRealCommandRunner(runner)) {
      return {
        agent: 'codex',
        installed: false,
        authenticated: false,
        authDetail: 'codex binary not found in PATH or standard locations',
        capabilities: CODEX_CAPABILITIES,
      };
    }

    const cmd = binaryPath ?? 'codex';
    const cwd = process.cwd();
    const versionRes = await runner({
      cmd,
      args: ['--version'],
      cwd,
      timeoutMs: 10_000,
    });

    if (versionRes.timedOut || versionRes.exitCode !== 0) {
      return {
        agent: 'codex',
        installed: false,
        ...(binaryPath ? { binaryPath } : {}),
        authenticated: false,
        authDetail:
          stripAnsi(versionRes.stderr || versionRes.stdout).trim() || 'codex --version failed',
        capabilities: CODEX_CAPABILITIES,
      };
    }

    const rawVer = stripAnsi(versionRes.stdout).trim().split(/\r?\n/)[0] ?? '';
    const version = rawVer.replace(/^codex-cli\s+/i, '').trim() || rawVer || undefined;

    const statusRes = await runner({
      cmd,
      args: ['login', 'status'],
      cwd,
      timeoutMs: 10_000,
    });

    const combined = stripAnsi(`${statusRes.stdout}\n${statusRes.stderr}`).trim();
    const explicitlyLoggedOut = /not logged in|logged out|unauthenticated|login required/i.test(
      combined,
    );
    const hasEnvApiKey =
      isRealCommandRunner(runner) &&
      Boolean(process.env.OPENAI_API_KEY?.trim() || process.env.CODEX_API_KEY?.trim());
    const authenticated =
      hasEnvApiKey ||
      (!explicitlyLoggedOut && statusRes.exitCode === 0 && /logged in|authenticated/i.test(combined));

    const authDetail =
      hasEnvApiKey && (explicitlyLoggedOut || !combined)
        ? 'Authenticated via OPENAI_API_KEY/CODEX_API_KEY'
        : combined || 'Not logged in';

    return {
      agent: 'codex',
      installed: true,
      binaryPath: binaryPath ?? cmd,
      ...(version ? { version } : {}),
      authenticated,
      authDetail,
      capabilities: CODEX_CAPABILITIES,
    };
  },

  async discoverOptions(): Promise<AgentOptionsCatalog> {
    const codexHome = process.env.CODEX_HOME?.trim() || path.join(os.homedir(), '.codex');
    const cachePath = path.join(codexHome, 'models_cache.json');
    const cfgDefaults = readCodexConfigDefaults(codexHome);

    let models: AgentModelOption[] = [];
    let source = '~/.codex/models_cache.json';
    let readErr: string | undefined;
    try {
      const rawCache = readFileSync(cachePath, 'utf8');
      models = parseCodexModelsCache(rawCache, cfgDefaults.contextWindow);
    } catch (err) {
      readErr = err instanceof Error ? err.message : String(err);
    }

    if (models.length === 0 && cfgDefaults.model) {
      source = '~/.codex/config.toml';
      models = [
        {
          id: cfgDefaults.model,
          label: cfgDefaults.model,
          provider: 'openai',
          ...(cfgDefaults.contextWindow
            ? {
                contextWindows: [
                  {
                    value: String(cfgDefaults.contextWindow),
                    label: `${formatContextTokens(cfgDefaults.contextWindow)} (config)`,
                  },
                ],
                defaultContextWindow: String(cfgDefaults.contextWindow),
              }
            : {}),
          reasoningEfforts: [...CODEX_DEFAULT_EFFORTS],
          ...(cfgDefaults.reasoningEffort ? { defaultReasoningEffort: cfgDefaults.reasoningEffort } : {}),
          speedModes: [
            { value: 'default', label: 'Standard (default)' },
            CODEX_ADDITIONAL_SPEED_MAP.fast,
          ],
        },
      ];
    }

    const firstWithContexts = models.find((m) => m.contextWindows && m.contextWindows.length > 0);
    const firstWithEfforts = models.find((m) => m.reasoningEfforts && m.reasoningEfforts.length > 0);
    const firstWithSpeed = models.find((m) => m.speedModes && m.speedModes.length > 0);

    return {
      agent: 'codex',
      source,
      models,
      ...(cfgDefaults.model ? { defaultModel: cfgDefaults.model } : {}),
      supportsContextWindow: models.some((m) => (m.contextWindows?.length ?? 0) > 0),
      ...(firstWithContexts?.contextWindows ? { defaultContextWindows: firstWithContexts.contextWindows } : {}),
      contextNote: 'Passed via -c model_context_window=<tokens>.',
      supportsReasoningEffort: true,
      defaultReasoningEfforts: firstWithEfforts?.reasoningEfforts ?? [...CODEX_DEFAULT_EFFORTS],
      reasoningNote: 'Passed via -c model_reasoning_effort="<level>".',
      supportsSpeedMode: true,
      defaultSpeedModes: firstWithSpeed?.speedModes ?? [
        { value: 'default', label: 'Standard (default)' },
        CODEX_ADDITIONAL_SPEED_MAP.fast,
      ],
      speedNote: 'Passed via -c service_tier="<tier>" (e.g. default, priority, ultrafast).',
      ...(models.length === 0 && readErr ? { error: readErr } : {}),
    };
  },

  buildInvocation(
    bot: BotConfig,
    req: { task: string; cwd: string; context?: string; mcpBridge?: AdapterMcpBridgeSpec },
  ): InvocationSpec {
    return buildCodexInvocationInternal(bot, req);
  },

  buildResumeInvocation(
    bot: BotConfig,
    req: { task: string; cwd: string; context?: string; sessionId: string; mcpBridge?: AdapterMcpBridgeSpec },
  ): InvocationSpec {
    return buildCodexInvocationInternal(bot, req, req.sessionId);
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
    const agentMessages: string[] = [];
    const itemErrors: string[] = [];
    const topErrors: string[] = [];
    let turnFailedMessage: string | undefined;
    let declinedItem = false;
    let hasFailedFileChange = false;
    let agentMessageCountAtLastItemError = 0;

    for (const event of events) {
      const type = event.type;
      if (type === 'item.completed' && isRecord(event.item)) {
        const item = event.item;
        if (item.type === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
          agentMessages.push(item.text);
        } else if (item.type === 'command_execution' || item.type === 'file_change') {
          const itemStatus = typeof item.status === 'string' ? item.status : '';
          const exitCode = typeof item.exit_code === 'number' ? item.exit_code : 0;
          if (itemStatus === 'declined') {
            declinedItem = true;
          }
          if (itemStatus === 'failed' || itemStatus === 'declined' || exitCode !== 0) {
            if (item.type === 'file_change') hasFailedFileChange = true;
            agentMessageCountAtLastItemError = agentMessages.length;
            const rawDetail =
              (typeof item.error === 'string' && item.error.trim()) ||
              (typeof item.aggregated_output === 'string' && item.aggregated_output.trim()) ||
              (typeof item.output === 'string' && item.output.trim()) ||
              `${String(item.type)} ${itemStatus || `exit ${exitCode}`}`;
            itemErrors.push(rawDetail);
          }
        }
      } else if (type === 'turn.failed') {
        if (isRecord(event.error) && typeof event.error.message === 'string') {
          turnFailedMessage = event.error.message.trim();
        } else if (typeof event.message === 'string') {
          turnFailedMessage = event.message.trim();
        } else {
          turnFailedMessage = 'codex turn failed';
        }
      } else if (type === 'error') {
        const msg =
          (isRecord(event.error) && typeof event.error.message === 'string' && event.error.message) ||
          (typeof event.message === 'string' && event.message) ||
          '';
        if (msg.trim()) topErrors.push(msg.trim());
      }
    }

    const failureSignals = [
      ...itemErrors,
      ...topErrors,
      ...(turnFailedMessage ? [turnFailedMessage] : []),
      res.stderr.trim(),
    ].filter(Boolean);
    const failureText = failureSignals.join('\n');

    const isPlanOrChat = bot.permissionMode === 'plan' || bot.permissionMode === 'chat';
    const isGuardedMode = bot.permissionMode === 'ask' || isPlanOrChat;
    const hasProcessOrTurnError =
      res.exitCode !== 0 || turnFailedMessage !== undefined || topErrors.length > 0;
    const hasHardError = hasProcessOrTurnError || itemErrors.length > 0;
    const postErrorMessages = agentMessages.slice(agentMessageCountAtLastItemError);
    const hasItemDenialSignal =
      hasFailedFileChange || CODEX_DENIAL_PATTERN.test(itemErrors.join('\n')) || CODEX_DENIAL_PATTERN.test(res.stderr.trim());
    const postErrorRefusal = postErrorMessages.some((m) => CODEX_TRANSIENT_ITEM_REFUSAL_PATTERN.test(m));
    const recoveredPlanOrChatItemError =
      isPlanOrChat &&
      !hasProcessOrTurnError &&
      !declinedItem &&
      !hasFailedFileChange &&
      itemErrors.length > 0 &&
      postErrorMessages.length > 0 &&
      !postErrorRefusal;
    const messageRefusalInAsk =
      bot.permissionMode === 'ask' &&
      agentMessages.some((m) => CODEX_DENIAL_PATTERN.test(m)) &&
      (hasHardError || /requires? (?:explicit )?(?:user )?approval|approval required/i.test(agentMessages.join('\n')));

    const isDenied =
      declinedItem ||
      (isGuardedMode && hasProcessOrTurnError && CODEX_DENIAL_PATTERN.test(failureText)) ||
      (isGuardedMode && !hasProcessOrTurnError && itemErrors.length > 0 && hasItemDenialSignal && !recoveredPlanOrChatItemError) ||
      (bot.permissionMode === 'ask' && CODEX_DENIAL_PATTERN.test(failureText)) ||
      messageRefusalInAsk;

    let status: ExecuteResult['status'];
    if (res.timedOut) {
      status = 'timeout';
    } else if (req.signal?.aborted) {
      status = 'cancelled';
    } else if (isDenied) {
      status = 'denied';
    } else if (hasProcessOrTurnError) {
      status = 'failed';
    } else {
      status = 'completed';
    }

    let output = agentMessages.join('\n\n') || nonJsonLines.join('\n');
    if (status === 'denied' && failureText && !output.includes(failureText)) {
      output = [output, failureText].filter(Boolean).join('\n\n');
    } else if (status === 'failed' && failureText && !output.includes(failureText)) {
      output = [output, failureText].filter(Boolean).join('\n\n');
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
