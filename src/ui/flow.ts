import type { BotRunRecord } from '../shared/types.ts';
import {
  collapseDuplicateToolUsage,
  compareRunTime,
  groupRunsByConversationOrRoot,
  resolveGroupProject,
  summarizeProjectTree,
  type ProjectRunTree,
} from '../shared/run-projects.ts';

export const normalizeDisplayTools = collapseDuplicateToolUsage;

export const COORDINATOR_ID = '__antigravity__';
export const SINK_ID = '__sink__';
export const STALL_IDLE_MS = 120_000;

export type TreeStatus = 'running' | 'completed' | 'failed' | 'cancelled';

export interface RunTree extends ProjectRunTree {
  runs: BotRunRecord[];
  botIds: string[];
  status: TreeStatus;
}

export function treeStatus(tree: ProjectRunTree): TreeStatus {
  if (tree.runningCount) return 'running';
  if (tree.abnormalCount) return 'failed';
  return tree.cancelledCount ? 'cancelled' : 'completed';
}

export function buildRunTrees(runs: BotRunRecord[]): RunTree[] {
  const trees = [...groupRunsByConversationOrRoot(runs)].map(([rootRunId, group]) => {
    group.sort((a, b) => compareRunTime(a.startedAt, b.startedAt) || (a.callDepth ?? 0) - (b.callDepth ?? 0));
    const summary = summarizeProjectTree(rootRunId, group, resolveGroupProject(rootRunId, group));
    return { ...summary, runs: group, botIds: [...new Set(group.map((run) => run.botId))], status: treeStatus(summary) };
  });
  return trees.sort((a, b) => compareRunTime(b.lastActivityAt, a.lastActivityAt));
}

export function computeBotInstanceLabels(runs: readonly BotRunRecord[]): Map<string, number> {
  const labels = new Map<string, number>();
  const byBot = new Map<string, BotRunRecord[]>();
  for (const run of runs) {
    const list = byBot.get(run.botId);
    if (list) list.push(run);
    else byBot.set(run.botId, [run]);
  }
  for (const botRuns of byBot.values()) {
    const instances = new Map<string, BotRunRecord[]>();
    for (const run of botRuns) {
      // Group hot-swap epochs sharing a slotId into one logical instance.
      const key = run.slotId || run.runId;
      const list = instances.get(key);
      if (list) list.push(run);
      else instances.set(key, [run]);
    }
    if (instances.size < 2) continue;
    const sorted = [...instances.values()]
      .map((group) => {
        const ordered = [...group].sort((a, b) =>
          compareRunTime(a.startedAt, b.startedAt) || (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0));
        return { group: ordered, first: ordered[0] };
      })
      .sort((a, b) =>
        compareRunTime(a.first.startedAt, b.first.startedAt)
        || (a.first.runId < b.first.runId ? -1 : a.first.runId > b.first.runId ? 1 : 0));
    sorted.forEach(({ group }, idx) => {
      const num = idx + 1;
      for (const run of group) labels.set(run.runId, num);
    });
  }
  return labels;
}

export function parentOf(run: BotRunRecord, tree: RunTree): string {
  return run.parentRunId && tree.runs.some((parent) => parent.runId === run.parentRunId)
    ? run.parentRunId : COORDINATOR_ID;
}

export function isStalled(run: BotRunRecord, _nowMs?: number): boolean {
  return run.status === 'running' && (run.alive === false || (run.idleMs ?? 0) >= STALL_IDLE_MS);
}

export type FlowEdgeKind = 'dispatch' | 'return' | 'context' | 'read' | 'sink';

export interface FlowLayout {
  width: number;
  height: number;
  scale: number;
  nodeWidth: number;
  compact: boolean;
  coordinator: { x: number; y: number; radius: number };
  nodes: Array<{
    run: BotRunRecord;
    index: number;
    column: number;
    x: number;
    y: number;
    parentId: string;
    stalled: boolean;
  }>;
  edges: Array<{
    fromId: string;
    toId: string;
    botId: string;
    active: boolean;
    kind: FlowEdgeKind;
    bidirectional?: boolean;
    outcome?: 'running' | 'completed' | 'failed' | 'cancelled';
  }>;
  sink: { x: number; y: number; radius: number; status: TreeStatus };
}

export function layoutRunTree(
  tree: RunTree,
  opts?: { colWidth?: number; rowHeight?: number; containerWidth?: number; containerHeight?: number; expanded?: boolean },
): FlowLayout {
  const expanded = Boolean(opts?.expanded);
  const {
    colWidth = expanded ? 286 : 218,
    rowHeight = expanded ? 156 : 86,
    containerWidth = 0,
    containerHeight = 0,
  } = opts ?? {};
  const columnSizes = new Map<number, number>();
  const nodes = tree.runs.map((run, i) => {
    const column = (run.callDepth ?? 0) + 1;
    columnSizes.set(column, (columnSizes.get(column) ?? 0) + 1);
    return {
      run, index: i + 1, column, x: (column + 0.5) * colWidth, y: 0,
      parentId: parentOf(run, tree), stalled: isStalled(run),
    };
  });
  const maxRows = Math.max(1, ...columnSizes.values());
  let height = containerHeight > 0
    ? Math.max(156, maxRows * rowHeight + Math.max(36, Math.min(54, Math.round(rowHeight * 0.34))) * 2)
    : (maxRows + 1) * rowHeight;
  const maxColumn = Math.max(0, ...columnSizes.keys());
  let width = (maxColumn + 2) * colWidth;
  let nodeWidth = expanded ? Math.min(244, colWidth - 28) : Math.min(186, colWidth - 20);
  let compact = false;
  const coordinator = { x: colWidth / 2, y: height / 2, radius: 32 };
  const sink = { x: (maxColumn + 1.5) * colWidth, y: height / 2, radius: 29, status: tree.status };

  if (containerWidth > 0) {
    const cw = Math.floor(containerWidth);
    const colCount = Math.max(1, maxColumn);
    const compactAnchors = expanded ? false : (cw < 720 || cw < (colCount + 2) * 200);
    const leftPad = compactAnchors ? 24 : 28;
    const rightPad = compactAnchors ? 16 : 22;
    coordinator.radius = compactAnchors ? 25 : 32;
    sink.radius = compactAnchors ? 23 : 29;
    const nodeStart = leftPad + 2 * coordinator.radius;
    const avail = cw - (nodeStart + 2 * sink.radius + rightPad);
    const gapCount = colCount + 1;
    const minGap = expanded ? 28 : 18;
    const maxGap = 96;
    const minNodeWidth = expanded ? 212 : 114;
    const maxNodeWidth = expanded ? 248 : 186;
    const fullNodeGap = (avail - colCount * maxNodeWidth) / gapCount;
    let gap: number;
    if (fullNodeGap >= 32) {
      nodeWidth = maxNodeWidth;
      gap = Math.min(maxGap, fullNodeGap);
    } else {
      const targetGap = Math.max(minGap, Math.min(32, Math.floor((avail * 0.21) / gapCount)));
      nodeWidth = Math.max(minNodeWidth, Math.min(maxNodeWidth, Math.floor((avail - gapCount * targetGap) / colCount)));
      gap = Math.max(minGap, (avail - colCount * nodeWidth) / gapCount);
    }
    compact = expanded ? false : (nodeWidth < 164 || coordinator.radius < 30);

    const sinkX = nodeStart + colCount * nodeWidth + gapCount * gap + sink.radius;
    const rawWidth = Math.ceil(sinkX + sink.radius + rightPad);
    width = Math.max(cw, rawWidth);
    const offset = (width - rawWidth) / 2;
    coordinator.x = leftPad + coordinator.radius + offset;
    sink.x = sinkX + offset;
    for (const node of nodes) {
      node.x = nodeStart + gap * node.column + nodeWidth * (node.column - 0.5) + offset;
    }
  }

  // Assign vertical row positions column-by-column so child nodes group with their parent row.
  const rowByNodeId = new Map<string, number>();
  for (let col = 1; col <= maxColumn; col++) {
    const colNodes = nodes.filter((node) => node.column === col);
    if (colNodes.length === 0) continue;
    if (col > 1) {
      colNodes.sort((a, b) => {
        const ra = rowByNodeId.get(a.parentId) ?? Number.MAX_SAFE_INTEGER;
        const rb = rowByNodeId.get(b.parentId) ?? Number.MAX_SAFE_INTEGER;
        return ra - rb || a.index - b.index;
      });
    }
    colNodes.forEach((node, row) => {
      node.y = height / 2 + (row - (colNodes.length - 1) / 2) * rowHeight;
      rowByNodeId.set(node.run.runId, row);
    });
  }

  const runIds = new Set(nodes.map((node) => node.run.runId));
  const runById = new Map(nodes.map((node) => [node.run.runId, node.run]));
  const columnById = new Map<string, number>([
    [COORDINATOR_ID, 0],
    [SINK_ID, maxColumn + 1],
    ...nodes.map((node) => [node.run.runId, node.column] as const),
  ]);
  const returnKeys = new Set<string>();
  const returnEdges: FlowLayout['edges'] = [];
  const contextPairs = new Set<string>();
  const peerEdges: FlowLayout['edges'] = [];

  for (const { run, parentId } of nodes) {
    const supersededInTree = Boolean(run.supersededByRunId && runIds.has(run.supersededByRunId));
    const hasReturn = !supersededInTree && (
      Boolean(run.handoff)
      || run.status === 'completed'
      || run.status === 'failed'
      || run.status === 'timeout'
      || run.status === 'denied'
    );
    if (hasReturn) {
      const isFailedReturn = run.status === 'failed'
        || run.status === 'timeout'
        || run.status === 'denied'
        || run.handoff?.status === 'failed';
      const outcome: 'completed' | 'failed' = isFailedReturn ? 'failed' : 'completed';
      returnKeys.add(`${parentId}->${run.runId}`);
      returnEdges.push({
        fromId: run.runId,
        toId: parentId,
        botId: run.botId,
        active: true,
        kind: 'return',
        bidirectional: true,
        outcome,
      });
    }

    for (const srcId of run.fromRunIds ?? []) {
      if (srcId === run.runId || srcId === parentId || !runIds.has(srcId)) continue;
      const pairKey = `${srcId}->${run.runId}`;
      if (contextPairs.has(pairKey)) continue;
      contextPairs.add(pairKey);
      peerEdges.push({
        fromId: srcId,
        toId: run.runId,
        botId: runById.get(srcId)?.botId ?? run.botId,
        active: true,
        kind: 'context',
      });
    }

    const readSeen = new Set<string>();
    for (const targetId of run.peerReadRunIds ?? []) {
      if (targetId === run.runId || readSeen.has(targetId) || !runIds.has(targetId)) continue;
      readSeen.add(targetId);
      peerEdges.push({
        fromId: targetId,
        toId: run.runId,
        botId: runById.get(targetId)?.botId ?? run.botId,
        active: true,
        kind: 'read',
      });
    }
  }

  const edges: FlowLayout['edges'] = nodes.map(({ run, parentId }) => {
    const outcome: 'running' | 'completed' | 'failed' | 'cancelled' = run.status === 'running'
      ? 'running'
      : run.status === 'completed'
        ? 'completed'
        : run.status === 'cancelled'
          ? 'cancelled'
          : 'failed';
    const bidirectional = returnKeys.has(`${parentId}->${run.runId}`);
    return {
      fromId: parentId,
      toId: run.runId,
      botId: run.botId,
      active: run.status === 'running',
      kind: 'dispatch',
      ...(bidirectional ? { bidirectional: true } : {}),
      outcome,
    };
  });
  edges.push(...returnEdges, ...peerEdges);

  const parents = new Set(nodes.map((node) => node.parentId));
  for (const { run } of nodes) {
    if (!parents.has(run.runId)) {
      edges.push({ fromId: run.runId, toId: SINK_ID, botId: run.botId, active: tree.status === 'running', kind: 'sink' });
    }
  }

  let maxTopSkip = 0;
  let maxBottomSkip = 0;
  const maxColCount = maxColumn;
  if (maxColCount >= 2) {
    let skipCount = 0;
    for (const edge of edges) {
      if (edge.kind === 'sink' && containerHeight <= 0) continue;
      const colFrom = columnById.get(edge.fromId);
      const colTo = columnById.get(edge.toId);
      if (colFrom !== undefined && colTo !== undefined && Math.abs(colFrom - colTo) >= 2) {
        skipCount += 1;
      }
    }
    if (skipCount > 0) {
      maxTopSkip = Math.min(3, skipCount);
      maxBottomSkip = Math.min(3, skipCount);
    }
  }
  if (maxTopSkip > 0 || maxBottomSkip > 0) {
    const bypassPad = 34 + Math.max(0, Math.max(maxTopSkip, maxBottomSkip) - 1) * 14;
    height += bypassPad * 2;
    coordinator.y += bypassPad;
    sink.y += bypassPad;
    for (const node of nodes) {
      node.y += bypassPad;
    }
  }

  const sx = containerWidth > 0 && width > containerWidth ? (containerWidth - 8) / width : 1;
  const sy = containerHeight > 0 && height > containerHeight ? (containerHeight - 8) / height : 1;
  const scale = sx < 1 || sy < 1 ? Math.max(0.42, Math.min(1, sx, sy)) : 1;

  return { width, height, scale, nodeWidth, compact, coordinator, nodes, edges, sink };
}

export interface FlowEvent {
  at: string;
  runId: string;
  botId: string;
  kind: 'start' | 'done' | 'failed';
  text: string;
}

export function treeEvents(tree: RunTree, botNames?: ReadonlyMap<string, string>): FlowEvent[] {
  const events: FlowEvent[] = [];
  const runById = new Map(tree.runs.map((run) => [run.runId, run]));
  const nameByBotId = new Map(tree.runs.filter((run) => run.botName.trim()).map((run) => [run.botId, run.botName.trim()]));
  const labelOf = (botId: string, fallbackName?: string): string =>
    botNames?.get(botId)?.trim() || fallbackName?.trim() || nameByBotId.get(botId) || botId;
  for (const run of tree.runs) {
    const parentRun = run.parentRunId ? runById.get(run.parentRunId) : undefined;
    const parentLabel = parentRun ? labelOf(parentRun.botId, parentRun.botName)
      : run.callerBotId ? labelOf(run.callerBotId) : 'Antigravity';
    const { runId, botId } = run;
    const targetLabel = labelOf(botId, run.botName);
    events.push({ at: run.startedAt, runId, botId, kind: 'start', text: `${parentLabel} → ${targetLabel}` });
    if (run.status !== 'running') {
      const text = run.handoff?.summary || run.error || run.botName;
      events.push({
        at: run.finishedAt ?? run.lastActivityAt ?? run.startedAt,
        runId,
        botId,
        kind: run.status === 'completed' ? 'done' : 'failed',
        text: Array.from(text).slice(0, 120).join(''),
      });
    }
  }
  return events.sort((a, b) => compareRunTime(a.at, b.at));
}

export function formatTokenCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return '0';
  if (count < 1_000) return String(Math.round(count));
  if (count < 1_000_000) return `${(count / 1_000).toFixed(count < 10_000 ? 1 : 1)}k`;
  return `${(count / 1_000_000).toFixed(2)}M`;
}

export function aggregateTreeTelemetry(runs: readonly BotRunRecord[]): {
  totalTokens: number;
  hasUsage: boolean;
  totalToolCalls: number;
  totalSteps: number;
  hasSteps: boolean;
  throughSeq: number;
} {
  let totalTokens = 0;
  let hasUsage = false;
  let totalToolCalls = 0;
  let totalSteps = 0;
  let hasSteps = false;
  let throughSeq = 0;
  for (const run of runs) {
    const tel = run.telemetry;
    if (!tel) continue;
    if (tel.usage) {
      hasUsage = true;
      totalTokens += tel.usage.totalTokens;
    }
    if (tel.steps) {
      hasSteps = true;
      totalSteps += tel.steps.value;
    }
    totalToolCalls += tel.totalToolCalls;
    if (tel.throughSeq > throughSeq) throughSeq = tel.throughSeq;
  }
  return { totalTokens, hasUsage, totalToolCalls, totalSteps, hasSteps, throughSeq };
}

export interface PopoverRect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function clampPopoverCoord(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

export function clampPopoverPosition(
  pos: { left: number; top: number },
  bounds: { stageWidth: number; maxBottom: number; popoverWidth: number; popoverHeight: number; pad?: number },
): { left: number; top: number } {
  const pad = bounds.pad ?? 10;
  const maxLeft = Math.max(pad, bounds.stageWidth - bounds.popoverWidth - pad);
  const maxTop = Math.max(pad, bounds.maxBottom - bounds.popoverHeight - pad);
  return {
    left: Math.round(clampPopoverCoord(pos.left, pad, maxLeft)),
    top: Math.round(clampPopoverCoord(pos.top, pad, maxTop)),
  };
}

export function computeAnchoredPopoverPosition(input: {
  stageWidth: number;
  stageHeight: number;
  maxBottom?: number;
  nodeRect: PopoverRect;
  popoverWidth: number;
  popoverHeight: number;
  gap?: number;
  pad?: number;
}): { left: number; top: number; side: 'right' | 'left' | 'clamped' } {
  const gap = input.gap ?? 12;
  const pad = input.pad ?? 10;
  const maxBottom = Math.max(input.stageHeight, input.maxBottom ?? input.stageHeight);
  const rightCandidate = input.nodeRect.right + gap;
  const leftCandidate = input.nodeRect.left - gap - input.popoverWidth;

  let rawLeft: number;
  let side: 'right' | 'left' | 'clamped';
  if (rightCandidate + input.popoverWidth <= input.stageWidth - pad) {
    rawLeft = rightCandidate;
    side = 'right';
  } else if (leftCandidate >= pad) {
    rawLeft = leftCandidate;
    side = 'left';
  } else {
    rawLeft = input.stageWidth - input.nodeRect.right >= input.nodeRect.left ? rightCandidate : leftCandidate;
    side = 'clamped';
  }

  const clamped = clampPopoverPosition(
    { left: rawLeft, top: input.nodeRect.top - 8 },
    {
      stageWidth: input.stageWidth,
      maxBottom,
      popoverWidth: input.popoverWidth,
      popoverHeight: input.popoverHeight,
      pad,
    },
  );
  return { ...clamped, side };
}
