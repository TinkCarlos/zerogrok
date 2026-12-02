import type { BotRunRecord } from '../shared/types.ts';

export interface RectBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
  width: number;
  height: number;
}

export interface BridgeSourceInput {
  runId: string;
  botId: string;
  status: BotRunRecord['status'];
  cardRect: RectBox;
  index: number;
  total: number;
}

export interface BridgeTargetInput {
  eventKey: string;
  runId: string;
  rowRect: RectBox;
  portY: number;
  isLatestForRun: boolean;
}

export interface BridgeLinkGeometry {
  eventKey: string;
  runId: string;
  botId: string;
  status: BotRunRecord['status'];
  sx: number;
  sy: number;
  tx: number;
  ty: number;
  pathD: string;
  clampedSource: boolean;
  isLatestForRun: boolean;
  laneIndex: number;
}

export interface DialogueBridgeLayout {
  active: boolean;
  width: number;
  height: number;
  clipRect: { x: number; y: number; width: number; height: number };
  links: BridgeLinkGeometry[];
}

function round1(value: number): number {
  return Math.round(value * 10) / 10;
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

/** Computes side-by-side optical Bezier curves connecting telemetry cards to visible dialogue rows. */
export function computeDialogueBridgeLinks(input: {
  bodyRect: RectBox;
  telemetryGridRect: RectBox;
  streamViewportRect: RectBox;
  sources: readonly BridgeSourceInput[];
  targets: readonly BridgeTargetInput[];
}): DialogueBridgeLayout {
  const { bodyRect, telemetryGridRect, streamViewportRect, sources, targets } = input;
  const width = Math.max(0, bodyRect.width);
  const height = Math.max(0, bodyRect.height);

  if (
    bodyRect.width < 760
    || telemetryGridRect.right > streamViewportRect.left + 12
    || streamViewportRect.height <= 20
    || sources.length === 0
  ) {
    return {
      active: false,
      width,
      height,
      clipRect: { x: 0, y: 0, width: 0, height: 0 },
      links: [],
    };
  }

  const clipY = Math.max(0, Math.min(telemetryGridRect.top, streamViewportRect.top) - bodyRect.top);
  const clipBottom = Math.min(height, Math.max(telemetryGridRect.bottom, streamViewportRect.bottom) - bodyRect.top);
  const clipRect = {
    x: 0,
    y: round1(clipY),
    width: round1(width),
    height: round1(Math.max(0, clipBottom - clipY)),
  };

  const sourceByRunId = new Map<string, BridgeSourceInput>();
  for (const source of sources) {
    sourceByRunId.set(source.runId, source);
  }

  const syMin = telemetryGridRect.top - bodyRect.top + 8;
  const syMax = telemetryGridRect.bottom - bodyRect.top - 8;
  const links: BridgeLinkGeometry[] = [];

  for (const target of targets) {
    const source = sourceByRunId.get(target.runId);
    if (!source) continue;

    if (target.portY < streamViewportRect.top + 6 || target.portY > streamViewportRect.bottom - 6) {
      continue;
    }

    const sx = source.cardRect.right - bodyRect.left;
    const rawSy = source.cardRect.top + Math.min(source.cardRect.height * 0.48, 72) - bodyRect.top;
    const sy = clamp(rawSy, syMin, syMax);
    const clampedSource = Math.abs(sy - rawSy) > 1;

    const tx = target.rowRect.left - bodyRect.left - 8;
    const ty = target.portY - bodyRect.top;
    if (tx <= sx + 10) continue;

    const laneFrac = source.total > 1
      ? 0.34 + (source.index / (source.total - 1)) * 0.28
      : 0.48;
    const dx = Math.max(24, tx - sx);
    const c1x = sx + dx * laneFrac;
    const c2x = sx + dx * Math.min(0.84, laneFrac + 0.24);
    const pathD = `M${round1(sx)} ${round1(sy)} C${round1(c1x)} ${round1(sy)},${round1(c2x)} ${round1(ty)},${round1(tx)} ${round1(ty)}`;

    links.push({
      eventKey: target.eventKey,
      runId: target.runId,
      botId: source.botId,
      status: source.status,
      sx: round1(sx),
      sy: round1(sy),
      tx: round1(tx),
      ty: round1(ty),
      pathD,
      clampedSource,
      isLatestForRun: target.isLatestForRun,
      laneIndex: source.index,
    });
  }

  return {
    active: true,
    width: round1(width),
    height: round1(height),
    clipRect,
    links,
  };
}
