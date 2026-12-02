import { createBotAvatar } from '../ui/avatar.ts';
import type { OverviewPayload, OverviewRunningBotItem } from './conversation-runs.ts';

declare const __ZEROGROK_OVERVIEW_WIDGET_CSS__: string | undefined;
declare const __ZEROGROK_OVERVIEW_WIDGET_VERSION__: string | undefined;

export interface ZeroGrokOverviewController {
  version: string;
  update(payload: OverviewPayload): void;
  dispose(): void;
  getState(): { conversationId: string; open: boolean; itemCount: number };
}

export interface ZeroGrokOverviewMountOptions {
  doc?: Document;
  win?: Window & typeof globalThis;
  version?: string;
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
const STYLE_ATTR = 'data-zerogrok-overview-style';
const ROOT_ATTR = 'data-zerogrok-overview-root';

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

  const stopMenuPoll = () => {
    if (menuPollTimer !== null) {
      clearTimeout(menuPollTimer);
      menuPollTimer = null;
    }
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

  const syncConversation = (forceNotify = false) => {
    if (disposed) return;
    const nextConversationId = extractConversationIdFromPathname(win.location?.pathname ?? '');
    if (nextConversationId !== currentConversationId) {
      currentConversationId = nextConversationId;
      currentItems = [];
      wasVisible = false;
      open = true;
      renderState();
    }
    if (lastNotifiedConversationId !== currentConversationId || (forceNotify && currentConversationId)) {
      lastNotifiedConversationId = currentConversationId;
      notifyHost({ type: 'conversation', conversationId: currentConversationId });
    }
  };

  const onPopState = () => syncConversation();
  const onWindowFocus = () => syncConversation(true);
  const onVisibilityChange = () => {
    if (!(doc as { hidden?: boolean }).hidden) syncConversation(true);
  };
  if (typeof win.addEventListener === 'function') {
    win.addEventListener('popstate', onPopState);
    win.addEventListener('focus', onWindowFocus);
  }
  if (typeof doc.addEventListener === 'function') {
    doc.addEventListener('visibilitychange', onVisibilityChange);
  }

  let observer: MutationObserver | null = null;
  if (typeof MutationObserver === 'function' && doc.body) {
    observer = new MutationObserver((mutations) => {
      if (mutations.length > 0 && mutations.every((m) => mountEl.contains(m.target))) {
        return;
      }
      syncConversation();
      if (currentItems.length > 0) {
        renderState();
      }
    });
    observer.observe(doc.body, { childList: true, subtree: true });
  }

  routeTimer = setInterval(() => syncConversation(), 500);
  syncConversation();

  return {
    version,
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
      }
      rowMap.clear();
      mountEl.remove();
      doc.head?.querySelector(`style[${STYLE_ATTR}]`)?.remove();
    },
  };
}

// Auto-mount inside browser/Antigravity renderer window when loaded as an injected IIFE.
if (typeof window !== 'undefined' && typeof document !== 'undefined') {
  const g = globalThis as unknown as {
    __zeroGrokOverview?: ZeroGrokOverviewController;
  };
  const nextVersion = typeof __ZEROGROK_OVERVIEW_WIDGET_VERSION__ === 'string'
    ? __ZEROGROK_OVERVIEW_WIDGET_VERSION__
    : 'dev';
  if (!g.__zeroGrokOverview || g.__zeroGrokOverview.version !== nextVersion) {
    g.__zeroGrokOverview?.dispose?.();
    g.__zeroGrokOverview = mountZeroGrokOverview({ version: nextVersion });
  }
}
