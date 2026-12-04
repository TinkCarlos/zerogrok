import { ALL_PROJECTS, UNATTRIBUTED_PROJECT, compareRunTime, type ProjectRunTree, type RunProjectSummary } from '../shared/run-projects.ts';

export interface LiveFocus {
  projectScope: string | null;
  activeRootRunId: string | null;
  overviewRootRunId?: string;
}

export function advanceLiveFocus(
  focus: LiveFocus,
  projects: readonly RunProjectSummary[],
  trees: readonly ProjectRunTree[],
  workspace?: string,
  retainedRootId?: string,
): LiveFocus {
  const targetRootId = focus.overviewRootRunId ?? focus.activeRootRunId;
  let projectScope = focus.projectScope ??
    workspace ??
    (projects.find((project) => project.activeTreeCount > 0) ?? projects[0])?.projectId ??
    null;
  if (!projectScope || projectScope === ALL_PROJECTS) return { projectScope, activeRootRunId: null };
  if (targetRootId && !trees.some((tree) => tree.rootRunId === targetRootId && tree.projectId === projectScope)) {
    const moved = trees.find((tree) => tree.rootRunId === targetRootId);
    if (moved && moved.projectId !== ALL_PROJECTS) projectScope = moved.projectId;
  }

  const scoped = trees.filter((tree) => tree.projectId === projectScope)
    .sort((a, b) => compareRunTime(b.startedAt, a.startedAt));
  const current = scoped.find((tree) => tree.rootRunId === focus.activeRootRunId);
  const followedMovedTree = Boolean(focus.projectScope && projectScope !== focus.projectScope && current);
  // Keep an explicit overview selection when first opened, or while replaying an already-terminal historical tree.
  // When an active overview tree just finishes, resume following other running trees in the project.
  const overview = focus.overviewRootRunId &&
    (!focus.activeRootRunId || (current?.rootRunId === focus.overviewRootRunId && retainedRootId === focus.overviewRootRunId))
    ? scoped.find((tree) => tree.rootRunId === focus.overviewRootRunId)
    : undefined;
  const activeRootRunId = overview ? overview.rootRunId
    : followedMovedTree ? current!.rootRunId
      : (current?.runningCount ? current : scoped.find((tree) => tree.runningCount > 0) ?? scoped[0])?.rootRunId
        ?? retainedRootId ?? null;
  return {
    projectScope,
    activeRootRunId,
    overviewRootRunId: activeRootRunId === focus.overviewRootRunId ? focus.overviewRootRunId : undefined,
  };
}

const FOCUS_STORAGE_KEY = 'zerogrok.liveFocus';

export function readLiveFocus(): LiveFocus {
  try {
    const value = JSON.parse(window.sessionStorage.getItem(FOCUS_STORAGE_KEY) ?? 'null') as Partial<LiveFocus> | null;
    const scope = value?.projectScope;
    if (typeof scope === 'string' &&
        (scope === ALL_PROJECTS || scope === UNATTRIBUTED_PROJECT || /^(?:\/|[A-Za-z]:[\\/]|\\\\)/.test(scope))) {
      const overviewRootRunId = scope !== ALL_PROJECTS && typeof value?.overviewRootRunId === 'string'
        ? value.overviewRootRunId : undefined;
      return { projectScope: scope, activeRootRunId: null, overviewRootRunId };
    }
  } catch {}
  return { projectScope: null, activeRootRunId: null };
}

export function saveLiveFocus({ projectScope, overviewRootRunId }: LiveFocus): void {
  try {
    window.sessionStorage.setItem(FOCUS_STORAGE_KEY, JSON.stringify({ projectScope, overviewRootRunId }));
  } catch {}
}
