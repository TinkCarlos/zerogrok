import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { BotRunRecord } from '../../../src/shared/types.ts';
import {
  clampPopoverPosition,
  computeAnchoredPopoverPosition,
} from '../../../src/ui/flow.ts';
import {
  createTelemetrySpotlightState,
  spotlightCountFor,
  syncTelemetrySpotlight,
} from '../../../src/ui/telemetry-spotlight.ts';

function makeRun(id: string, index: number): BotRunRecord {
  return {
    runId: id,
    botId: `bot-${index}`,
    botName: `Agent ${index}`,
    agent: 'codex',
    permissionMode: 'agent',
    status: 'running',
    task: `Task ${index}`,
    cwd: '/tmp/ws',
    exitCode: null,
    output: '',
    commandPreview: 'codex exec',
    startedAt: `2026-12-02T10:00:${String(index).padStart(2, '0')}.000Z`,
  };
}

describe('telemetry-spotlight state machine', () => {
  it('determines spotlight slot count: 3 for >=3 runs, 1 for 2 runs, N for <=1', () => {
    assert.equal(spotlightCountFor(0), 0);
    assert.equal(spotlightCountFor(1), 1);
    assert.equal(spotlightCountFor(2), 1);
    assert.equal(spotlightCountFor(3), 3);
    assert.equal(spotlightCountFor(10), 3);
  });

  it('immediately promotes any agent with new messages to front of top 3 without a 3s throttle', () => {
    const runs = Array.from({ length: 5 }, (_, idx) => makeRun(`r${idx + 1}`, idx + 1));
    const sigs = new Map(runs.map((r) => [r.runId, 'seq:0']));
    const times = new Map(runs.map((r, idx) => [r.runId, 1_000 + idx]));
    const state = createTelemetrySpotlightState();

    // Initial fill uses runs order [r1, r2, r3]
    const init = syncTelemetrySpotlight(state, {
      rootRunId: 'root-1',
      runs,
      activityByRun: sigs,
      activityTimeByRun: times,
      lockedRunId: null,
      nowMs: 1_000,
    });
    assert.deepEqual(init.orderedRuns.slice(0, 3).map((r) => r.runId), ['r1', 'r2', 'r3']);
    assert.equal(init.spotlightCount, 3);

    // 50ms later, r5 gets a new message -> immediately moves to slot 0, shifting [r1, r2] -> [1, 2]
    sigs.set('r5', 'seq:1');
    times.set('r5', 1_050);
    const t1 = syncTelemetrySpotlight(state, {
      rootRunId: 'root-1',
      runs,
      activityByRun: sigs,
      activityTimeByRun: times,
      lockedRunId: null,
      nowMs: 1_050,
    });
    assert.equal(t1.swapped, true);
    assert.deepEqual(t1.orderedRuns.slice(0, 3).map((r) => r.runId), ['r5', 'r1', 'r2']);
    assert.equal(t1.recentSwap?.runId, 'r5');
    assert.equal(t1.recentSwap?.slotIndex, 0);
    assert.equal(t1.recentSwap?.kind, 'swap');

    // Another 50ms later (zero cooldown), r4 gets a message -> immediately becomes [r4, r5, r1]
    sigs.set('r4', 'seq:1');
    times.set('r4', 1_100);
    const t2 = syncTelemetrySpotlight(state, {
      rootRunId: 'root-1',
      runs,
      activityByRun: sigs,
      activityTimeByRun: times,
      lockedRunId: null,
      nowMs: 1_100,
    });
    assert.equal(t2.swapped, true);
    assert.deepEqual(t2.orderedRuns.slice(0, 3).map((r) => r.runId), ['r4', 'r5', 'r1']);

    // Card already in slot 2 (r1) gets a new message -> immediately moves to slot 0 ([r1, r4, r5])
    sigs.set('r1', 'seq:1');
    times.set('r1', 1_150);
    const t3 = syncTelemetrySpotlight(state, {
      rootRunId: 'root-1',
      runs,
      activityByRun: sigs,
      activityTimeByRun: times,
      lockedRunId: null,
      nowMs: 1_150,
    });
    assert.equal(t3.swapped, true);
    assert.deepEqual(t3.orderedRuns.slice(0, 3).map((r) => r.runId), ['r1', 'r4', 'r5']);

    // When multiple agents receive messages in the same poll, latest timestamp lands at slot 0
    sigs.set('r2', 'seq:1');
    times.set('r2', 1_200);
    sigs.set('r3', 'seq:1');
    times.set('r3', 1_250);
    const t4 = syncTelemetrySpotlight(state, {
      rootRunId: 'root-1',
      runs,
      activityByRun: sigs,
      activityTimeByRun: times,
      lockedRunId: null,
      nowMs: 1_260,
    });
    assert.deepEqual(t4.orderedRuns.slice(0, 3).map((r) => r.runId), ['r3', 'r2', 'r1']);
  });

  it('keeps a locked spotlight slot pinned while rotating unlocked slots immediately, then resumes when unlocked', () => {
    const runs = Array.from({ length: 5 }, (_, idx) => makeRun(`r${idx + 1}`, idx + 1));
    const sigs = new Map(runs.map((r) => [r.runId, 'seq:0']));
    const state = createTelemetrySpotlightState();

    syncTelemetrySpotlight(state, {
      rootRunId: 'root-lock',
      runs,
      activityByRun: sigs,
      lockedRunId: 'r1',
      nowMs: 1_000,
    });

    // Slot 0 (r1) is locked: incoming r4 immediately takes slot 1, pushing r2 -> slot 2
    sigs.set('r4', 'seq:1');
    const t1 = syncTelemetrySpotlight(state, {
      rootRunId: 'root-lock',
      runs,
      activityByRun: sigs,
      lockedRunId: 'r1',
      nowMs: 1_050,
    });
    assert.deepEqual(t1.orderedRuns.slice(0, 3).map((r) => r.runId), ['r1', 'r4', 'r2']);

    // Incoming r5 immediately takes slot 1, pushing r4 -> slot 2, while r1 stays pinned at slot 0
    sigs.set('r5', 'seq:1');
    const t2 = syncTelemetrySpotlight(state, {
      rootRunId: 'root-lock',
      runs,
      activityByRun: sigs,
      lockedRunId: 'r1',
      nowMs: 1_100,
    });
    assert.deepEqual(t2.orderedRuns.slice(0, 3).map((r) => r.runId), ['r1', 'r5', 'r4']);

    // Once unlocked, incoming r3 immediately replaces slot 0 (r1 is no longer pinned)
    sigs.set('r3', 'seq:1');
    const t3 = syncTelemetrySpotlight(state, {
      rootRunId: 'root-lock',
      runs,
      activityByRun: sigs,
      lockedRunId: null,
      nowMs: 1_150,
    });
    assert.deepEqual(t3.orderedRuns.slice(0, 3).map((r) => r.runId), ['r3', 'r1', 'r5']);
  });

  it('keeps lower-list locked card pinned in place when clicked directly, while promoting when selected from topology, and resumes on unlock', () => {
    const runs = Array.from({ length: 5 }, (_, idx) => makeRun(`r${idx + 1}`, idx + 1));
    const sigs = new Map(runs.map((r) => [r.runId, 'seq:0']));
    const state = createTelemetrySpotlightState();

    syncTelemetrySpotlight(state, {
      rootRunId: 'root-p',
      runs,
      activityByRun: sigs,
      lockedRunId: null,
      nowMs: 1_000,
    });

    // Click r5 directly in lower list (promoteLocked: false) -> r5 stays in lower list even if it gets messages
    sigs.set('r5', 'seq:1');
    const lowerLocked = syncTelemetrySpotlight(state, {
      rootRunId: 'root-p',
      runs,
      activityByRun: sigs,
      lockedRunId: 'r5',
      promoteLocked: false,
      nowMs: 1_050,
    });
    assert.deepEqual(lowerLocked.orderedRuns.slice(0, 3).map((r) => r.runId), ['r1', 'r2', 'r3']);

    // Unlock -> deferred active r5 promotes immediately on next sync
    const unlocked = syncTelemetrySpotlight(state, {
      rootRunId: 'root-p',
      runs,
      activityByRun: sigs,
      lockedRunId: null,
      nowMs: 1_080,
    });
    assert.deepEqual(unlocked.orderedRuns.slice(0, 3).map((r) => r.runId), ['r5', 'r1', 'r2']);

    // Selecting r4 from topology (promoteLocked: true) promotes r4 into spotlight slot 0 and locks it
    const promoted = syncTelemetrySpotlight(state, {
      rootRunId: 'root-p',
      runs,
      activityByRun: sigs,
      lockedRunId: 'r4',
      promoteLocked: true,
      nowMs: 1_120,
    });
    assert.deepEqual(promoted.orderedRuns.slice(0, 3).map((r) => r.runId), ['r4', 'r5', 'r1']);
  });

  it('swaps only slot 1 when total agents < 3, and pauses while that agent is locked', () => {
    const runs = [makeRun('a1', 1), makeRun('a2', 2)];
    const sigs = new Map(runs.map((r) => [r.runId, 'seq:0']));
    const state = createTelemetrySpotlightState();

    const init = syncTelemetrySpotlight(state, {
      rootRunId: 'root-2',
      runs,
      activityByRun: sigs,
      lockedRunId: null,
      nowMs: 1_000,
    });
    assert.equal(init.spotlightCount, 1);
    assert.deepEqual(init.orderedRuns.map((r) => r.runId), ['a1', 'a2']);

    // Locked a1 prevents slot 0 from swapping
    sigs.set('a2', 'seq:1');
    const locked = syncTelemetrySpotlight(state, {
      rootRunId: 'root-2',
      runs,
      activityByRun: sigs,
      lockedRunId: 'a1',
      nowMs: 1_050,
    });
    assert.equal(locked.swapped, false);
    assert.equal(locked.orderedRuns[0].runId, 'a1');

    // Unlock a1 -> a2 immediately swaps into slot 0
    const unlocked = syncTelemetrySpotlight(state, {
      rootRunId: 'root-2',
      runs,
      activityByRun: sigs,
      lockedRunId: null,
      nowMs: 1_100,
    });
    assert.equal(unlocked.swapped, true);
    assert.deepEqual(unlocked.orderedRuns.map((r) => r.runId), ['a2', 'a1']);
  });

  it('ignores non-empty to empty signature transitions and promotes once a non-empty signature returns', () => {
    const runs = Array.from({ length: 5 }, (_, idx) => makeRun(`r${idx + 1}`, idx + 1));
    const sigs = new Map(runs.map((r) => [r.runId, 'seq:1']));
    const state = createTelemetrySpotlightState();

    const init = syncTelemetrySpotlight(state, {
      rootRunId: 'root-evict',
      runs,
      activityByRun: sigs,
      lockedRunId: null,
      nowMs: 1_000,
    });
    assert.deepEqual(init.orderedRuns.map((r) => r.runId), ['r1', 'r2', 'r3', 'r4', 'r5']);

    // Simulate >400 hidden events evicting the last visible event in dialogue mode
    sigs.set('r3', '');
    sigs.set('r5', '');
    const evicted = syncTelemetrySpotlight(state, {
      rootRunId: 'root-evict',
      runs,
      activityByRun: sigs,
      lockedRunId: null,
      nowMs: 1_100,
    });
    assert.equal(evicted.swapped, false);
    assert.equal(evicted.recentSwap, null);
    assert.deepEqual(evicted.orderedRuns.map((r) => r.runId), ['r1', 'r2', 'r3', 'r4', 'r5']);

    // Subsequent visible event promotes r5 immediately to slot 0
    sigs.set('r5', 'seq:402');
    const resumed = syncTelemetrySpotlight(state, {
      rootRunId: 'root-evict',
      runs,
      activityByRun: sigs,
      lockedRunId: null,
      nowMs: 1_200,
    });
    assert.equal(resumed.swapped, true);
    assert.equal(resumed.recentSwap?.runId, 'r5');
    assert.equal(resumed.recentSwap?.slotIndex, 0);
    assert.equal(resumed.recentSwap?.kind, 'swap');
    assert.deepEqual(resumed.orderedRuns.map((r) => r.runId), ['r5', 'r1', 'r2', 'r3', 'r4']);
  });
});

describe('anchored popover placement and drag clamping', () => {
  it('places popover to the right of node when space permits, flips left near right edge, and clamps inside stage', () => {
    const rightSide = computeAnchoredPopoverPosition({
      stageWidth: 960,
      stageHeight: 380,
      nodeRect: { left: 160, top: 100, right: 340, bottom: 164 },
      popoverWidth: 340,
      popoverHeight: 260,
    });
    assert.equal(rightSide.side, 'right');
    assert.equal(rightSide.left, 352);
    assert.equal(rightSide.top, 92);

    const leftFlip = computeAnchoredPopoverPosition({
      stageWidth: 960,
      stageHeight: 380,
      nodeRect: { left: 660, top: 220, right: 840, bottom: 284 },
      popoverWidth: 340,
      popoverHeight: 260,
    });
    assert.equal(leftFlip.side, 'left');
    assert.equal(leftFlip.left, 308);
    assert.equal(leftFlip.top, 110);

    const dragged = clampPopoverPosition(
      { left: 900, top: -50 },
      { stageWidth: 960, maxBottom: 420, popoverWidth: 340, popoverHeight: 260 },
    );
    assert.deepEqual(dragged, { left: 610, top: 10 });
  });
});
