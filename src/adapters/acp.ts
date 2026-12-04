import { existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  AdapterMcpBridgeSpec,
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
import type { AcpMcpServerEntry, AcpRunnerConfig } from '../cli/acp-runner.ts';

const ACP_FALLBACK_AGY_PATHS = [
  path.join(os.homedir(), '.local/bin/agy'),
  '/opt/homebrew/bin/agy',
  '/usr/local/bin/agy',
];

const ACP_RESTRICTED_BLOCKED_FLAGS = new Set([
  '--dangerously-skip-permissions',
  '--yolo',
  '--approve',
  '--force',
  '--full-auto',
  '--mode',
  '--settings',
  '--permission-mode',
  '--stdio',
  '--add-dir',
]);

const ACP_VALUE_FLAGS = new Set(['--mode', '--settings', '--permission-mode', '--add-dir', '--agent', '--model']);

const ACP_CAPABILITIES = buildCapabilities({
  chat: 'ACP stdio JSON-RPC (session/request_permission rejects all tools)',
  plan: 'ACP stdio JSON-RPC (session/request_permission allows read-only & ZeroGrok bridge tools only)',
  ask: 'ACP stdio JSON-RPC (session/request_permission fail-closed on mutations)',
  agent: 'ACP stdio JSON-RPC (session/new mcpServers + workspace edits)',
  full: 'ACP stdio JSON-RPC (auto-approve all permissions + dynamic mcpServers)',
});

const ACP_COMMON_EFFORTS = ['low', 'medium', 'high', 'xhigh'];

export function resolveAcpRunnerPath(): string {
  const rawModuleFile = fileURLToPath(import.meta.url);
  let moduleFile = rawModuleFile;
  try {
    moduleFile = realpathSync(rawModuleFile);
  } catch {
    // Keep initial file path when realpath cannot resolve.
  }
  const here = path.dirname(moduleFile);
  const candidates = rawModuleFile.endsWith('.ts')
    ? [
        path.resolve(here, '../cli/acp-runner.ts'),
        path.resolve(here, '../cli/acp-runner.mjs'),
        path.resolve(here, '../../dist/cli/acp-runner.mjs'),
      ]
    : [
        path.resolve(here, '../cli/acp-runner.mjs'),
        path.resolve(here, '../../dist/cli/acp-runner.mjs'),
        path.resolve(here, '../cli/acp-runner.ts'),
      ];
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return candidates[0];
}

function resolveAcpServerSpec(bot: BotConfig): { cmd: string; args: string[] } {
  const rawCmd = bot.cliCommand?.trim();
  const sanitized =
    bot.permissionMode === 'full'
      ? (bot.extraArgs?.filter((a) => a.trim().length > 0) ?? [])
      : sanitizeExtraArgs(bot.extraArgs, ACP_RESTRICTED_BLOCKED_FLAGS, ACP_VALUE_FLAGS);
  // In non-full modes, drop leading non-flag positional tokens that could hijack `acp --stdio` subcommand dispatch.
  const firstFlagIdx = sanitized.findIndex((a) => a.startsWith('-'));
  const baseArgs =
    bot.permissionMode === 'full'
      ? sanitized
      : firstFlagIdx === -1
        ? []
        : sanitized.slice(firstFlagIdx);

  if (!rawCmd) {
    const agyCmd = resolveBinaryPath(['agy'], ACP_FALLBACK_AGY_PATHS) ?? 'agy';
    const hasSubcommand = baseArgs.length > 0 && !baseArgs[0].startsWith('-');
    return {
      cmd: agyCmd,
      args: hasSubcommand ? baseArgs : ['acp', '--stdio', ...baseArgs],
    };
  }
  const resolved = resolveBinaryPath([rawCmd]) ?? rawCmd;
  const isBareAgy = path.basename(resolved) === 'agy' && (baseArgs.length === 0 || baseArgs[0].startsWith('-'));
  return {
    cmd: resolved,
    args: isBareAgy ? ['acp', '--stdio', ...baseArgs] : baseArgs,
  };
}

function buildAcpMcpServers(bridge?: AdapterMcpBridgeSpec): AcpMcpServerEntry[] {
  if (!bridge) return [];
  return [
    {
      type: 'http',
      name: bridge.serverName || 'zerogrok',
      url: bridge.url,
      headers: [{ name: 'Authorization', value: `Bearer ${bridge.token}` }],
    },
  ];
}

function modePreambleFor(mode: PermissionMode): string | undefined {
  switch (mode) {
    case 'chat':
      return 'Chat mode: pure conversation / Q&A only. Do not invoke tools or modify files.';
    case 'plan':
      return 'Plan mode: read-only exploration and planning only. Do not edit files or run mutating commands.';
    case 'ask':
      return 'Ask mode: read-only inspection is permitted; file writes and shell execution require explicit approval and fail closed.';
    default:
      return undefined;
  }
}

export function buildAcpInvocation(
  bot: BotConfig,
  req: {
    task: string;
    cwd: string;
    context?: string;
    mcpBridge?: AdapterMcpBridgeSpec;
    sessionId?: string;
  },
): InvocationSpec {
  const server = resolveAcpServerSpec(bot);
  const runnerPath = resolveAcpRunnerPath();
  const config: AcpRunnerConfig = {
    cmd: server.cmd,
    args: server.args,
    permissionMode: bot.permissionMode,
    ...(bot.model?.trim() ? { model: bot.model.trim() } : {}),
    ...(req.sessionId?.trim() ? { resumeSessionId: req.sessionId.trim() } : {}),
    mcpServers: bot.permissionMode !== 'chat' ? buildAcpMcpServers(req.mcpBridge) : [],
    ...(bot.permissionMode !== 'chat' && req.mcpBridge?.allowedToolNames?.length
      ? { allowedBridgeTools: [...req.mcpBridge.allowedToolNames] }
      : {}),
  };
  const prompt = buildPrompt(req.task, bot.systemPrompt, req.context, modePreambleFor(bot.permissionMode));
  const runnerArgs = runnerPath.endsWith('.ts') ? ['--experimental-strip-types', runnerPath] : [runnerPath];
  const bridgeNote = req.mcpBridge && bot.permissionMode !== 'chat' ? ` + ${req.mcpBridge.serverName}-mcp` : '';

  return {
    cmd: process.execPath,
    args: runnerArgs,
    cwd: req.cwd,
    stdin: prompt,
    env: {
      ZEROGROK_CHILD_RUN: '1',
      ZEROGROK_ACP_CONFIG: JSON.stringify(config),
    },
    enforcementNote: `acp:${bot.permissionMode} (${path.basename(server.cmd)} ${server.args.join(' ')}${bridgeNote})`,
  };
}

export function parseAcpRunnerOutput(
  stdout: string,
  stderr: string,
  exitCode: number | null,
): {
  status: Exclude<ExecuteResult['status'], 'cancelled' | 'timeout'>;
  output: string;
  error?: string;
  sessionId?: string;
} {
  const { events } = splitJsonLines(stdout);
  let sessionId: string | undefined;
  let text = '';
  let resultText = '';
  let denied = false;
  let denialReason: string | undefined;
  let protocolError: string | undefined;

  for (const ev of events) {
    if (ev.type === 'acp_session' && typeof ev.sessionId === 'string') {
      sessionId = ev.sessionId;
    } else if (ev.type === 'acp_text' && typeof ev.text === 'string') {
      text += ev.text;
    } else if (ev.type === 'acp_result') {
      if (typeof ev.sessionId === 'string') sessionId = ev.sessionId;
      if (typeof ev.text === 'string' && ev.text) resultText = ev.text;
      if (ev.denied === true) {
        denied = true;
        if (typeof ev.denialReason === 'string') denialReason = ev.denialReason;
      }
      if (typeof ev.error === 'string' && ev.error) protocolError = ev.error;
    }
  }

  const finalOutput = stripAnsi(resultText || text).trim();
  const cleanStderr = stripAnsi(stderr).trim();

  if (denied) {
    return {
      status: 'denied',
      output: finalOutput,
      error: denialReason || 'ACP permission denied.',
      ...(sessionId ? { sessionId } : {}),
    };
  }
  if (protocolError || exitCode !== 0) {
    return {
      status: 'failed',
      output: finalOutput,
      error: protocolError || cleanStderr || `acp exited with code ${exitCode ?? 'null'}`,
      ...(sessionId ? { sessionId } : {}),
    };
  }
  return {
    status: 'completed',
    output: finalOutput,
    ...(sessionId ? { sessionId } : {}),
  };
}

export const acpAdapter: AgentAdapter = {
  agent: 'acp',
  mcpBridgeModes: ['plan', 'ask', 'agent', 'full'],

  async checkHealth(runner = defaultCommandRunner): Promise<HealthStatus> {
    const agyCmd = resolveBinaryPath(['agy'], ACP_FALLBACK_AGY_PATHS);
    if (!agyCmd) {
      return {
        agent: 'acp',
        installed: true,
        authenticated: true,
        authDetail: 'Generic ACP stdio adapter ready (configure cliCommand per bot, e.g. agy or claude-agent-acp).',
        capabilities: ACP_CAPABILITIES,
      };
    }
    const ver = await runner({ cmd: agyCmd, args: ['--version'], cwd: process.cwd(), timeoutMs: 8_000 }).catch(
      () => undefined,
    );
    return {
      agent: 'acp',
      installed: true,
      binaryPath: agyCmd,
      ...(ver?.exitCode === 0 ? { version: stripAnsi(ver.stdout).trim() } : {}),
      authenticated: true,
      authDetail: 'ACP stdio adapter ready (default: agy acp --stdio, or custom cliCommand).',
      capabilities: ACP_CAPABILITIES,
    };
  },

  async discoverOptions(): Promise<AgentOptionsCatalog> {
    return {
      agent: 'acp',
      source: 'static',
      models: [],
      defaultReasoningEfforts: [...ACP_COMMON_EFFORTS],
      supportsContextWindow: false,
      supportsReasoningEffort: true,
      supportsSpeedMode: false,
      contextNote: 'Model options depend on the configured ACP server CLI.',
      speedNote: 'Generic ACP adapter does not enforce a speed tier flag.',
    };
  },

  buildInvocation(bot: BotConfig, req): InvocationSpec {
    return buildAcpInvocation(bot, req);
  },

  buildResumeInvocation(bot: BotConfig, req): InvocationSpec {
    return buildAcpInvocation(bot, req);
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
    try {
      const res = await runner({
        cmd: inv.cmd,
        args: inv.args,
        cwd: inv.cwd,
        ...(inv.env ? { env: inv.env } : {}),
        ...(inv.unsetEnv ? { unsetEnv: inv.unsetEnv } : {}),
        ...(inv.stdin !== undefined ? { stdin: inv.stdin } : {}),
        timeoutMs: bot.timeoutMs,
        signal: req.signal,
      });

      const commandPreview = formatCommandPreview(inv.cmd, inv.args);
      const cleanStderr = stripAnsi(res.stderr).trim();
      if (req.signal?.aborted) {
        return {
          status: 'cancelled',
          output: stripAnsi(res.stdout).trim(),
          stderr: cleanStderr || 'ACP execution cancelled.',
          exitCode: res.exitCode,
          commandPreview,
          enforcementNote: inv.enforcementNote,
        };
      }
      if (res.timedOut) {
        return {
          status: 'timeout',
          output: stripAnsi(res.stdout).trim(),
          stderr: cleanStderr || 'ACP execution timed out.',
          exitCode: res.exitCode,
          commandPreview,
          enforcementNote: inv.enforcementNote,
        };
      }
      const parsed = parseAcpRunnerOutput(res.stdout, res.stderr, res.exitCode);
      return {
        status: parsed.status,
        output: parsed.output,
        stderr: parsed.error ? (cleanStderr ? `${parsed.error}\n${cleanStderr}` : parsed.error) : cleanStderr,
        exitCode: res.exitCode,
        commandPreview,
        enforcementNote: inv.enforcementNote,
      };
    } finally {
      await inv.cleanup?.().catch(() => {});
    }
  },
};
