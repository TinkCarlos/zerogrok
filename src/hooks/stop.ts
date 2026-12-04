import crypto from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import {
  conversationCancelSignalFileName,
  resolveDataDir,
} from '../shared/plugin-data.ts';
import { isProcessAlive } from '../shared/run-liveness.ts';

const VALID_CONVERSATION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const ZEROGROKD_CANCEL_TIMEOUT_MS = 1_500;
const ZEROGROKD_MAX_FRAME_BYTES = 16 * 1024 * 1024;

interface HookStdin {
  conversationId?: unknown;
  conversation_id?: unknown;
  sessionId?: unknown;
  session_id?: unknown;
  terminationReason?: unknown;
  termination_reason?: unknown;
  stopReason?: unknown;
  stop_reason?: unknown;
  common?: {
    conversationId?: unknown;
    conversation_id?: unknown;
    sessionId?: unknown;
    session_id?: unknown;
  };
}

interface StoredRunSlice {
  runId?: unknown;
  rootRunId?: unknown;
  conversationId?: unknown;
  status?: unknown;
  pid?: unknown;
  daemonRunId?: unknown;
}

function readStdinJson(): HookStdin {
  try {
    const raw = readFileSync(0, 'utf8').trim();
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as HookStdin)
      : {};
  } catch {
    return {};
  }
}

function isUserCanceledReason(stdin: HookStdin): boolean {
  const raw = [
    stdin.terminationReason,
    stdin.termination_reason,
    stdin.stopReason,
    stdin.stop_reason,
  ].find((v) => typeof v === 'string' && v.trim().length > 0);
  if (typeof raw !== 'string') return false;
  const normalized = raw.trim().toUpperCase().replace(/^EXECUTOR_TERMINATION_REASON_/, '');
  return normalized === 'USER_CANCELED' || normalized === 'USER_CANCELLED';
}

function extractConversationId(stdin: HookStdin): string | undefined {
  const raw = [
    stdin.conversationId,
    stdin.conversation_id,
    stdin.common?.conversationId,
    stdin.common?.conversation_id,
    stdin.sessionId,
    stdin.session_id,
    stdin.common?.sessionId,
    stdin.common?.session_id,
    process.env.ANTIGRAVITY_CONVERSATION_ID,
  ].find((v) => typeof v === 'string' && v.trim().length > 0);
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed && VALID_CONVERSATION_ID_RE.test(trimmed) ? trimmed : undefined;
}

function writeCancelSignal(dataDir: string, conversationId: string): void {
  const stateDir = path.join(dataDir, '.hook-state');
  const filePath = path.join(stateDir, conversationCancelSignalFileName(conversationId));
  const tmpPath = path.join(stateDir, `.${path.basename(filePath)}.${process.pid}.tmp`);
  try {
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(
      tmpPath,
      JSON.stringify({
        conversationId,
        requestedAtMs: Date.now(),
        reason: 'user_canceled',
      }),
      { encoding: 'utf8', mode: 0o600 },
    );
    try {
      renameSync(tmpPath, filePath);
    } catch {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup failure.
      }
    }
  } catch {
    // Fail-open hook: never throw on state I/O error.
  }
}

function readStoredRuns(dataDir: string): StoredRunSlice[] {
  try {
    const raw = readFileSync(path.join(dataDir, 'runs.json'), 'utf8');
    const parsed = JSON.parse(raw) as unknown;
    const list = Array.isArray(parsed)
      ? parsed
      : parsed && typeof parsed === 'object' && Array.isArray((parsed as { runs?: unknown }).runs)
        ? (parsed as { runs: unknown[] }).runs
        : [];
    return list.filter((item): item is StoredRunSlice => Boolean(item && typeof item === 'object'));
  } catch {
    return [];
  }
}

function resolveZerogrokdSocketPath(dataDir: string): string | undefined {
  const sockPath = path.join(dataDir, 'zerogrokd', 'zerogrokd.sock');
  try {
    const addr = readFileSync(`${sockPath}.addr`, 'utf8').trim();
    if (addr) return addr;
  } catch {
    // Fall back to default socket path if .addr redirect file is absent.
  }
  return sockPath;
}

function cancelDaemonRunViaSocket(connectPath: string, daemonRunId: string): Promise<void> {
  const reqId = crypto.randomUUID();
  const payload = Buffer.from(
    JSON.stringify({
      id: reqId,
      op: 'slot.cancel',
      params: { runId: daemonRunId, cascade: true, reason: 'user_cancel' },
    }),
    'utf8',
  );
  if (payload.length > ZEROGROKD_MAX_FRAME_BYTES) {
    return Promise.resolve();
  }
  const frame = Buffer.allocUnsafe(4 + payload.length);
  frame.writeUInt32BE(payload.length, 0);
  payload.copy(frame, 4);

  return new Promise<void>((resolve) => {
    const sock = net.createConnection(connectPath);
    let settled = false;
    let recvBuf: Buffer = Buffer.alloc(0);
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      resolve();
    };
    const timer = setTimeout(finish, ZEROGROKD_CANCEL_TIMEOUT_MS);
    timer.unref();

    sock.once('connect', () => {
      sock.write(frame);
    });
    sock.on('data', (chunk: Buffer) => {
      recvBuf = recvBuf.length === 0 ? chunk : Buffer.concat([recvBuf, chunk]);
      while (recvBuf.length >= 4) {
        const msgLen = recvBuf.readUInt32BE(0);
        if (msgLen > ZEROGROKD_MAX_FRAME_BYTES) {
          finish();
          return;
        }
        if (recvBuf.length < 4 + msgLen) return;
        const body = recvBuf.subarray(4, 4 + msgLen).toString('utf8');
        recvBuf = recvBuf.subarray(4 + msgLen);
        try {
          const resp = JSON.parse(body) as { id?: string };
          if (resp.id === reqId) {
            finish();
            return;
          }
        } catch {
          finish();
          return;
        }
      }
    });
    sock.once('error', finish);
    sock.once('close', finish);
  });
}

function signalProcessTree(pid: number): void {
  if (pid <= 1 || pid === process.pid || !isProcessAlive(pid)) return;
  try {
    if (process.platform !== 'win32') process.kill(-pid, 'SIGTERM');
    else process.kill(pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      // Ignore already exited processes.
    }
  }
}

async function run(): Promise<void> {
  if (process.env.ZEROGROK_CHILD_RUN === '1') {
    process.stdout.write('{}\n');
    return;
  }

  const stdin = readStdinJson();
  if (!isUserCanceledReason(stdin)) {
    process.stdout.write('{}\n');
    return;
  }

  const conversationId = extractConversationId(stdin);
  if (!conversationId) {
    process.stdout.write('{}\n');
    return;
  }

  const dataDir = resolveDataDir();
  writeCancelSignal(dataDir, conversationId);

  const runs = readStoredRuns(dataDir);
  const matchedRootIds = new Set<string>();
  for (const r of runs) {
    if (typeof r.conversationId === 'string' && r.conversationId.trim() === conversationId) {
      const rootId = typeof r.rootRunId === 'string' && r.rootRunId.trim()
        ? r.rootRunId.trim()
        : typeof r.runId === 'string' && r.runId.trim()
          ? r.runId.trim()
          : '';
      if (rootId) matchedRootIds.add(rootId);
    }
  }

  const daemonRunIds = new Set<string>();
  const directPids = new Set<number>();
  for (const r of runs) {
    if (r.status !== 'running') continue;
    const convMatches = typeof r.conversationId === 'string' && r.conversationId.trim() === conversationId;
    const rootId = typeof r.rootRunId === 'string' && r.rootRunId.trim()
      ? r.rootRunId.trim()
      : typeof r.runId === 'string' && r.runId.trim()
        ? r.runId.trim()
        : '';
    if (!convMatches && (!rootId || !matchedRootIds.has(rootId))) continue;

    if (typeof r.daemonRunId === 'string' && r.daemonRunId.trim()) {
      daemonRunIds.add(r.daemonRunId.trim());
    } else if (typeof r.pid === 'number' && Number.isInteger(r.pid) && r.pid > 1 && r.pid !== process.pid) {
      directPids.add(r.pid);
    }
  }

  const sockPath = daemonRunIds.size > 0 ? resolveZerogrokdSocketPath(dataDir) : undefined;
  if (sockPath && daemonRunIds.size > 0) {
    await Promise.allSettled(
      Array.from(daemonRunIds).map((daemonRunId) => cancelDaemonRunViaSocket(sockPath, daemonRunId)),
    );
  }
  for (const pid of directPids) {
    signalProcessTree(pid);
  }

  process.stdout.write('{}\n');
}

run().catch(() => {
  process.stdout.write('{}\n');
});
