import type { BotRunRecord } from './types.ts';

export const STALE_NO_PID_MS = 15_000;

export function isProcessAlive(pid: number | undefined): boolean {
  if (pid === undefined || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function deadRunPatch(run: BotRunRecord, nowMs: number, reconcile = true) {
  const startMs = Date.parse(run.startedAt);
  const refMs = Date.parse(run.lastActivityAt ?? run.startedAt);
  const durationMs = run.durationMs ?? (Number.isFinite(startMs) ? Math.max(0, nowMs - startMs) : undefined);
  return {
    status: 'failed' as const,
    alive: false,
    idleMs: Number.isFinite(refMs) ? Math.max(0, nowMs - refMs) : 0,
    finishedAt: run.finishedAt ?? (reconcile ? new Date(nowMs).toISOString() : run.lastActivityAt ?? run.startedAt),
    ...(durationMs !== undefined ? { durationMs } : {}),
    error: run.error ?? (run.pid !== undefined
      ? `Process (pid ${run.pid}) is no longer alive (disconnected or terminated unexpectedly)`
      : 'Run never recorded a live PID and is no longer tracked by MCP server'),
  };
}
