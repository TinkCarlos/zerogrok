import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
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

const CLAUDE_FALLBACK_PATHS = [
  path.join(os.homedir(), '.local/bin/claude'),
  '/opt/homebrew/bin/claude',
  '/usr/local/bin/claude',
  path.join(os.homedir(), '.claude/local/claude'),
];

const CLAUDE_VALUE_FLAGS = new Set([
  '--permission-mode',
  '--tools',
  '--allowedTools',
  '--allowed-tools',
  '--disallowedTools',
  '--disallowed-tools',
  '--mcp-config',
  '--settings',
  '--add-dir',
  '--plugin-dir',
  '--permission-prompts',
  '--permission-prompt-tool',
  '--model',
  '--fallback-model',
  '--effort',
  '--agent',
  '--agents',
  '--system-prompt',
  '--append-system-prompt',
  '--output-format',
  '--input-format',
  '--resume',
  '--session-id',
]);

const CLAUDE_RESTRICTED_BLOCKED_FLAGS = new Set([
  '--dangerously-skip-permissions',
  '--allow-dangerously-skip-permissions',
  '--permission-mode',
  '--tools',
  '--allowedTools',
  '--allowed-tools',
  '--mcp-config',
  '--strict-mcp-config',
  '--settings',
  '--add-dir',
  '--bare',
  '--plugin-dir',
  '--permission-prompts',
  '--permission-prompt-tool',
  '--output-format',
  '--input-format',
  '-p',
  '--print',
]);

const CLAUDE_CAPABILITIES = buildCapabilities({
  chat: '--permission-mode plan --tools "" --strict-mcp-config (pure Q&A, zero tools)',
  plan: '--permission-mode plan --tools Read,Grep,Glob (+ read-only ZeroGrok bridge)',
  ask: '--permission-mode dontAsk --allowedTools Read,Grep,Glob (fail-closed on mutations)',
  agent: '--permission-mode acceptEdits (+ dynamic ZeroGrok MCP bridge)',
  full: '--dangerously-skip-permissions (unattended full execution)',
});

const CLAUDE_STATIC_MODELS: AgentModelOption[] = [
  { id: 'sonnet', label: 'Claude Sonnet (alias)', provider: 'anthropic' },
  { id: 'opus', label: 'Claude Opus (alias)', provider: 'anthropic' },
  { id: 'haiku', label: 'Claude Haiku (alias)', provider: 'anthropic' },
  { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', provider: 'anthropic' },
  { id: 'claude-opus-4-6', label: 'Claude Opus 4.6', provider: 'anthropic' },
  { id: 'claude-haiku-4-5', label: 'Claude Haiku 4.5', provider: 'anthropic' },
];

const CLAUDE_REASONING_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

const CLAUDE_DENIAL_PATTERN =
  /permission(?:\s+(?:was\s+)?denied|s?\s+required)|requires?\s+(?:explicit\s+)?(?:user\s+)?approval|not\s+allowed\s+in\s+(?:plan|dontask|read-?only)\s+mode|tool\s+use\s+(?:was\s+)?rejected|blocked\s+by\s+permission/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function extractTextBlocks(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (!isRecord(item)) continue;
    if (item.type === 'text' && typeof item.text === 'string' && item.text.trim()) {
      parts.push(item.text.trim());
    }
  }
  return parts.join('\n').trim();
}

function parseJsonObjectLoose(raw: string): Record<string, unknown> | undefined {
  const clean = stripAnsi(raw).trim();
  const start = clean.indexOf('{');
  const end = clean.lastIndexOf('}');
  if (start < 0 || end <= start) return undefined;
  try {
    const parsed: unknown = JSON.parse(clean.slice(start, end + 1));
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function buildClaudeInvocationInternal(
  bot: BotConfig,
  req: {
    task: string;
    cwd: string;
    context?: string;
    mcpBridge?: AdapterMcpBridgeSpec;
    sessionId?: string;
  },
): InvocationSpec {
  const cmd = resolveBinaryPath(['claude'], CLAUDE_FALLBACK_PATHS) ?? 'claude';
  const args: string[] = ['-p', '--output-format', 'stream-json', '--verbose'];

  if (req.sessionId?.trim()) {
    args.push('--resume', req.sessionId.trim());
  } else if (!bot.sessionPersistence) {
    args.push('--no-session-persistence');
  }

  if (bot.model?.trim()) {
    args.push('--model', bot.model.trim());
  }
  if (bot.reasoningEffort?.trim()) {
    args.push('--effort', bot.reasoningEffort.trim());
  }

  const bridge = bot.permissionMode !== 'chat' ? req.mcpBridge : undefined;
  const bridgeToolNames =
    bridge?.allowedToolNames?.map((name) => `mcp__${bridge.serverName || 'zerogrok'}__${name}`) ?? [];

  let modePreamble: string | undefined;
  let enforcementNote = '';
  switch (bot.permissionMode) {
    case 'chat':
      args.push('--permission-mode', 'plan', '--tools', '', '--strict-mcp-config');
      modePreamble =
        'Chat mode: pure conversation / Q&A only. Do not modify files, run shell commands, or invoke tools.';
      enforcementNote = 'claude:chat (--permission-mode plan --tools "" --strict-mcp-config)';
      break;
    case 'plan': {
      const allowed = ['Read', 'Grep', 'Glob', ...bridgeToolNames];
      args.push('--permission-mode', 'plan', '--tools', 'Read,Grep,Glob');
      if (bridgeToolNames.length > 0) {
        args.push('--allowedTools', allowed.join(','));
      }
      modePreamble =
        'Plan mode: read-only exploration and planning only. Do not edit files or run mutating commands.';
      enforcementNote = 'claude:plan (--permission-mode plan --tools Read,Grep,Glob)';
      break;
    }
    case 'ask': {
      const allowed = ['Read', 'Grep', 'Glob', ...bridgeToolNames];
      args.push('--permission-mode', 'dontAsk', '--allowedTools', allowed.join(','));
      modePreamble =
        'Ask mode: read-only inspection is permitted; file writes and shell execution fail closed unless explicitly allowed.';
      enforcementNote = 'claude:ask (--permission-mode dontAsk --allowedTools Read,Grep,Glob)';
      break;
    }
    case 'agent':
      args.push('--permission-mode', 'acceptEdits');
      if (bridgeToolNames.length > 0) {
        args.push('--allowedTools', bridgeToolNames.join(','));
      }
      enforcementNote = 'claude:agent (--permission-mode acceptEdits)';
      break;
    case 'full':
      args.push('--dangerously-skip-permissions');
      enforcementNote = 'claude:full (--dangerously-skip-permissions)';
      break;
  }

  const extra =
    bot.permissionMode === 'full'
      ? (bot.extraArgs?.filter((a) => a.trim().length > 0) ?? [])
      : sanitizeExtraArgs(bot.extraArgs, CLAUDE_RESTRICTED_BLOCKED_FLAGS, CLAUDE_VALUE_FLAGS);
  if (extra.length > 0) {
    args.push(...extra);
  }

  let cleanup: (() => Promise<void>) | undefined;
  if (bridge) {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'zg-claude-mcp-'));
    const mcpPath = path.join(tmpDir, 'mcp.json');
    try {
      mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
      writeFileSync(
        mcpPath,
        JSON.stringify(
          {
            mcpServers: {
              [bridge.serverName || 'zerogrok']: {
                type: 'http',
                url: bridge.url,
                headers: {
                  Authorization: `Bearer ${bridge.token}`,
                },
              },
            },
          },
          null,
          2,
        ),
        { encoding: 'utf8', mode: 0o600 },
      );
    } catch (err) {
      rmSync(tmpDir, { recursive: true, force: true });
      throw err;
    }
    args.push('--mcp-config', mcpPath);
    enforcementNote = `${enforcementNote} + ${bridge.serverName || 'zerogrok'}-mcp`;
    cleanup = async () => {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    };
  }

  const prompt = buildPrompt(req.task, bot.systemPrompt, req.context, modePreamble);

  return {
    cmd,
    args,
    cwd: req.cwd,
    stdin: prompt,
    env: { ZEROGROK_CHILD_RUN: '1' },
    ...(cleanup ? { cleanup } : {}),
    enforcementNote,
  };
}

export const claudeAdapter: AgentAdapter = {
  agent: 'claude',
  mcpBridgeModes: ['plan', 'ask', 'agent', 'full'],

  async checkHealth(runner = defaultCommandRunner): Promise<HealthStatus> {
    const binaryPath = resolveBinaryPath(['claude'], CLAUDE_FALLBACK_PATHS);
    if (!binaryPath && isRealCommandRunner(runner)) {
      return {
        agent: 'claude',
        installed: false,
        authenticated: false,
        authDetail: 'claude binary not found in PATH or standard locations',
        capabilities: CLAUDE_CAPABILITIES,
      };
    }

    const cmd = binaryPath ?? 'claude';
    const cwd = process.cwd();
    const versionRes = await runner({
      cmd,
      args: ['--version'],
      cwd,
      timeoutMs: 8_000,
    });

    if (versionRes.timedOut || versionRes.exitCode !== 0) {
      return {
        agent: 'claude',
        installed: false,
        ...(binaryPath ? { binaryPath } : {}),
        authenticated: false,
        authDetail: stripAnsi(versionRes.stderr || versionRes.stdout).trim() || 'claude --version failed',
        capabilities: CLAUDE_CAPABILITIES,
      };
    }

    const versionLine = stripAnsi(versionRes.stdout).trim().split(/\r?\n/)[0] ?? '';
    const version = versionLine.replace(/\s*\(Claude Code\)\s*$/i, '').trim() || versionLine || undefined;

    const hasEnvAuth =
      isRealCommandRunner(runner) &&
      Boolean(process.env.ANTHROPIC_API_KEY?.trim() || process.env.CLAUDE_CODE_OAUTH_TOKEN?.trim());
    if (hasEnvAuth) {
      return {
        agent: 'claude',
        installed: true,
        binaryPath: binaryPath ?? cmd,
        ...(version ? { version } : {}),
        authenticated: true,
        authDetail: 'Authenticated via ANTHROPIC_API_KEY/CLAUDE_CODE_OAUTH_TOKEN',
        capabilities: CLAUDE_CAPABILITIES,
      };
    }

    const authRes = await runner({
      cmd,
      args: ['auth', 'status'],
      cwd,
      timeoutMs: 8_000,
    });
    const authJson = parseJsonObjectLoose(`${authRes.stdout}\n${authRes.stderr}`);
    if (authJson && typeof authJson.loggedIn === 'boolean') {
      const authMethod = typeof authJson.authMethod === 'string' ? authJson.authMethod : 'oauth';
      return {
        agent: 'claude',
        installed: true,
        binaryPath: binaryPath ?? cmd,
        ...(version ? { version } : {}),
        authenticated: authJson.loggedIn,
        authDetail: authJson.loggedIn
          ? `Logged in (${authMethod})`
          : 'Not logged in. Run `claude` in terminal to sign in.',
        capabilities: CLAUDE_CAPABILITIES,
      };
    }

    const combinedAuth = stripAnsi(`${authRes.stdout}\n${authRes.stderr}`).trim();
    const explicitlyLoggedOut = /not\s+logged\s+in|unauthenticated|logged\s+out|login\s+required/i.test(
      combinedAuth,
    );
    const hasCredsFile =
      isRealCommandRunner(runner) && existsSync(path.join(os.homedir(), '.claude', '.credentials.json'));
    const authenticated =
      hasCredsFile ||
      (!explicitlyLoggedOut &&
        authRes.exitCode === 0 &&
        /"loggedIn"\s*:\s*true|\blogged\s+in\b|\bauthenticated\b/i.test(combinedAuth));

    return {
      agent: 'claude',
      installed: true,
      binaryPath: binaryPath ?? cmd,
      ...(version ? { version } : {}),
      authenticated,
      authDetail: authenticated
        ? combinedAuth || 'Authenticated via ~/.claude/.credentials.json'
        : combinedAuth || 'Not logged in. Run `claude` in terminal to sign in.',
      capabilities: CLAUDE_CAPABILITIES,
    };
  },

  async discoverOptions(): Promise<AgentOptionsCatalog> {
    return {
      agent: 'claude',
      source: 'static',
      models: [...CLAUDE_STATIC_MODELS],
      defaultModel: 'sonnet',
      supportsContextWindow: false,
      supportsReasoningEffort: true,
      defaultReasoningEfforts: [...CLAUDE_REASONING_EFFORTS],
      supportsSpeedMode: false,
      contextNote: 'Claude Code CLI manages context window automatically per model.',
      speedNote: 'Claude Code CLI does not expose a service-tier speed flag.',
    };
  },

  buildInvocation(
    bot: BotConfig,
    req: { task: string; cwd: string; context?: string; mcpBridge?: AdapterMcpBridgeSpec },
  ): InvocationSpec {
    return buildClaudeInvocationInternal(bot, req);
  },

  buildResumeInvocation(
    bot: BotConfig,
    req: { task: string; cwd: string; context?: string; sessionId: string; mcpBridge?: AdapterMcpBridgeSpec },
  ): InvocationSpec {
    return buildClaudeInvocationInternal(bot, req);
  },

  async execute(
    bot: BotConfig,
    req: ExecuteRequest,
    runner: CommandRunner = defaultCommandRunner,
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
        unsetEnv: inv.unsetEnv,
        stdin: inv.stdin,
        timeoutMs: bot.timeoutMs,
        signal: req.signal,
      });
    } finally {
      await inv.cleanup?.().catch(() => {});
    }

    const { events, nonJsonLines } = splitJsonLines(res.stdout);
    const assistantTexts: string[] = [];
    let resultText: string | undefined;
    let resultIsError = false;
    let resultSubtype: string | undefined;
    let hasPermissionDenials = false;
    const errorDetails: string[] = [];

    for (const event of events) {
      const type = event.type;
      if (type === 'assistant' && isRecord(event.message)) {
        const text = extractTextBlocks(event.message.content);
        if (text) assistantTexts.push(text);
      } else if (type === 'result') {
        if (typeof event.result === 'string' && event.result.trim()) {
          resultText = event.result;
        }
        if (event.is_error === true) resultIsError = true;
        if (typeof event.subtype === 'string') resultSubtype = event.subtype;
        if (Array.isArray(event.permission_denials) && event.permission_denials.length > 0) {
          hasPermissionDenials = true;
        }
        if (Array.isArray(event.errors)) {
          for (const item of event.errors) {
            if (typeof item === 'string' && item.trim()) errorDetails.push(item.trim());
          }
        }
      } else if (type === 'error') {
        const msg =
          (typeof event.message === 'string' && event.message) ||
          (isRecord(event.error) && typeof event.error.message === 'string' && event.error.message) ||
          '';
        if (msg.trim()) errorDetails.push(msg.trim());
      }
    }

    const cleanStderr = stripAnsi(res.stderr).trim();
    const outputCandidate =
      resultText ?? (assistantTexts.join('\n') || nonJsonLines.join('\n') || cleanStderr);
    const combinedFailureText = [
      ...errorDetails,
      cleanStderr,
      resultIsError ? outputCandidate : '',
    ]
      .filter(Boolean)
      .join('\n');

    const isGuardedMode =
      bot.permissionMode === 'chat' || bot.permissionMode === 'plan' || bot.permissionMode === 'ask';
    const hasError =
      res.exitCode !== 0 || resultIsError || resultSubtype === 'error' || errorDetails.length > 0;
    const isDenied =
      (isGuardedMode && hasPermissionDenials) ||
      (isGuardedMode && hasError && CLAUDE_DENIAL_PATTERN.test(combinedFailureText));

    let status: ExecuteResult['status'];
    if (res.timedOut) {
      status = 'timeout';
    } else if (req.signal?.aborted) {
      status = 'cancelled';
    } else if (isDenied) {
      status = 'denied';
    } else if (hasError) {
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
