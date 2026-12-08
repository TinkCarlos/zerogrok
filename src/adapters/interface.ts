import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn } from 'node:child_process';
import { accessSync, constants as fsConstants, statSync } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import type {
  AdapterMcpBridgeSpec,
  AgentOptionsCatalog,
  AgentType,
  BotConfig,
  BotRunStatus,
  HealthStatus,
  PermissionCapability,
  PermissionMode,
} from '../shared/types.ts';

export {
  ADAPTER_CAPABILITY_MATRIX,
  collectPreflightWarnings,
  type AdapterFeatureMatrix,
} from '../shared/types.ts';
export type { AdapterMcpBridgeSpec };

const MAX_STREAM_BYTES = 4 * 1024 * 1024;
const KILL_GRACE_MS = 2_000;
const SENSITIVE_FLAGS = new Set([
  '--api-key',
  '--token',
  '--secret',
  '--password',
  '--auth-token',
  '--local-agent-api-key',
  '-H',
  '--header',
]);

export interface CommandSpec {
  cmd: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  unsetEnv?: readonly string[];
  stdin?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onSpawn?: (pid: number) => void;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

export interface CommandResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
}

export type CommandRunner = (spec: CommandSpec) => Promise<CommandResult>;

export interface InvocationSpec {
  cmd: string;
  args: string[];
  cwd: string;
  env?: Record<string, string>;
  unsetEnv?: readonly string[];
  stdin?: string;
  cleanup?: () => Promise<void>;
  enforcementNote: string;
}

export interface ExecuteRequest {
  task: string;
  cwd: string;
  context?: string;
  mcpBridge?: AdapterMcpBridgeSpec;
  resumeSessionId?: string;
  signal?: AbortSignal;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isEmptyNativeResponse(message: string): boolean {
  return /^(?:Error:\s*)?\[EMPTY_NATIVE_RESPONSE\]/.test(message.trim());
}

export async function runAdapterInvocation(
  adapter: Pick<AgentAdapter, 'buildInvocation' | 'buildResumeInvocation'>,
  bot: BotConfig,
  req: ExecuteRequest,
  runner: CommandRunner,
  overrides?: { signal?: AbortSignal; onStderr?: (chunk: string) => void },
): Promise<{ inv: InvocationSpec; commandPreview: string; res: CommandResult }> {
  const inv =
    req.resumeSessionId?.trim() && adapter.buildResumeInvocation
      ? adapter.buildResumeInvocation(bot, { ...req, sessionId: req.resumeSessionId.trim() })
      : adapter.buildInvocation(bot, req);
  const commandPreview = formatCommandPreview(inv.cmd, inv.args);
  try {
    const res = await runner({
      cmd: inv.cmd,
      args: inv.args,
      cwd: inv.cwd,
      ...(inv.env ? { env: inv.env } : {}),
      ...(inv.unsetEnv ? { unsetEnv: inv.unsetEnv } : {}),
      ...(inv.stdin !== undefined ? { stdin: inv.stdin } : {}),
      timeoutMs: bot.timeoutMs,
      signal: overrides?.signal ?? req.signal,
      ...(overrides?.onStderr ? { onStderr: overrides.onStderr } : {}),
    });
    return { inv, commandPreview, res };
  } finally {
    await inv.cleanup?.().catch(() => {});
  }
}

export function resolveExecuteStatus(opts: {
  timedOut?: boolean;
  aborted?: boolean;
  denied?: boolean;
  failed?: boolean;
}): ExecuteResult['status'] {
  if (opts.timedOut) return 'timeout';
  if (opts.aborted) return 'cancelled';
  if (opts.denied) return 'denied';
  if (opts.failed) return 'failed';
  return 'completed';
}

export function appendFailureDetail(output: string, detail: string): string {
  return detail && !output.includes(detail) ? [output, detail].filter(Boolean).join('\n\n') : output;
}

export interface ExecuteResult {
  status: Exclude<BotRunStatus, 'running'>;
  output: string;
  stderr: string;
  exitCode: number | null;
  commandPreview: string;
  enforcementNote: string;
  eventsCount?: number;
  emptyNativeResponse?: boolean;
}

export interface AgentAdapter {
  readonly agent: AgentType;
  readonly mcpBridgeModes?: readonly PermissionMode[];
  checkHealth(runner?: CommandRunner): Promise<HealthStatus>;
  discoverOptions?(runner?: CommandRunner): Promise<AgentOptionsCatalog>;
  buildInvocation(
    bot: BotConfig,
    req: { task: string; cwd: string; context?: string; mcpBridge?: AdapterMcpBridgeSpec },
  ): InvocationSpec;
  buildResumeInvocation?(
    bot: BotConfig,
    req: { task: string; cwd: string; context?: string; sessionId: string; mcpBridge?: AdapterMcpBridgeSpec },
  ): InvocationSpec;
  execute(
    bot: BotConfig,
    req: ExecuteRequest,
    runner?: CommandRunner,
  ): Promise<ExecuteResult>;
}

function redactInlineSecrets(arg: string): string {
  return arg
    .replace(/\b(Authorization\s*:\s*(?:(?:Bearer|Basic|Token)\s+)?)[^\s'"\r\n]+/gi, '$1***')
    .replace(/\b(Bearer\s+)[^\s'"\r\n]+/gi, '$1***');
}

function quoteArg(arg: string): string {
  if (/^[a-zA-Z0-9_./:=+-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export function formatCommandPreview(cmd: string, args: readonly string[]): string {
  const parts: string[] = [quoteArg(cmd)];
  let redactNext = false;
  for (const arg of args) {
    if (redactNext) {
      parts.push('***');
      redactNext = false;
      continue;
    }
    const bundledHeader = /^(-[a-zA-Z]*H).+$/s.exec(arg);
    if (bundledHeader) {
      parts.push(`${bundledHeader[1]}***`);
      continue;
    }
    const eqIdx = arg.indexOf('=');
    if (eqIdx > 0 && SENSITIVE_FLAGS.has(arg.slice(0, eqIdx))) {
      parts.push(`${arg.slice(0, eqIdx)}=***`);
      continue;
    }
    if (SENSITIVE_FLAGS.has(arg) || /^-[a-zA-Z]*H$/.test(arg)) {
      parts.push(arg);
      redactNext = true;
      continue;
    }
    parts.push(quoteArg(redactInlineSecrets(arg)));
  }
  return parts.join(' ');
}

function isExecutableFile(filePath: string): boolean {
  try {
    const st = statSync(filePath);
    if (st.isDirectory()) return false;
    accessSync(filePath, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveBinaryPath(
  candidates: readonly string[],
  fallbackPaths: readonly string[] = [],
): string | null {
  const scopedPath = binarySearchPathStorage.getStore();
  const effectivePath = scopedPath ?? process.env.PATH ?? '';
  const pathDirs = effectivePath.split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const candidate of candidates) {
      const target = path.isAbsolute(candidate) ? candidate : path.join(dir, candidate);
      if (isExecutableFile(target)) return target;
    }
  }
  const disableFallbacks = process.env.AGENT_BOTS_DISABLE_FALLBACK_PATHS;
  if (disableFallbacks === '1' || disableFallbacks === 'true') {
    return null;
  }
  for (const fallback of fallbackPaths) {
    if (isExecutableFile(fallback)) return fallback;
  }
  return null;
}

export interface JsonLinesResult {
  events: Record<string, unknown>[];
  nonJsonLines: string[];
  parseErrors: number;
}

export function splitJsonLines(raw: string): JsonLinesResult {
  const events: Record<string, unknown>[] = [];
  const nonJsonLines: string[] = [];
  let parseErrors = 0;

  // Split strictly on LF; Node readline splits on U+2028/U+2029 inside JSON strings.
  for (const rawLine of raw.split('\n')) {
    const stripped = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const trimmed = stripped.trim();
    if (!trimmed) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        events.push(parsed as Record<string, unknown>);
      } else {
        nonJsonLines.push(trimmed);
      }
    } catch {
      parseErrors += 1;
      nonJsonLines.push(trimmed);
    }
  }

  return { events, nonJsonLines, parseErrors };
}

export function buildPrompt(
  task: string,
  systemPrompt?: string,
  context?: string,
  modePreamble?: string,
): string {
  const sections: string[] = [];
  const modeText = modePreamble?.trim();
  const sysText = systemPrompt?.trim();
  const ctxText = context?.trim();
  const taskText = task.trim();

  if (modeText) sections.push(`[Mode Constraints]\n${modeText}`);
  if (sysText) sections.push(`[System Instructions]\n${sysText}`);
  if (ctxText) sections.push(`[Context]\n${ctxText}`);
  if (sections.length === 0) return taskText;
  sections.push(`[Task]\n${taskText}`);
  return sections.join('\n\n');
}

export function isBlockedFlagToken(token: string, blockedFlags: ReadonlySet<string>): boolean {
  if (blockedFlags.has(token)) return true;
  const eqIdx = token.indexOf('=');
  return eqIdx > 0 && blockedFlags.has(token.slice(0, eqIdx));
}

export function sanitizeExtraArgs(
  extraArgs: readonly string[] | undefined,
  blockedFlags: ReadonlySet<string>,
  valueFlags?: ReadonlySet<string>,
): string[] {
  if (!extraArgs || extraArgs.length === 0) return [];
  const out: string[] = [];
  for (let i = 0; i < extraArgs.length; i += 1) {
    const arg = extraArgs[i];
    const eqIdx = arg.indexOf('=');
    if (eqIdx > 0) {
      if (blockedFlags.has(arg.slice(0, eqIdx))) {
        continue;
      }
      out.push(arg);
      continue;
    }
    if (blockedFlags.has(arg)) {
      if (valueFlags?.has(arg) && i + 1 < extraArgs.length && !extraArgs[i + 1].startsWith('-')) {
        i += 1;
      }
      continue;
    }
    if (valueFlags?.has(arg)) {
      const next = extraArgs[i + 1];
      // Drop dangling value flags so CLI parsers cannot swallow adapter mode flags or `--`.
      if (next === undefined || next.startsWith('-') || isBlockedFlagToken(next, blockedFlags)) {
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

export function stripAnsi(text: string): string {
  return text.replace(/\x1B\[[0-9;?]*[ -/]*[@-~]/g, '');
}

export function buildCapabilities(
  enforcement: Record<PermissionMode, string>,
  supported: Partial<Record<PermissionMode, boolean>> = {},
): Record<PermissionMode, PermissionCapability> {
  return {
    chat: { supported: supported.chat ?? true, enforcement: enforcement.chat },
    plan: { supported: supported.plan ?? true, enforcement: enforcement.plan },
    ask: { supported: supported.ask ?? true, enforcement: enforcement.ask },
    agent: { supported: supported.agent ?? true, enforcement: enforcement.agent },
    full: { supported: supported.full ?? true, enforcement: enforcement.full },
  };
}

/**
 * Bounded tail ring buffer for subprocess streams so long-running outputs preserve
 * final JSONL events (replies, errors, denials) instead of truncating at the head.
 */
export class StreamTailBuffer {
  private readonly maxBytes: number;
  private chunks: Buffer[] = [];
  private totalBytes = 0;
  public truncated = false;

  constructor(maxBytes = MAX_STREAM_BYTES) {
    this.maxBytes = Math.max(1, maxBytes);
  }

  push(chunk: Buffer): void {
    if (chunk.length === 0) return;
    if (chunk.length >= this.maxBytes) {
      this.chunks = [Buffer.from(chunk.subarray(chunk.length - this.maxBytes))];
      this.totalBytes = this.maxBytes;
      this.truncated = true;
      return;
    }
    this.chunks.push(chunk);
    this.totalBytes += chunk.length;
    while (this.totalBytes > this.maxBytes && this.chunks.length > 0) {
      const excess = this.totalBytes - this.maxBytes;
      const head = this.chunks[0];
      if (head.length <= excess) {
        this.chunks.shift();
        this.totalBytes -= head.length;
      } else {
        this.chunks[0] = head.subarray(excess);
        this.totalBytes -= excess;
      }
      this.truncated = true;
    }
  }

  decode(): string {
    if (this.chunks.length === 0) return '';
    let buf = Buffer.concat(this.chunks);
    if (this.truncated && buf.length > 0) {
      let start = 0;
      while (start < buf.length && start < 3 && (buf[start] & 0xc0) === 0x80) {
        start += 1;
      }
      if (start > 0) buf = buf.subarray(start);
      const nl = buf.indexOf(0x0a);
      if (nl >= 0 && nl < buf.length - 1) {
        buf = buf.subarray(nl + 1);
      }
    }
    return buf.toString('utf8');
  }
}

export const defaultCommandRunner: CommandRunner = (spec) => {
  if (spec.signal?.aborted) {
    return Promise.resolve({
      exitCode: null,
      stdout: '',
      stderr: 'Command aborted before launch',
      timedOut: false,
    });
  }

  return new Promise<CommandResult>((resolve) => {
    const useProcessGroup = process.platform !== 'win32';
    const spawnEnv: NodeJS.ProcessEnv = spec.env
      ? { ...process.env, ...spec.env }
      : { ...process.env };
    if (spec.unsetEnv) {
      for (const key of spec.unsetEnv) {
        delete spawnEnv[key];
      }
    }

    const child = spawn(spec.cmd, spec.args, {
      cwd: spec.cwd,
      env: spawnEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      detached: useProcessGroup,
    });

    if (typeof child.pid === 'number' && child.pid > 0 && spec.onSpawn) {
      try {
        spec.onSpawn(child.pid);
      } catch {
        // Ignore observer errors so subprocess lifecycle remains clean.
      }
    }

    const stdoutTail = new StreamTailBuffer(MAX_STREAM_BYTES);
    const stderrTail = new StreamTailBuffer(MAX_STREAM_BYTES);
    const stdoutDecoder = new StringDecoder('utf8');
    const stderrDecoder = new StringDecoder('utf8');
    let timedOut = false;
    let settled = false;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let killTimer: NodeJS.Timeout | undefined;

    const sendSignal = (sig: NodeJS.Signals) => {
      if (useProcessGroup && child.pid) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // Fall through to direct child.kill if process group already exited.
        }
      }
      try {
        child.kill(sig);
      } catch {
        // Ignore already exited child.
      }
    };

    const terminate = () => {
      if (settled) return;
      sendSignal('SIGTERM');
      if (!killTimer) {
        killTimer = setTimeout(() => {
          if (settled) return;
          sendSignal('SIGKILL');
          child.stdin?.destroy();
          child.stdout?.destroy();
          child.stderr?.destroy();
          finish(child.exitCode);
        }, KILL_GRACE_MS);
        killTimer.unref();
      }
    };

    const onAbort = () => terminate();

    const finish = (exitCode: number | null, extraErr?: string) => {
      if (settled) return;
      settled = true;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      spec.signal?.removeEventListener('abort', onAbort);

      const trailingOut = stdoutDecoder.end();
      if (trailingOut && spec.onStdout) {
        try {
          spec.onStdout(trailingOut);
        } catch {
          // Ignore observer errors so subprocess lifecycle remains clean.
        }
      }
      const trailingErr = stderrDecoder.end();
      if (trailingErr && spec.onStderr) {
        try {
          spec.onStderr(trailingErr);
        } catch {
          // Ignore observer errors so subprocess lifecycle remains clean.
        }
      }

      const stdout = stdoutTail.decode();
      let stderr = stderrTail.decode();
      if (extraErr && !stderr) stderr = extraErr;
      resolve({
        exitCode,
        stdout,
        stderr,
        timedOut,
        ...(stdoutTail.truncated ? { stdoutTruncated: true } : {}),
        ...(stderrTail.truncated ? { stderrTruncated: true } : {}),
      });
    };

    if (spec.timeoutMs !== undefined && spec.timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        timedOut = true;
        terminate();
      }, spec.timeoutMs);
      timeoutTimer.unref();
    }

    if (spec.signal) {
      spec.signal.addEventListener('abort', onAbort, { once: true });
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      if (spec.onStdout) {
        try {
          const decoded = stdoutDecoder.write(chunk);
          if (decoded) spec.onStdout(decoded);
        } catch {
          // Ignore observer errors so subprocess lifecycle remains clean.
        }
      }
      stdoutTail.push(chunk);
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (spec.onStderr) {
        try {
          const decoded = stderrDecoder.write(chunk);
          if (decoded) spec.onStderr(decoded);
        } catch {
          // Ignore observer errors so subprocess lifecycle remains clean.
        }
      }
      stderrTail.push(chunk);
    });

    child.on('error', (err) => finish(null, err.message));
    child.on('close', (code) => {
      if (!settled && killTimer && useProcessGroup && child.pid) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch {
          // The direct child exited and the rest of the group may already be gone.
        }
      }
      finish(code);
    });

    if (child.stdin) {
      child.stdin.on('error', () => {});
      if (spec.stdin !== undefined) {
        child.stdin.end(spec.stdin);
      } else {
        child.stdin.end();
      }
    }
  });
};

const binarySearchPathStorage = new AsyncLocalStorage<string>();
const REAL_COMMAND_RUNNERS = new WeakSet<CommandRunner>([defaultCommandRunner]);

export function runWithBinarySearchPath<T>(searchPath: string, fn: () => Promise<T>): Promise<T> {
  return binarySearchPathStorage.run(searchPath, fn);
}

export function isRealCommandRunner(runner: CommandRunner): boolean {
  return REAL_COMMAND_RUNNERS.has(runner);
}

export function createDefaultCommandRunnerWithEnv(envOverrides: Record<string, string>): CommandRunner {
  const wrapped: CommandRunner = (spec) =>
    defaultCommandRunner({
      ...spec,
      env: { ...envOverrides, ...spec.env },
    });
  REAL_COMMAND_RUNNERS.add(wrapped);
  return wrapped;
}
