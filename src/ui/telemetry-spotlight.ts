import type { BotRunRecord } from '../shared/types.ts';

const SWAP_ANIM_WINDOW_MS = 650;

export interface TelemetrySpotlightSwap {
  runId: string;
  slotIndex: number;
  kind: 'swap' | 'pulse';
  atMs: number;
}

export interface TelemetrySpotlightState {
  rootRunId: string | null;
  initialized: boolean;
  slots: string[];
  activitySigByRun: Map<string, string>;
  deferredActiveIds: string[];
  recentSwap: TelemetrySpotlightSwap | null;
}

export interface TelemetrySpotlightResult {
  orderedRuns: BotRunRecord[];
  spotlightCount: number;
  slotIndexByRunId: Map<string, number>;
  recentSwap: TelemetrySpotlightSwap | null;
  swapped: boolean;
}

export function createTelemetrySpotlightState(): TelemetrySpotlightState {
  return {
    rootRunId: null,
    initialized: false,
    slots: [],
    activitySigByRun: new Map(),
    deferredActiveIds: [],
    recentSwap: null,
  };
}

export function spotlightCountFor(totalRuns: number): number {
  if (totalRuns <= 0) return 0;
  if (totalRuns >= 3) return 3;
  return 1;
}

function reconcileSpotlightRuns(
  state: TelemetrySpotlightState,
  runs: readonly BotRunRecord[],
  rootRunId: string | null,
  activityTimeByRun?: ReadonlyMap<string, number>,
): number {
  if (state.rootRunId !== rootRunId) {
    state.rootRunId = rootRunId;
    state.initialized = false;
    state.slots = [];
    state.activitySigByRun.clear();
    state.deferredActiveIds = [];
    state.recentSwap = null;
  }

  const validIds = new Set(runs.map((r) => r.runId));
  for (const existingId of state.activitySigByRun.keys()) {
    if (!validIds.has(existingId)) state.activitySigByRun.delete(existingId);
  }
  state.slots = state.slots.filter((id) => validIds.has(id));
  state.deferredActiveIds = state.deferredActiveIds.filter((id) => validIds.has(id));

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
  return spotlightCount;
}

function promoteIntoFrontUnlockedSlot(
  state: TelemetrySpotlightState,
  candidateId: string,
  spotlightCount: number,
  lockedRunId: string | null,
  nowMs: number,
): boolean {
  if (spotlightCount <= 0) return false;
  if (lockedRunId && candidateId === lockedRunId && !state.slots.includes(candidateId)) {
    if (!state.deferredActiveIds.includes(candidateId)) {
      state.deferredActiveIds.push(candidateId);
    }
    return false;
  }

  const unlockedIndices: number[] = [];
  for (let i = 0; i < spotlightCount && i < state.slots.length; i += 1) {
    if (state.slots[i] !== lockedRunId) unlockedIndices.push(i);
  }
  const existingIdx = state.slots.indexOf(candidateId);
  if (unlockedIndices.length === 0) {
    if (existingIdx >= 0) {
      state.recentSwap = { runId: candidateId, slotIndex: existingIdx, kind: 'pulse', atMs: nowMs };
    } else if (!state.deferredActiveIds.includes(candidateId)) {
      state.deferredActiveIds.push(candidateId);
    }
    return false;
  }

  const frontIdx = unlockedIndices[0];
  if (existingIdx >= 0) {
    if (candidateId === lockedRunId || existingIdx === frontIdx) {
      state.recentSwap = { runId: candidateId, slotIndex: existingIdx, kind: 'pulse', atMs: nowMs };
      return false;
    }
    const unlockedPrefix = unlockedIndices.filter((idx) => idx <= existingIdx);
    const posInUnlocked = unlockedPrefix.indexOf(existingIdx);
    for (let k = posInUnlocked; k > 0; k -= 1) {
      state.slots[unlockedPrefix[k]] = state.slots[unlockedPrefix[k - 1]];
    }
    state.slots[frontIdx] = candidateId;
    state.recentSwap = { runId: candidateId, slotIndex: frontIdx, kind: 'swap', atMs: nowMs };
    return true;
  }

  const nextUnlockedValues = [candidateId, ...unlockedIndices.slice(0, -1).map((idx) => state.slots[idx])];
  for (let k = 0; k < unlockedIndices.length; k += 1) {
    state.slots[unlockedIndices[k]] = nextUnlockedValues[k];
  }
  state.recentSwap = { runId: candidateId, slotIndex: frontIdx, kind: 'swap', atMs: nowMs };
  return true;
}

function buildResult(
  state: TelemetrySpotlightState,
  runs: readonly BotRunRecord[],
  spotlightCount: number,
  swapped: boolean,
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
  };
}

export function syncTelemetrySpotlight(
  state: TelemetrySpotlightState,
  input: {
    rootRunId: string | null;
    runs: readonly BotRunRecord[];
    activityByRun: ReadonlyMap<string, string>;
    activityTimeByRun?: ReadonlyMap<string, number>;
    lockedRunId: string | null;
    promoteLocked?: boolean;
    nowMs: number;
  },
): TelemetrySpotlightResult {
  const { rootRunId, runs, activityByRun, activityTimeByRun, lockedRunId, promoteLocked = false, nowMs } = input;
  const wasInitialized = state.rootRunId === rootRunId && state.initialized;
  const spotlightCount = reconcileSpotlightRuns(state, runs, rootRunId, activityTimeByRun);

  const newlyActive: string[] = [];
  for (const run of runs) {
    const sig = activityByRun.get(run.runId) ?? '';
    if (!state.activitySigByRun.has(run.runId)) {
      state.activitySigByRun.set(run.runId, sig);
      if (wasInitialized) {
        newlyActive.push(run.runId);
      }
      continue;
    }
    if (state.activitySigByRun.get(run.runId) !== sig) {
      state.activitySigByRun.set(run.runId, sig);
      if (sig !== '') {
        newlyActive.push(run.runId);
      }
    }
  }
  state.initialized = true;

  let swapped = false;
  if (promoteLocked && lockedRunId && spotlightCount > 0 && runs.some((r) => r.runId === lockedRunId) && !state.slots.includes(lockedRunId)) {
    const nextSlots = [lockedRunId, ...state.slots.slice(0, Math.max(0, spotlightCount - 1))];
    state.slots = nextSlots;
    state.recentSwap = { runId: lockedRunId, slotIndex: 0, kind: 'swap', atMs: nowMs };
    state.deferredActiveIds = state.deferredActiveIds.filter((id) => id !== lockedRunId);
    swapped = true;
  }

  const queue: string[] = [];
  if (state.deferredActiveIds.length > 0) {
    const remainingDeferred: string[] = [];
    for (const id of state.deferredActiveIds) {
      if (lockedRunId && id === lockedRunId && !state.slots.includes(id)) {
        remainingDeferred.push(id);
      } else if (!newlyActive.includes(id)) {
        queue.push(id);
      }
    }
    state.deferredActiveIds = remainingDeferred;
  }

  if (newlyActive.length > 1 && activityTimeByRun) {
    newlyActive.sort((a, b) => (activityTimeByRun.get(a) ?? 0) - (activityTimeByRun.get(b) ?? 0));
  }
  queue.push(...newlyActive);

  for (const candidateId of queue) {
    if (promoteIntoFrontUnlockedSlot(state, candidateId, spotlightCount, lockedRunId, nowMs)) {
      swapped = true;
    }
  }

  return buildResult(state, runs, spotlightCount, swapped, nowMs);
}
