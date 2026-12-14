import { execFile, spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import {
  accessSync,
  constants as fsConstants,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  watch,
  type FSWatcher,
} from 'node:fs';
import { open, readFile, stat } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type {
  AgentType,
  HandoffEnvelope,
  IsolationMode,
  MergeStatus,
  PermissionMode,
  RunTelemetry,
  RunToolUsage,
  SeatbeltProfile,
} from '../shared/types.ts';
import { collapseDuplicateToolUsage, normalizeToolName } from '../shared/run-projects.ts';

export const ZEROGROKD_MAX_FRAME_BYTES = 16 * 1024 * 1024;
const DAEMON_START_TIMEOUT_MS = 5_000;
const DAEMON_SHUTDOWN_TIMEOUT_MS = 2_500;

const FIFO_TEE_WRAPPER_SCRIPT = [
  'out_log="$1"; err_log="$2"; shift 2',
  'fifo_dir=$(mktemp -d "${TMPDIR:-/tmp}/zg-fifo.XXXXXX") || exit 1',
  'mkfifo "$fifo_dir/o" "$fifo_dir/e" || { rm -rf "$fifo_dir"; exit 1; }',
  'tee "$out_log" < "$fifo_dir/o" &',
  'tee "$err_log" < "$fifo_dir/e" >&2 &',
  'exec 1>"$fifo_dir/o" 2>"$fifo_dir/e"',
  'rm -rf "$fifo_dir"',
  'exec "$@"',
].join('\n');

const STRIPPED_DAEMON_ENV_KEYS = [
  'ZEROGROK_CHILD_RUN',
  'ZEROGROK_PARENT_RUN_ID',
  'ZEROGROK_ROOT_RUN_ID',
  'ZEROGROK_CALLER_BOT_ID',
  'ZEROGROK_CALL_DEPTH',
  'ZEROGROK_CALL_CHAIN',
  'ZEROGROK_BRIDGE_URL',
  'ZEROGROK_BRIDGE_TOKEN',
  'ZEROGROK_BRIDGE_TIMEOUT_SEC',
  'ZEROGROK_RUN_ID',
  'ZEROGROK_SLOT_ID',
  'ZEROGROK_EPOCH',
] as const;

export interface ZerogrokdTokenUsage {
  inputTokens: number;
  outputTokens: number;
  thinkingTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens: number;
}

export interface ZerogrokdRunTelemetry {
  model?: string;
  usage?: ZerogrokdTokenUsage;
  totalToolCalls: number;
  steps: number;
  toolCounts?: Record<string, number>;
  droppedOversizedLines?: number;
}

export interface ZerogrokdHandoffEnvelope {
  status: string;
  summary: string;
  artifacts?: Array<{ path: string; kind: string; note?: string }>;
  evidence?: string[];
  openIssues?: string[];
  structuredOutput?: unknown;
  source?: string;
}

export interface ZerogrokdWorkerExecSpec {
  cmd: string;
  args: string[];
  env?: Record<string, string>;
  unsetEnv?: string[];
  stdinPrompt?: string;
  resumeCmd?: string;
  resumeArgs?: string[];
  resumeStdinPrompt?: string;
}

export interface ZerogrokdTaskContract {
  contractVersion?: number;
  goalSpec: string;
  writeScopeGlobs?: string[];
  forbiddenPatterns?: string[];
  sideEffectClass?: 'ReadOnly' | 'Idempotent' | 'Compensatable' | 'Irreversible';
  objectiveGates?: unknown[];
  requiredOutputFields?: string[];
  requireMcpHandoff?: boolean;
  maxTotalTokens?: number;
  tokenWarningThreshold?: number;
}

export interface ZerogrokdCreateSlotRequest {
  slotId?: string;
  rootRunId: string;
  parentRunId?: string;
  parentSlotId?: string;
  botId: string;
  botName: string;
  agent: string;
  permissionMode: string;
  cwd: string;
  isolation: IsolationMode;
  syncPeerCall: boolean;
  contract: ZerogrokdTaskContract;
  dependsOnSlots?: string[];
  supervision?: 'one_for_one' | 'rest_for_one';
  maxEpochs?: number;
  transportTimeoutMs?: number;
  semanticTimeoutMs?: number;
  skipMerge?: boolean;
  seatbeltProfile?: SeatbeltProfile;
  worker: ZerogrokdWorkerExecSpec;
}

export interface ZerogrokdHotSwapRequest {
  slotId: string;
  newBotId?: string;
  newBotName?: string;
  newAgent?: AgentType;
  newPermissionMode?: PermissionMode;
  revisedTask?: string;
  inheritPriorSandbox?: boolean;
  seatbeltProfile?: SeatbeltProfile;
  worker: ZerogrokdWorkerExecSpec;
  reason?: string;
}

export interface ZerogrokdFencingToken {
  slotIdHash: number;
  contractVersion: number;
  epoch: number;
}

export interface ZerogrokdSlotResolution {
  slotId: string;
  state: 'pending' | 'running' | 'hot_swapping' | 'completed' | 'failed_recoverable' | 'failed_terminal';
  epoch: number;
  runId: string;
  handoff?: ZerogrokdHandoffEnvelope;
  mergeOutcome?: {
    status: MergeStatus;
    writeSet?: {
      added: string[];
      modified: string[];
      deleted: string[];
    };
    conflictFiles?: string[];
    conflictPatchPath?: string;
    detail?: string;
  };
}

export interface ZerogrokdRunRow {
  runId: string;
  botId: string;
  botName: string;
  agent: string;
  permissionMode: string;
  cwd: string;
  sandboxDir?: string;
  isolationMode: IsolationMode;
  mergeStatus?: MergeStatus;
  task: string;
  status: string;
  exitCode: number | null;
  outputPreview: string;
  error?: string;
  nativeSessionId?: string;
  startedAtMs: number;
  finishedAtMs?: number;
  durationMs?: number;
  lastActivityAtMs?: number;
  lastProgress?: string;
  pid?: number;
  parentRunId?: string;
  rootRunId: string;
  slotId?: string;
  epoch?: number;
  supersededByRunId?: string;
  handoff?: ZerogrokdHandoffEnvelope;
  telemetry?: ZerogrokdRunTelemetry;
}

export interface ZerogrokdSlotRow {
  slotId: string;
  rootRunId: string;
  parentRunId?: string;
  parentSlotId?: string;
  botId: string;
  taskPrompt: string;
  contractVersion: number;
  currentEpoch: number;
  maxEpochs: number;
  dependsOnSlots: string[];
  supervision: 'one_for_one' | 'rest_for_one';
  state: string;
  activeRunId?: string;
  resolvedHandoff?: ZerogrokdHandoffEnvelope;
}

export interface ZerogrokdDagSnapshot {
  rootRunId: string;
  telemetrySummary: {
    totalTokens: number;
    totalToolCalls: number;
    totalSteps: number;
  };
  slots: ZerogrokdSlotRow[];
  runs: ZerogrokdRunRow[];
}

export interface ZerogrokdCoordinatorEvent {
  eventId: number;
  eventType: string;
  rootRunId: string;
  runId: string;
  slotId?: string;
  botId: string;
  summary: string;
  payload?: unknown;
  atMs: number;
}

export interface ZerogrokdPingResult {
  pid: number;
  version: string;
  buildId?: string;
  activeRuns?: number;
  dbPath: string;
  sandboxRoot: string;
}

const execFileAsync = promisify(execFile);

export interface ZerogrokdResolveCodexResult {
  requestedCmd: string;
  resolvedNativeBinary: string;
  isNativeBinary: boolean;
}

export class ZerogrokdRpcError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ZerogrokdRpcError';
    this.code = code;
  }
}

function isExecutableFile(candidate: string): boolean {
  try {
    const st = statSync(candidate);
    if (!st.isFile()) return false;
    accessSync(candidate, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveZerogrokdBinary(explicitBin?: string): string | undefined {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const pathCandidates = (process.env.PATH ?? '')
    .split(path.delimiter)
    .map((dir) => dir.trim())
    .filter(Boolean)
    .map((dir) => path.join(dir, 'zerogrokd'));
  const candidates = [
    explicitBin?.trim(),
    process.env.ZEROGROKD_BIN?.trim(),
    path.resolve(moduleDir, '../bin/zerogrokd'),
    path.resolve(moduleDir, '../../dist/bin/zerogrokd'),
    path.resolve(moduleDir, '../../engine/target/release/zerogrokd'),
    ...pathCandidates,
  ].filter((item): item is string => Boolean(item));

  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return undefined;
}

export function rewriteArgsForCowSandbox(
  agent: AgentType,
  args: readonly string[],
  executionCwd: string,
): string[] {
  const out = [...args];
  let canonicalCwd = executionCwd;
  try {
    canonicalCwd = realpathSync(executionCwd);
  } catch {
    // Keep original string if realpath fails.
  }
  const matchesTargetCwd = (val: string) => {
    if (val === executionCwd || val === canonicalCwd) return true;
    try {
      return realpathSync(val) === canonicalCwd;
    } catch {
      return false;
    }
  };

  if (agent === 'codex') {
    for (let i = 0; i < out.length; i += 1) {
      if ((out[i] === '-C' || out[i] === '--cd') && i + 1 < out.length && matchesTargetCwd(out[i + 1])) {
        out[i + 1] = '.';
      } else if (out[i].startsWith('--cd=') && matchesTargetCwd(out[i].slice('--cd='.length))) {
        out[i] = '--cd=.';
      }
    }
  } else if (agent === 'cursor') {
    for (let i = 0; i < out.length; i += 1) {
      if (out[i] === '--workspace' && i + 1 < out.length && matchesTargetCwd(out[i + 1])) {
        out[i + 1] = '.';
      } else if (out[i].startsWith('--workspace=') && matchesTargetCwd(out[i].slice('--workspace='.length))) {
        out[i] = '--workspace=.';
      }
    }
  }
  return out;
}

export function wrapWorkerWithFifoTee(
  cmd: string,
  args: readonly string[],
  outFile: string,
  errFile: string,
): { cmd: string; args: string[] } {
  return {
    cmd: '/bin/sh',
    args: ['-c', FIFO_TEE_WRAPPER_SCRIPT, '_', outFile, errFile, cmd, ...args],
  };
}

/**
 * Tails an append-only output file by byte offset using fs.watch + a lightweight safety tick,
 * decoding UTF-8 incrementally without dropping lines >64 KiB.
 */
export class FileStreamTailer {
  private readonly filePath: string;
  private readonly onChunk: (text: string) => void;
  private readonly decoder = new StringDecoder('utf8');
  private offset = 0;
  private watcher?: FSWatcher;
  private timer?: NodeJS.Timeout;
  private activeFlush?: Promise<void>;
  private dirty = false;
  private stopped = false;

  constructor(filePath: string, onChunk: (text: string) => void) {
    this.filePath = filePath;
    this.onChunk = onChunk;
  }

  start(): void {
    if (this.stopped) return;
    try {
      this.watcher = watch(path.dirname(this.filePath), (_event, filename) => {
        if (!filename || filename === path.basename(this.filePath)) {
          void this.flush();
        }
      });
      this.watcher.on('error', () => {});
    } catch {
      // Directory may not exist yet; safety timer covers until created.
    }
    this.timer = setInterval(() => {
      void this.flush();
    }, 80);
    this.timer.unref();
  }

  async flush(): Promise<void> {
    this.dirty = true;
    if (this.activeFlush) {
      return this.activeFlush;
    }
    this.activeFlush = (async () => {
      while (this.dirty) {
        this.dirty = false;
        let size = 0;
        try {
          size = (await stat(this.filePath)).size;
        } catch {
          continue;
        }
        if (size <= this.offset) continue;
        const fh = await open(this.filePath, 'r').catch(() => undefined);
        if (!fh) continue;
        try {
          while (this.offset < size) {
            const toRead = Math.min(256 * 1024, size - this.offset);
            const buf = Buffer.allocUnsafe(toRead);
            const { bytesRead } = await fh.read(buf, 0, toRead, this.offset);
            if (bytesRead <= 0) break;
            this.offset += bytesRead;
            const text = this.decoder.write(buf.subarray(0, bytesRead));
            if (text) this.onChunk(text);
          }
        } finally {
          await fh.close();
        }
      }
    })().finally(() => {
      this.activeFlush = undefined;
    });
    return this.activeFlush;
  }

  async stopAndReadAll(maxTailBytes = 4 * 1024 * 1024): Promise<string> {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.watcher?.close();
    this.watcher = undefined;
    await this.flush();
    const trailing = this.decoder.end();
    if (trailing) this.onChunk(trailing);
    try {
      const buf = await readFile(this.filePath);
      if (buf.length <= maxTailBytes) return buf.toString('utf8');
      let sliced = buf.subarray(buf.length - maxTailBytes);
      let start = 0;
      while (start < sliced.length && start < 3 && (sliced[start] & 0xc0) === 0x80) start += 1;
      if (start > 0) sliced = sliced.subarray(start);
      const nl = sliced.indexOf(0x0a);
      if (nl >= 0 && nl < sliced.length - 1) sliced = sliced.subarray(nl + 1);
      return sliced.toString('utf8');
    } catch {
      return '';
    }
  }
}

export const normalizeDaemonToolName = normalizeToolName;

export function mapDaemonTelemetryToRunTelemetry(
  daemonTel: ZerogrokdRunTelemetry | undefined,
  agent: AgentType,
  existing?: RunTelemetry,
): RunTelemetry | undefined {
  if (!daemonTel) return existing;
  const existingTools = new Map(
    collapseDuplicateToolUsage(existing?.tools ?? []).map((t) => [t.name, t]),
  );
  const daemonByNorm = new Map<string, number>();
  for (const [rawName, count] of Object.entries(daemonTel.toolCounts ?? {})) {
    const name = normalizeToolName(rawName);
    daemonByNorm.set(name, (daemonByNorm.get(name) ?? 0) + count);
  }
  const tools: RunToolUsage[] = Array.from(daemonByNorm.entries())
    .map(([name, count]) => {
      const prev = existingTools.get(name);
      return {
        name,
        count: Math.max(count, prev?.count ?? 0),
        running: prev?.running ?? 0,
        errors: prev?.errors ?? 0,
      };
    });

  // Merge any tool counts/errors observed only in local stream when daemon counts missed them.
  for (const prev of existingTools.values()) {
    if (!daemonByNorm.has(prev.name)) {
      tools.push({ ...prev });
    }
  }
  tools.sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));

  const usage = daemonTel.usage
    ? {
        inputTokens: daemonTel.usage.inputTokens,
        outputTokens: daemonTel.usage.outputTokens,
        ...(daemonTel.usage.thinkingTokens !== undefined
          ? { thinkingTokens: daemonTel.usage.thinkingTokens }
          : {}),
        ...(daemonTel.usage.cacheReadTokens !== undefined
          ? { cacheReadTokens: daemonTel.usage.cacheReadTokens }
          : {}),
        ...(daemonTel.usage.cacheWriteTokens !== undefined
          ? { cacheWriteTokens: daemonTel.usage.cacheWriteTokens }
          : {}),
        totalTokens: daemonTel.usage.totalTokens,
      }
    : existing?.usage;

  const stepsUnit = agent === 'pi' ? 'turn' : (existing?.steps?.unit ?? 'step');
  const steps = daemonTel.steps > 0
    ? { value: daemonTel.steps, unit: stepsUnit }
    : existing?.steps;

  return {
    ...(existing?.requestedModel ? { requestedModel: existing.requestedModel } : {}),
    ...(daemonTel.model
      ? { reportedModel: daemonTel.model }
      : existing?.reportedModel
        ? { reportedModel: existing.reportedModel }
        : {}),
    ...(existing?.requestedReasoningEffort
      ? { requestedReasoningEffort: existing.requestedReasoningEffort }
      : {}),
    ...(existing?.reportedReasoningEffort
      ? { reportedReasoningEffort: existing.reportedReasoningEffort }
      : {}),
    ...(usage ? { usage } : {}),
    ...(steps ? { steps } : {}),
    tools: tools.length > 0 ? tools : (existing?.tools ?? []),
    totalToolCalls: Math.max(daemonTel.totalToolCalls ?? 0, existing?.totalToolCalls ?? 0),
    throughSeq: existing?.throughSeq ?? 0,
  };
}

export function normalizeDaemonHandoff(
  raw: ZerogrokdHandoffEnvelope | undefined,
): HandoffEnvelope | undefined {
  if (!raw || !raw.summary.trim()) return undefined;
  const status =
    raw.status === 'done' || raw.status === 'partial' || raw.status === 'blocked' || raw.status === 'failed'
      ? raw.status
      : 'done';
  const source =
    raw.source === 'mcp_tool' || raw.source === 'structured_text' || raw.source === 'fallback_excerpt'
      ? raw.source
      : 'fallback_excerpt';
  return {
    status,
    summary: raw.summary,
    artifacts: (raw.artifacts ?? []).map((a) => ({
      path: a.path,
      kind:
        a.kind === 'file' || a.kind === 'screenshot' || a.kind === 'report' || a.kind === 'diff'
          ? a.kind
          : 'other',
      ...(a.note ? { note: a.note } : {}),
    })),
    evidence: raw.evidence ?? [],
    ...(raw.openIssues?.length ? { openIssues: raw.openIssues } : {}),
    source,
  };
}

export interface ZerogrokdClientOptions {
  binaryPath: string;
  dataDir: string;
  socketPath?: string;
  dbPath?: string;
  sandboxRoot?: string;
}

export class ZerogrokdClient {
  readonly binaryPath: string;
  readonly dataDir: string;
  readonly socketPath: string;
  readonly dbPath: string;
  readonly sandboxRoot: string;

  private proc: ChildProcess | null = null;
  private ready = false;
  private actualSocketPath?: string;
  private externalDaemon = false;
  private externalPid?: number;
  private startPromise: Promise<void> | null = null;
  private shutdownPromise: Promise<void> | null = null;
  private lastError?: string;
  private closed = false;
  private expectedBuildIdPromise?: Promise<string | undefined>;

  private getExpectedBuildId(): Promise<string | undefined> {
    if (!this.expectedBuildIdPromise) {
      this.expectedBuildIdPromise = execFileAsync(this.binaryPath, ['--build-id'], {
        timeout: 2_000,
        windowsHide: true,
      })
        .then(({ stdout }) => {
          const id = stdout.trim();
          return /^[0-9a-f]{64}$/i.test(id) ? id.toLowerCase() : undefined;
        })
        .catch(() => undefined);
    }
    return this.expectedBuildIdPromise;
  }

  constructor(options: ZerogrokdClientOptions) {
    this.binaryPath = options.binaryPath;
    this.dataDir = options.dataDir;
    const daemonDir = path.join(options.dataDir, 'zerogrokd');
    this.socketPath = options.socketPath ?? path.join(daemonDir, 'zerogrokd.sock');
    this.dbPath = options.dbPath ?? path.join(daemonDir, 'zerogrokd.db');
    const dirHash = crypto.createHash('sha256').update(options.dataDir).digest('hex').slice(0, 12);
    // Keep sandboxes in os.tmpdir() (same macOS APFS volume) so sandbox_root is never inside real_cwd.
    this.sandboxRoot =
      options.sandboxRoot ??
      (process.env.ZEROGROKD_SANDBOX_ROOT?.trim() || path.join(os.tmpdir(), 'zerogrokd-sandboxes', dirHash));
  }

  get isRunning(): boolean {
    return this.externalDaemon || (this.ready && Boolean(this.proc && this.proc.exitCode === null && !this.proc.killed));
  }

  getDiagnosticsSnapshot(): {
    enabled: boolean;
    running: boolean;
    binaryPath: string;
    pid?: number;
    socketPath: string;
    dbPath: string;
    sandboxRoot: string;
    error?: string;
  } {
    const pid = this.proc?.pid ?? this.externalPid;
    return {
      enabled: true,
      running: this.isRunning,
      binaryPath: this.binaryPath,
      ...(pid ? { pid } : {}),
      socketPath: this.actualSocketPath ?? this.socketPath,
      dbPath: this.dbPath,
      sandboxRoot: this.sandboxRoot,
      ...(this.lastError ? { error: this.lastError } : {}),
    };
  }

  private resolveConnectPath(): string {
    const addrFile = `${this.socketPath}.addr`;
    try {
      const target = readFileSync(addrFile, 'utf8').trim();
      if (target) return target;
    } catch {
      // No .addr redirect file; use configured or ready-reported path.
    }
    return this.actualSocketPath ?? this.socketPath;
  }

  private async probeExistingDaemon(): Promise<boolean> {
    try {
      const res = await this.sendRpcRaw<ZerogrokdPingResult>('daemon.ping', {}, { timeoutMs: 300 });
      if (typeof res?.pid !== 'number') return false;
      const expectedBuildId = await this.getExpectedBuildId();
      const remoteBuildId = typeof res.buildId === 'string' ? res.buildId.trim().toLowerCase() : undefined;
      if (expectedBuildId && remoteBuildId !== expectedBuildId && (res.activeRuns ?? 0) === 0) {
        await this.sendRpcRaw('daemon.shutdown', {}, { timeoutMs: 1_000 }).catch(() => {});
        const deadline = Date.now() + 800;
        while (Date.now() < deadline) {
          const stillUp = await this.sendRpcRaw<ZerogrokdPingResult>('daemon.ping', {}, { timeoutMs: 150 }).catch(() => null);
          if (!stillUp) break;
          await new Promise((r) => setTimeout(r, 25));
        }
        return false;
      }
      if (this.closed) return false;
      this.externalDaemon = true;
      this.actualSocketPath = this.resolveConnectPath();
      this.externalPid = res.pid;
      this.lastError = undefined;
      return true;
    } catch {
      return false;
    }
  }

  async ensureStarted(): Promise<void> {
    if (this.closed) {
      throw new Error('ZerogrokdClient is shut down.');
    }
    if (this.isRunning) return;
    if (this.startPromise) return this.startPromise;

    this.startPromise = (async () => {
      if (await this.probeExistingDaemon()) return;
      if (this.closed) throw new Error('ZerogrokdClient is shut down.');
      try {
        await this.spawnDaemon();
      } catch (err) {
        if (this.closed) throw new Error('ZerogrokdClient is shut down.');
        // Another process may have bound the socket concurrently while we were starting.
        if (await this.probeExistingDaemon()) return;
        throw err;
      }
    })().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async spawnDaemon(): Promise<void> {
    if (this.closed) {
      throw new Error('ZerogrokdClient is shut down.');
    }
    mkdirSync(path.dirname(this.socketPath), { recursive: true });
    mkdirSync(path.dirname(this.dbPath), { recursive: true });
    mkdirSync(this.sandboxRoot, { recursive: true });

    const env: NodeJS.ProcessEnv = { ...process.env };
    for (const key of STRIPPED_DAEMON_ENV_KEYS) {
      delete env[key];
    }

    const child = spawn(
      this.binaryPath,
      ['serve', '--socket', this.socketPath, '--db', this.dbPath, '--sandbox-root', this.sandboxRoot],
      {
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
      },
    );
    this.proc = child;
    this.ready = false;
    this.externalDaemon = false;
    this.externalPid = undefined;
    this.lastError = undefined;

    let stderrTail = '';
    const onStderr = (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString('utf8')).slice(-2048);
    };
    child.stderr?.on('data', onStderr);

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let stdoutBuf = '';
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore already exited child.
        }
        const err = new Error(`Timed out waiting for zerogrokd ready handshake${stderrTail ? `: ${stderrTail}` : ''}`);
        this.lastError = err.message;
        reject(err);
      }, DAEMON_START_TIMEOUT_MS);

      const onData = (chunk: Buffer) => {
        stdoutBuf += chunk.toString('utf8');
        const nl = stdoutBuf.indexOf('\n');
        if (nl === -1) return;
        const line = stdoutBuf.slice(0, nl).trim();
        if (!line) return;
        try {
          const parsed = JSON.parse(line) as { ready?: boolean; socket?: string };
          if (parsed.ready) {
            settled = true;
            this.ready = true;
            clearTimeout(timer);
            cleanupListeners();
            if (typeof parsed.socket === 'string' && parsed.socket) {
              this.actualSocketPath = parsed.socket;
            }
            resolve();
          }
        } catch (err) {
          settled = true;
          clearTimeout(timer);
          cleanupListeners();
          const msg = err instanceof Error ? err.message : String(err);
          this.lastError = msg;
          reject(new Error(`Invalid zerogrokd ready line: ${msg}`));
        }
      };

      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupListeners();
        this.lastError = err.message;
        reject(err);
      };

      const onExit = (code: number | null, sig: NodeJS.Signals | null) => {
        if (this.proc === child) {
          this.proc = null;
          this.actualSocketPath = undefined;
        }
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupListeners();
        const msg = `zerogrokd exited during startup (code=${code}, sig=${sig})${stderrTail ? `: ${stderrTail}` : ''}`;
        this.lastError = msg;
        reject(new Error(msg));
      };

      const cleanupListeners = () => {
        child.stdout?.off('data', onData);
        child.stderr?.off('data', onStderr);
        child.off('error', onError);
        child.off('exit', onExit);
      };

      child.stdout?.on('data', onData);
      child.once('error', onError);
      child.once('exit', onExit);
    });

    // Only unref child & stdio pipes after the ready handshake succeeds so startup errors never drop the event loop.
    child.unref();
    (child.stdout as { unref?: () => void } | null)?.unref?.();
    (child.stderr as { unref?: () => void } | null)?.unref?.();

    child.once('exit', () => {
      if (this.proc === child) {
        this.proc = null;
        this.ready = false;
        this.actualSocketPath = undefined;
      }
    });
  }

  async call<T>(
    op: string,
    params: Record<string, unknown> = {},
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    if (opts.signal?.aborted) {
      throw new Error(`zerogrokd RPC "${op}" aborted`);
    }
    if (op === 'daemon.shutdown') {
      if (!this.proc || this.proc.exitCode !== null) {
        return undefined as T;
      }
    } else {
      await this.ensureStarted();
    }

    try {
      return await this.sendRpcRaw<T>(op, params, opts);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (this.externalDaemon && (code === 'ENOENT' || code === 'ECONNREFUSED' || code === 'ECONNRESET' || code === 'EPIPE')) {
        this.externalDaemon = false;
        this.externalPid = undefined;
        this.actualSocketPath = undefined;
      }
      throw err;
    }
  }

  private sendRpcRaw<T>(
    op: string,
    params: Record<string, unknown> = {},
    opts: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {

    const reqId = crypto.randomUUID();
    const payload = Buffer.from(JSON.stringify({ id: reqId, op, params }), 'utf8');
    if (payload.length > ZEROGROKD_MAX_FRAME_BYTES) {
      throw new Error(`zerogrokd RPC payload exceeds ${ZEROGROKD_MAX_FRAME_BYTES} bytes`);
    }

    const frame = Buffer.allocUnsafe(4 + payload.length);
    frame.writeUInt32BE(payload.length, 0);
    payload.copy(frame, 4);

    const connectPath = this.resolveConnectPath();

    return new Promise<T>((resolve, reject) => {
      const sock = net.createConnection(connectPath);
      let settled = false;
      let recvBuf: Buffer = Buffer.alloc(0);
      let timer: NodeJS.Timeout | undefined;

      const finish = (err?: Error, value?: T) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (opts.signal) opts.signal.removeEventListener('abort', onAbort);
        sock.destroy();
        if (err) reject(err);
        else resolve(value as T);
      };

      const onAbort = () => finish(new Error(`zerogrokd RPC "${op}" aborted`));

      if (opts.signal) {
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
      if (opts.timeoutMs && opts.timeoutMs > 0) {
        timer = setTimeout(() => {
          finish(new Error(`zerogrokd RPC "${op}" timed out after ${opts.timeoutMs}ms`));
        }, opts.timeoutMs);
        timer.unref();
      }

      sock.once('connect', () => {
        sock.write(frame);
      });

      sock.on('data', (chunk: Buffer) => {
        recvBuf = recvBuf.length === 0 ? chunk : Buffer.concat([recvBuf, chunk]);
        while (recvBuf.length >= 4) {
          const msgLen = recvBuf.readUInt32BE(0);
          if (msgLen > ZEROGROKD_MAX_FRAME_BYTES) {
            finish(new Error(`zerogrokd response frame ${msgLen} exceeds max frame size`));
            return;
          }
          if (recvBuf.length < 4 + msgLen) return;
          const body = recvBuf.subarray(4, 4 + msgLen).toString('utf8');
          recvBuf = recvBuf.subarray(4 + msgLen);
          try {
            const resp = JSON.parse(body) as {
              id: string;
              ok: boolean;
              result?: T;
              error?: { code: string; message: string };
            };
            if (resp.id !== reqId) continue;
            if (!resp.ok) {
              finish(new ZerogrokdRpcError(resp.error?.code ?? 'rpc_error', resp.error?.message ?? 'RPC failed'));
              return;
            }
            finish(undefined, resp.result as T);
            return;
          } catch (err) {
            finish(err instanceof Error ? err : new Error(String(err)));
            return;
          }
        }
      });

      sock.once('error', (err) => {
        finish(err);
      });

      sock.once('close', () => {
        if (!settled) {
          finish(new Error(`zerogrokd socket closed before response for "${op}"`));
        }
      });
    });
  }

  ping(opts?: { timeoutMs?: number; signal?: AbortSignal }): Promise<ZerogrokdPingResult> {
    return this.call<ZerogrokdPingResult>('daemon.ping', {}, opts);
  }

  resolveCodex(cmd = 'codex'): Promise<ZerogrokdResolveCodexResult> {
    return this.call<ZerogrokdResolveCodexResult>('daemon.resolve_codex', { cmd }, { timeoutMs: 5_000 });
  }

  createAndRunSlot(
    req: ZerogrokdCreateSlotRequest,
  ): Promise<{ slotId: string; runId: string; fencing: ZerogrokdFencingToken }> {
    return this.call('slot.create_and_run', req as unknown as Record<string, unknown>, { timeoutMs: 15_000 });
  }

  waitSlot(slotId: string, signal?: AbortSignal): Promise<ZerogrokdSlotResolution> {
    return this.call('slot.wait', { slotId }, { signal });
  }

  markWaitingOnSlots(runId: string): Promise<{ runId: string; status: string }> {
    return this.call('slot.mark_waiting_on_slots', { runId }, { timeoutMs: 5_000 });
  }

  hotSwapSlot(
    req: ZerogrokdHotSwapRequest,
  ): Promise<{
    newRunId: string;
    fencing: ZerogrokdFencingToken;
    oldRunId?: string;
    inheritedPriorSandbox?: boolean;
    inheritedChangedFiles?: string[];
    relinkedChildRunIds?: string[];
  }> {
    return this.call('slot.hot_swap', req as unknown as Record<string, unknown>, { timeoutMs: 15_000 });
  }

  cancelRun(
    runId: string,
    cascade = false,
    reason = 'coordinator_cancel',
  ): Promise<{ cancelledRunIds: string[] }> {
    return this.call('slot.cancel', { runId, cascade, reason }, { timeoutMs: 5_000 });
  }

  inspectDag(rootRunId: string): Promise<ZerogrokdDagSnapshot> {
    return this.call('slot.inspect_dag', { rootRunId }, { timeoutMs: 5_000 });
  }

  waitForEvents(
    params: { afterEventId?: number; rootRunId?: string; waitMs?: number },
    signal?: AbortSignal,
  ): Promise<{ nextCursor: number; events: ZerogrokdCoordinatorEvent[] }> {
    return this.call('events.wait_for_events', params, {
      signal,
      timeoutMs: (params.waitMs ?? 30_000) + 5_000,
    });
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    this.externalDaemon = false;
    this.externalPid = undefined;
    if (this.shutdownPromise) return this.shutdownPromise;
    this.shutdownPromise = (async () => {
      if (this.startPromise) {
        await this.startPromise.catch(() => {});
      }
      this.externalDaemon = false;
      this.externalPid = undefined;
      const child = this.proc;
      if (!child || child.exitCode !== null) {
        this.proc = null;
        this.actualSocketPath = undefined;
        return;
      }
      await this.call('daemon.shutdown', {}, { timeoutMs: 1_500 }).catch(() => {});
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) {
          resolve();
          return;
        }
        // Re-ref the child so Node waits for daemon exit rather than draining with exit code 0.
        if (typeof child.ref === 'function') {
          child.ref();
        }
        const onExit = () => {
          clearTimeout(termTimer);
          clearTimeout(killTimer);
          resolve();
        };
        const termTimer = setTimeout(() => {
          if (child.exitCode === null) {
            try {
              child.kill('SIGTERM');
            } catch {
              // Ignore
            }
          }
        }, 400);
        termTimer.unref();
        const killTimer = setTimeout(() => {
          if (child.exitCode === null) {
            try {
              child.kill('SIGKILL');
            } catch {
              // Ignore
            }
          }
          child.off('exit', onExit);
          if (typeof child.unref === 'function') {
            child.unref();
          }
          resolve();
        }, DAEMON_SHUTDOWN_TIMEOUT_MS);
        child.once('exit', onExit);
      });
      this.proc = null;
      this.ready = false;
      this.actualSocketPath = undefined;
    })();
    return this.shutdownPromise;
  }
}
