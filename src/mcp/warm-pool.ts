import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import type { BotConfig, PermissionMode } from '../shared/types.ts';
import { buildPrompt, resolveBinaryPath, type CommandResult } from '../adapters/interface.ts';
import { collectCrossProviderScrubEnvKeys } from './env-scrub.ts';

const DEFAULT_MAX_WARM_WORKERS = 4;
const DEFAULT_CODEX_IDLE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_PI_IDLE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_INIT_TIMEOUT_MS = 15_000;

const WARM_SCRUB_BRIDGE_KEYS = [
  'ZEROGROK_PEER_CLI',
  'ZEROGROK_NODE_BIN',
  'ZEROGROK_PARENT_RUN_ID',
  'ZEROGROK_ROOT_RUN_ID',
  'ZEROGROK_CONVERSATION_ID',
  'ZEROGROK_CALLER_BOT_ID',
  'ZEROGROK_CALL_DEPTH',
  'ZEROGROK_CALL_CHAIN',
  'ZEROGROK_BRIDGE_URL',
  'ZEROGROK_BRIDGE_TOKEN',
  'ZEROGROK_BRIDGE_TIMEOUT_SEC',
  'PI_BOT_PERMISSION_MODE',
  'PI_BOT_ALLOWED_BRIDGE_TOOLS',
  'PI_CURSOR_CONTEXT',
] as const;

export interface WarmPoolOptions {
  maxWorkers?: number;
  codexIdleTtlMs?: number;
  piIdleTtlMs?: number;
  initTimeoutMs?: number;
  codexCmd?: string;
  piCmd?: string;
}

interface ActiveTurn {
  resolve: (res: CommandResult) => void;
  promptMode: PermissionMode;
  stdoutLines: string[];
  textParts: string[];
  denied: boolean;
  turnId?: string;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  abortHandler?: () => void;
  signal?: AbortSignal;
}

interface WarmWorker {
  key: string;
  agent: 'codex' | 'pi';
  botId: string;
  cwd: string;
  permissionMode: PermissionMode;
  child: ChildProcessWithoutNullStreams;
  buf: string;
  nextId: number;
  pending: Map<string | number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>;
  threadId?: string;
  busy: boolean;
  closed: boolean;
  lastUsedAt: number;
  idleTimer?: NodeJS.Timeout;
  activeTurn?: ActiveTurn;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function parsePositiveIntEnv(raw: string | undefined, fallback: number): number {
  const n = Number(raw?.trim());
  return Number.isInteger(n) && n > 0 ? n : fallback;
}

function resolveCodexBinary(override?: string): string {
  if (override?.trim()) return override.trim();
  return (
    resolveBinaryPath(['codex'], [
      '/opt/homebrew/bin/codex',
      '/usr/local/bin/codex',
      path.join(os.homedir(), '.local/bin/codex'),
    ]) ?? 'codex'
  );
}

function resolvePiBinary(override?: string): string {
  if (override?.trim()) return override.trim();
  return (
    resolveBinaryPath(['pi'], [
      '/opt/homebrew/bin/pi',
      '/usr/local/bin/pi',
      path.join(os.homedir(), '.local/bin/pi'),
    ]) ?? 'pi'
  );
}

function buildWarmChildEnv(bot: BotConfig): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ZEROGROK_CHILD_RUN: '1' };
  for (const k of WARM_SCRUB_BRIDGE_KEYS) {
    delete env[k];
  }
  const scrub = collectCrossProviderScrubEnvKeys({
    agent: bot.agent,
    model: bot.model,
    cliCommand: bot.cliCommand,
    sourceEnv: process.env,
  });
  for (const k of scrub) {
    delete env[k];
  }
  if (bot.agent === 'pi' && bot.contextWindow?.trim()) {
    const modelTrimmed = bot.model?.trim() ?? '';
    if (!modelTrimmed || modelTrimmed.startsWith('cursor/') || !modelTrimmed.includes('/')) {
      env.PI_CURSOR_CONTEXT = bot.contextWindow.trim();
    }
  }
  return env;
}

/**
 * Opt-in warm RPC worker pool for `codex app-server` (30m default TTL) and `pi --mode rpc` (10m default TTL).
 * Preserves strict pool isolation across full bot config dimensions and scrubs cross-provider/bridge env vars.
 */
export class WarmRpcPool {
  private readonly workers = new Map<string, WarmWorker>();
  private readonly spawningKeys = new Set<string>();
  private readonly spawningWorkers = new Set<WarmWorker>();
  private readonly maxWorkers: number;
  private readonly codexIdleTtlMs: number;
  private readonly piIdleTtlMs: number;
  private readonly initTimeoutMs: number;
  private readonly codexCmd?: string;
  private readonly piCmd?: string;
  private disposed = false;

  constructor(opts: WarmPoolOptions = {}) {
    this.maxWorkers = opts.maxWorkers ?? parsePositiveIntEnv(process.env.ZEROGROK_WARM_POOL_MAX, DEFAULT_MAX_WARM_WORKERS);
    this.codexIdleTtlMs =
      opts.codexIdleTtlMs ?? parsePositiveIntEnv(process.env.ZEROGROK_WARM_POOL_IDLE_MS, DEFAULT_CODEX_IDLE_TTL_MS);
    this.piIdleTtlMs =
      opts.piIdleTtlMs ?? parsePositiveIntEnv(process.env.ZEROGROK_WARM_POOL_IDLE_MS, DEFAULT_PI_IDLE_TTL_MS);
    this.initTimeoutMs =
      opts.initTimeoutMs ?? parsePositiveIntEnv(process.env.ZEROGROK_WARM_POOL_INIT_TIMEOUT_MS, DEFAULT_INIT_TIMEOUT_MS);
    this.codexCmd = opts.codexCmd;
    this.piCmd = opts.piCmd;
  }

  private static hasUnsupportedWarmConfig(bot: BotConfig): boolean {
    if (bot.cliCommand?.trim()) return true;
    if (bot.extraArgs?.some((a) => a.trim().length > 0)) return true;
    if (
      bot.agent === 'codex' &&
      Boolean(bot.reasoningEffort?.trim() || bot.contextWindow?.trim() || bot.speedMode?.trim())
    ) {
      return true;
    }
    return false;
  }

  static poolKey(bot: BotConfig, cwd: string): string {
    return JSON.stringify([
      bot.agent,
      bot.id,
      cwd,
      bot.permissionMode,
      bot.model?.trim() ?? '',
      bot.reasoningEffort?.trim() ?? '',
      bot.contextWindow?.trim() ?? '',
      bot.speedMode?.trim() ?? '',
      bot.systemPrompt?.trim() ?? '',
      bot.extraArgs ?? [],
      bot.cliCommand?.trim() ?? '',
      Boolean(bot.sessionPersistence),
    ]);
  }

  static isEligible(
    bot: BotConfig,
    opts: { hasMcpBridge: boolean; useZerogrokd: boolean },
  ): boolean {
    const enabled = bot.warmPool === true || process.env.ZEROGROK_WARM_POOL === '1';
    if (!enabled) return false;
    if (opts.useZerogrokd || opts.hasMcpBridge) return false;
    if (WarmRpcPool.hasUnsupportedWarmConfig(bot)) return false;
    if (bot.agent === 'codex') return true;
    // Pi warm RPC workers only run in agent/full; chat/plan/ask always require one-shot pi-ask-guard enforcement.
    if (bot.agent === 'pi') return bot.permissionMode === 'agent' || bot.permissionMode === 'full';
    return false;
  }

  size(): number {
    return this.workers.size;
  }

  private idleTtlFor(agent: 'codex' | 'pi'): number {
    return agent === 'codex' ? this.codexIdleTtlMs : this.piIdleTtlMs;
  }

  private refreshIdleTimer(worker: WarmWorker): void {
    if (worker.idleTimer) clearTimeout(worker.idleTimer);
    worker.lastUsedAt = Date.now();
    if (worker.busy || worker.closed) return;
    const ttl = this.idleTtlFor(worker.agent);
    worker.idleTimer = setTimeout(() => {
      if (!worker.busy && !worker.closed) {
        this.evictWorker(worker.key, worker);
      }
    }, ttl);
    worker.idleTimer.unref();
  }

  private terminateWorker(worker: WarmWorker): void {
    worker.closed = true;
    if (worker.idleTimer) clearTimeout(worker.idleTimer);
    for (const p of worker.pending.values()) {
      p.reject(new Error(`Warm ${worker.agent} worker disposed`));
    }
    worker.pending.clear();
    try {
      worker.child.kill('SIGTERM');
    } catch {
      // Ignore dead worker.
    }
    const killTimer = setTimeout(() => {
      try {
        worker.child.kill('SIGKILL');
      } catch {
        // Ignore dead worker.
      }
    }, 300);
    killTimer.unref();
  }

  private evictWorker(key: string, expectedWorker?: WarmWorker): void {
    const w = this.workers.get(key);
    if (!w || (expectedWorker && w !== expectedWorker)) return;
    this.workers.delete(key);
    this.terminateWorker(w);
  }

  private ensureCapacityForNewWorker(): boolean {
    if (this.workers.size + this.spawningKeys.size < this.maxWorkers) return true;
    let oldestKey: string | undefined;
    let oldestTs = Infinity;
    for (const [k, w] of this.workers.entries()) {
      if (!w.busy && w.lastUsedAt < oldestTs) {
        oldestTs = w.lastUsedAt;
        oldestKey = k;
      }
    }
    if (!oldestKey) return false;
    this.evictWorker(oldestKey);
    return this.workers.size + this.spawningKeys.size < this.maxWorkers;
  }

  private writeLine(worker: WarmWorker, payload: Record<string, unknown>): void {
    if (!worker.child.stdin.destroyed && worker.child.stdin.writable) {
      worker.child.stdin.write(JSON.stringify(payload) + '\n');
    }
  }

  private sendCodexRequest(
    worker: WarmWorker,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const id = worker.nextId++;
    return new Promise((resolve, reject) => {
      worker.pending.set(id, { resolve, reject });
      this.writeLine(worker, { jsonrpc: '2.0', id, method, params });
    });
  }

  private sendPiCommand(worker: WarmWorker, payload: Record<string, unknown>): Promise<unknown> {
    const id = `pi-${worker.nextId++}`;
    return new Promise((resolve, reject) => {
      worker.pending.set(id, { resolve, reject });
      this.writeLine(worker, { id, ...payload });
    });
  }

  private attachStdout(worker: WarmWorker): void {
    worker.child.stdout.on('data', (chunk: Buffer) => {
      worker.buf += chunk.toString('utf8');
      const lines = worker.buf.split('\n');
      worker.buf = lines.pop() ?? '';
      for (const raw of lines) {
        const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
        const trimmed = line.trim();
        if (!trimmed) continue;
        let msg: unknown;
        try {
          msg = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (!isRecord(msg)) continue;

        if (worker.agent === 'codex') {
          this.handleCodexMessage(worker, msg);
        } else {
          this.handlePiMessage(worker, msg, trimmed);
        }
      }
    });

    worker.child.stderr.on('data', (chunk: Buffer) => {
      worker.activeTurn?.onStderr?.(chunk.toString('utf8'));
    });

    worker.child.on('close', (code) => {
      worker.closed = true;
      if (this.workers.get(worker.key) === worker) {
        this.workers.delete(worker.key);
      }
      if (worker.idleTimer) clearTimeout(worker.idleTimer);
      for (const p of worker.pending.values()) {
        p.reject(new Error(`Warm ${worker.agent} worker exited (code=${code})`));
      }
      worker.pending.clear();
      if (worker.activeTurn) {
        const turn = worker.activeTurn;
        worker.activeTurn = undefined;
        if (turn.signal && turn.abortHandler) {
          turn.signal.removeEventListener('abort', turn.abortHandler);
        }
        turn.resolve({
          exitCode: code ?? 1,
          stdout: turn.stdoutLines.join('\n'),
          stderr: `Warm ${worker.agent} worker closed unexpectedly (exit=${code})`,
          timedOut: false,
        });
      }
    });
  }

  private handleCodexMessage(worker: WarmWorker, msg: Record<string, unknown>): void {
    if (typeof msg.method === 'string' && msg.id !== undefined) {
      const m = msg.method;
      if (m === 'item/fileChange/requestApproval' || m === 'item/commandExecution/requestApproval') {
        const allow = worker.permissionMode === 'agent' || worker.permissionMode === 'full';
        if (!allow && worker.activeTurn) {
          worker.activeTurn.denied = true;
        }
        this.writeLine(worker, {
          jsonrpc: '2.0',
          id: msg.id,
          result: { decision: allow ? 'accept' : 'decline' },
        });
        return;
      }
      this.writeLine(worker, {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Unsupported server method: ${m}` },
      });
      return;
    }

    if (typeof msg.id === 'number' && worker.pending.has(msg.id)) {
      const p = worker.pending.get(msg.id)!;
      worker.pending.delete(msg.id);
      if (isRecord(msg.error)) {
        p.reject(new Error(typeof msg.error.message === 'string' ? msg.error.message : JSON.stringify(msg.error)));
      } else {
        p.resolve(msg.result);
      }
      return;
    }

    const turn = worker.activeTurn;
    if (!turn || typeof msg.method !== 'string') return;
    const params = isRecord(msg.params) ? msg.params : {};
    const method = msg.method;

    if (method === 'turn/started' && isRecord(params.turn) && typeof params.turn.id === 'string') {
      turn.turnId = params.turn.id;
      return;
    }
    if (method === 'item/agentMessage/delta' && typeof params.delta === 'string') {
      turn.textParts.push(params.delta);
      return;
    }
    if (method === 'turn/completed') {
      const finalText = turn.textParts.join('');
      if (finalText) {
        const msgLine = JSON.stringify({
          type: 'item.completed',
          item: { type: 'agent_message', text: finalText },
        });
        turn.stdoutLines.push(msgLine);
        turn.onStdout?.(msgLine + '\n');
      }
      if (turn.denied) {
        const deniedLine = JSON.stringify({
          type: 'item.completed',
          item: { type: 'file_change', status: 'declined', error: 'Permission declined by permissionMode' },
        });
        turn.stdoutLines.push(deniedLine);
        turn.onStdout?.(deniedLine + '\n');
      }
      if (isRecord(params.usage)) {
        const uLine = JSON.stringify({ type: 'turn.completed', usage: params.usage });
        turn.stdoutLines.push(uLine);
        turn.onStdout?.(uLine + '\n');
      }
      worker.activeTurn = undefined;
      worker.busy = false;
      if (turn.signal && turn.abortHandler) {
        turn.signal.removeEventListener('abort', turn.abortHandler);
      }
      this.refreshIdleTimer(worker);
      turn.resolve({
        exitCode: turn.denied ? 1 : 0,
        stdout: turn.stdoutLines.join('\n'),
        stderr: turn.denied ? 'Codex app-server permission declined by permissionMode' : '',
        timedOut: false,
      });
    }
  }

  private handlePiMessage(worker: WarmWorker, msg: Record<string, unknown>, rawLine: string): void {
    const msgId = typeof msg.id === 'string' ? msg.id : undefined;
    if (msg.type === 'response' && msgId && worker.pending.has(msgId)) {
      const p = worker.pending.get(msgId)!;
      worker.pending.delete(msgId);
      if (msg.success === false) {
        p.reject(new Error(typeof msg.error === 'string' ? msg.error : 'Pi RPC command failed'));
      } else {
        p.resolve(msg.data);
      }
      return;
    }

    const turn = worker.activeTurn;
    if (!turn) return;
    turn.stdoutLines.push(rawLine);
    turn.onStdout?.(rawLine + '\n');

    if (msg.type === 'agent_end') {
      worker.activeTurn = undefined;
      worker.busy = false;
      if (turn.signal && turn.abortHandler) {
        turn.signal.removeEventListener('abort', turn.abortHandler);
      }
      this.refreshIdleTimer(worker);
      turn.resolve({
        exitCode: 0,
        stdout: turn.stdoutLines.join('\n'),
        stderr: '',
        timedOut: false,
      });
    }
  }

  private async spawnAndInitWorker(bot: BotConfig, cwd: string, key: string): Promise<WarmWorker | null> {
    if (this.disposed || this.spawningKeys.has(key) || !this.ensureCapacityForNewWorker()) {
      return null;
    }
    this.spawningKeys.add(key);
    try {
      const isCodex = bot.agent === 'codex';
      const cmd = isCodex ? resolveCodexBinary(this.codexCmd) : resolvePiBinary(this.piCmd);
      const args: string[] = isCodex
        ? ['app-server']
        : [
            '--mode',
            'rpc',
            ...(bot.sessionPersistence === true
              ? ['--session-dir', path.join(os.tmpdir(), 'zg-pi-sessions', bot.id)]
              : ['--no-session']),
            '--tools',
            'read,bash,edit,write,grep,find,ls',
            ...(bot.permissionMode === 'full' ? ['--approve'] : ['--no-approve', '--no-extensions']),
          ];
      if (!isCodex && bot.model?.trim()) args.push('--model', bot.model.trim());
      if (!isCodex && bot.reasoningEffort?.trim()) args.push('--thinking', bot.reasoningEffort.trim());

      const child = spawn(cmd, args, {
        cwd,
        env: buildWarmChildEnv(bot),
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      const worker: WarmWorker = {
        key,
        agent: isCodex ? 'codex' : 'pi',
        botId: bot.id,
        cwd,
        permissionMode: bot.permissionMode,
        child,
        buf: '',
        nextId: 1,
        pending: new Map(),
        busy: true,
        closed: false,
        lastUsedAt: Date.now(),
      };
      this.spawningWorkers.add(worker);
      this.attachStdout(worker);

      let initTimer: NodeJS.Timeout | undefined;
      try {
        const initHandshake = (async () => {
          if (isCodex) {
            await this.sendCodexRequest(worker, 'initialize', {
              clientInfo: { name: 'zerogrok-warm-pool', version: '0.1.0' },
              capabilities: {},
            });
            const sandbox =
              bot.permissionMode === 'full'
                ? 'danger-full-access'
                : bot.permissionMode === 'agent'
                  ? 'workspace-write'
                  : 'read-only';
            const approvalPolicy = bot.permissionMode === 'full' ? 'never' : 'on-request';
            const threadResp = await this.sendCodexRequest(worker, 'thread/start', {
              cwd,
              ...(bot.model?.trim() ? { model: bot.model.trim() } : {}),
              approvalPolicy,
              sandbox,
            });
            const threadObj = isRecord(threadResp) && isRecord(threadResp.thread) ? threadResp.thread : threadResp;
            if (isRecord(threadObj) && typeof threadObj.id === 'string') {
              worker.threadId = threadObj.id;
            }
          } else {
            await this.sendPiCommand(worker, { type: 'get_state' });
          }
        })();
        await Promise.race([
          initHandshake,
          new Promise<never>((_, reject) => {
            initTimer = setTimeout(() => {
              reject(new Error(`Warm ${worker.agent} handshake timed out after ${this.initTimeoutMs}ms`));
            }, this.initTimeoutMs);
            initTimer.unref();
          }),
        ]);
      } catch (err) {
        this.terminateWorker(worker);
        if (this.disposed) return null;
        throw err;
      } finally {
        if (initTimer) clearTimeout(initTimer);
        this.spawningWorkers.delete(worker);
      }

      if (this.disposed) {
        this.terminateWorker(worker);
        return null;
      }

      worker.busy = false;
      this.workers.set(key, worker);
      this.refreshIdleTimer(worker);
      return worker;
    } finally {
      this.spawningKeys.delete(key);
    }
  }

  /**
   * Executes one turn using a warm pooled worker, or returns `null` when the pool slot is busy,
   * at capacity, spawning, or ineligible so the caller falls back cleanly to an isolated one-shot spawn.
   */
  async executeTurn(
    bot: BotConfig,
    req: {
      task: string;
      cwd: string;
      context?: string;
      signal?: AbortSignal;
      onSpawn?: (pid: number) => void;
      onStdout?: (chunk: string) => void;
      onStderr?: (chunk: string) => void;
    },
  ): Promise<CommandResult | null> {
    if (this.disposed || (bot.agent !== 'codex' && bot.agent !== 'pi')) return null;
    if (WarmRpcPool.hasUnsupportedWarmConfig(bot)) return null;
    if (bot.agent === 'pi' && bot.permissionMode !== 'agent' && bot.permissionMode !== 'full') {
      return null;
    }
    const key = WarmRpcPool.poolKey(bot, req.cwd);
    let worker: WarmWorker | undefined | null = this.workers.get(key);
    if (worker && (worker.closed || worker.busy)) {
      if (worker.busy) return null;
      this.workers.delete(key);
      worker = undefined;
    }
    if (!worker) {
      worker = await this.spawnAndInitWorker(bot, req.cwd, key);
    }
    if (!worker || worker.busy || worker.closed || this.disposed) return null;

    worker.busy = true;
    if (worker.idleTimer) clearTimeout(worker.idleTimer);
    if (worker.child.pid) req.onSpawn?.(worker.child.pid);

    const prompt = buildPrompt(req.task, bot.systemPrompt, req.context);
    return new Promise<CommandResult>((resolve) => {
      const turn: ActiveTurn = {
        resolve,
        promptMode: bot.permissionMode,
        stdoutLines: [],
        textParts: [],
        denied: false,
        onStdout: req.onStdout,
        onStderr: req.onStderr,
        signal: req.signal,
      };
      turn.abortHandler = () => {
        if (worker!.activeTurn !== turn) return;
        if (worker!.agent === 'codex' && worker!.threadId && turn.turnId) {
          void this.sendCodexRequest(worker!, 'turn/interrupt', {
            threadId: worker!.threadId,
            turnId: turn.turnId,
          }).catch(() => {});
        } else if (worker!.agent === 'pi') {
          void this.sendPiCommand(worker!, { type: 'abort' }).catch(() => {});
        }
        worker!.activeTurn = undefined;
        worker!.busy = false;
        this.evictWorker(worker!.key, worker!);
        resolve({
          exitCode: null,
          stdout: turn.stdoutLines.join('\n'),
          stderr: 'Warm RPC turn aborted.',
          timedOut: false,
        });
      };
      worker!.activeTurn = turn;
      if (req.signal) {
        if (req.signal.aborted) {
          turn.abortHandler();
          return;
        }
        req.signal.addEventListener('abort', turn.abortHandler, { once: true });
      }
      if (worker!.agent === 'codex') {
        void this.sendCodexRequest(worker!, 'turn/start', {
          threadId: worker!.threadId,
          input: [{ type: 'text', text: prompt }],
        })
          .then((res) => {
            if (isRecord(res) && isRecord(res.turn) && typeof res.turn.id === 'string') {
              turn.turnId = res.turn.id;
            }
          })
          .catch((err) => {
            if (turn.signal && turn.abortHandler) {
              turn.signal.removeEventListener('abort', turn.abortHandler);
            }
            if (worker!.activeTurn === turn) {
              worker!.activeTurn = undefined;
              worker!.busy = false;
              this.evictWorker(worker!.key, worker!);
              resolve({
                exitCode: 1,
                stdout: turn.stdoutLines.join('\n'),
                stderr: err instanceof Error ? err.message : String(err),
                timedOut: false,
              });
            }
          });
      } else {
        void this.sendPiCommand(worker!, { type: 'prompt', message: prompt }).catch((err) => {
          if (turn.signal && turn.abortHandler) {
            turn.signal.removeEventListener('abort', turn.abortHandler);
          }
          if (worker!.activeTurn === turn) {
            worker!.activeTurn = undefined;
            worker!.busy = false;
            this.evictWorker(worker!.key, worker!);
            resolve({
              exitCode: 1,
              stdout: turn.stdoutLines.join('\n'),
              stderr: err instanceof Error ? err.message : String(err),
              timedOut: false,
            });
          }
        });
      }
    });
  }

  async steer(key: string, message: string): Promise<boolean> {
    const worker = this.workers.get(key);
    if (!worker || worker.closed || !worker.activeTurn) return false;
    if (worker.agent === 'codex' && worker.threadId) {
      await this.sendCodexRequest(worker, 'turn/steer', {
        threadId: worker.threadId,
        input: [{ type: 'text', text: message }],
      });
      return true;
    }
    if (worker.agent === 'pi') {
      await this.sendPiCommand(worker, { type: 'steer', message });
      return true;
    }
    return false;
  }

  disposeAll(): void {
    this.disposed = true;
    for (const key of Array.from(this.workers.keys())) {
      this.evictWorker(key);
    }
    for (const worker of Array.from(this.spawningWorkers)) {
      this.terminateWorker(worker);
    }
    this.spawningWorkers.clear();
  }
}
