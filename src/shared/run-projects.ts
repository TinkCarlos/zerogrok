import type { BotRunRecord, RunToolUsage } from './types.ts';

export const ALL_PROJECTS = '__all__';
export const UNATTRIBUTED_PROJECT = '__unattributed__';
export const CONVERSATION_GROUP_PREFIX = 'conv:';

export function conversationGroupId(conversationId: string): string {
  return `${CONVERSATION_GROUP_PREFIX}${conversationId}`;
}

export function parseConversationGroupId(id: string): string | undefined {
  return id.startsWith(CONVERSATION_GROUP_PREFIX) && id.length > CONVERSATION_GROUP_PREFIX.length
    ? id.slice(CONVERSATION_GROUP_PREFIX.length)
    : undefined;
}

export function stripGroupPrefix(id: string): string {
  return parseConversationGroupId(id) ?? id;
}
const MCP_SERVER_TOOL_RE = /^[a-zA-Z0-9._-]+:([a-zA-Z0-9._-]+)$/;
const MCP_DOUBLE_UNDERSCORE_TOOL_RE = /^mcp__[a-zA-Z0-9._-]+?__([a-zA-Z0-9._-]+)$/;

/** Normalizes daemon/local tool names (`command_execution -> bash`, `mcp__<srv>__<tool>` / `server:tool -> tool`). */
export function normalizeToolName(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return 'tool';
  if (trimmed === 'command_execution') return 'bash';
  const dunder = MCP_DOUBLE_UNDERSCORE_TOOL_RE.exec(trimmed);
  if (dunder) return dunder[1];
  const match = MCP_SERVER_TOOL_RE.exec(trimmed);
  return match ? match[1] : trimmed;
}

/** Collapses duplicate tool aliases (e.g., `command_execution` + `bash`) without doubling counts. */
export function collapseDuplicateToolUsage(tools: readonly RunToolUsage[]): RunToolUsage[] {
  if (tools.length === 0) return [];
  const merged = new Map<string, RunToolUsage>();
  let changed = false;
  for (const tool of tools) {
    const canonical = normalizeToolName(tool.name);
    if (canonical !== tool.name) changed = true;
    const prev = merged.get(canonical);
    if (prev) {
      changed = true;
      prev.count = Math.max(prev.count, tool.count);
      prev.running = Math.max(prev.running, tool.running);
      prev.errors = Math.max(prev.errors, tool.errors);
    } else {
      merged.set(canonical, { ...tool, name: canonical });
    }
  }
  if (!changed) return [...tools];
  return Array.from(merged.values()).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

export function groupRunsByRoot(runs: readonly BotRunRecord[]): Map<string, BotRunRecord[]> {
  const byId = new Map(runs.map((run) => [run.runId, run]));
  const groups = new Map<string, BotRunRecord[]>();
  for (const run of runs) {
    let rootId = run.rootRunId ?? run.runId;
    let parentId = run.rootRunId ? undefined : run.parentRunId;
    const seen = new Set([run.runId]);
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId);
      const parent = byId.get(parentId);
      rootId = parent?.rootRunId ?? parentId;
      parentId = parent?.rootRunId ? undefined : parent?.parentRunId;
    }
    const group = groups.get(rootId);
    if (group) group.push(run);
    else groups.set(rootId, [run]);
  }
  return groups;
}

export function groupRunsByConversationOrRoot(runs: readonly BotRunRecord[]): Map<string, BotRunRecord[]> {
  const physicalGroups = groupRunsByRoot(runs);
  const groups = new Map<string, BotRunRecord[]>();
  for (const [rootId, nodes] of physicalGroups) {
    const rootNode = nodes.find((node) => node.runId === rootId);
    const convId = rootNode?.conversationId?.trim()
      || nodes.find((node) => node.conversationId?.trim())?.conversationId?.trim();
    const key = convId ? conversationGroupId(convId) : rootId;
    const bucket = groups.get(key);
    if (bucket) bucket.push(...nodes);
    else groups.set(key, [...nodes]);
  }
  return groups;
}

export function resolveTreeProject(
  rootRunId: string,
  runs: readonly BotRunRecord[],
  resolveCwd: (cwd: string) => string = (cwd) => cwd.trim(),
): string {
  const root = runs.find((run) => run.runId === rootRunId);
  if (!root) return runs.find((run) => run.projectId)?.projectId ?? UNATTRIBUTED_PROJECT;
  if (root.projectId) return root.projectId;
  if (root.projectUnattributed || !root.cwd?.trim()) return UNATTRIBUTED_PROJECT;
  return resolveCwd(root.cwd) || UNATTRIBUTED_PROJECT;
}

export function resolveGroupProject(
  groupKey: string,
  runs: readonly BotRunRecord[],
  resolveCwd: (cwd: string) => string = (cwd) => cwd.trim(),
): string {
  if (!parseConversationGroupId(groupKey)) {
    return resolveTreeProject(groupKey, runs, resolveCwd);
  }
  const physicalGroups = groupRunsByRoot(runs);
  const statsByProject = new Map<string, { count: number; lastActivityAt: string }>();
  for (const [subRootId, nodes] of physicalGroups) {
    const proj = resolveTreeProject(subRootId, nodes, resolveCwd);
    if (proj === UNATTRIBUTED_PROJECT) continue;
    let latest = nodes[0]?.startedAt ?? '';
    for (const node of nodes) {
      for (const at of [node.startedAt, node.lastActivityAt, node.finishedAt]) {
        if (at && compareRunTime(at, latest) > 0) latest = at;
      }
    }
    const prev = statsByProject.get(proj);
    if (prev) {
      prev.count += nodes.length;
      if (compareRunTime(latest, prev.lastActivityAt) > 0) prev.lastActivityAt = latest;
    } else {
      statsByProject.set(proj, { count: nodes.length, lastActivityAt: latest });
    }
  }
  let bestProject = UNATTRIBUTED_PROJECT;
  let bestCount = 0;
  let bestLatest = '';
  for (const [proj, stat] of statsByProject) {
    if (
      stat.count > bestCount ||
      (stat.count === bestCount && compareRunTime(stat.lastActivityAt, bestLatest) > 0)
    ) {
      bestProject = proj;
      bestCount = stat.count;
      bestLatest = stat.lastActivityAt;
    }
  }
  return bestProject;
}

export function projectLabels(ids: Iterable<string>): Map<string, string> {
  const entries = [...new Set(ids)].map((id) => {
    const parts = id.split(/[\\/]+/).filter(Boolean);
    return { id, parts, label: parts.at(-1) ?? id };
  });
  return new Map(entries.map(({ id, parts, label }) => {
    const peers = entries.filter((peer) => peer.id !== id && peer.label === label);
    for (let length = 1; length <= parts.length; length++) {
      const suffix = parts.slice(-length).join('/');
      if (!peers.some((peer) => peer.parts.slice(-length).join('/') === suffix)) return [id, suffix];
    }
    return [id, id];
  }));
}

export function isAbnormalRun(run: Pick<BotRunRecord, 'status'>): boolean {
  return run.status === 'failed' || run.status === 'timeout' || run.status === 'denied';
}

export function compareRunTime(a: string, b: string): number {
  return Date.parse(a) - Date.parse(b) || a.localeCompare(b);
}

export interface ProjectRunTree {
  rootRunId: string;
  conversationId?: string;
  rootRunIds?: string[];
  projectId: string;
  botName: string;
  startedAt: string;
  lastActivityAt: string;
  nodeCount: number;
  runningCount: number;
  completedCount: number;
  abnormalCount: number;
  cancelledCount: number;
}

export interface RunProjectSummary {
  projectId: string;
  label: string;
  activeTreeCount: number;
  runningCount: number;
  abnormalCount: number;
  totalTreeCount: number;
  lastActivityAt: string;
}

export function summarizeProjectTree(rootRunId: string, runs: BotRunRecord[], projectId: string): ProjectRunTree {
  const earliest = runs.reduce((first, run) => (compareRunTime(run.startedAt, first.startedAt) < 0 ? run : first));
  const convId = parseConversationGroupId(rootRunId) ?? runs.find((run) => run.conversationId?.trim())?.conversationId?.trim();
  const root = (!convId ? runs.find((run) => run.runId === rootRunId) : undefined) ?? earliest;
  const runIds = new Set(runs.map((run) => run.runId));
  const physicalGroups = groupRunsByRoot(runs);
  const rootRunIds = [...physicalGroups.entries()]
    .sort(([, aNodes], [, bNodes]) => {
      const aMin = aNodes.reduce((min, r) => (compareRunTime(r.startedAt, min) < 0 ? r.startedAt : min), aNodes[0].startedAt);
      const bMin = bNodes.reduce((min, r) => (compareRunTime(r.startedAt, min) < 0 ? r.startedAt : min), bNodes[0].startedAt);
      return compareRunTime(aMin, bMin);
    })
    .map(([subRootId]) => subRootId);
  let startedAt = earliest.startedAt;
  let lastActivityAt = root.startedAt;
  let runningCount = 0;
  let completedCount = 0;
  let abnormalCount = 0;
  let cancelledCount = 0;
  for (const run of runs) {
    if (compareRunTime(run.startedAt, startedAt) < 0) startedAt = run.startedAt;
    for (const at of [run.startedAt, run.lastActivityAt, run.finishedAt]) {
      if (at && compareRunTime(at, lastActivityAt) > 0) lastActivityAt = at;
    }
    const supersededInTree = Boolean(run.supersededByRunId && runIds.has(run.supersededByRunId));
    if (run.status === 'running' && !supersededInTree) runningCount++;
    if (run.status === 'completed') completedCount++;
    if (isAbnormalRun(run) && !supersededInTree) abnormalCount++;
    if (run.status === 'cancelled' && !supersededInTree) cancelledCount++;
  }
  return {
    rootRunId,
    ...(convId ? { conversationId: convId } : {}),
    ...(convId || rootRunIds.length > 1 ? { rootRunIds } : {}),
    projectId,
    botName: root.botName,
    startedAt,
    lastActivityAt,
    nodeCount: runs.length,
    runningCount,
    completedCount,
    abnormalCount,
    cancelledCount,
  };
}

export function summarizeProjects(trees: readonly ProjectRunTree[]): RunProjectSummary[] {
  const labels = projectLabels(trees.map((tree) => tree.projectId));
  const projects = new Map<string, RunProjectSummary>();
  for (const tree of trees) {
    let project = projects.get(tree.projectId);
    if (!project) {
      project = {
        projectId: tree.projectId, label: labels.get(tree.projectId) ?? tree.projectId,
        activeTreeCount: 0, runningCount: 0, abnormalCount: 0, totalTreeCount: 0,
        lastActivityAt: tree.lastActivityAt,
      };
      projects.set(tree.projectId, project);
    }
    project.totalTreeCount++;
    project.runningCount += tree.runningCount;
    project.abnormalCount += tree.abnormalCount;
    if (tree.runningCount > 0) project.activeTreeCount++;
    if (compareRunTime(tree.lastActivityAt, project.lastActivityAt) > 0) project.lastActivityAt = tree.lastActivityAt;
  }
  return [...projects.values()].sort((a, b) => compareRunTime(b.lastActivityAt, a.lastActivityAt));
}
