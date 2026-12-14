import { createBotAvatar } from '../ui/avatar.ts';
import type { OverviewPayload, OverviewRunningBotItem } from './conversation-runs.ts';

declare const __ZEROGROK_OVERVIEW_WIDGET_CSS__: string | undefined;
declare const __ZEROGROK_OVERVIEW_WIDGET_VERSION__: string | undefined;
declare const __ZEROGROK_OVERVIEW_WIDGET_OWNER__: string | undefined;

export interface ZeroGrokOverviewController {
  version: string;
  ownerId?: string;
  update(payload: OverviewPayload): void;
  isDisposed(): boolean;
  dispose(): void;
  getState(): { conversationId: string; open: boolean; itemCount: number };
}

export interface ZeroGrokOverviewMountOptions {
  doc?: Document;
  win?: Window & typeof globalThis;
  version?: string;
  ownerId?: string;
  cssText?: string;
  now?: () => number;
  notifyHost?: (message: Record<string, unknown>) => void;
}

interface RowEntry {
  button: HTMLButtonElement;
  avatarWrap: HTMLSpanElement;
  avatarSlot: number;
  nameEl: HTMLSpanElement;
  elapsedEl: HTMLSpanElement;
  engineEl: HTMLSpanElement;
  childDot: HTMLSpanElement | null;
  startedAtMs: number;
}

const CONVERSATION_PATH_RE = /^\/c\/([a-zA-Z0-9_-]+)/;
const VALID_CONVERSATION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_CONVERSATION_TITLE_LENGTH = 200;
const TITLE_SYNC_DEBOUNCE_MS = 400;
const RELATIVE_TIME_TOKEN_RE = /^(?:\d+\s*[smhdw]|just now|刚刚|刚才|\d+\s*(?:秒|分钟?|小时|天|周)前?)$/i;
const TRAILING_RELATIVE_TIME_RE = /(?:\s|[·•|—–-])+(?:\d+\s*[smhdw]|just now|刚刚|刚才|\d+\s*(?:秒|分钟?|小时|天|周)前?)$/i;
const PURE_DIGITS_RE = /^\d+$/;
const SEPARATOR_ONLY_RE = /^[·•|—–-]+$/;
const PLACEHOLDER_TITLES = new Set([
  'new conversation',
  'new chat',
  'untitled',
  'untitled conversation',
  'loading',
  'thinking',
  'generating',
  '新对话',
  '新建对话',
  '新建会话',
  '未命名',
  '未命名对话',
  '未命名会话',
]);
const STYLE_ATTR = 'data-zerogrok-overview-style';
const ROOT_ATTR = 'data-zerogrok-overview-root';
const STOP_EMIT_DEDUP_MS = 500;
const MAX_TRACKED_HOST_STATUSES = 2_000;
const STOP_BUTTON_EXCLUDED_ANCESTOR_SELECTOR = [
  `[${ROOT_ATTR}]`,
  '[data-testid="subagent-tab-conversation"]',
  '[data-testid="side-question-tab-conversation"]',
  '[data-testid="aux-pane-split"]',
  '[data-testid="overview-panel"]',
  '[role="dialog"]',
  '[role="menu"]',
  'aside',
].join(', ');
const COMPOSER_VIEW_SELECTOR = '[data-testid="conversation-view"], .surface-composer-card';
const COMPOSER_INPUT_SELECTOR = '[data-testid="agent-input-box"], [aria-label="Message input"], [data-agy-original-aria-label="Message input"]';
const STOP_BUTTON_EXCLUDED_KEYWORD_RE = /(?:record|voice|transcrib|edit|subagent|side[\s-]*question|download|questionnaire|step|terminal|preview|send[\s-]*message|录制|转写|编辑|子智能体|问卷|终端|预览|下载|发送消息|取消此步)/i;
const STOP_BUTTON_EXACT_LABEL_SET = new Set([
  'stop',
  'stop generating',
  'cancel generation',
  'stop execution',
  'cancel task',
  '停止',
  '停止生成',
  '终止',
  '停止执行',
  '取消生成',
]);
const STOP_BUTTON_TESTID_RE = /^(?:stop|cancel)(?:[-_](?:generation|generating|execution|button|run|agent|conversation))?$/i;

interface HostSummaryEntry {
  status?: unknown;
  terminationReason?: unknown;
  latestExecutorTerminationReason?: unknown;
  executorMetadata?: { terminationReason?: unknown } | null;
}

interface HostReduxStore {
  getState(): {
    trajectorySummaries?: { summaries?: Record<string, HostSummaryEntry> | null } | null;
  } | undefined;
  subscribe(listener: () => void): (() => void) | void;
}

export function isMainConversationStopButton(el: Element | null, _doc?: Document): boolean {
  if (!el || typeof (el as { closest?: unknown }).closest !== 'function') return false;
  const btn = el.closest('button, [role="button"]');
  if (!btn) return false;
  if ((btn as HTMLButtonElement).disabled || btn.getAttribute('aria-disabled') === 'true') {
    return false;
  }
  if (btn.closest(STOP_BUTTON_EXCLUDED_ANCESTOR_SELECTOR)) {
    return false;
  }

  let inMainComposer = Boolean(btn.closest(COMPOSER_VIEW_SELECTOR));
  if (!inMainComposer) {
    let cur: Element | null = btn.parentElement;
    for (let depth = 0; depth < 6 && cur; depth += 1) {
      if (cur.matches?.(STOP_BUTTON_EXCLUDED_ANCESTOR_SELECTOR)) break;
      if (cur.querySelector?.(COMPOSER_INPUT_SELECTOR)) {
        inMainComposer = true;
        break;
      }
      cur = cur.parentElement;
    }
  }
  if (!inMainComposer) return false;

  const testId = (btn.getAttribute('data-testid') ?? '').replace(/\s+/g, ' ').trim();
  const labels = [
    btn.getAttribute('data-agy-original-aria-label'),
    btn.getAttribute('aria-label'),
    btn.getAttribute('data-agy-original-title'),
    btn.getAttribute('title'),
    testId,
    btn.textContent,
  ]
    .map((raw) => (typeof raw === 'string' ? raw.replace(/\s+/g, ' ').trim() : ''))
    .filter(Boolean);

  if (labels.length === 0) return false;
  if (labels.some((label) => STOP_BUTTON_EXCLUDED_KEYWORD_RE.test(label))) {
    return false;
  }
  if (testId && STOP_BUTTON_TESTID_RE.test(testId)) {
    return true;
  }
  return labels.some((label) => STOP_BUTTON_EXACT_LABEL_SET.has(label.toLowerCase()));
}

function findHostReduxStore(doc: Document): HostReduxStore | null {
  try {
    const candidates = [
      doc.querySelector('[aria-label="Message input"], [data-agy-original-aria-label="Message input"], [data-testid="agent-input-box"]'),
      doc.querySelector('a[href="/customizations"]'),
      doc.querySelector('#root')?.firstElementChild ?? null,
      doc.body?.firstElementChild ?? null,
    ];
    for (const startEl of candidates) {
      if (!startEl) continue;
      const fiberKey = Object.keys(startEl).find((key) => key.startsWith('__reactFiber$'));
      if (!fiberKey) continue;
      let node = (startEl as unknown as Record<string, unknown>)[fiberKey] as {
        tag?: number;
        memoizedProps?: { value?: { store?: unknown } };
        return?: unknown;
      } | null | undefined;
      for (let hops = 0; node && hops < 200; hops += 1, node = node.return as typeof node) {
        if (node.tag !== 10) continue;
        const candidateStore = node.memoizedProps?.value?.store as Partial<HostReduxStore> | undefined;
        if (
          candidateStore &&
          typeof candidateStore.getState === 'function' &&
          typeof candidateStore.subscribe === 'function'
        ) {
          return candidateStore as HostReduxStore;
        }
      }
    }
  } catch {
    // Ignore host fiber traversal failures so overview remains isolated.
  }
  return null;
}

export function formatElapsedCompact(elapsedMs: number): string {
  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return `${mins}:${String(secs).padStart(2, '0')}`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}:${String(remMins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

export function extractConversationIdFromPathname(pathname: string): string {
  const match = pathname.match(CONVERSATION_PATH_RE);
  return match?.[1] ?? '';
}

function isSafeConversationId(id: string): boolean {
  return VALID_CONVERSATION_ID_RE.test(id) && !UNSAFE_OBJECT_KEYS.has(id);
}

const DOC_TITLE_HOST_SUFFIX_RE = /\s*(?:\((?:SSH|WSL):[^)]*\)|\[(?:SSH|WSL):[^\]]*\])$/i;
const DOC_TITLE_SEGMENT_SPLIT_RE = /\s+(?:-|—|–)\s+/;

interface TitleCandidate {
  title?: string;
  placeholder: boolean;
}

function isPlaceholderTitle(title: string): boolean {
  const normalized = title.replace(/(?:\.{2,}|…)+$/g, '').trim().toLowerCase();
  return !normalized || PLACEHOLDER_TITLES.has(normalized);
}

function cleanCandidateTitle(raw: string | null | undefined, stripTrailingTime = true): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let cleaned = raw.replace(/\s+/g, ' ').trim();
  if (!cleaned) return undefined;
  if (stripTrailingTime) {
    if (RELATIVE_TIME_TOKEN_RE.test(cleaned)) return undefined;
    while (TRAILING_RELATIVE_TIME_RE.test(cleaned)) {
      cleaned = cleaned.replace(TRAILING_RELATIVE_TIME_RE, '').trim();
    }
    if (!cleaned || RELATIVE_TIME_TOKEN_RE.test(cleaned)) return undefined;
  }
  if (cleaned.length > MAX_CONVERSATION_TITLE_LENGTH) {
    cleaned = cleaned.slice(0, MAX_CONVERSATION_TITLE_LENGTH).trim();
  }
  return cleaned || undefined;
}

function classifyCandidateTitle(raw: string | null | undefined, stripTrailingTime = true): TitleCandidate {
  const cleaned = cleanCandidateTitle(raw, stripTrailingTime);
  if (!cleaned) return { placeholder: false };
  if (isPlaceholderTitle(cleaned)) return { placeholder: true };
  return { title: cleaned, placeholder: false };
}

function normalizeCandidateTitle(raw: string | null | undefined, stripTrailingTime = true): string | undefined {
  return classifyCandidateTitle(raw, stripTrailingTime).title;
}

function isExcludedTitleElement(el: Element): boolean {
  const tag = (el.tagName ?? '').toLowerCase();
  if (tag === 'svg' || tag === 'style' || tag === 'script' || tag === 'noscript' || tag === 'template') {
    return true;
  }
  if (el.getAttribute('aria-hidden') === 'true') {
    return true;
  }
  const classAttr = el.getAttribute('class')
    ?? (typeof (el as HTMLElement).className === 'string' ? (el as HTMLElement).className : '');
  if (classAttr && classAttr.split(/\s+/).some((cls) => cls.startsWith('agy-') || cls === 'pt-run-meta')) {
    return true;
  }
  return false;
}

function collectLinkTextSegments(root: Element): string[] {
  const segments: string[] = [];
  const walk = (node: Node) => {
    const childList = (node as { childNodes?: ArrayLike<Node>; children?: ArrayLike<Node> }).childNodes
      ?? (node as { children?: ArrayLike<Node> }).children;
    if (!childList) return;
    for (let i = 0; i < childList.length; i += 1) {
      const child = childList[i];
      if (!child) continue;
      if (typeof (child as Element).getAttribute === 'function') {
        const el = child as Element;
        if (isExcludedTitleElement(el)) continue;
        walk(el);
        continue;
      }
      if (typeof child.nodeType === 'number' && child.nodeType !== 3) continue;
      const text = child.textContent ?? '';
      if (text) segments.push(text);
    }
  };
  walk(root);
  return segments;
}

function extractDomTitleFromElement(el: Element, stripTrailingTime = true): TitleCandidate {
  const segments = collectLinkTextSegments(el);
  if (!stripTrailingTime) {
    return classifyCandidateTitle(segments.join(''), false);
  }
  let poppedRelativeTime = false;
  while (segments.length > 0) {
    const last = segments[segments.length - 1].trim();
    if (!last || SEPARATOR_ONLY_RE.test(last)) {
      segments.pop();
      continue;
    }
    const withoutLeadingSep = last.replace(/^[·•|—–-\s]+/, '').trim();
    if (RELATIVE_TIME_TOKEN_RE.test(last) || (withoutLeadingSep && RELATIVE_TIME_TOKEN_RE.test(withoutLeadingSep))) {
      segments.pop();
      poppedRelativeTime = true;
      continue;
    }
    const hasPrecedingText = segments.slice(0, -1).some((seg) => seg.trim().length > 0);
    if (hasPrecedingText && PURE_DIGITS_RE.test(last)) {
      segments.pop();
      continue;
    }
    break;
  }

  return classifyCandidateTitle(segments.join(''), !poppedRelativeTime);
}

function extractTitleFromLink(link: Element): TitleCandidate {
  let sawPlaceholder = false;

  const directOriginal = link.getAttribute('data-agy-original-title');
  const nestedOriginalEl = !directOriginal ? link.querySelector?.('[data-agy-original-title]') : null;
  const nestedOriginal = nestedOriginalEl && !isExcludedTitleElement(nestedOriginalEl)
    ? nestedOriginalEl.getAttribute('data-agy-original-title')
    : null;
  const originalAttr = classifyCandidateTitle(directOriginal ?? nestedOriginal, false);
  if (originalAttr.title) return originalAttr;
  sawPlaceholder ||= originalAttr.placeholder;

  const ariaLabel = classifyCandidateTitle(link.getAttribute('aria-label'), false);
  if (ariaLabel.title) return ariaLabel;
  sawPlaceholder ||= ariaLabel.placeholder;

  const attrTitle = classifyCandidateTitle(link.getAttribute('title'), false);
  sawPlaceholder ||= attrTitle.placeholder;

  const runTopEl = link.querySelector?.('.pt-run-top');
  if (runTopEl && !isExcludedTitleElement(runTopEl)) {
    const runTopTitle = extractDomTitleFromElement(runTopEl, false);
    if (runTopTitle.title) {
      if (attrTitle.title && /(?:\.{2,}|…)$/.test(runTopTitle.title) && attrTitle.title.length > runTopTitle.title.length) {
        return attrTitle;
      }
      return runTopTitle;
    }
    sawPlaceholder ||= runTopTitle.placeholder;
  }

  const domTitle = extractDomTitleFromElement(link, true);
  if (domTitle.title) {
    if (attrTitle.title && /(?:\.{2,}|…)$/.test(domTitle.title) && attrTitle.title.length > domTitle.title.length) {
      return attrTitle;
    }
    return domTitle;
  }
  sawPlaceholder ||= domTitle.placeholder;

  if (attrTitle.title) return attrTitle;
  return { placeholder: sawPlaceholder };
}

function extractDocumentFallbackTitle(rawTitle: string | undefined): string | undefined {
  if (typeof rawTitle !== 'string') return undefined;
  let cleaned = rawTitle.replace(/\s+/g, ' ').trim();
  cleaned = cleaned.replace(/^\(\d+\)\s+/, '').trim();
  cleaned = cleaned.replace(DOC_TITLE_HOST_SUFFIX_RE, '').trim();
  cleaned = cleaned.replace(/\s*(?:-|—|–|\|)\s*Antigravity$/i, '').trim();
  cleaned = cleaned.replace(DOC_TITLE_HOST_SUFFIX_RE, '').trim();
  if (!cleaned || /^Antigravity$/i.test(cleaned)) return undefined;
  const firstSegment = cleaned.split(DOC_TITLE_SEGMENT_SPLIT_RE)[0]?.trim() ?? '';
  if (!firstSegment || isPlaceholderTitle(firstSegment)) return undefined;
  return normalizeCandidateTitle(cleaned, false);
}

export function extractSidebarConversationTitles(
  doc: Document,
  currentConversationId?: string,
): Record<string, string> {
  const titles: Record<string, string> = {};
  const placeholderIds = new Set<string>();
  const links = typeof doc.querySelectorAll === 'function'
    ? Array.from(doc.querySelectorAll('a[href^="/c/"]'))
    : [];
  for (const link of links) {
    if (link.closest?.(`[${ROOT_ATTR}]`)) continue;
    const id = extractConversationIdFromPathname(link.getAttribute('href') ?? '');
    if (!id || !isSafeConversationId(id)) continue;
    if (Object.prototype.hasOwnProperty.call(titles, id)) continue;
    const candidate = extractTitleFromLink(link);
    if (candidate.title) {
      titles[id] = candidate.title;
      placeholderIds.delete(id);
    } else if (candidate.placeholder) {
      placeholderIds.add(id);
    }
  }

  const currentId = currentConversationId?.trim() ?? '';
  if (
    currentId &&
    isSafeConversationId(currentId) &&
    !Object.prototype.hasOwnProperty.call(titles, currentId) &&
    !placeholderIds.has(currentId)
  ) {
    const fallbackTitle = extractDocumentFallbackTitle(doc.title);
    if (fallbackTitle) {
      titles[currentId] = fallbackTitle;
    }
  }

  return titles;
}

function findDirectChild(overviewEl: Element, selector: string, nestedTestId: string): Element | null {
  for (const child of Array.from(overviewEl.children)) {
    if (child.matches?.(selector)) return child;
    if (child.querySelector?.(`[data-testid="${nestedTestId}"]`)) return child;
  }
  return null;
}

function ensureOverviewPlacement(overviewEl: Element, mountEl: HTMLElement): void {
  const progressMount = findDirectChild(overviewEl, '[data-agy-powertools-root="progress"]', 'agy-progress-panel');
  const quotaMount = findDirectChild(overviewEl, '[data-agy-powertools-root="overview-quota"]', 'agy-overview-quota');

  // Insert directly before progressMount (or quotaMount when progressMount is absent) so
  // agy-powertools' nextSibling check (progress -> ext -> quota -> null) never triggers DOM thrashing.
  // CSS flex order puts [data-zerogrok-overview-root] visually below progress and above quota.
  const targetBefore = progressMount ?? quotaMount ?? null;
  if (mountEl.parentNode === overviewEl && mountEl.nextSibling === targetBefore) {
    return;
  }
  overviewEl.insertBefore(mountEl, targetBefore);
}

function isVisibleElement(el: Element): boolean {
  const htmlEl = el as HTMLElement;
  if (typeof htmlEl.getBoundingClientRect === 'function') {
    const rect = htmlEl.getBoundingClientRect();
    if (rect.width > 0 || rect.height > 0) return true;
  }
  return el.isConnected;
}

function findZeroGrokAuxTab(doc: Document): HTMLElement | null {
  const auxSplit = doc.querySelector('[data-testid="aux-pane-split"]');
  if (!auxSplit) return null;
  const candidates = Array.from(auxSplit.querySelectorAll('button, [role="tab"]'));
  for (const el of candidates) {
    if (el.closest(`[${ROOT_ATTR}]`)) continue;
    const label = (el.textContent ?? '').trim();
    if (label === 'ZeroGrok' && isVisibleElement(el)) {
      return el as HTMLElement;
    }
  }
  return null;
}

function findPluginsRow(overviewEl: Element): HTMLElement | null {
  const byTestId = overviewEl.querySelector('[data-testid="overview-panel-row-plugins"]');
  if (byTestId) return byTestId as HTMLElement;
  const buttons = Array.from(overviewEl.querySelectorAll('button, a, [role="button"]'));
  for (const el of buttons) {
    if (el.closest(`[${ROOT_ATTR}]`)) continue;
    const text = (el.textContent ?? '').trim();
    if (/^(?:插件|Plugins)$/i.test(text)) {
      return el as HTMLElement;
    }
  }
  return null;
}

function findZeroGrokMenuItem(doc: Document): HTMLElement | null {
  const candidates = Array.from(
    doc.querySelectorAll('[role="menuitem"], [role="option"], [data-radix-collection-item], button, a'),
  );
  let partialMatch: HTMLElement | null = null;
  for (const el of candidates) {
    if (el.closest(`[${ROOT_ATTR}]`) || el.closest('[data-testid="overview-panel-row-plugins"]')) continue;
    const text = (el.textContent ?? '').trim();
    if (!text || !isVisibleElement(el)) continue;
    if (text === 'ZeroGrok') return el as HTMLElement;
    if (!partialMatch && /^ZeroGrok(?:\s|$)/i.test(text)) {
      partialMatch = el as HTMLElement;
    }
  }
  return partialMatch;
}

function buildChevronSvg(doc: Document): SVGElement | null {
  if (typeof doc.createElementNS !== 'function') return null;
  const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
  svg.setAttribute('class', 'zg-ov-chev');
  svg.setAttribute('viewBox', '0 0 16 16');
  svg.setAttribute('width', '15');
  svg.setAttribute('height', '15');
  svg.setAttribute('aria-hidden', 'true');
  const path = doc.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M6 4l4 4-4 4');
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.6');
  path.setAttribute('stroke-linecap', 'round');
  path.setAttribute('stroke-linejoin', 'round');
  svg.appendChild(path);
  return svg;
}

export function mountZeroGrokOverview(options: ZeroGrokOverviewMountOptions = {}): ZeroGrokOverviewController {
  const doc = options.doc ?? document;
  const win = options.win ?? (window as Window & typeof globalThis);
  const version = options.version ?? (typeof __ZEROGROK_OVERVIEW_WIDGET_VERSION__ === 'string' ? __ZEROGROK_OVERVIEW_WIDGET_VERSION__ : 'dev');
  const rawOwner = options.ownerId ?? (typeof __ZEROGROK_OVERVIEW_WIDGET_OWNER__ === 'string' ? __ZEROGROK_OVERVIEW_WIDGET_OWNER__ : '');
  const ownerId = rawOwner.trim() || undefined;
  const cssText = options.cssText ?? (typeof __ZEROGROK_OVERVIEW_WIDGET_CSS__ === 'string' ? __ZEROGROK_OVERVIEW_WIDGET_CSS__ : '');
  const now = options.now ?? (() => Date.now());
  const notifyHost = options.notifyHost ?? ((msg: Record<string, unknown>) => {
    try {
      const fn = (win as unknown as { __zeroGrokOverviewHost?: (raw: string) => void }).__zeroGrokOverviewHost;
      if (typeof fn === 'function') fn(JSON.stringify(msg));
    } catch {}
  });

  if (cssText && doc.head) {
    const prevStyle = doc.head.querySelector(`style[${STYLE_ATTR}]`);
    if (prevStyle) prevStyle.remove();
    const styleEl = doc.createElement('style');
    styleEl.setAttribute(STYLE_ATTR, '1');
    styleEl.textContent = cssText;
    doc.head.appendChild(styleEl);
  }

  const mountEl = doc.createElement('div');
  mountEl.setAttribute(ROOT_ATTR, '1');
  mountEl.setAttribute('data-testid', 'zerogrok-overview-root');

  const sectionEl = doc.createElement('section');
  sectionEl.className = 'zg-ov-sec';
  sectionEl.setAttribute('data-testid', 'zerogrok-overview-panel');

  const toggleBtn = doc.createElement('button');
  toggleBtn.type = 'button';
  toggleBtn.className = 'zg-ov-toggle';
  toggleBtn.setAttribute('data-testid', 'zerogrok-overview-toggle');
  toggleBtn.setAttribute('aria-expanded', 'true');

  const titleEl = doc.createElement('span');
  titleEl.className = 'zg-ov-title';
  titleEl.textContent = 'ZeroGrok';

  const badgeEl = doc.createElement('span');
  badgeEl.className = 'zg-ov-badge';
  badgeEl.setAttribute('data-testid', 'zerogrok-overview-badge');
  badgeEl.textContent = '0';

  toggleBtn.appendChild(titleEl);
  toggleBtn.appendChild(badgeEl);
  const chevEl = buildChevronSvg(doc);
  if (chevEl) toggleBtn.appendChild(chevEl);

  const bodyEl = doc.createElement('div');
  bodyEl.className = 'zg-ov-body';
  bodyEl.setAttribute('data-testid', 'zerogrok-overview-list');

  sectionEl.appendChild(toggleBtn);
  sectionEl.appendChild(bodyEl);
  mountEl.appendChild(sectionEl);

  const rowMap = new Map<string, RowEntry>();
  let currentConversationId = extractConversationIdFromPathname(win.location?.pathname ?? '');
  let lastNotifiedConversationId: string | null = null;
  let currentItems: OverviewRunningBotItem[] = [];
  let open = true;
  let wasVisible = false;
  let disposed = false;
  let tickTimer: ReturnType<typeof setInterval> | null = null;
  let routeTimer: ReturnType<typeof setInterval> | null = null;
  let menuPollTimer: ReturnType<typeof setTimeout> | null = null;
  let titleSyncTimer: ReturnType<typeof setTimeout> | null = null;
  const clickSyncTimers = new Set<ReturnType<typeof setTimeout>>();
  let lastSentTitlesJson = '';

  const lastStopEmittedAt = new Map<string, number>();
  const lastConvStatus = new Map<string, number>();
  let storeUnsub: (() => void) | null = null;
  let subscribedStore: HostReduxStore | null = null;

  const emitConversationStop = (convId: string, source: 'stop_button' | 'host_cancelling') => {
    const cleanId = convId.trim();
    if (disposed || !isSafeConversationId(cleanId)) return;
    const nowMs = now();
    const prevAt = lastStopEmittedAt.get(cleanId);
    if (prevAt !== undefined && nowMs - prevAt < STOP_EMIT_DEDUP_MS) {
      return;
    }
    if (!lastStopEmittedAt.has(cleanId) && lastStopEmittedAt.size >= 500) {
      const oldest = lastStopEmittedAt.keys().next().value;
      if (oldest !== undefined) lastStopEmittedAt.delete(oldest);
    }
    lastStopEmittedAt.set(cleanId, nowMs);
    notifyHost({ type: 'conversation_stop', conversationId: cleanId, source });
  };

  const checkHostStoreCancels = () => {
    if (disposed || !subscribedStore) return;
    try {
      const summaries = subscribedStore.getState()?.trajectorySummaries?.summaries;
      if (!summaries || typeof summaries !== 'object') return;
      for (const [convId, entry] of Object.entries(summaries)) {
        if (!isSafeConversationId(convId)) continue;
        const status = Number(entry?.status || 0);
        const prev = lastConvStatus.get(convId);
        if (!lastConvStatus.has(convId) && lastConvStatus.size >= MAX_TRACKED_HOST_STATUSES) {
          const oldest = lastConvStatus.keys().next().value;
          if (oldest !== undefined) lastConvStatus.delete(oldest);
        }
        lastConvStatus.set(convId, status);

        const rawReason =
          entry?.executorMetadata?.terminationReason ??
          entry?.latestExecutorTerminationReason ??
          entry?.terminationReason;
        const isUserCanceled =
          typeof rawReason === 'string' && /USER_CANCELED|USER_CANCELLED/i.test(rawReason);

        if ((prev !== undefined && prev !== 3 && status === 3) || ((prev === 2 || prev === 4) && status === 1 && isUserCanceled)) {
          emitConversationStop(convId, 'host_cancelling');
        }
      }
    } catch {
      // Ignore host store inspection errors.
    }
  };

  const syncHostStoreSubscription = () => {
    if (disposed || storeUnsub) return;
    const hostStore = findHostReduxStore(doc);
    if (!hostStore) return;
    subscribedStore = hostStore;
    try {
      const initialSummaries = hostStore.getState()?.trajectorySummaries?.summaries;
      if (initialSummaries && typeof initialSummaries === 'object') {
        for (const [convId, entry] of Object.entries(initialSummaries)) {
          if (!isSafeConversationId(convId)) continue;
          if (!lastConvStatus.has(convId) && lastConvStatus.size >= MAX_TRACKED_HOST_STATUSES) {
            const oldest = lastConvStatus.keys().next().value;
            if (oldest !== undefined) lastConvStatus.delete(oldest);
          }
          lastConvStatus.set(convId, Number(entry?.status || 0));
        }
      }
      const unsub = hostStore.subscribe(checkHostStoreCancels);
      storeUnsub = typeof unsub === 'function' ? unsub : () => {};
    } catch {
      subscribedStore = null;
      storeUnsub = null;
    }
  };

  const stopMenuPoll = () => {
    if (menuPollTimer !== null) {
      clearTimeout(menuPollTimer);
      menuPollTimer = null;
    }
  };

  const stopTitleSync = () => {
    if (titleSyncTimer !== null) {
      clearTimeout(titleSyncTimer);
      titleSyncTimer = null;
    }
  };

  const syncConversationTitles = () => {
    if (disposed) return;
    stopTitleSync();
    const titles = extractSidebarConversationTitles(doc, currentConversationId);
    const keys = Object.keys(titles).sort();
    if (keys.length === 0) return;
    const ordered: Record<string, string> = {};
    for (const key of keys) {
      ordered[key] = titles[key];
    }
    const serialized = JSON.stringify(ordered);
    if (serialized === lastSentTitlesJson) return;
    lastSentTitlesJson = serialized;
    notifyHost({ type: 'conversation_titles', titles: ordered });
  };

  const scheduleTitleSync = () => {
    if (disposed) return;
    stopTitleSync();
    titleSyncTimer = setTimeout(() => {
      titleSyncTimer = null;
      syncConversationTitles();
    }, TITLE_SYNC_DEBOUNCE_MS);
  };

  const openZeroGrokPanel = (item: OverviewRunningBotItem) => {
    notifyHost({
      type: 'open_manager',
      conversationId: currentConversationId,
      runId: item.runId,
      rootRunId: item.rootRunId,
      botId: item.botId,
    });

    const existingTab = findZeroGrokAuxTab(doc);
    if (existingTab) {
      existingTab.click();
      return;
    }

    const overviewEl = doc.querySelector('[data-testid="overview-panel"]');
    const pluginsRow = overviewEl ? findPluginsRow(overviewEl) : null;
    if (!pluginsRow) return;

    pluginsRow.click();
    stopMenuPoll();
    let attempts = 0;
    const pollForMenu = () => {
      if (disposed) return;
      const menuItem = findZeroGrokMenuItem(doc);
      if (menuItem) {
        menuItem.click();
        menuPollTimer = null;
        return;
      }
      attempts += 1;
      if (attempts < 12) {
        menuPollTimer = setTimeout(pollForMenu, 50);
      } else {
        menuPollTimer = null;
      }
    };
    menuPollTimer = setTimeout(pollForMenu, 40);
  };

  const updateTickClock = () => {
    if (!open || rowMap.size === 0) return;
    const nowMs = now();
    for (const entry of rowMap.values()) {
      entry.elapsedEl.textContent = formatElapsedCompact(nowMs - entry.startedAtMs);
    }
  };

  const syncTickTimer = () => {
    const shouldTick = !disposed && currentItems.length > 0 && open;
    if (shouldTick && tickTimer === null) {
      tickTimer = setInterval(updateTickClock, 1000);
    } else if (!shouldTick && tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  };

  const renderState = () => {
    if (disposed) return;
    const overviewEl = doc.querySelector('[data-testid="overview-panel"]');
    const visible = Boolean(overviewEl && currentItems.length > 0);

    if (!visible) {
      if (mountEl.parentNode) {
        mountEl.remove();
      }
      wasVisible = false;
      syncTickTimer();
      return;
    }

    if (!wasVisible) {
      open = true;
    }
    wasVisible = true;

    const nextBadgeText = String(currentItems.length);
    if (toggleBtn.getAttribute('aria-expanded') !== (open ? 'true' : 'false')) {
      toggleBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
    if (badgeEl.textContent !== nextBadgeText) {
      badgeEl.textContent = nextBadgeText;
    }
    bodyEl.hidden = !open;
    bodyEl.style.display = open ? '' : 'none';

    const activeIds = new Set(currentItems.map((item) => item.runId));
    for (const [runId, entry] of rowMap) {
      if (!activeIds.has(runId)) {
        entry.button.remove();
        rowMap.delete(runId);
      }
    }

    const nowMs = now();
    let previousEl: HTMLElement | null = null;
    for (const item of currentItems) {
      let entry = rowMap.get(item.runId);
      if (!entry) {
        const button = doc.createElement('button');
        button.type = 'button';
        button.className = 'zg-ov-row';
        button.setAttribute('data-testid', `zerogrok-overview-row-${item.runId}`);

        const avatarWrap = doc.createElement('span');
        avatarWrap.className = 'zg-ov-avatar';
        avatarWrap.setAttribute('aria-hidden', 'true');
        const svg = createBotAvatar(doc, item.avatarSlot, 20);
        if (svg) avatarWrap.appendChild(svg);

        const nameEl = doc.createElement('span');
        nameEl.className = 'zg-ov-name';

        const elapsedEl = doc.createElement('span');
        elapsedEl.className = 'zg-ov-elapsed';

        const engineEl = doc.createElement('span');
        engineEl.className = 'zg-ov-engine';

        button.appendChild(avatarWrap);
        button.appendChild(nameEl);
        button.appendChild(elapsedEl);
        button.appendChild(engineEl);

        const capturedRunId = item.runId;
        button.addEventListener('click', () => {
          const latest = currentItems.find((candidate) => candidate.runId === capturedRunId) ?? item;
          openZeroGrokPanel(latest);
        });

        entry = {
          button,
          avatarWrap,
          avatarSlot: item.avatarSlot,
          nameEl,
          elapsedEl,
          engineEl,
          childDot: null,
          startedAtMs: item.startedAtMs,
        };
        rowMap.set(item.runId, entry);
      } else if (entry.avatarSlot !== item.avatarSlot) {
        const svg = createBotAvatar(doc, item.avatarSlot, 20);
        if (svg) entry.avatarWrap.replaceChildren(svg);
        entry.avatarSlot = item.avatarSlot;
      }

      entry.startedAtMs = item.startedAtMs;
      const childFlag = item.isChild ? 'true' : 'false';
      if (entry.button.getAttribute('data-child') !== childFlag) {
        entry.button.setAttribute('data-child', childFlag);
      }
      if (item.isChild && !entry.childDot) {
        const dot = doc.createElement('span');
        dot.className = 'zg-ov-child-dot';
        dot.setAttribute('aria-hidden', 'true');
        entry.button.insertBefore(dot, entry.avatarWrap);
        entry.childDot = dot;
      } else if (!item.isChild && entry.childDot) {
        entry.childDot.remove();
        entry.childDot = null;
      }

      if (entry.nameEl.textContent !== item.botName) {
        entry.nameEl.textContent = item.botName;
      }
      const nextElapsed = formatElapsedCompact(nowMs - item.startedAtMs);
      if (entry.elapsedEl.textContent !== nextElapsed) {
        entry.elapsedEl.textContent = nextElapsed;
      }
      if (entry.engineEl.textContent !== item.agent) {
        entry.engineEl.textContent = item.agent;
      }

      const tip = item.lastProgress || item.taskPreview || item.botName;
      if (entry.button.title !== tip) {
        entry.button.title = tip;
      }
      if (entry.button.getAttribute('data-pt-tip') !== tip) {
        entry.button.setAttribute('data-pt-tip', tip);
      }
      if (entry.button.getAttribute('data-pt-tip-place') !== 'left') {
        entry.button.setAttribute('data-pt-tip-place', 'left');
      }

      const expectedNext = previousEl ? previousEl.nextSibling : bodyEl.firstChild;
      if (entry.button.parentNode !== bodyEl || entry.button !== expectedNext) {
        bodyEl.insertBefore(entry.button, expectedNext);
      }
      previousEl = entry.button;
    }

    ensureOverviewPlacement(overviewEl!, mountEl);
    syncTickTimer();
  };

  toggleBtn.addEventListener('click', () => {
    open = !open;
    renderState();
  });

  const syncConversation = (forceNotify = false, deferTitleSync = false) => {
    if (disposed) return;
    const nextConversationId = extractConversationIdFromPathname(win.location?.pathname ?? '');
    const conversationChanged = nextConversationId !== currentConversationId;
    if (conversationChanged) {
      currentConversationId = nextConversationId;
      currentItems = [];
      wasVisible = false;
      open = true;
      renderState();
    }
    syncHostStoreSubscription();
    if (lastNotifiedConversationId !== currentConversationId || (forceNotify && currentConversationId)) {
      lastNotifiedConversationId = currentConversationId;
      notifyHost({ type: 'conversation', conversationId: currentConversationId });
    }
    if (deferTitleSync && !conversationChanged) {
      scheduleTitleSync();
    } else if (conversationChanged || forceNotify || titleSyncTimer === null) {
      syncConversationTitles();
    }
  };

  const onPopState = () => syncConversation();
  const onWindowFocus = () => syncConversation(true);
  const onVisibilityChange = () => {
    if (!(doc as { hidden?: boolean }).hidden) syncConversation(true);
  };
  const onDocumentClick = (event: MouseEvent) => {
    if (disposed) return;
    const target = event.target as Element | null;
    if (!target) return;
    if (isMainConversationStopButton(target, doc)) {
      const convId = extractConversationIdFromPathname(win.location?.pathname ?? '') || currentConversationId;
      if (convId) emitConversationStop(convId, 'stop_button');
      return;
    }
    const { metaKey, ctrlKey, shiftKey, altKey, button } = event;
    if (metaKey || ctrlKey || shiftKey || altKey || (typeof button === 'number' && button !== 0)) return;
    let clickedId = '';
    const link = target.closest?.('a[href^="/c/"]');
    if (link && !link.closest?.(`[${ROOT_ATTR}]`)) {
      clickedId = extractConversationIdFromPathname(link.getAttribute('href') ?? '');
    } else {
      const row = target.closest?.('[data-testid="conversation-row-sidebar"]');
      const btn = target.closest?.('button, [role="button"]');
      if (row && !row.closest?.(`[${ROOT_ATTR}]`) && (!btn || btn === row)) {
        clickedId = row.getAttribute('data-cascade-id')?.trim() ?? '';
      }
    }
    if (!clickedId || !isSafeConversationId(clickedId)) return;
    if (clickedId === currentConversationId) {
      notifyHost({ type: 'conversation', conversationId: clickedId, force: true });
      return;
    }
    for (const delayMs of [0, 60]) {
      const timer = setTimeout(() => {
        clickSyncTimers.delete(timer);
        syncConversation();
      }, delayMs);
      clickSyncTimers.add(timer);
    }
  };
  if (typeof win.addEventListener === 'function') {
    win.addEventListener('popstate', onPopState);
    win.addEventListener('focus', onWindowFocus);
  }
  if (typeof doc.addEventListener === 'function') {
    doc.addEventListener('visibilitychange', onVisibilityChange);
    doc.addEventListener('click', onDocumentClick, true);
  }

  let observer: MutationObserver | null = null;
  if (typeof MutationObserver === 'function' && doc.body) {
    observer = new MutationObserver((mutations) => {
      if (mutations.length > 0 && mutations.every((m) => mountEl.contains(m.target))) {
        return;
      }
      syncConversation(false, true);
      if (currentItems.length > 0) {
        renderState();
      }
    });
    observer.observe(doc.body, { childList: true, subtree: true });
  }

  routeTimer = setInterval(() => syncConversation(), 500);
  syncConversation();

  const controller: ZeroGrokOverviewController = {
    version,
    ...(ownerId ? { ownerId } : {}),
    update(payload: OverviewPayload) {
      if (disposed) return;
      const activeId = extractConversationIdFromPathname(win.location?.pathname ?? '');
      if (activeId !== currentConversationId) {
        currentConversationId = activeId;
      }
      if (payload.conversationId !== currentConversationId) {
        return;
      }
      currentItems = Array.isArray(payload.items) ? payload.items : [];
      renderState();
    },
    isDisposed() {
      return disposed;
    },
    getState() {
      return {
        conversationId: currentConversationId,
        open,
        itemCount: currentItems.length,
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      stopMenuPoll();
      stopTitleSync();
      for (const timer of clickSyncTimers) {
        clearTimeout(timer);
      }
      clickSyncTimers.clear();
      if (tickTimer !== null) {
        clearInterval(tickTimer);
        tickTimer = null;
      }
      if (routeTimer !== null) {
        clearInterval(routeTimer);
        routeTimer = null;
      }
      observer?.disconnect();
      observer = null;
      if (typeof win.removeEventListener === 'function') {
        win.removeEventListener('popstate', onPopState);
        win.removeEventListener('focus', onWindowFocus);
      }
      if (typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('visibilitychange', onVisibilityChange);
        doc.removeEventListener('click', onDocumentClick, true);
      }
      try { storeUnsub?.(); } catch (_err) { /* ignore host store unsubscribe errors during teardown */ }
      storeUnsub = null;
      subscribedStore = null;
      lastConvStatus.clear();
      lastStopEmittedAt.clear();
      rowMap.clear();
      mountEl.remove();
      doc.head?.querySelector(`style[${STYLE_ATTR}]`)?.remove();
      const g = globalThis as { __zeroGrokOverview?: unknown };
      if (g.__zeroGrokOverview === controller) {
        delete g.__zeroGrokOverview;
      }
    },
  };
  return controller;
}

// Auto-mount inside browser/Antigravity renderer window when loaded as an injected IIFE.
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const g = globalThis as unknown as {
    __zeroGrokOverview?: ZeroGrokOverviewController;
    __ZEROGROK_OVERVIEW_WIDGET_VERSION__?: string;
    __ZEROGROK_OVERVIEW_WIDGET_OWNER__?: string;
  };
  const nextVersion = typeof g.__ZEROGROK_OVERVIEW_WIDGET_VERSION__ === 'string'
    ? g.__ZEROGROK_OVERVIEW_WIDGET_VERSION__
    : (typeof __ZEROGROK_OVERVIEW_WIDGET_VERSION__ === 'string' ? __ZEROGROK_OVERVIEW_WIDGET_VERSION__ : 'dev');
  const nextOwner = typeof g.__ZEROGROK_OVERVIEW_WIDGET_OWNER__ === 'string' && g.__ZEROGROK_OVERVIEW_WIDGET_OWNER__.trim()
    ? g.__ZEROGROK_OVERVIEW_WIDGET_OWNER__.trim()
    : undefined;
  const existing = g.__zeroGrokOverview;
  const alive = Boolean(existing && !existing.isDisposed?.());
  const ownerOk = !nextOwner || Boolean(existing?.ownerId);
  if (!alive || existing?.version !== nextVersion || !ownerOk) {
    try { existing?.dispose?.(); } catch (_err) { /* ignore stale widget dispose failure before remount */ }
    g.__zeroGrokOverview = mountZeroGrokOverview({
      version: nextVersion,
      ...(nextOwner ? { ownerId: nextOwner } : {}),
    });
  }
}
