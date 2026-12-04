import os from 'node:os';
import path from 'node:path';
import type {
  AdapterMcpBridgeSpec,
  AgentModelOption,
  AgentOptionsCatalog,
  BotConfig,
  HealthStatus,
} from '../shared/types.ts';
import {
  buildCapabilities,
  buildPrompt,
  defaultCommandRunner,
  formatCommandPreview,
  isBlockedFlagToken,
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

const OPENCODE_FALLBACK_PATHS = [
  path.join(os.homedir(), '.local/bin/opencode'),
  '/Applications/OpenCode.app/Contents/Resources/opencode-cli',
  '/opt/homebrew/bin/opencode',
  '/usr/local/bin/opencode',
];

const OPENCODE_VALUE_FLAGS = new Set([
  '--format',
  '-f',
  '--file',
  '-m',
  '--model',
  '--agent',
  '--title',
  '-s',
  '--session',
  '--variant',
  '--server',
  '--attach',
  '--port',
  '--hostname',
  '--log-level',
  '--completions',
]);

const OPENCODE_COMMON_BLOCKED_FLAGS = [
  'run',
  '--standalone',
  '--server',
  '--attach',
  '--port',
  '--hostname',
  '--format',
  '-f',
  '--file',
  '-m',
  '--model',
  '--agent',
  '--',
];

const OPENCODE_RESTRICTED_BLOCKED_FLAGS = new Set([
  ...OPENCODE_COMMON_BLOCKED_FLAGS,
  '--auto',
  '--worktree',
  '-w',
  '--continue',
  '-c',
  '--fork',
]);

const OPENCODE_RESTRICTED_VALUE_FLAGS = new Set([
  ...OPENCODE_VALUE_FLAGS,
  '--worktree',
  '-w',
]);

const OPENCODE_AUTO_BLOCKED_FLAGS = new Set(OPENCODE_COMMON_BLOCKED_FLAGS);

const OPENCODE_STRIPPED_ENV_KEYS = [
  'OPENCODE_CONFIG_DIR',
  'OPENCODE_CONFIG',
  'OPENCODE_PERMISSION',
] as const;

const READ_ONLY_ALLOWLIST = {
  read: {
    '*': 'allow',
    '*.env': 'ask',
    '*.env.*': 'ask',
    '*.env.example': 'allow',
  },
  glob: 'allow',
  grep: 'allow',
  list: 'allow',
  question: 'allow',
};

const OPENCODE_EXPLICIT_DENIAL_PATTERN =
  /permission requested:.*auto-rejecting|request was rejected|cannot ask the user for permission|auto-rejecting/i;
const OPENCODE_DENIAL_PATTERN =
  /permission requested:.*auto-rejecting|request was rejected|permission denied|cannot ask the user for permission|auto-rejecting/i;
const OPENCODE_FATAL_HANG_PATTERN =
  /level=ERROR[^\n]*(?:Failed to drain Session|AI\.Error\.QuotaExceeded|Free usage limit reached)|AI\.Error\.QuotaExceeded/i;
const OPENCODE_HANG_ABORT_GRACE_MS = 2_000;

const OPENCODE_CAPABILITIES = buildCapabilities({
  chat: 'opencode run --standalone + OPENCODE_CONFIG_CONTENT {"*":"deny"} (zero tools)',
  plan: 'opencode run --standalone --agent plan + OPENCODE_CONFIG_CONTENT read-only allowlist (blocks shell/edit)',
  ask: 'opencode run --standalone --agent build (no --auto) + OPENCODE_CONFIG_CONTENT {"*":"ask"} (auto-rejects -> denied)',
  agent: 'opencode run --standalone --agent build --auto + external_directory/browser deny',
  full: 'opencode run --standalone --agent build --auto + OPENCODE_CONFIG_CONTENT {"*":"allow"}',
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const OPENCODE_MODEL_LINE_RE = /^([a-zA-Z0-9._-]+)\/([a-zA-Z0-9._:/#@-]+)$/;
const OPENCODE_VARIANT_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,31}$/;

export function parseOpencodeApiModelsOutput(stdout: string): AgentModelOption[] {
  const cleaned = stripAnsi(stdout).trim();
  if (!cleaned) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return [];
  }

  const rawItems = Array.isArray(parsed)
    ? parsed
    : isRecord(parsed) && Array.isArray(parsed.data)
      ? parsed.data
      : [];

  const models: AgentModelOption[] = [];
  const seenModels = new Set<string>();

  for (const item of rawItems) {
    if (!isRecord(item) || item.enabled === false) continue;
    const providerID = typeof item.providerID === 'string' ? item.providerID.trim() : '';
    const modelPart =
      typeof item.id === 'string' && item.id.trim()
        ? item.id.trim()
        : typeof item.modelID === 'string'
          ? item.modelID.trim()
          : '';
    if (!providerID || !modelPart) continue;

    const id = `${providerID}/${modelPart}`;
    if (seenModels.has(id)) continue;
    seenModels.add(id);

    const reasoningEfforts: string[] = [];
    const seenEfforts = new Set<string>();
    if (Array.isArray(item.variants)) {
      for (const variant of item.variants) {
        if (!isRecord(variant) || typeof variant.id !== 'string') continue;
        const vid = variant.id.trim();
        if (!OPENCODE_VARIANT_ID_RE.test(vid) || seenEfforts.has(vid)) continue;
        seenEfforts.add(vid);
        reasoningEfforts.push(vid);
      }
    }

    models.push({
      id,
      label: id,
      provider: providerID,
      reasoningEfforts,
      speedModes: [],
    });
  }

  return models;
}

export function parseOpencodeModelsOutput(stdout: string): AgentModelOption[] {
  const models: AgentModelOption[] = [];
  const seen = new Set<string>();
  const lines = stripAnsi(stdout).split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const match = OPENCODE_MODEL_LINE_RE.exec(line);
    if (!match) continue;
    const id = match[0];
    if (seen.has(id)) continue;
    seen.add(id);
    models.push({
      id,
      label: id,
      provider: match[1],
      reasoningEfforts: [],
      speedModes: [],
    });
  }

  return models;
}

function summarizeOpencodeStderr(stderr: string): string {
  const trimmed = stderr.trim();
  if (!trimmed) return '';
  const nonInfo = trimmed
    .split(/\r?\n/)
    .filter((line) => !/^timestamp=\S+\s+level=(?:INFO|DEBUG|TRACE)\b/.test(line))
    .join('\n')
    .trim();
  return nonInfo || trimmed;
}

function opencodeConfigContent(
  targetAgent: 'build' | 'plan',
  permission: Record<string, unknown>,
  mcp?: Record<string, unknown>,
): string {
  return JSON.stringify({
    ...(mcp ? { mcp } : {}),
    permission,
    agent: { [targetAgent]: { permission } },
  });
}

function buildOpencodeBridgePermissions(
  allowedToolNames: readonly string[],
): Record<string, 'allow'> {
  const out: Record<string, 'allow'> = {};
  for (const toolName of allowedToolNames) {
    out[`zerogrok_${toolName}`] = 'allow';
    out[`mcp_zerogrok_${toolName}`] = 'allow';
    out[`zerogrok.${toolName}`] = 'allow';
  }
  return out;
}

const OPENCODE_VALUE_SHORT_OPTS = new Set(['f', 'm', 's']);
const OPENCODE_BLOCKED_SHORT_OPTS = new Set(['f', 'm']);
const OPENCODE_RESTRICTED_BLOCKED_SHORT_OPTS = new Set(['f', 'm', 'w', 'c']);

function sanitizeOpencodeExtraArgs(
  extraArgs: readonly string[] | undefined,
  isRestricted: boolean,
): string[] {
  if (!extraArgs || extraArgs.length === 0) return [];
  const blocked = isRestricted ? OPENCODE_RESTRICTED_BLOCKED_FLAGS : OPENCODE_AUTO_BLOCKED_FLAGS;
  const valueFlags = isRestricted ? OPENCODE_RESTRICTED_VALUE_FLAGS : OPENCODE_VALUE_FLAGS;
  const blockedShortOpts = isRestricted
    ? OPENCODE_RESTRICTED_BLOCKED_SHORT_OPTS
    : OPENCODE_BLOCKED_SHORT_OPTS;
  const preFiltered: string[] = [];

  for (let i = 0; i < extraArgs.length; i += 1) {
    const arg = extraArgs[i];
    if (arg.startsWith('--')) {
      preFiltered.push(arg);
      continue;
    }
    const match = /^-([a-zA-Z]+)(.*)$/.exec(arg);
    if (match && (match[1].length > 1 || match[2].length > 0)) {
      const [, letters, rest] = match;
      const traversed: string[] = [];
      let stoppedOnValue = false;
      for (const ch of letters) {
        traversed.push(ch);
        if (OPENCODE_VALUE_SHORT_OPTS.has(ch)) {
          stoppedOnValue = true;
          break;
        }
      }
      if (traversed.some((ch) => blockedShortOpts.has(ch))) {
        const next = extraArgs[i + 1];
        const consumesNext = stoppedOnValue || (isRestricted && letters.endsWith('w'));
        if (
          rest === '' &&
          consumesNext &&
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

  return sanitizeExtraArgs(preFiltered, blocked, valueFlags);
}

export const opencodeAdapter: AgentAdapter = {
  agent: 'opencode',
  mcpBridgeModes: ['plan', 'ask', 'agent', 'full'],

  async checkHealth(runner = defaultCommandRunner): Promise<HealthStatus> {
    const binaryPath = resolveBinaryPath(['opencode'], OPENCODE_FALLBACK_PATHS);
    if (!binaryPath && isRealCommandRunner(runner)) {
      return {
        agent: 'opencode',
        installed: false,
        authenticated: false,
        authDetail: 'opencode binary not found in PATH or standard locations',
        capabilities: OPENCODE_CAPABILITIES,
      };
    }

    const cmd = binaryPath ?? 'opencode';
    const cwd = process.cwd();
    const versionRes = await runner({
      cmd,
      args: ['--version'],
      cwd,
      timeoutMs: 10_000,
    });

    if (versionRes.timedOut || versionRes.exitCode !== 0) {
      return {
        agent: 'opencode',
        installed: false,
        ...(binaryPath ? { binaryPath } : {}),
        authenticated: false,
        authDetail:
          stripAnsi(versionRes.stderr || versionRes.stdout).trim() ||
          'opencode --version failed',
        capabilities: OPENCODE_CAPABILITIES,
      };
    }

    const rawVer = stripAnsi(versionRes.stdout).trim().split(/\r?\n/)[0] ?? '';
    const version = rawVer.replace(/^opencode\s+v?/i, '').trim() || rawVer || undefined;

    const authRes = await runner({
      cmd,
      args: ['auth', 'list'],
      cwd,
      timeoutMs: 10_000,
    });

    const rawCombined = stripAnsi(`${authRes.stdout}\n${authRes.stderr}`).trim();
    const seenLines = new Set<string>();
    const dedupedLines: string[] = [];
    for (const line of rawCombined.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      if (!seenLines.has(trimmed)) {
        seenLines.add(trimmed);
        dedupedLines.push(trimmed);
      }
    }
    const combined = dedupedLines.join('\n');
    const explicitlyUnauth =
      /no (?:credentials|auth|stored)|none stored|not logged in|0 credentials/i.test(combined);
    const hasApiKey =
      isRealCommandRunner(runner) && Boolean(process.env.OPENCODE_API_KEY?.trim());
    const authenticated =
      hasApiKey ||
      (!explicitlyUnauth &&
        authRes.exitCode === 0 &&
        /stored|logged in|authenticated|oauth|api/i.test(combined));

    const authDetail =
      hasApiKey && (explicitlyUnauth || !combined)
        ? 'Authenticated via OPENCODE_API_KEY'
        : combined || 'No stored credentials';

    return {
      agent: 'opencode',
      installed: true,
      binaryPath: binaryPath ?? cmd,
      ...(version ? { version } : {}),
      authenticated,
      authDetail,
      capabilities: OPENCODE_CAPABILITIES,
    };
  },

  async discoverOptions(runner = defaultCommandRunner): Promise<AgentOptionsCatalog> {
    const binaryPath = resolveBinaryPath(['opencode'], OPENCODE_FALLBACK_PATHS);
    if (!binaryPath && isRealCommandRunner(runner)) {
      return {
        agent: 'opencode',
        source: 'opencode api /api/model',
        models: [],
        supportsContextWindow: false,
        contextNote: 'OpenCode CLI does not expose a context window override flag.',
        supportsReasoningEffort: false,
        reasoningNote:
          'OpenCode /api/model unavailable because opencode binary was not found; append #variant manually if supported.',
        supportsSpeedMode: false,
        speedNote: 'OpenCode CLI does not expose a speed/service-tier flag.',
        error: 'opencode binary not found in PATH or standard locations',
      };
    }

    const cmd = binaryPath ?? 'opencode';
    const apiRes = await runner({
      cmd,
      args: ['api', '--standalone', 'GET', '/api/model'],
      cwd: process.cwd(),
      timeoutMs: 15_000,
    });
    const apiModels =
      !apiRes.timedOut && apiRes.exitCode === 0
        ? parseOpencodeApiModelsOutput(apiRes.stdout)
        : [];

    if (apiModels.length > 0) {
      const supportsReasoningEffort = apiModels.some(
        (m) => (m.reasoningEfforts?.length ?? 0) > 0,
      );
      return {
        agent: 'opencode',
        source: 'opencode api /api/model',
        models: apiModels,
        supportsContextWindow: false,
        contextNote: 'OpenCode CLI does not expose a context window override flag.',
        supportsReasoningEffort,
        reasoningNote: supportsReasoningEffort
          ? 'Appended as #variant to OpenCode -m <model>#<variant> for models exposing variants.'
          : 'No OpenCode models exposed selectable #variant thinking tiers.',
        supportsSpeedMode: false,
        speedNote: 'OpenCode CLI does not expose a speed/service-tier flag.',
      };
    }

    const res = await runner({
      cmd,
      args: ['models'],
      cwd: process.cwd(),
      timeoutMs: 15_000,
    });
    const models = parseOpencodeModelsOutput(res.stdout);
    const errText =
      res.timedOut || res.exitCode !== 0
        ? stripAnsi(res.stderr || res.stdout).trim() || `opencode models failed (exit ${res.exitCode})`
        : undefined;

    return {
      agent: 'opencode',
      source: 'opencode models',
      models,
      supportsContextWindow: false,
      contextNote: 'OpenCode CLI does not expose a context window override flag.',
      supportsReasoningEffort: false,
      reasoningNote:
        'OpenCode /api/model unavailable; fallback opencode models does not expose variants (append #variant manually if supported).',
      supportsSpeedMode: false,
      speedNote: 'OpenCode CLI does not expose a speed/service-tier flag.',
      ...(errText && models.length === 0 ? { error: errText } : {}),
    };
  },

  buildInvocation(
    bot: BotConfig,
    req: { task: string; cwd: string; context?: string; mcpBridge?: AdapterMcpBridgeSpec },
  ): InvocationSpec {
    const cmd = resolveBinaryPath(['opencode'], OPENCODE_FALLBACK_PATHS) ?? 'opencode';
    const args: string[] = ['run', '--standalone', '--format', 'json'];

    const rawModel = bot.model?.trim();
    const reasoningEffort = bot.reasoningEffort?.trim();
    if (rawModel) {
      const modelArg =
        reasoningEffort && !rawModel.includes('#')
          ? `${rawModel}#${reasoningEffort}`
          : rawModel;
      args.push('-m', modelArg);
    }

    const isRestricted =
      bot.permissionMode === 'chat' ||
      bot.permissionMode === 'plan' ||
      bot.permissionMode === 'ask';
    const extra = sanitizeOpencodeExtraArgs(bot.extraArgs, isRestricted);

    const bridge = bot.permissionMode !== 'chat' ? req.mcpBridge : undefined;
    const mcpBlock = bridge
      ? {
          servers: {
            [bridge.serverName]: {
              type: 'remote',
              url: bridge.url,
              headers: { Authorization: `Bearer ${bridge.token}` },
              timeout: bridge.timeoutSec * 1_000,
              disabled: false,
            },
          },
        }
      : undefined;
    const bridgePerm = bridge ? buildOpencodeBridgePermissions(bridge.allowedToolNames) : {};

    let env: Record<string, string>;
    let modePreamble: string | undefined;
    let enforcementNote: string;

    switch (bot.permissionMode) {
      case 'chat':
        env = {
          OPENCODE_DISABLE_PROJECT_CONFIG: '1',
          OPENCODE_CONFIG_CONTENT: opencodeConfigContent('build', { '*': 'deny' }),
        };
        modePreamble = 'Chat mode: pure conversation / Q&A only. Zero tools are permitted.';
        enforcementNote = 'opencode:chat (--standalone, permission {"*":"deny"})';
        break;
      case 'plan':
        args.push('--agent', 'plan');
        env = {
          OPENCODE_DISABLE_PROJECT_CONFIG: '1',
          OPENCODE_CONFIG_CONTENT: opencodeConfigContent(
            'plan',
            {
              '*': 'deny',
              ...READ_ONLY_ALLOWLIST,
              ...bridgePerm,
            },
            mcpBlock,
          ),
        };
        modePreamble =
          'Plan mode: read-only exploration and planning only. Shell and file editing tools are disabled.';
        enforcementNote = 'opencode:plan (--standalone --agent plan, read-only allowlist)';
        break;
      case 'ask':
        args.push('--agent', 'build');
        env = {
          OPENCODE_DISABLE_PROJECT_CONFIG: '1',
          OPENCODE_CONFIG_CONTENT: opencodeConfigContent(
            'build',
            {
              '*': 'ask',
              ...READ_ONLY_ALLOWLIST,
              ...bridgePerm,
            },
            mcpBlock,
          ),
        };
        modePreamble =
          'Ask mode: read-only inspection is allowed, but mutating edits or shell commands require explicit user approval.';
        enforcementNote = 'opencode:ask (--standalone --agent build without --auto, fail-closed)';
        break;
      case 'agent':
        args.push('--agent', 'build', '--auto');
        env = {
          OPENCODE_DISABLE_PROJECT_CONFIG: '1',
          OPENCODE_CONFIG_CONTENT: opencodeConfigContent(
            'build',
            {
              '*': 'allow',
              read: READ_ONLY_ALLOWLIST.read,
              external_directory: 'deny',
              browser: 'deny',
            },
            mcpBlock,
          ),
        };
        enforcementNote =
          'opencode:agent (--standalone --agent build --auto, external_directory/browser deny)';
        break;
      case 'full':
        args.push('--agent', 'build', '--auto');
        env = {
          OPENCODE_CONFIG_CONTENT: JSON.stringify({
            ...(mcpBlock ? { mcp: mcpBlock } : {}),
            permission: { '*': 'allow' },
          }),
        };
        enforcementNote = 'opencode:full (--standalone --agent build --auto, permission {"*":"allow"})';
        break;
    }

    if (bridge) {
      enforcementNote = `${enforcementNote} + ${bridge.serverName}-mcp`;
    }

    env.ZEROGROK_CHILD_RUN = '1';
    env.OPENCODE_LOG_LEVEL = 'ERROR';
    args.push('--print-logs', '--log-level', 'error');

    if (extra.length > 0) {
      args.push(...extra);
    }

    const prompt = buildPrompt(req.task, bot.systemPrompt, req.context, modePreamble);
    args.push('--', prompt);

    return {
      cmd,
      args,
      cwd: req.cwd,
      env,
      ...(bot.permissionMode !== 'full' ? { unsetEnv: OPENCODE_STRIPPED_ENV_KEYS } : {}),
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

    const hangAbortController = new AbortController();
    const combinedSignal = req.signal
      ? AbortSignal.any([req.signal, hangAbortController.signal])
      : hangAbortController.signal;
    let stderrTail = '';
    let hangAbortTimer: NodeJS.Timeout | undefined;
    let hangAborted = false;

    let res;
    try {
      res = await runner({
        cmd: inv.cmd,
        args: inv.args,
        cwd: inv.cwd,
        env: inv.env,
        unsetEnv: inv.unsetEnv,
        stdin: inv.stdin,
        timeoutMs: bot.timeoutMs,
        signal: combinedSignal,
        onStderr: (chunk) => {
          stderrTail = (stderrTail + chunk).slice(-16_384);
          if (!hangAbortTimer && !req.signal?.aborted && OPENCODE_FATAL_HANG_PATTERN.test(stderrTail)) {
            hangAbortTimer = setTimeout(() => {
              if (!req.signal?.aborted) {
                hangAborted = true;
                hangAbortController.abort();
              }
            }, OPENCODE_HANG_ABORT_GRACE_MS);
            hangAbortTimer.unref();
          }
        },
      });
    } finally {
      if (hangAbortTimer) clearTimeout(hangAbortTimer);
      await inv.cleanup?.();
    }

    const { events, nonJsonLines } = splitJsonLines(res.stdout);
    const messageBuffers = new Map<string, string[]>();
    const messageOrder: string[] = [];
    const errors: string[] = [];
    const toolErrors: string[] = [];

    for (const event of events) {
      const type = event.type;
      if (type === 'text') {
        const part = isRecord(event.part) ? event.part : undefined;
        const delta =
          (part && typeof part.text === 'string' && part.text) ||
          (typeof event.text === 'string' ? event.text : '');
        if (delta) {
          const msgKey =
            (part && typeof part.messageID === 'string' && part.messageID) ||
            (typeof event.sessionID === 'string' ? event.sessionID : 'default');
          let buf = messageBuffers.get(msgKey);
          if (!buf) {
            buf = [];
            messageBuffers.set(msgKey, buf);
            messageOrder.push(msgKey);
          }
          buf.push(delta);
        }
      } else if (type === 'error') {
        const msg =
          (isRecord(event.error) && typeof event.error.message === 'string' && event.error.message) ||
          (typeof event.error === 'string' && event.error) ||
          (typeof event.message === 'string' && event.message) ||
          (event.error ? JSON.stringify(event.error) : 'opencode error');
        if (msg.trim()) errors.push(msg.trim());
      } else if (type === 'tool_use' && isRecord(event.part) && isRecord(event.part.state)) {
        const state = event.part.state;
        if (state.status === 'error') {
          const err = typeof state.error === 'string' ? state.error.trim() : 'tool_use error';
          if (err) toolErrors.push(err);
        }
      }
    }

    const assembledMessages = messageOrder
      .map((key) => messageBuffers.get(key)?.join('') ?? '')
      .filter((text) => text.length > 0);
    const textOutput = assembledMessages.join('\n');

    const isRestricted =
      bot.permissionMode === 'chat' ||
      bot.permissionMode === 'plan' ||
      bot.permissionMode === 'ask';
    const denialPattern = isRestricted
      ? OPENCODE_DENIAL_PATTERN
      : bot.permissionMode === 'agent'
        ? OPENCODE_EXPLICIT_DENIAL_PATTERN
        : null;
    const denialCorpus = [res.stderr, ...toolErrors, ...errors].filter(Boolean).join('\n');
    const isDenied = denialPattern !== null && denialPattern.test(denialCorpus);

    let status: ExecuteResult['status'];
    if (res.timedOut) {
      status = 'timeout';
    } else if (req.signal?.aborted) {
      status = 'cancelled';
    } else if (isDenied) {
      status = 'denied';
    } else if (hangAborted || res.exitCode !== 0 || errors.length > 0) {
      status = 'failed';
    } else {
      status = 'completed';
    }

    let output = textOutput || nonJsonLines.join('\n');
    if (status === 'denied') {
      const denialLines = denialCorpus
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => (denialPattern ?? OPENCODE_DENIAL_PATTERN).test(line));
      const denialSummary = denialLines.join('\n') || denialCorpus.trim();
      if (denialSummary && !output.includes(denialSummary)) {
        output = [output, denialSummary].filter(Boolean).join('\n\n');
      }
    } else if (status === 'failed' || status === 'timeout' || status === 'cancelled') {
      const failureSummary = [...errors, ...toolErrors, summarizeOpencodeStderr(res.stderr)]
        .filter(Boolean)
        .join('\n');
      if (failureSummary && !output.includes(failureSummary)) {
        output = [output, failureSummary].filter(Boolean).join('\n\n');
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
    };
  },
};
