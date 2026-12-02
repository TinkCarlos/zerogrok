import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { BotRunRecord } from '../../../src/shared/types.ts';
import {
  clampPopoverPosition,
  computeAnchoredPopoverPosition,
} from '../../../src/ui/flow.ts';
import {
  TELEMETRY_ROTATE_INTERVAL_MS,
  createTelemetrySpotlightState,
  spotlightCountFor,
  stepTelemetrySpotlight,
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

  it('rotates top 3 slots round-robin every 3s for 10 concurrent agents as messages arrive', () => {
    const runs = Array.from({ length: 10 }, (_, idx) => makeRun(`r${idx + 1}`, idx + 1));
    const sigs = new Map(runs.map((r) => [r.runId, 'seq:0']));
    const state = createTelemetrySpotlightState();

    // Initial sync records baseline without swapping
    const init = syncTelemetrySpotlight(state, {
      rootRunId: 'root-1',
      runs,
      activityByRun: sigs,
      lockedRunId: null,
      nowMs: 1_000,
    });
    assert.deepEqual(init.orderedRuns.slice(0, 3).map((r) => r.runId), ['r1', 'r2', 'r3']);
    assert.equal(init.spotlightCount, 3);
    assert.equal(init.nextDelayMs, null);

    // Agent 1 gets new activity -> pulses slot 0 & advances cursor to slot 1
    // Agent 5 gets new activity -> replaces slot 1 (r2 -> r5), cursor -> slot 2
    // Agent 8 gets queued first, then Agent 6; throttle blocks immediate second swap
    sigs.set('r1', 'seq:1');
    sigs.set('r5', 'seq:1');
    sigs.set('r8', 'seq:1');

    const t1 = syncTelemetrySpotlight(state, {
      rootRunId: 'root-1',
      runs,
      activityByRun: sigs,
      lockedRunId: null,
      nowMs: 2_000,
    });
    assert.deepEqual(t1.orderedRuns.slice(0, 3).map((r) => r.runId), ['r1', 'r5', 'r3']);
    assert.equal(t1.recentSwap?.runId, 'r5');
    assert.equal(t1.recentSwap?.slotIndex, 1);
    assert.equal(t1.recentSwap?.kind, 'swap');
    assert.equal(t1.nextDelayMs, TELEMETRY_ROTATE_INTERVAL_MS);

    sigs.set('r6', 'seq:1');
    // Before 3s elapses, step does not swap
    const early = syncTelemetrySpotlight(state, {
      rootRunId: 'root-1',
      runs,
      activityByRun: sigs,
      lockedRunId: null,
      nowMs: 4_500,
    });
    assert.equal(early.swapped, false);
    assert.equal(early.nextDelayMs, 500);
    assert.deepEqual(early.orderedRuns.slice(0, 3).map((r) => r.runId), ['r1', 'r5', 'r3']);

    // At +3s (5_000ms), Agent 8 replaces slot 2 (r3 -> r8)
    const t2 = stepTelemetrySpotlight(state, { runs, lockedRunId: null, nowMs: 5_000 });
    assert.equal(t2.swapped, true);
    assert.deepEqual(t2.orderedRuns.slice(0, 3).map((r) => r.runId), ['r1', 'r5', 'r8']);
    assert.equal(t2.recentSwap?.slotIndex, 2);
    assert.equal(t2.nextDelayMs, TELEMETRY_ROTATE_INTERVAL_MS);

    // At +3s (8_000ms), Agent 6 wraps around and replaces slot 0 (r1 -> r6)
    const t3 = stepTelemetrySpotlight(state, { runs, lockedRunId: null, nowMs: 8_000 });
    assert.equal(t3.swapped, true);
    assert.deepEqual(t3.orderedRuns.slice(0, 3).map((r) => r.runId), ['r6', 'r5', 'r8']);
    assert.equal(t3.recentSwap?.slotIndex, 0);
    assert.equal(t3.nextDelayMs, null);
  });

  it('skips a click-locked spotlight slot and resumes when unlocked', () => {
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

    // Lock slot 0 (r1): incoming r4 and r5 must skip slot 0 and rotate slots 1 & 2 instead
    sigs.set('r4', 'seq:1');
    sigs.set('r5', 'seq:1');
    const t1 = syncTelemetrySpotlight(state, {
      rootRunId: 'root-lock',
      runs,
      activityByRun: sigs,
      lockedRunId: 'r1',
      nowMs: 2_000,
    });
    assert.deepEqual(t1.orderedRuns.slice(0, 3).map((r) => r.runId), ['r1', 'r4', 'r3']);

    const t2 = stepTelemetrySpotlight(state, { runs, lockedRunId: 'r1', nowMs: 5_000 });
    assert.deepEqual(t2.orderedRuns.slice(0, 3).map((r) => r.runId), ['r1', 'r4', 'r5']);

    // Queue another agent r2 while r1 stays locked -> replaces r4 (slot 1), never r1 (slot 0)
    sigs.set('r2', 'seq:1');
    const t3 = syncTelemetrySpotlight(state, {
      rootRunId: 'root-lock',
      runs,
      activityByRun: sigs,
      lockedRunId: 'r1',
      nowMs: 8_000,
    });
    assert.deepEqual(t3.orderedRuns.slice(0, 3).map((r) => r.runId), ['r1', 'r2', 'r5']);

    // Once unlocked, cursor advances through remaining slots and can replace slot 0 again
    sigs.set('r3', 'seq:1');
    const t4 = syncTelemetrySpotlight(state, {
      rootRunId: 'root-lock',
      runs,
      activityByRun: sigs,
      lockedRunId: null,
      nowMs: 11_000,
    });
    assert.deepEqual(t4.orderedRuns.slice(0, 3).map((r) => r.runId), ['r1', 'r2', 'r3']);

    sigs.set('r4', 'seq:2');
    const t5 = syncTelemetrySpotlight(state, {
      rootRunId: 'root-lock',
      runs,
      activityByRun: sigs,
      lockedRunId: null,
      nowMs: 14_000,
    });
    assert.deepEqual(t5.orderedRuns.slice(0, 3).map((r) => r.runId), ['r4', 'r2', 'r3']);
  });

  it('keeps lower-list locked card pinned in place when clicked directly, while promoting when selected from topology', () => {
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
      nowMs: 2_000,
    });
    assert.deepEqual(lowerLocked.orderedRuns.slice(0, 3).map((r) => r.runId), ['r1', 'r2', 'r3']);

    // Selecting r5 from topology (promoteLocked: true) promotes r5 into spotlight slot 0 and locks it
    const promoted = syncTelemetrySpotlight(state, {
      rootRunId: 'root-p',
      runs,
      activityByRun: sigs,
      lockedRunId: 'r5',
      promoteLocked: true,
      nowMs: 2_500,
    });
    assert.deepEqual(promoted.orderedRuns.slice(0, 3).map((r) => r.runId), ['r5', 'r2', 'r3']);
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
      nowMs: 2_000,
    });
    assert.equal(locked.swapped, false);
    assert.equal(locked.orderedRuns[0].runId, 'a1');
    assert.equal(locked.nextDelayMs, null);

    // Unlock a1 -> a2 swaps into slot 0
    const unlocked = syncTelemetrySpotlight(state, {
      rootRunId: 'root-2',
      runs,
      activityByRun: sigs,
      lockedRunId: null,
      nowMs: 5_000,
    });
    assert.equal(unlocked.swapped, true);
    assert.deepEqual(unlocked.orderedRuns.map((r) => r.runId), ['a2', 'a1']);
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
