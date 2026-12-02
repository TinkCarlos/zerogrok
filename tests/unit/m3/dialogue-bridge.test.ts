import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { computeDialogueBridgeLinks, type RectBox } from '../../../src/ui/dialogue-bridge.ts';

const rect = (left: number, top: number, width: number, height: number): RectBox => ({
  left,
  top,
  width,
  height,
  right: left + width,
  bottom: top + height,
});

describe('computeDialogueBridgeLinks', () => {
  it('computes separated optical Bezier curves for visible dialogue rows in side-by-side layout', () => {
    const bodyRect = rect(0, 0, 1200, 620);
    const telemetryGridRect = rect(14, 150, 360, 440);
    const streamViewportRect = rect(410, 150, 770, 440);
    const layout = computeDialogueBridgeLinks({
      bodyRect,
      telemetryGridRect,
      streamViewportRect,
      sources: [
        { runId: 'run-a', botId: 'bot-a', status: 'running', cardRect: rect(16, 160, 344, 140), index: 0, total: 2 },
        { runId: 'run-b', botId: 'bot-b', status: 'completed', cardRect: rect(16, 312, 344, 140), index: 1, total: 2 },
      ],
      targets: [
        { eventKey: 'run-a:seq:1', runId: 'run-a', rowRect: rect(444, 170, 710, 64), portY: 188, isLatestForRun: false },
        { eventKey: 'run-b:seq:2', runId: 'run-b', rowRect: rect(444, 250, 710, 64), portY: 268, isLatestForRun: true },
        { eventKey: 'run-a:seq:3', runId: 'run-a', rowRect: rect(444, 330, 710, 64), portY: 348, isLatestForRun: true },
      ],
    });

    assert.equal(layout.active, true);
    assert.equal(layout.links.length, 3);
    assert.equal(layout.links[0].sx, 360);
    assert.equal(layout.links[0].tx, 436);
    assert.equal(layout.links[0].clampedSource, false);
    assert.equal(layout.links[0].isLatestForRun, false);
    assert.equal(layout.links[1].isLatestForRun, true);
    assert.equal(layout.links[2].isLatestForRun, true);
    assert.notEqual(layout.links[0].pathD, layout.links[1].pathD);
    assert.match(layout.links[0].pathD, /^M360 \d+(?:\.\d+)? C\d+(?:\.\d+)? \d+(?:\.\d+)?,\d+(?:\.\d+)? 188,436 188$/);
  });

  it('filters out rows scrolled outside streamViewportRect and clamps scrolled telemetry sources', () => {
    const layout = computeDialogueBridgeLinks({
      bodyRect: rect(0, 0, 1100, 600),
      telemetryGridRect: rect(12, 160, 330, 320),
      streamViewportRect: rect(380, 160, 700, 320),
      sources: [
        { runId: 'run-a', botId: 'bot-a', status: 'running', cardRect: rect(12, 60, 330, 120), index: 0, total: 1 },
      ],
      targets: [
        { eventKey: 'above', runId: 'run-a', rowRect: rect(410, 120, 650, 50), portY: 140, isLatestForRun: false },
        { eventKey: 'visible', runId: 'run-a', rowRect: rect(410, 220, 650, 50), portY: 238, isLatestForRun: true },
        { eventKey: 'below', runId: 'run-a', rowRect: rect(410, 480, 650, 50), portY: 495, isLatestForRun: false },
      ],
    });

    assert.equal(layout.active, true);
    assert.equal(layout.links.length, 1);
    assert.equal(layout.links[0].eventKey, 'visible');
    assert.equal(layout.links[0].clampedSource, true);
    assert.equal(layout.links[0].sy, 168);
  });

  it('disables bridge when stacked vertically or narrower than 760px', () => {
    const narrow = computeDialogueBridgeLinks({
      bodyRect: rect(0, 0, 720, 900),
      telemetryGridRect: rect(12, 160, 696, 200),
      streamViewportRect: rect(12, 380, 696, 400),
      sources: [
        { runId: 'run-a', botId: 'bot-a', status: 'running', cardRect: rect(12, 160, 696, 120), index: 0, total: 1 },
      ],
      targets: [
        { eventKey: 'vis', runId: 'run-a', rowRect: rect(24, 400, 660, 50), portY: 418, isLatestForRun: true },
      ],
    });
    assert.equal(narrow.active, false);
    assert.equal(narrow.links.length, 0);
  });
});
