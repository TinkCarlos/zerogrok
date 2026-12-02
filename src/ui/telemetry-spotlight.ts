import type { BotRunRecord } from '../shared/types.ts';

export const TELEMETRY_ROTATE_INTERVAL_MS = 3_000;
const SWAP_ANIM_WINDOW_MS = 650;

export interface TelemetrySpotlightSwap {
  runId: string;
  slotIndex: number;
  kind: 'swap' | 'pulse';
  atMs: number;
}

export interface TelemetrySpotlightState {
  rootRunId: string | null;
  slots: string[];
  nextCursor: number;
  activitySigByRun: Map<string, string>;
  pendingQueue: string[];
  lastSwitchAtMs: number;
  recentSwap: TelemetrySpotlightSwap | null;
}

export interface TelemetrySpotlightResult {
  orderedRuns: BotRunRecord[];
  spotlightCount: number;
  slotIndexByRunId: Map<string, number>;
  recentSwap: TelemetrySpotlightSwap | null;
  swapped: boolean;
  nextDelayMs: number | null;
}

export function createTelemetrySpotlightState(): TelemetrySpotlightState {
  return {
    rootRunId: null,
    slots: [],
    nextCursor: 0,
    activitySigByRun: new Map(),
    pendingQueue: [],
    lastSwitchAtMs: 0,
    recentSwap: null,
  };
}

export function spotlightCountFor(totalRuns: number): number {
  if (totalRuns <= 0) return 0;
  if (totalRuns >= 3) return 3;
  return 1;
}

function findUnlockedSlot(slots: readonly string[], startCursor: number, lockedRunId: string | null): number {
  const count = slots.length;
  if (count === 0) return -1;
  for (let offset = 0; offset < count; offset += 1) {
    const idx = (startCursor + offset) % count;
    if (slots[idx] !== lockedRunId) return idx;
  }
  return -1;
}

function isEligibleCandidate(candidateId: string, slots: readonly string[], lockedRunId: string | null): boolean {
  // Keep a lower-list locked card pinned in place instead of rotating it up.
  return !(lockedRunId && candidateId === lockedRunId && !slots.includes(candidateId));
}

function reconcileSpotlightRuns(state: TelemetrySpotlightState, runs: readonly BotRunRecord[], rootRunId: string | null): number {
  if (state.rootRunId !== rootRunId) {
    state.rootRunId = rootRunId;
    state.slots = [];
    state.nextCursor = 0;
    state.activitySigByRun.clear();
    state.pendingQueue = [];
    state.lastSwitchAtMs = 0;
    state.recentSwap = null;
  }

  const validIds = new Set(runs.map((r) => r.runId));
  for (const existingId of state.activitySigByRun.keys()) {
    if (!validIds.has(existingId)) state.activitySigByRun.delete(existingId);
  }
  state.slots = state.slots.filter((id) => validIds.has(id));
  state.pendingQueue = state.pendingQueue.filter((id) => validIds.has(id));

  const spotlightCount = spotlightCountFor(runs.length);
  if (state.slots.length > spotlightCount) {
    state.slots.length = spotlightCount;
  }
  if (state.slots.length < spotlightCount) {
    const seen = new Set(state.slots);
    for (const run of runs) {
      if (state.slots.length >= spotlightCount) break;
      if (seen.has(run.runId)) continue;
      seen.add(run.runId);
      state.slots.push(run.runId);
    }
  }
  state.nextCursor = spotlightCount > 0 ? state.nextCursor % spotlightCount : 0;
  return spotlightCount;
}

function advanceSpotlightQueue(
  state: TelemetrySpotlightState,
  spotlightCount: number,
  lockedRunId: string | null,
  nowMs: number,
): { swapped: boolean; nextDelayMs: number | null } {
  if (spotlightCount <= 0) {
    return { swapped: false, nextDelayMs: null };
  }

  const hasUnlocked = findUnlockedSlot(state.slots, state.nextCursor, lockedRunId) !== -1;
  const hasEligible = state.pendingQueue.some((id) => isEligibleCandidate(id, state.slots, lockedRunId));
  if (!hasUnlocked || !hasEligible) {
    return { swapped: false, nextDelayMs: null };
  }

  const elapsed = state.lastSwitchAtMs === 0 ? TELEMETRY_ROTATE_INTERVAL_MS : nowMs - state.lastSwitchAtMs;
  if (elapsed < TELEMETRY_ROTATE_INTERVAL_MS) {
    return { swapped: false, nextDelayMs: Math.max(0, TELEMETRY_ROTATE_INTERVAL_MS - elapsed) };
  }

  let swapped = false;
  let pulsed = false;
  const skippedLocked: string[] = [];

  while (state.pendingQueue.length > 0) {
    const candidateId = state.pendingQueue.shift()!;
    if (!isEligibleCandidate(candidateId, state.slots, lockedRunId)) {
      skippedLocked.push(candidateId);
      continue;
    }

    const existingIdx = state.slots.indexOf(candidateId);
    if (existingIdx >= 0) {
      state.recentSwap = { runId: candidateId, slotIndex: existingIdx, kind: 'pulse', atMs: nowMs };
      pulsed = true;
      if (existingIdx === state.nextCursor) {
        state.nextCursor = (state.nextCursor + 1) % spotlightCount;
      }
      continue;
    }

    const targetIdx = findUnlockedSlot(state.slots, state.nextCursor, lockedRunId);
    if (targetIdx === -1) {
      state.pendingQueue.unshift(candidateId);
      break;
    }

    state.slots[targetIdx] = candidateId;
    state.nextCursor = (targetIdx + 1) % spotlightCount;
    state.lastSwitchAtMs = nowMs;
    state.recentSwap = { runId: candidateId, slotIndex: targetIdx, kind: 'swap', atMs: nowMs };
    swapped = true;
    break;
  }

  if (skippedLocked.length > 0) {
    state.pendingQueue.unshift(...skippedLocked);
  }
  if (!swapped && pulsed) {
    state.lastSwitchAtMs = nowMs;
  }

  const moreEligible = state.pendingQueue.some((id) => isEligibleCandidate(id, state.slots, lockedRunId));
  const moreUnlocked = findUnlockedSlot(state.slots, state.nextCursor, lockedRunId) !== -1;
  const nextDelayMs = moreEligible && moreUnlocked
    ? Math.max(0, TELEMETRY_ROTATE_INTERVAL_MS - (nowMs - state.lastSwitchAtMs))
    : null;

  return { swapped, nextDelayMs };
}

function buildResult(
  state: TelemetrySpotlightState,
  runs: readonly BotRunRecord[],
  spotlightCount: number,
  swapped: boolean,
  nextDelayMs: number | null,
  nowMs: number,
): TelemetrySpotlightResult {
  if (state.recentSwap && nowMs - state.recentSwap.atMs > SWAP_ANIM_WINDOW_MS) {
    state.recentSwap = null;
  }

  const runById = new Map(runs.map((r) => [r.runId, r]));
  const slotIndexByRunId = new Map<string, number>();
  const orderedRuns: BotRunRecord[] = [];

  for (let i = 0; i < state.slots.length; i += 1) {
    const id = state.slots[i];
    const run = runById.get(id);
    if (!run) continue;
    slotIndexByRunId.set(id, i);
    orderedRuns.push(run);
  }
  for (const run of runs) {
    if (!slotIndexByRunId.has(run.runId)) orderedRuns.push(run);
  }

  return {
    orderedRuns,
    spotlightCount,
    slotIndexByRunId,
    recentSwap: state.recentSwap,
    swapped,
    nextDelayMs,
  };
}

export function syncTelemetrySpotlight(
  state: TelemetrySpotlightState,
  input: {
    rootRunId: string | null;
    runs: readonly BotRunRecord[];
    activityByRun: ReadonlyMap<string, string>;
    lockedRunId: string | null;
    promoteLocked?: boolean;
    nowMs: number;
  },
): TelemetrySpotlightResult {
  const { rootRunId, runs, activityByRun, lockedRunId, promoteLocked = false, nowMs } = input;
  const spotlightCount = reconcileSpotlightRuns(state, runs, rootRunId);

  for (const run of runs) {
    const sig = activityByRun.get(run.runId) ?? '';
    if (!state.activitySigByRun.has(run.runId)) {
      state.activitySigByRun.set(run.runId, sig);
      continue;
    }
    if (state.activitySigByRun.get(run.runId) !== sig) {
      state.activitySigByRun.set(run.runId, sig);
      if (!state.pendingQueue.includes(run.runId)) {
        state.pendingQueue.push(run.runId);
      }
    }
  }

  let promotedSwap = false;
  if (promoteLocked && lockedRunId && spotlightCount > 0 && runs.some((r) => r.runId === lockedRunId) && !state.slots.includes(lockedRunId)) {
    const targetIdx = state.nextCursor % spotlightCount;
    state.slots[targetIdx] = lockedRunId;
    state.nextCursor = (targetIdx + 1) % spotlightCount;
    state.recentSwap = { runId: lockedRunId, slotIndex: targetIdx, kind: 'swap', atMs: nowMs };
    state.pendingQueue = state.pendingQueue.filter((id) => id !== lockedRunId);
    promotedSwap = true;
  }

  const { swapped, nextDelayMs } = advanceSpotlightQueue(state, spotlightCount, lockedRunId, nowMs);
  return buildResult(state, runs, spotlightCount, swapped || promotedSwap, nextDelayMs, nowMs);
}

export function stepTelemetrySpotlight(
  state: TelemetrySpotlightState,
  input: {
    runs: readonly BotRunRecord[];
    lockedRunId: string | null;
    nowMs: number;
  },
): TelemetrySpotlightResult {
  const { runs, lockedRunId, nowMs } = input;
  const spotlightCount = reconcileSpotlightRuns(state, runs, state.rootRunId);
  const { swapped, nextDelayMs } = advanceSpotlightQueue(state, spotlightCount, lockedRunId, nowMs);
  return buildResult(state, runs, spotlightCount, swapped, nextDelayMs, nowMs);
}
