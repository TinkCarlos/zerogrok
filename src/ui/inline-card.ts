import {
  App,
  applyHostFonts,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import type {
  AgentType,
  BotConfig,
  BotDispatchResult,
  BotRunRecord,
  BotRunStatus,
  MultiModelDispatchResult,
  MultiModelRunItem,
  PermissionMode,
  UiLocale,
  UiTheme,
} from '../shared/types.ts';
import { assignAvatarSlots, avatarSpec, createBotAvatar, slotForUnknown } from './avatar.ts';
import { groupRunsByRoot } from '../shared/run-projects.ts';
import { isStalled } from './flow.ts';
import { getMessages, normalizeLocale } from './i18n.ts';
import { applyThemePreference, normalizeTheme } from './theme.ts';

type AppCallToolResult = Awaited<ReturnType<App['callServerTool']>>;
type HostContext = NonNullable<ReturnType<App['getHostContext']>>;
type ToolInputParams = Parameters<NonNullable<App['ontoolinput']>>[0];
type ToolResultParams = Parameters<NonNullable<App['ontoolresult']>>[0];
type ToolCancelledParams = Parameters<NonNullable<App['ontoolcancelled']>>[0];
type HostContextChangedParams = Parameters<NonNullable<App['onhostcontextchanged']>>[0];

export interface InlineCardBridge {
  ontoolinput?: ((params: ToolInputParams) => void) | undefined;
  ontoolresult?: ((params: ToolResultParams) => void) | undefined;
  ontoolcancelled?: ((params: ToolCancelledParams) => void) | undefined;
  onteardown?: App['onteardown'];
  onhostcontextchanged?: ((params: HostContextChangedParams) => void) | undefined;
  connect(): Promise<void>;
  getHostContext(): HostContext | undefined;
  callServerTool(params: { name: string; arguments?: Record<string, unknown> }): Promise<AppCallToolResult>;
}

interface InlineCardState {
  locale: UiLocale;
  connected: boolean;
  bots: BotConfig[];
  runs: BotRunRecord[];
  botId: string;
  task: string;
  runId?: string;
  rootRunId?: string;
  agent?: AgentType;
  permissionMode?: PermissionMode;
  status: BotRunStatus;
  durationMs?: number;
  summary: string;
  lastProgress?: string;
  errorText?: string;
  multiModel?: boolean;
  multiModelRuns?: MultiModelRunItem[];
  skipMerge?: boolean;
}

const POLL_MS = 4_000;

function extractText(res: AppCallToolResult): string {
  if (!Array.isArray(res.content)) return '';
  for (const item of res.content) {
    if (item && item.type === 'text' && typeof item.text === 'string') return item.text;
  }
  return '';
}

function unwrapPayload<T>(res: AppCallToolResult): T | undefined {
  if (res.structuredContent !== undefined) return res.structuredContent as T;
  const text = extractText(res).trim();
  if (!text) return undefined;
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

function applyHostContextSafe(
  doc: Document | undefined,
  themePref: UiTheme,
  ctx: HostContext | undefined,
): void {
  if (typeof document === 'undefined' && !doc) return;
  try {
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    if (ctx?.styles?.css?.fonts) {
      try {
        applyHostFonts(ctx.styles.css.fonts);
      } catch {
        // Ignore font CSS errors under strict CSP
      }
    }
  } catch {
    // Ignore under minimal test DOM shims
  }
  applyThemePreference(doc, themePref, ctx?.theme);
}

function formatDuration(ms: number | undefined): string | undefined {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return undefined;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const secs = ms / 1000;
  return secs < 60 ? `${secs.toFixed(1)}s` : `${Math.floor(secs / 60)}m${Math.round(secs % 60)}s`;
}

function formatMultiModelSummary(
  runs: readonly MultiModelRunItem[],
  skipMerge: boolean,
  locale: UiLocale,
): string {
  const completed = runs.filter((r) => r.status === 'completed').length;
  const running = runs.filter((r) => r.status === 'running').length;
  const failed = runs.filter((r) => r.status === 'failed' || r.status === 'timeout' || r.status === 'cancelled').length;
  const denied = runs.filter((r) => r.status === 'denied').length;
  if (locale === 'zh') {
    const parts = [`共 ${runs.length} 模型`, `完成 ${completed}`];
    if (running > 0) parts.push(`运行中 ${running}`);
    if (failed > 0) parts.push(`失败 ${failed}`);
    if (denied > 0) parts.push(`拒绝 ${denied}`);
    if (skipMerge) parts.push('不自动合并');
    return parts.join(' · ');
  }
  const parts = [`${runs.length} models`, `${completed} completed`];
  if (running > 0) parts.push(`${running} running`);
  if (failed > 0) parts.push(`${failed} failed`);
  if (denied > 0) parts.push(`${denied} denied`);
  if (skipMerge) parts.push('no auto-merge');
  return parts.join(' · ');
}

export async function mountInlineCardApp(
  root: HTMLElement,
  bridge: InlineCardBridge,
  options: { initialLocale?: UiLocale; standalone?: boolean } = {},
): Promise<{ refresh: () => Promise<void> }> {
  const doc = root.ownerDocument ?? globalThis.document;
  const browserLocale =
    typeof window !== 'undefined' && typeof navigator !== 'undefined' ? normalizeLocale(navigator.language) : undefined;

  let themePref: UiTheme = 'system';
  let lastHostContext: HostContext | undefined;

  const state: InlineCardState = {
    locale: options.initialLocale ?? browserLocale ?? 'en',
    connected: false,
    bots: [],
    runs: [],
    botId: '',
    task: '',
    status: 'running',
    summary: '',
  };

  let pollTimer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: { runId: string; promise: Promise<void> } | undefined;
  let historyCapability: 'legacy' | 'modern' | undefined;
  let lastSig = '';
  let tornDown = false;

  function stopPolling(): void {
    if (pollTimer !== undefined) clearTimeout(pollTimer);
    pollTimer = undefined;
  }

  function el<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    attrs: Record<string, string | boolean | undefined> = {},
    children: Array<Element | string | null> = [],
  ): HTMLElementTagNameMap[K] {
    const node = doc.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === false) continue;
      if (k === 'className') node.className = String(v);
      else if (v === true) node.setAttribute(k, '');
      else node.setAttribute(k, v);
    }
    for (const child of children) {
      if (typeof child === 'string') node.appendChild(doc.createTextNode(child));
      else if (child) node.appendChild(child);
    }
    return node;
  }

  function currentRunRecord(): BotRunRecord | undefined {
    return state.runs.find((run) => run.runId === state.runId);
  }

  function activeRunningRuns(): BotRunRecord[] {
    return state.runs.filter((run) => run.status === 'running');
  }

  function childPeerRuns(): BotRunRecord[] {
    return state.runs.filter((run) => run.parentRunId && run.runId !== state.runId);
  }

  function render(): void {
    const t = getMessages(state.locale);
    const isZh = state.locale === 'zh';
    const slots = assignAvatarSlots(state.bots);
    const slotOf = (id: string) => slots.get(id) ?? slotForUnknown(id);
    const botById = new Map(state.bots.map((b) => [b.id, b]));

    const liveRun = currentRunRecord();
    const isMulti = Boolean(state.multiModel && state.multiModelRuns?.length);
    const botId = liveRun?.botId || state.botId || 'zerogrok';
    const botCfg = botById.get(botId);
    const botName = botCfg?.name || liveRun?.botName || state.botId || 'ZeroGrok';
    const slot = slotOf(botId);
    const { light, dark } = avatarSpec(slot).palette;

    const status: BotRunStatus = isMulti ? state.status : (liveRun?.status ?? state.status);
    const agent = liveRun?.agent ?? botCfg?.agent ?? state.agent;
    const mode = liveRun?.permissionMode ?? botCfg?.permissionMode ?? state.permissionMode;
    const duration = formatDuration(isMulti ? state.durationMs : (liveRun?.durationMs ?? state.durationMs));
    const waiting = !state.runId && status === 'running';
    const statusLabel = waiting ? (isZh ? '等待派发' : 'Waiting for dispatch') : t.runStatusLabels[status];

    const card = el('article', {
      className: `inline-card ic-status-${status}`,
      'data-bot-id': botId,
      ...(state.runId ? { 'data-run-id': state.runId } : {}),
      style: `--bot-hue-l:${light.body};--bot-hue-d:${dark.body}`,
    });

    const titleRowChildren: Array<Element | string | null> = [
      el('h3', { className: 'ic-name' }, [botName]),
    ];
    if (botId && botId !== botName && botId !== 'zerogrok') {
      titleRowChildren.push(el('code', { className: 'ic-id' }, [botId]));
    }

    const badgeChildren: Array<Element | string | null> = [];
    if (state.multiModel && state.multiModelRuns?.length) {
      badgeChildren.push(
        el('code', { className: 'ic-tag' }, [
          isZh ? `${state.multiModelRuns.length} 模型同任务` : `${state.multiModelRuns.length} models`,
        ]),
      );
    } else if (agent && mode) {
      badgeChildren.push(el('code', { className: 'ic-tag' }, [`${agent}:${mode}`]));
    }
    if (duration) badgeChildren.push(el('span', { className: 'ic-tag' }, [duration]));
    badgeChildren.push(el('span', { className: `ic-status ic-status-badge-${status}` }, [statusLabel]));

    card.appendChild(
      el('div', { className: 'ic-head' }, [
        el('div', { className: 'ic-identity' }, [
          el('div', { className: 'ic-avatar-box' }, [createBotAvatar(doc, slot, 26)]),
          el('div', { className: 'ic-title-col' }, [el('div', { className: 'ic-title-row' }, titleRowChildren)]),
        ]),
        el('div', { className: 'ic-badges' }, badgeChildren),
      ]),
    );

    const progressLine = isMulti ? undefined : (liveRun?.lastProgress || state.lastProgress);
    const detailText = isMulti
      ? state.errorText || state.summary || state.task
      : status === 'running'
        ? progressLine || state.task
        : state.errorText || liveRun?.handoff?.summary || liveRun?.error || state.summary || liveRun?.output || state.task;
    if (detailText) {
      const compactText = detailText.replace(/\s+/g, ' ').trim().slice(0, 220);
      card.appendChild(
        el('p', { className: status === 'running' && progressLine ? 'ic-summary ic-summary-mono' : 'ic-summary' }, [
          compactText,
        ]),
      );
    }

    if (state.multiModel && state.multiModelRuns && state.multiModelRuns.length > 0) {
      const mmList = el('ul', { className: 'ic-pills', 'data-role': 'multi-model-runs' });
      for (const item of state.multiModelRuns) {
        const label = `${item.agent}${item.model ? `/${item.model}` : ''} · ${t.runStatusLabels[item.status] ?? item.status}`;
        mmList.appendChild(
          el('li', { className: 'ic-pill', title: item.diffPatchPath ? `${label} (${item.diffPatchPath})` : label }, [
            el('span', { className: 'ic-pill-name' }, [label]),
            el('span', { className: `ic-pill-dot ic-pill-dot-${item.status}`, 'aria-hidden': 'true' }),
          ]),
        );
      }
      card.appendChild(
        el('div', { className: 'ic-row' }, [
          el('span', { className: 'ic-section-label' }, [
            isZh
              ? state.skipMerge
                ? '多模型（不自动合并）'
                : '多模型对比'
              : state.skipMerge
                ? 'Multi-model (no merge)'
                : 'Multi-model',
          ]),
          mmList,
        ]),
      );
    }

    const peers = childPeerRuns();
    if (peers.length > 0) {
      const peerList = el('ul', { className: 'ic-pills' });
      for (const peer of peers.slice(0, 8)) {
        const pSlot = slotOf(peer.botId);
        const pPal = avatarSpec(pSlot).palette;
        const pName = botById.get(peer.botId)?.name || peer.botName || peer.botId;
        const pStalled = isStalled(peer);
        peerList.appendChild(
          el('li', {
            className: 'ic-pill',
            title: `${pName} · ${t.runStatusLabels[peer.status] ?? peer.status}`,
            style: `--bot-hue-l:${pPal.light.body};--bot-hue-d:${pPal.dark.body}`,
          }, [
            createBotAvatar(doc, pSlot, 18),
            el('span', { className: 'ic-pill-name' }, [pName]),
            el('span', { className: `ic-pill-dot ic-pill-dot-${pStalled ? 'stalled' : peer.status}`, 'aria-hidden': 'true' }),
          ]),
        );
      }
      card.appendChild(
        el('div', { className: 'ic-row' }, [
          el('span', { className: 'ic-section-label' }, [isZh ? '协作 Bot' : 'Peers']),
          peerList,
        ]),
      );
    }

    const runningList = activeRunningRuns();
    if (runningList.length > 0) {
      const pills = el('ul', { className: 'ic-pills', 'data-role': 'active-bots' });
      const seen = new Set<string>();
      const displayRunning: Array<{ botId: string; botName: string; stalled: boolean }> = [];
      for (const run of runningList) {
        if (seen.has(run.botId)) continue;
        seen.add(run.botId);
        displayRunning.push({
          botId: run.botId,
          botName: botById.get(run.botId)?.name || run.botName || run.botId,
          stalled: isStalled(run),
        });
      }
      for (const item of displayRunning.slice(0, 8)) {
        const rSlot = slotOf(item.botId);
        const rPal = avatarSpec(rSlot).palette;
        pills.appendChild(
          el('li', {
            className: 'ic-pill',
            title: item.stalled
              ? `${item.botName} · ${isZh ? '疑似卡顿' : 'stalled'}`
              : `${item.botName} · ${t.runStatusLabels.running}`,
            style: `--bot-hue-l:${rPal.light.body};--bot-hue-d:${rPal.dark.body}`,
          }, [
            createBotAvatar(doc, rSlot, 18),
            el('span', { className: 'ic-pill-name' }, [item.botName]),
            el('span', { className: `ic-pill-dot ic-pill-dot-${item.stalled ? 'stalled' : 'running'}`, 'aria-hidden': 'true' }),
          ]),
        );
      }

      const refreshBtn = el('button', { type: 'button', className: 'ic-refresh', 'data-action': 'refresh-inline' }, [
        isZh ? '刷新' : 'Refresh',
      ]);
      refreshBtn.addEventListener('click', () => {
        void refresh();
      });

      card.appendChild(
        el('div', { className: 'ic-running-bar' }, [
          el('div', { className: 'ic-running-head' }, [
            el('span', { className: 'ic-section-label' }, [
              el('span', { className: 'ic-live-dot', 'aria-hidden': 'true' }),
              isZh ? `正在执行 (${displayRunning.length})` : `Running (${displayRunning.length})`,
            ]),
            refreshBtn,
          ]),
          pills,
        ]),
      );
    }

    root.replaceChildren(card);
  }

  function scheduleNextPollIfNeeded(): void {
    stopPolling();
    if (tornDown || !state.connected || !state.runId) return;
    const stillRunning =
      state.status === 'running' ||
      activeRunningRuns().length > 0 ||
      Boolean(state.multiModel && state.multiModelRuns?.some((r) => r.status === 'running'));
    if (stillRunning) {
      pollTimer = setTimeout(() => {
        void refresh();
      }, POLL_MS);
    }
  }

  async function loadRoster(): Promise<void> {
    if (!state.connected) return;
    try {
      const res = await bridge.callServerTool({ name: 'bots_list', arguments: {} });
      const data = unwrapPayload<{ bots?: BotConfig[]; locale?: unknown; theme?: unknown }>(res);
      if (Array.isArray(data?.bots)) state.bots = data.bots;
      const persisted = normalizeLocale(data?.locale);
      if (persisted && !options.initialLocale) state.locale = persisted;
      const persistedTheme = normalizeTheme(data?.theme);
      if (persistedTheme) {
        themePref = persistedTheme;
        applyThemePreference(doc, themePref, lastHostContext?.theme);
      }
    } catch {
      // Keep hashed fallback avatars if roster cannot be loaded
    }
  }

  type InlineHistory = { runs?: BotRunRecord[]; childRuns?: BotRunRecord[]; projects?: unknown[] };

  async function fetchRunTree(runId: string, rootRunId: string): Promise<BotRunRecord[] | undefined> {
    if (historyCapability !== 'legacy') {
      const res = await bridge.callServerTool({ name: 'bots_run_history', arguments: { rootRunId } });
      const data = unwrapPayload<InlineHistory>(res);
      if (!res.isError && Array.isArray(data?.projects)) {
        historyCapability = 'modern';
        const nodes = groupRunsByRoot(data.runs ?? []).get(rootRunId);
        return nodes?.some((run) => run.runId === runId) ? nodes : undefined;
      }
      if (!res.isError || /invalid (?:arguments?|params|input)|validation|unrecogni[sz]ed|unknown|unexpected|additional propert/i.test(extractText(res))) {
        historyCapability = 'legacy';
      } else {
        return undefined;
      }
    }
    const res = await bridge.callServerTool({ name: 'bots_run_history', arguments: { runId: rootRunId, includeChildren: true } });
    const data = unwrapPayload<InlineHistory>(res);
    if (res.isError || !Array.isArray(data?.runs)) return undefined;
    const nodes = groupRunsByRoot([...data.runs, ...(data.childRuns ?? [])]).get(rootRunId);
    return nodes?.some((run) => run.runId === runId) ? nodes : undefined;
  }

  function refresh(): Promise<void> {
    stopPolling();
    if (tornDown || !state.connected || !state.runId) return Promise.resolve();
    const runId = state.runId;
    const rootRunId = state.rootRunId ?? runId;
    if (inFlight?.runId === runId) return inFlight.promise;
    const promise = (async () => {
      try {
        const runs = await fetchRunTree(runId, rootRunId);
        if (tornDown || state.runId !== runId || !runs) return;
        state.runs = runs;
        if (state.multiModel && state.multiModelRuns?.length) {
          const byId = new Map(runs.map((r) => [r.runId, r]));
          const resolveLatest = (startId: string): BotRunRecord | undefined => {
            let cur = byId.get(startId);
            const seen = new Set<string>();
            while (cur?.supersededByRunId && !seen.has(cur.runId)) {
              seen.add(cur.runId);
              const next = byId.get(cur.supersededByRunId);
              if (!next) break;
              cur = next;
            }
            return cur;
          };
          state.multiModelRuns = state.multiModelRuns.map((item) => {
            const latest = resolveLatest(item.runId);
            if (!latest) return item;
            return {
              runId: latest.runId,
              botId: latest.botId,
              agent: latest.agent,
              ...(latest.telemetry?.requestedModel ? { model: latest.telemetry.requestedModel } : item.model ? { model: item.model } : {}),
              modelProfileKey: latest.modelProfileKey ?? item.modelProfileKey,
              permissionMode: latest.permissionMode,
              status: latest.status,
              exitCode: latest.exitCode,
              output: latest.output,
              durationMs: latest.durationMs ?? item.durationMs,
              ...(latest.handoff ? { handoff: latest.handoff } : {}),
              ...(latest.failureReport ? { failureReport: latest.failureReport } : {}),
              ...(latest.mergeStatus ? { mergeStatus: latest.mergeStatus } : {}),
              ...(latest.diffPatchPath ? { diffPatchPath: latest.diffPatchPath } : {}),
              ...(latest.changedFiles ? { changedFiles: latest.changedFiles } : {}),
              ...(latest.error ? { error: latest.error } : {}),
            };
          });
          const subs = state.multiModelRuns;
          state.status = subs.some((r) => r.status === 'running')
            ? 'running'
            : subs.every((r) => r.status === 'completed')
              ? 'completed'
              : subs.every((r) => r.status === 'denied')
                ? 'denied'
                : subs.every((r) => r.status === 'timeout')
                  ? 'timeout'
                  : subs.every((r) => r.status === 'cancelled')
                    ? 'cancelled'
                    : 'failed';
          state.durationMs = subs.reduce((max, r) => Math.max(max, r.durationMs ?? 0), 0);
          state.summary = formatMultiModelSummary(subs, Boolean(state.skipMerge), state.locale);
          state.errorText = undefined;
        } else {
          const matched = currentRunRecord();
          if (matched) {
            state.status = matched.status;
            state.agent = matched.agent;
            state.permissionMode = matched.permissionMode;
            state.durationMs = matched.durationMs;
            state.lastProgress = matched.lastProgress;
            if (matched.status !== 'running') {
              state.summary = matched.handoff?.summary || matched.output || state.summary;
              state.errorText = matched.error;
            }
          }
        }
        const sig = JSON.stringify([
          state.status,
          state.summary,
          state.errorText,
          state.multiModelRuns?.map((m) => [m.runId, m.agent, m.status, m.diffPatchPath, m.error]),
          state.runs.map((run) => [run.runId, run.status, run.alive, isStalled(run), run.lastProgress, run.lastActivityAt]),
        ]);
        if (sig !== lastSig) {
          lastSig = sig;
          render();
        }
      } catch {
      } finally {
        if (inFlight?.runId === runId) inFlight = undefined;
        if (state.runId === runId) scheduleNextPollIfNeeded();
      }
    })();
    inFlight = { runId, promise };
    return promise;
  }

  bridge.ontoolinput = (params) => {
    const args = (params.arguments ?? {}) as { botId?: unknown; task?: unknown };
    if (typeof args.botId === 'string' && args.botId.trim()) state.botId = args.botId.trim();
    if (typeof args.task === 'string' && args.task.trim()) state.task = args.task.trim();
    state.status = 'running';
    state.runId = undefined;
    state.rootRunId = undefined;
    state.runs = [];
    state.summary = '';
    state.durationMs = undefined;
    state.lastProgress = undefined;
    state.errorText = undefined;
    state.multiModel = undefined;
    state.multiModelRuns = undefined;
    state.skipMerge = undefined;
    lastSig = '';
    render();
    void refresh();
  };

  bridge.ontoolresult = (params) => {
    const payload = unwrapPayload<Partial<BotDispatchResult> & Partial<MultiModelDispatchResult> & { error?: string }>(params);
    const isMultiModelPayload = Boolean(payload?.multiModel && Array.isArray(payload.runs));
    if (payload) {
      if (isMultiModelPayload && payload.runs) {
        state.multiModel = true;
        state.multiModelRuns = payload.runs;
        state.skipMerge = Boolean(payload.skipMerge);
        if (typeof payload.botId === 'string' && payload.botId) state.botId = payload.botId;
        if (payload.permissionMode) state.permissionMode = payload.permissionMode;
        if (payload.status) state.status = payload.status;
        if (payload.runs[0]?.runId) {
          state.runId = payload.runs[0].runId;
          state.rootRunId = payload.multiModelGroupId ?? payload.runs[0].runId;
        }
        state.errorText = typeof payload.error === 'string' && payload.error.trim() ? payload.error.trim() : undefined;
        state.summary =
          typeof payload.output === 'string' && payload.output.trim()
            ? payload.output.trim()
            : formatMultiModelSummary(payload.runs, Boolean(payload.skipMerge), state.locale);
      } else {
        if (typeof payload.botId === 'string' && payload.botId) state.botId = payload.botId;
        if (typeof payload.runId === 'string' && payload.runId) {
          if (state.runId !== payload.runId) state.runs = [];
          state.runId = payload.runId;
          state.rootRunId = payload.rootRunId ?? payload.runId;
        }
        if (payload.agent) state.agent = payload.agent;
        if (payload.permissionMode) state.permissionMode = payload.permissionMode;
        if (payload.status) state.status = payload.status;
        if (typeof payload.durationMs === 'number') state.durationMs = payload.durationMs;
        if (typeof payload.lastProgress === 'string') state.lastProgress = payload.lastProgress;
        if (typeof payload.output === 'string' && payload.output.trim()) state.summary = payload.output.trim();
        if (typeof payload.error === 'string' && payload.error.trim()) state.errorText = payload.error.trim();
      }
    }
    if (params.isError) {
      state.status = payload?.status ?? 'failed';
      if (!isMultiModelPayload) {
        state.errorText ||= extractText(params).trim() || (state.locale === 'zh' ? '派发失败' : 'Dispatch failed');
      }
    }
    lastSig = '';
    render();
    void refresh();
  };

  bridge.ontoolcancelled = (params) => {
    state.status = 'cancelled';
    if (params.reason) state.errorText = params.reason;
    stopPolling();
    render();
  };

  bridge.onteardown = () => {
    tornDown = true;
    state.connected = false;
    stopPolling();
    return {};
  };

  bridge.onhostcontextchanged = (ctx) => {
    lastHostContext = ctx;
    applyHostContextSafe(doc, themePref, ctx);
    const hostLoc = normalizeLocale(ctx?.locale);
    if (hostLoc && !options.initialLocale && hostLoc !== state.locale) {
      state.locale = hostLoc;
      render();
    }
  };

  applyThemePreference(doc, themePref, undefined);
  render();

  if (!options.standalone) {
    try {
      await bridge.connect();
      state.connected = true;
      const hostCtx = bridge.getHostContext();
      lastHostContext = hostCtx;
      applyHostContextSafe(doc, themePref, hostCtx);
      const hostLoc = normalizeLocale(hostCtx?.locale);
      if (hostLoc && !options.initialLocale) state.locale = hostLoc;
      await loadRoster();
      render();
      await refresh();
    } catch {
      state.connected = false;
      render();
    }
  }

  return { refresh };
}

function autoBoot(): void {
  const g = globalThis as { __AGENT_BOTS_NO_AUTO_MOUNT__?: boolean };
  if (typeof window === 'undefined' || typeof document === 'undefined' || g.__AGENT_BOTS_NO_AUTO_MOUNT__) return;
  const root = document.getElementById('inline-app');
  if (!root) return;
  const isStandalone = typeof window.parent !== 'undefined' && window.parent === window;
  const app = new App({ name: 'ZeroGrok Inline', version: '0.1.6' }, {});
  void mountInlineCardApp(root, app, { standalone: isStandalone });
}

autoBoot();
