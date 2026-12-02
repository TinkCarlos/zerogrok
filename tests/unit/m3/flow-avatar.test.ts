import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { BotRunRecord } from '../../../src/shared/types.ts';
import { assignAvatarSlots, avatarSpec, AVATAR_SLOT_COUNT, slotForUnknown } from '../../../src/ui/avatar.ts';
import {
  buildRunTrees, computeBotInstanceLabels, COORDINATOR_ID, isStalled, layoutRunTree, normalizeDisplayTools, parentOf, SINK_ID, STALL_IDLE_MS, treeEvents,
} from '../../../src/ui/flow.ts';

function at(minute: number): string {
  return new Date(Date.UTC(2026, 10, 28, 12, minute)).toISOString();
}

function run(runId: string, botId: string, startedAt: string, fields: Partial<BotRunRecord> = {}): BotRunRecord {
  return {
    runId, botId, startedAt, botName: botId, agent: 'codex', permissionMode: 'full', cwd: '/tmp',
    task: '', status: 'completed', exitCode: 0, output: '', commandPreview: '', ...fields,
  };
}

test('groups persisted runs, orders by activity, and lays out three depths and truncated parents', () => {
  const root = run('r1', 'web', at(0), { finishedAt: at(7) });
  const child = run('r2', 'qa', at(1), {
    rootRunId: 'r1', parentRunId: 'r1', callDepth: 1, callerBotId: 'web', status: 'timeout',
    finishedAt: at(5), error: 'Time limit',
  });
  const grandchild = run('r3', 'browser', at(2), {
    rootRunId: 'r1', parentRunId: 'r2', callDepth: 2, callerBotId: 'qa',
    status: 'running', alive: true, idleMs: STALL_IDLE_MS, lastActivityAt: at(9),
  });
  const sibling = run('r4', 'web', at(3), {
    rootRunId: 'r1', parentRunId: 'r1', callDepth: 1, callerBotId: 'web', finishedAt: at(6),
  });
  const orphan = run('r5', 'docs', at(4), {
    rootRunId: 'hidden-root', parentRunId: 'hidden-parent', callDepth: 2, callerBotId: 'writer',
    status: 'denied', finishedAt: at(8),
  });
  const input = [orphan, sibling, grandchild, child, root];
  const [tree, truncated] = buildRunTrees(input);

  assert.deepEqual(input.map((item) => item.runId), ['r5', 'r4', 'r3', 'r2', 'r1']);
  assert.deepEqual(tree.runs, [root, child, grandchild, sibling]);
  assert.deepEqual(tree.botIds, ['web', 'qa', 'browser']);
  assert.equal(tree.rootRunId, 'r1');
  assert.equal(tree.startedAt, at(0));
  assert.equal(tree.lastActivityAt, at(9));
  assert.equal(tree.status, 'running');
  assert.equal(truncated.rootRunId, 'hidden-root');
  assert.equal(truncated.lastActivityAt, at(8));
  assert.equal(truncated.status, 'failed');
  assert.equal(parentOf(root, tree), COORDINATOR_ID);
  assert.equal(parentOf(grandchild, tree), 'r2');
  assert.equal(parentOf(orphan, truncated), COORDINATOR_ID);
  assert.equal(buildRunTrees([root, sibling])[0].status, 'completed');
  for (const status of ['failed', 'denied', 'timeout', 'cancelled'] as const) {
    assert.equal(buildRunTrees([{ ...root, status }])[0].status, status === 'cancelled' ? 'cancelled' : 'failed');
  }

  const layout = layoutRunTree(tree, { colWidth: 200, rowHeight: 80 });
  assert.deepEqual(layout.nodes.map((node) => [node.index, node.column]), [[1, 1], [2, 2], [3, 3], [4, 2]]);
  assert.equal(layout.nodes[3].y - layout.nodes[1].y, 80);
  assert.equal((layout.nodes[1].y + layout.nodes[3].y) / 2, layout.coordinator.y);
  assert.equal(layout.sink.x - layout.nodes[2].x, 200);
  assert.equal(layout.sink.status, 'running');
  assert.deepEqual(layout.edges.filter((edge) => edge.toId === SINK_ID).map((edge) => edge.fromId), ['r3', 'r4']);
  assert.deepEqual(layout.edges.find((edge) => edge.kind === 'dispatch' && edge.toId === 'r3'), {
    fromId: 'r2', toId: 'r3', botId: 'browser', active: true, kind: 'dispatch', outcome: 'running',
  });
  assert.equal(layout.nodes[2].stalled, true);
  assert.equal(layoutRunTree(truncated).edges[0].fromId, COORDINATOR_ID);
  assert.equal(layout.nodeWidth, 180);
  assert.equal(layout.compact, false);
  assert.equal(layout.coordinator.radius, 32);
  assert.equal(layout.sink.radius, 29);
  assert.deepEqual(layoutRunTree(tree, { containerWidth: 0 }), layoutRunTree(tree));
});

test('fits up to three hops in a 566px container and preserves room for deeper flows', () => {
  const runs = Array.from({ length: 4 }, (_, depth) => run(`r${depth}`, `bot-${depth}`, at(depth), {
    rootRunId: 'r0', parentRunId: depth ? `r${depth - 1}` : undefined, callDepth: depth,
  }));
  for (const depth of [1, 2, 3, 4]) {
    const [tree] = buildRunTrees(runs.slice(0, depth));
    const { width, nodeWidth, compact, coordinator, nodes, sink } = layoutRunTree(tree, { containerWidth: 566 });
    assert.equal(width <= 566, depth <= 3);
    assert.ok(compact && nodeWidth >= 114 && nodeWidth <= 186);
    assert.ok(coordinator.x - coordinator.radius >= 0);
    assert.ok(sink.x + sink.radius <= width);

    const points = [coordinator, ...nodes.map(({ x }) => ({ x, radius: nodeWidth / 2 })), sink];
    for (let i = 1; i < points.length; i++) {
      const from = points[i - 1];
      const to = points[i];
      assert.ok(to.x - to.radius - (from.x + from.radius) >= 18);
    }
  }

  const wide = layoutRunTree(buildRunTrees(runs.slice(0, 1))[0], { containerWidth: 1000 });
  assert.equal(wide.width, 1000);
  assert.equal(wide.nodeWidth, 186);
  assert.equal(wide.compact, false);
  assert.equal(wide.nodes[0].x - wide.nodeWidth / 2 - (wide.coordinator.x + wide.coordinator.radius), 96);
});

test('lays out expanded wide-viewport cards with wider nodes, taller rows, and non-overlapping gaps', () => {
  const runs = [
    run('r0', 'lead', at(0)),
    run('r1', 'web', at(1), { rootRunId: 'r0', parentRunId: 'r0', callDepth: 1 }),
    run('r2', 'qa', at(2), { rootRunId: 'r0', parentRunId: 'r0', callDepth: 1 }),
    run('r3', 'ops', at(3), { rootRunId: 'r0', parentRunId: 'r1', callDepth: 2 }),
  ];
  const [tree] = buildRunTrees(runs);
  const expanded = layoutRunTree(tree, { containerWidth: 1080, expanded: true });
  assert.equal(expanded.compact, false);
  assert.ok(expanded.nodeWidth >= 212 && expanded.nodeWidth <= 248);
  assert.equal(expanded.coordinator.radius, 32);
  assert.equal(expanded.sink.radius, 29);
  assert.equal(expanded.height, 3 * 156);
  assert.equal(expanded.nodes[2].y - expanded.nodes[1].y, 156);
  assert.ok(expanded.coordinator.x - expanded.coordinator.radius >= 0);
  assert.ok(expanded.sink.x + expanded.sink.radius <= expanded.width);

  const byCol = [1, 2, 3].map((col) => expanded.nodes.find((n) => n.column === col)!);
  const points = [expanded.coordinator, ...byCol.map(({ x }) => ({ x, radius: expanded.nodeWidth / 2 })), expanded.sink];
  for (let i = 1; i < points.length; i++) {
    assert.ok(points[i].x - points[i].radius - (points[i - 1].x + points[i - 1].radius) >= 28);
  }
});

test('detects stalls at the idle boundary and presents chronological, bounded handoff text', () => {
  const root = run('r1', 'web', at(0), {
    finishedAt: at(3),
    handoff: { status: 'done', summary: '🤖'.repeat(121), artifacts: [], evidence: [], source: 'mcp_tool' },
  });
  const child = run('r2', 'qa', at(1), {
    rootRunId: 'r1', parentRunId: 'r1', status: 'failed', finishedAt: at(2), error: 'Broken',
  });
  const running = { ...root, status: 'running' as const };
  assert.equal(isStalled(running), false);
  assert.equal(isStalled({ ...running, idleMs: STALL_IDLE_MS - 1 }), false);
  assert.equal(isStalled({ ...running, idleMs: STALL_IDLE_MS }), true);
  assert.equal(isStalled({ ...running, alive: false }), true);
  assert.equal(isStalled({ ...root, idleMs: STALL_IDLE_MS, alive: false }), false);
  assert.deepEqual(treeEvents(buildRunTrees([child, root])[0]), [
    { at: at(0), runId: 'r1', botId: 'web', kind: 'start', text: 'Antigravity → web' },
    { at: at(1), runId: 'r2', botId: 'qa', kind: 'start', text: 'web → qa' },
    { at: at(2), runId: 'r2', botId: 'qa', kind: 'failed', text: 'Broken' },
    { at: at(3), runId: 'r1', botId: 'web', kind: 'done', text: '🤖'.repeat(120) },
  ]);
});

test('uses configured and stored display names for start events, including missing parent runs', () => {
  const [tree] = buildRunTrees([
    run('r1', 'web', at(0), { botName: '旧开发名' }),
    run('r2', 'qa', at(1), { rootRunId: 'r1', parentRunId: 'r1', botName: ' 测试 Bot ' }),
    run('r3', 'docs', at(2), { rootRunId: 'r1', parentRunId: 'missing', callerBotId: 'qa', botName: '文档专家' }),
    run('r4', 'ops', at(3), { rootRunId: 'r1', parentRunId: 'missing', callerBotId: 'reviewer', botName: '运维专家' }),
    run('r5', 'unknown', at(4), { rootRunId: 'r1', callerBotId: 'missing-bot', botName: ' ' }),
  ]);
  const botNames = new Map([['web', ' 开发专家 '], ['qa', ' '], ['reviewer', '代码评审专家']]);
  assert.deepEqual(treeEvents(tree, botNames).filter((event) => event.kind === 'start')
    .map(({ botId, text }) => [botId, text]), [
    ['web', 'Antigravity → 开发专家'],
    ['qa', '开发专家 → 测试 Bot'],
    ['docs', '测试 Bot → 文档专家'],
    ['ops', '代码评审专家 → 运维专家'],
    ['unknown', 'missing-bot → unknown'],
  ]);
});

test('assigns distinct deterministic avatar slots despite hash collisions and preserves older assignments', () => {
  assert.equal(AVATAR_SLOT_COUNT, 144);
  const candidates = Array.from({ length: AVATAR_SLOT_COUNT + 1 }, (_, i) => `bot-${i}`);
  const seen = new Map<number, string>();
  for (const id of candidates) {
    const slot = slotForUnknown(id);
    if (seen.has(slot)) break;
    seen.set(slot, id);
  }
  const later = candidates[seen.size];
  const earlier = seen.get(slotForUnknown(later))!;
  assert.notEqual(earlier, later);
  assert.equal(slotForUnknown(earlier), slotForUnknown(later));

  const bots = [later, earlier, ...candidates.filter((id) => id !== earlier && id !== later).slice(0, 10)]
    .map((id, i) => ({ id, createdAt: at(i < 2 ? 0 : i) }));
  const slots = assignAvatarSlots(bots);
  assert.equal(new Set(slots.values()).size, 12);
  assert.equal(slots.get([earlier, later].sort()[0]), slotForUnknown(later));
  assert.deepEqual(assignAvatarSlots([...bots].reverse()), slots);
  const after = assignAvatarSlots([...bots, { id: 'new-bot', createdAt: at(12) }]);
  for (const [id, slot] of slots) assert.equal(after.get(id), slot);
  assert.equal(new Set(after.values()).size, 13);

  const specs = Array.from({ length: AVATAR_SLOT_COUNT }, (_, slot) => avatarSpec(slot));
  assert.equal(new Set(specs.map(({ palette, shape, eyes }) => JSON.stringify([palette, shape, eyes]))).size, 144);
  assert.ok(specs.every(({ palette }) => palette.light.body !== palette.dark.body));
});

test('ignores superseded epoch runs in treeStatus when replacement exists and collapses duplicate tool aliases', () => {
  const ep1 = run('r-ep1', 'codex-impl', at(0), {
    status: 'cancelled',
    exitCode: null,
    slotId: 'slot-1',
    slotEpoch: 1,
    supersededByRunId: 'r-ep2',
  });
  const ep2 = run('r-ep2', 'codex-impl', at(1), {
    rootRunId: 'r-ep1',
    status: 'completed',
    exitCode: 0,
    slotId: 'slot-1',
    slotEpoch: 2,
  });
  const [completedTree] = buildRunTrees([ep1, ep2]);
  assert.equal(completedTree.status, 'completed');
  assert.equal(completedTree.cancelledCount, 0);
  assert.equal(completedTree.abnormalCount, 0);
  assert.equal(layoutRunTree(completedTree).sink.status, 'completed');

  const ep1Failed = { ...ep1, status: 'failed' as const };
  const [recoveredTree] = buildRunTrees([ep1Failed, ep2]);
  assert.equal(recoveredTree.status, 'completed');
  assert.equal(recoveredTree.abnormalCount, 0);

  const [missingReplacementTree] = buildRunTrees([{ ...ep1, supersededByRunId: 'missing-ep2' }]);
  assert.equal(missingReplacementTree.status, 'cancelled');
  assert.equal(missingReplacementTree.cancelledCount, 1);

  const [finalCancelledTree] = buildRunTrees([ep1, { ...ep2, status: 'cancelled' }]);
  assert.equal(finalCancelledTree.status, 'cancelled');

  const collapsed = normalizeDisplayTools([
    { name: 'command_execution', count: 2, running: 0, errors: 0 },
    { name: 'zerogrok:submit_handoff', count: 1, running: 0, errors: 0 },
    { name: 'bash', count: 2, running: 0, errors: 1 },
    { name: 'submit_handoff', count: 1, running: 0, errors: 0 },
  ]);
  assert.deepEqual(collapsed, [
    { name: 'bash', count: 2, running: 0, errors: 1 },
    { name: 'submit_handoff', count: 1, running: 0, errors: 0 },
  ]);
});

test('computes 2D auto-fit scale for tall/wide trees and emits bidirectional & peer lineage edges without superseded false returns', () => {
  const lead = run('r-lead', 'lead', at(0), {
    status: 'completed',
    finishedAt: at(6),
    handoff: { status: 'done', summary: 'All done', artifacts: [], evidence: [], source: 'mcp_tool' },
    peerReadRunIds: ['r-ep2', 'r-lead', 'missing-run'],
  });
  const ep1 = run('r-ep1', 'worker-a', at(1), {
    rootRunId: 'r-lead',
    parentRunId: 'r-lead',
    callDepth: 1,
    status: 'cancelled',
    supersededByRunId: 'r-ep2',
    finishedAt: at(2),
  });
  const ep2 = run('r-ep2', 'worker-a', at(2), {
    rootRunId: 'r-lead',
    parentRunId: 'r-lead',
    callDepth: 1,
    status: 'completed',
    slotEpoch: 2,
    finishedAt: at(4),
    handoff: { status: 'done', summary: 'Epoch 2 ok', artifacts: [], evidence: [], source: 'mcp_tool' },
  });
  const peerB = run('r-peer-b', 'worker-b', at(3), {
    rootRunId: 'r-lead',
    parentRunId: 'r-lead',
    callDepth: 1,
    status: 'failed',
    error: 'boom',
    handoff: { status: 'partial', summary: 'Midpoint', artifacts: [], evidence: [], source: 'mcp_tool' },
    fromRunIds: ['r-ep2', 'r-peer-b', 'r-lead'],
    finishedAt: at(5),
  });
  const peerC = run('r-peer-c', 'worker-c', at(4), {
    rootRunId: 'r-lead',
    parentRunId: 'r-lead',
    callDepth: 1,
    status: 'running',
  });

  const [tree] = buildRunTrees([lead, ep1, ep2, peerB, peerC]);
  const unscaled = layoutRunTree(tree, { rowHeight: 104 });
  assert.equal(unscaled.scale, 1);

  const scaled = layoutRunTree(tree, { rowHeight: 104, containerWidth: 960, containerHeight: 240 });
  assert.ok(scaled.scale < 1 && scaled.scale >= 0.42, `Expected scale < 1 and >= 0.42, got ${scaled.scale}`);
  assert.ok(scaled.height * scaled.scale <= 240);

  // Return edges: lead -> coordinator, ep2 -> lead, peerB -> lead (failed), NO return for superseded ep1 or running peerC
  const returns = scaled.edges.filter((e) => e.kind === 'return');
  assert.deepEqual(
    returns.map((e) => `${e.fromId}->${e.toId}:${e.outcome}`),
    [
      `r-lead->${COORDINATOR_ID}:completed`,
      'r-ep2->r-lead:completed',
      'r-peer-b->r-lead:failed',
    ],
  );
  assert.equal(scaled.edges.find((e) => e.kind === 'dispatch' && e.toId === 'r-ep2')?.bidirectional, true);
  assert.equal(scaled.edges.find((e) => e.kind === 'dispatch' && e.toId === 'r-ep1')?.bidirectional, undefined);
  assert.equal(scaled.edges.find((e) => e.kind === 'dispatch' && e.toId === 'r-peer-c')?.bidirectional, undefined);

  // Peer context & read edges (exclude self, parentId, and out-of-tree IDs) carry sender botId
  assert.deepEqual(
    scaled.edges.filter((e) => e.kind === 'context').map((e) => `${e.fromId}->${e.toId}:${e.botId}`),
    ['r-ep2->r-peer-b:worker-a'],
  );
  assert.deepEqual(
    scaled.edges.filter((e) => e.kind === 'read').map((e) => `${e.fromId}->${e.toId}:${e.botId}`),
    ['r-ep2->r-lead:worker-a'],
  );

  // Skip-column edge (col 2 -> col 0 coordinator via missing intermediate parent) adds outer bypass headroom
  const baseNoSkip = layoutRunTree(buildRunTrees([
    run('p1', 'lead', at(0), { status: 'completed', finishedAt: at(2) }),
    run('p2', 'qa', at(1), { rootRunId: 'p1', parentRunId: 'p1', callDepth: 1, status: 'completed', finishedAt: at(3) }),
  ])[0], { rowHeight: 104, containerWidth: 960, containerHeight: 340 });
  const withSkip = layoutRunTree(buildRunTrees([
    run('p1', 'lead', at(0), { status: 'completed', finishedAt: at(2) }),
    run('p2', 'qa', at(1), { rootRunId: 'p1', parentRunId: 'p1', callDepth: 1, status: 'completed', finishedAt: at(3) }),
    run('p3', 'ops', at(2), { rootRunId: 'p1', parentRunId: undefined, callDepth: 2, status: 'completed', finishedAt: at(4) }),
  ])[0], { rowHeight: 104, containerWidth: 960, containerHeight: 340 });
  assert.ok(withSkip.height > baseNoSkip.height, 'Skip-column edge reserves outer bypass corridor headroom');
  assert.ok(withSkip.coordinator.y > baseNoSkip.coordinator.y, 'Bypass headroom shifts node center downward symmetrically');
});

test('computeBotInstanceLabels omits single/hot-swapped slots and numbers >=2 logical instances chronologically', () => {
  const solo = [run('s1', 'solo', at(0))];
  assert.equal(computeBotInstanceLabels(solo).size, 0);

  const singleHotSwap = [
    run('hs1', 'coder', at(0), { slotId: 'slot-hs', slotEpoch: 1, supersededByRunId: 'hs2' }),
    run('hs2', 'coder', at(1), { slotId: 'slot-hs', slotEpoch: 2 }),
  ];
  assert.equal(computeBotInstanceLabels(singleHotSwap).size, 0);

  const multi = [
    run('w-b', 'worker', at(3), { slotId: 'slot-b' }),
    run('w-a-ep2', 'worker', at(2), { slotId: 'slot-a', slotEpoch: 2 }),
    run('w-a-ep1', 'worker', at(1), { slotId: 'slot-a', slotEpoch: 1, supersededByRunId: 'w-a-ep2' }),
    run('w-c-noslot', 'worker', at(3)),
    run('other', 'reviewer', at(0)),
  ];
  const labels = computeBotInstanceLabels(multi);
  assert.equal(labels.get('w-a-ep1'), 1);
  assert.equal(labels.get('w-a-ep2'), 1);
  assert.equal(labels.get('w-b'), 2);
  assert.equal(labels.get('w-c-noslot'), 3);
  assert.equal(labels.has('other'), false);
});

test('groups multiple root runs sharing conversationId into one RunTree under primary project and orders children by parent row', () => {
  const runs: BotRunRecord[] = [
    run('root-a', 'backend', at(0), { conversationId: 'conv-same-1', projectId: '/ws/main', cwd: '/ws/main' }),
    run('child-a1', 'qa', at(1), {
      conversationId: 'conv-same-1', rootRunId: 'root-a', parentRunId: 'root-a', callDepth: 1,
      projectId: '/ws/main', cwd: '/ws/main',
    }),
    run('root-b', 'desktop', at(2), { conversationId: 'conv-same-1', projectId: '/ws/scratch', cwd: '/ws/scratch' }),
    run('child-b1', 'reviewer', at(3), {
      conversationId: 'conv-same-1', rootRunId: 'root-b', parentRunId: 'root-b', callDepth: 1,
      projectId: '/ws/scratch', cwd: '/ws/scratch',
    }),
    run('child-a2', 'ops', at(4), {
      conversationId: 'conv-same-1', rootRunId: 'root-a', parentRunId: 'root-a', callDepth: 1,
      projectId: '/ws/main', cwd: '/ws/main',
    }),
  ];
  const trees = buildRunTrees(runs);
  assert.equal(trees.length, 1);
  const tree = trees[0];
  assert.equal(tree.rootRunId, 'conv:conv-same-1');
  assert.equal(tree.conversationId, 'conv-same-1');
  assert.deepEqual(tree.rootRunIds, ['root-a', 'root-b']);
  assert.equal(tree.projectId, '/ws/main', 'Primary project picks /ws/main (3 nodes vs 2 nodes)');
  assert.equal(tree.nodeCount, 5);

  const layout = layoutRunTree(tree, { containerWidth: 960, containerHeight: 380 });
  const yById = new Map(layout.nodes.map((n) => [n.run.runId, n.y]));
  assert.ok(yById.get('root-a')! < yById.get('root-b')!);
  assert.ok(yById.get('child-a1')! < yById.get('child-b1')!);
  assert.ok(yById.get('child-a2')! < yById.get('child-b1')!, 'root-a children group above root-b child to avoid crossings');
});
