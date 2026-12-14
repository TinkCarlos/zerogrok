import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { mkdir, mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, it } from 'node:test';
import {
  ConversationRunIndex,
  extractConversationDispatchHints,
  extractConversationRunHints,
  resolveConversationRunningBots,
  TranscriptHintsCache,
} from '../../../src/overview/conversation-runs.ts';
import { isAntigravityHubTarget, OverviewCdpBridge } from '../../../src/overview/cdp-bridge.ts';
import { getOverviewWidgetSource } from '../../../src/overview/widget-source.ts';
import { createBotRuntime } from '../../../src/mcp/runtime.ts';
import {
  extractSidebarConversationTitles,
  isMainConversationStopButton,
  mountZeroGrokOverview,
} from '../../../src/overview/overview-widget.ts';
import { CONVERSATION_CANCEL_SIGNAL_PREFIX, CONVERSATION_TITLES_CACHE_FILE, conversationCancelSignalFileName } from '../../../src/shared/plugin-data.ts';
import type { ProjectRunTree } from '../../../src/shared/run-projects.ts';
import type { BotConfig, BotRunRecord } from '../../../src/shared/types.ts';
import { assignAvatarSlots } from '../../../src/ui/avatar.ts';

class FakeText {
  nodeType = 3;
  textContent: string;
  parentNode: FakeEl | null = null;
  constructor(text: string) {
    this.textContent = text;
  }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.children.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.children.length ? this.parentNode.children[idx + 1] : null;
  }
  remove(): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }
}

type FakeNode = FakeEl | FakeText;

function matchesSelector(el: FakeEl, selector: string): boolean {
  for (const part of selector.split(',').map((s) => s.trim()).filter(Boolean)) {
    const attrMatch = part.match(/^([a-zA-Z0-9_-]+)?\[([a-zA-Z0-9_-]+)(?:(\^)?="([^"]*)")?\]$/);
    if (attrMatch) {
      if (attrMatch[1] && el.tagName.toLowerCase() !== attrMatch[1].toLowerCase()) continue;
      const val = el.getAttribute(attrMatch[2]);
      if (attrMatch[4] === undefined) {
        if (val !== null) return true;
      } else if (attrMatch[3] === '^') {
        if (val !== null && val.startsWith(attrMatch[4])) return true;
      } else if (val === attrMatch[4]) {
        return true;
      }
      continue;
    }
    const clsMatch = part.match(/^\.([a-zA-Z0-9_-]+)$/);
    if (clsMatch) {
      if (el.className.split(/\s+/).includes(clsMatch[1])) return true;
      continue;
    }
    if (/^[a-zA-Z0-9_-]+$/.test(part) && el.tagName.toLowerCase() === part.toLowerCase()) {
      return true;
    }
  }
  return false;
}

class FakeEl {
  nodeType = 1;
  tagName: string;
  ownerDocument: FakeDoc;
  attrs = new Map<string, string>();
  children: FakeNode[] = [];
  parentNode: FakeEl | null = null;
  listeners = new Map<string, Array<() => void>>();
  style: Record<string, string> = {};
  hidden = false;
  type = '';
  title = '';

  constructor(tag: string, ownerDocument: FakeDoc) {
    this.tagName = tag.toUpperCase();
    this.ownerDocument = ownerDocument;
  }

  get childNodes(): FakeNode[] {
    return this.children;
  }
  contains(target: FakeNode | null): boolean {
    let cur: FakeNode | null = target;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }

  get className(): string {
    return this.attrs.get('class') ?? '';
  }
  set className(val: string) {
    this.attrs.set('class', val);
  }
  get isConnected(): boolean {
    let cur: FakeEl | null = this;
    while (cur) {
      if (cur === this.ownerDocument.head || cur === this.ownerDocument.body) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  get firstChild(): FakeNode | null {
    return this.children[0] ?? null;
  }
  get nextSibling(): FakeNode | null {
    if (!this.parentNode) return null;
    const idx = this.parentNode.children.indexOf(this);
    return idx >= 0 && idx + 1 < this.parentNode.children.length ? this.parentNode.children[idx + 1] : null;
  }
  get textContent(): string {
    return this.children.map((c) => c.textContent).join('');
  }
  set textContent(val: string) {
    for (const c of this.children) c.parentNode = null;
    this.children = val ? [new FakeText(val)] : [];
    for (const c of this.children) c.parentNode = this;
  }
  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
    if (name === 'title') this.title = value;
  }
  getAttribute(name: string): string | null {
    if (name === 'title' && this.title) return this.title;
    return this.attrs.get(name) ?? null;
  }
  matches(selector: string): boolean {
    return matchesSelector(this, selector);
  }
  closest(selector: string): FakeEl | null {
    let cur: FakeEl | null = this;
    while (cur) {
      if (cur.matches(selector)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  appendChild<T extends FakeNode>(child: T): T {
    return this.insertBefore(child, null);
  }
  insertBefore<T extends FakeNode>(child: T, ref: FakeNode | null): T {
    if (child.parentNode) child.remove();
    child.parentNode = this;
    if (!ref) {
      this.children.push(child);
      return child;
    }
    const idx = this.children.indexOf(ref);
    if (idx >= 0) this.children.splice(idx, 0, child);
    else this.children.push(child);
    return child;
  }
  replaceChildren(...nodes: FakeNode[]): void {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    for (const n of nodes) this.appendChild(n);
  }
  remove(): void {
    if (!this.parentNode) return;
    const idx = this.parentNode.children.indexOf(this);
    if (idx >= 0) this.parentNode.children.splice(idx, 1);
    this.parentNode = null;
  }
  addEventListener(type: string, cb: (...args: unknown[]) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(cb);
    this.listeners.set(type, arr);
  }
  removeEventListener(type: string, cb: (...args: unknown[]) => void): void {
    const arr = this.listeners.get(type) ?? [];
    this.listeners.set(type, arr.filter((fn) => fn !== cb));
  }
  click(): void {
    for (const cb of this.listeners.get('click') ?? []) cb();
  }
  getBoundingClientRect() {
    return { width: 100, height: 24, top: 0, left: 0, right: 100, bottom: 24 };
  }
  querySelectorAll(selector: string): FakeEl[] {
    const out: FakeEl[] = [];
    const walk = (node: FakeEl) => {
      for (const child of node.children) {
        if (child instanceof FakeEl) {
          if (matchesSelector(child, selector)) out.push(child);
          walk(child);
        }
      }
    };
    walk(this);
    return out;
  }
  querySelector(selector: string): FakeEl | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

class FakeDoc {
  title = '';
  head: FakeEl;
  body: FakeEl;
  listeners = new Map<string, Array<(...args: unknown[]) => void>>();
  constructor() {
    this.head = new FakeEl('head', this);
    this.body = new FakeEl('body', this);
  }
  addEventListener(type: string, cb: (...args: unknown[]) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(cb);
    this.listeners.set(type, arr);
  }
  removeEventListener(type: string, cb: (...args: unknown[]) => void): void {
    const arr = this.listeners.get(type) ?? [];
    this.listeners.set(type, arr.filter((fn) => fn !== cb));
  }
  dispatchClick(target: FakeEl, options: MouseEventInit = {}): void {
    for (const cb of this.listeners.get('click') ?? []) {
      cb({ target, ...options });
    }
  }
  createElement(tag: string): FakeEl {
    return new FakeEl(tag, this);
  }
  createElementNS(_ns: string, tag: string): FakeEl {
    return new FakeEl(tag, this);
  }
  createTextNode(text: string): FakeText {
    return new FakeText(text);
  }
  querySelector(selector: string): FakeEl | null {
    return this.head.querySelector(selector) ?? this.body.querySelector(selector);
  }
  querySelectorAll(selector: string): FakeEl[] {
    return [...this.head.querySelectorAll(selector), ...this.body.querySelectorAll(selector)];
  }
}

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length < 126) {
    return Buffer.concat([Buffer.from([0x81, payload.length]), payload]);
  }
  const header = Buffer.alloc(4);
  header[0] = 0x81;
  header[1] = 126;
  header.writeUInt16BE(payload.length, 2);
  return Buffer.concat([header, payload]);
}

function parseWsClientFrame(buf: Buffer): { opcode: number; text: string; bytesConsumed: number } | null {
  if (buf.length < 2) return null;
  const opcode = buf[0] & 0x0f;
  const masked = (buf[1] & 0x80) !== 0;
  let len = buf[1] & 0x7f;
  let offset = 2;
  if (len === 126) {
    if (buf.length < 4) return null;
    len = buf.readUInt16BE(2);
    offset = 4;
  } else if (len === 127) {
    if (buf.length < 10) return null;
    len = Number(buf.readBigUInt64BE(2));
    offset = 10;
  }
  const maskLen = masked ? 4 : 0;
  if (buf.length < offset + maskLen + len) return null;
  const mask = masked ? buf.subarray(offset, offset + 4) : null;
  offset += maskLen;
  const data = Buffer.from(buf.subarray(offset, offset + len));
  if (mask) {
    for (let i = 0; i < data.length; i += 1) {
      data[i] ^= mask[i % 4];
    }
  }
  return { opcode, text: data.toString('utf8'), bytesConsumed: offset + len };
}

function makeBots(): BotConfig[] {
  return [
    {
      id: 'codex-dev',
      name: 'Codex 工程师',
      agent: 'codex',
      routingPrompt: 'dev',
      permissionMode: 'full',
      enabled: true,
      createdAt: '2026-11-28T01:00:00.000Z',
      updatedAt: '2026-11-28T01:00:00.000Z',
    },
    {
      id: 'pi-reviewer',
      name: 'Pi 评审官',
      agent: 'pi',
      routingPrompt: 'review',
      permissionMode: 'plan',
      enabled: true,
      createdAt: '2026-11-28T02:00:00.000Z',
      updatedAt: '2026-11-28T02:00:00.000Z',
    },
  ];
}

function makeRun(overrides: Partial<BotRunRecord>): BotRunRecord {
  return {
    runId: '11111111-1111-4111-8111-111111111111',
    botId: 'codex-dev',
    botName: 'Codex 工程师',
    agent: 'codex',
    permissionMode: 'full',
    cwd: '/repo/app',
    task: 'Implement feature',
    status: 'running',
    exitCode: null,
    output: '',
    commandPreview: 'codex',
    enforcementNote: 'codex:full',
    startedAt: '2026-11-30T10:00:00.000Z',
    pid: 12345,
    ...overrides,
  };
}

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('overview-running-bots', () => {
  it('filters strictly by current conversation, includes child runs & in-flight dispatch, and excludes dead/other-chat runs', () => {
    const bots = makeBots();
    const expectedSlots = assignAvatarSlots(bots);
    const nowMs = Date.parse('2026-11-30T10:01:00.000Z');

    const rootRunId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const childRunId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const inFlightRunId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const otherChatRunId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    const deadPidRunId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
    const completedRunId = 'ffffffff-ffff-4fff-8fff-ffffffffffff';

    const transcriptText = [
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-30T10:00:00.000Z',
        tool_calls: [
          {
            name: 'call_mcp_tool',
            args: {
              ServerName: '"zerogrok_bots"',
              ToolName: '"dispatch_bot"',
              Arguments: JSON.stringify({ botId: 'codex-dev', cwd: '/repo/app', task: 'root' }),
            },
          },
        ],
      }),
      JSON.stringify({
        type: 'GENERIC',
        created_at: '2026-11-30T10:00:05.000Z',
        content: `Created At: ...\n{"runId":"${rootRunId}","botId":"codex-dev","executedBy":"external_cli","status":"running"}`,
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-30T10:00:50.000Z',
        tool_calls: [
          {
            name: 'call_mcp_tool',
            args: {
              ServerName: '"zerogrok_bots"',
              ToolName: '"dispatch_bot"',
              Arguments: JSON.stringify({ botId: 'pi-reviewer', cwd: '/repo/other', task: 'inflight' }),
            },
          },
        ],
      }),
    ].join('\n');

    const runs: BotRunRecord[] = [
      makeRun({
        runId: rootRunId,
        rootRunId,
        botId: 'codex-dev',
        botName: 'Codex 工程师',
        agent: 'codex',
        startedAt: '2026-11-30T10:00:01.000Z',
        lastProgress: '正在修改 overview 组件',
        pid: 1001,
      }),
      makeRun({
        runId: childRunId,
        rootRunId,
        parentRunId: rootRunId,
        botId: 'pi-reviewer',
        botName: 'Pi 评审官',
        agent: 'pi',
        permissionMode: 'plan',
        startedAt: '2026-11-30T10:00:20.000Z',
        lastProgress: '检查动画降级',
        pid: 1002,
      }),
      makeRun({
        runId: inFlightRunId,
        rootRunId: inFlightRunId,
        botId: 'pi-reviewer',
        botName: 'Pi 评审官',
        agent: 'pi',
        cwd: '/repo/other',
        startedAt: '2026-11-30T10:00:52.000Z',
        pid: undefined,
      }),
      makeRun({
        runId: otherChatRunId,
        rootRunId: otherChatRunId,
        botId: 'codex-dev',
        startedAt: '2026-11-30T10:00:10.000Z',
        pid: 1003,
      }),
      makeRun({
        runId: deadPidRunId,
        rootRunId,
        parentRunId: rootRunId,
        botId: 'pi-reviewer',
        startedAt: '2026-11-30T10:00:15.000Z',
        pid: 9999,
      }),
      makeRun({
        runId: completedRunId,
        rootRunId,
        parentRunId: rootRunId,
        botId: 'pi-reviewer',
        status: 'completed',
        exitCode: 0,
        startedAt: '2026-11-30T10:00:12.000Z',
        pid: 1004,
      }),
    ];

    const hints = extractConversationRunHints(transcriptText);
    assert.equal(hints.confirmedRunIds.has(rootRunId), true);
    assert.equal(hints.inFlightDispatches.filter((d) => !d.resolved).length, 1);

    const items = resolveConversationRunningBots({
      conversationId: 'conv-current-1',
      bots,
      runs,
      hints,
      nowMs,
      isPidAlive: (pid) => pid !== 9999,
    });

    assert.deepEqual(
      items.map((item) => ({ runId: item.runId, isChild: item.isChild, avatarSlot: item.avatarSlot })),
      [
        { runId: rootRunId, isChild: false, avatarSlot: expectedSlots.get('codex-dev') },
        { runId: childRunId, isChild: true, avatarSlot: expectedSlots.get('pi-reviewer') },
        { runId: inFlightRunId, isChild: false, avatarSlot: expectedSlots.get('pi-reviewer') },
      ],
    );
    assert.equal(items[0].lastProgress, '正在修改 overview 组件');
    assert.equal(items[0].elapsedMs, 59_000);
    assert.equal(resolveConversationRunningBots({ conversationId: '../bad', bots, runs, hints, nowMs }).length, 0);
  });

  it('rejects invalid conversationId and reads transcript tail safely from disk', async () => {
    const appData = await mkdtemp(path.join(os.tmpdir(), 'zg-ov-cache-'));
    tempDirs.push(appData);

    const convId = 'conv-abc_123';
    const logsDir = path.join(appData, 'brain', convId, '.system_generated', 'logs');
    await mkdir(logsDir, { recursive: true });
    const runId = '12121212-1212-4212-8212-121212121212';
    const prefix = `${JSON.stringify({ type: 'USER_INPUT', content: 'x'.repeat(200) })}\n`;
    const targetLine = `${JSON.stringify({
      type: 'GENERIC',
      content: `{"runId":"${runId}","botId":"codex-dev","executedBy":"external_cli"}`,
    })}\n`;
    await writeFile(path.join(logsDir, 'transcript.jsonl'), prefix + targetLine, 'utf8');

    const cache = new TranscriptHintsCache({ appDataDir: appData, maxBytes: targetLine.length + 20 });
    const hints = await cache.readHints(convId);
    assert.equal(hints.confirmedRunIds.has(runId), true);

    const invalidHints = await cache.readHints('../../etc/passwd');
    assert.equal(invalidHints.confirmedRunIds.size, 0);
  });

  it('mounts cleanly without breaking progress nextSibling, reuses SVG avatars, resets open on re-show, and opens ZeroGrok panel on click', async () => {
    const doc = new FakeDoc();
    const overview = doc.createElement('div');
    overview.setAttribute('data-testid', 'overview-panel');
    const navRow = doc.createElement('div');
    const pluginsBtn = doc.createElement('button');
    pluginsBtn.setAttribute('data-testid', 'overview-panel-row-plugins');
    pluginsBtn.textContent = '插件';
    navRow.appendChild(pluginsBtn);

    const progressRoot = doc.createElement('span');
    progressRoot.setAttribute('data-agy-powertools-root', 'progress');
    const quotaRoot = doc.createElement('span');
    quotaRoot.setAttribute('data-agy-powertools-root', 'overview-quota');

    overview.appendChild(navRow);
    overview.appendChild(progressRoot);
    overview.appendChild(quotaRoot);
    doc.body.appendChild(overview);

    const auxSplit = doc.createElement('div');
    auxSplit.setAttribute('data-testid', 'aux-pane-split');
    const zgTab = doc.createElement('button');
    zgTab.setAttribute('role', 'tab');
    zgTab.textContent = 'ZeroGrok';
    let tabClicked = 0;
    zgTab.addEventListener('click', () => {
      tabClicked += 1;
    });
    auxSplit.appendChild(zgTab);
    doc.body.appendChild(auxSplit);

    const hostMessages: Array<Record<string, unknown>> = [];
    const win = {
      location: { pathname: '/c/conv-1' },
      addEventListener() {},
      removeEventListener() {},
    } as unknown as Window & typeof globalThis;

    const controller = mountZeroGrokOverview({
      doc: doc as unknown as Document,
      win,
      version: 'test-v1',
      cssText: '.zg-ov-sec{display:flex}',
      now: () => 1_700_000_015_000,
      notifyHost: (msg) => hostMessages.push(msg),
    });

    try {
      // 0 items -> hidden
      controller.update({ conversationId: 'conv-1', updatedAt: '', items: [] });
      assert.equal(doc.querySelector('[data-zerogrok-overview-root]'), null);

      // >= 1 item -> mounted, default expanded, progressRoot.nextSibling === quotaRoot preserved
      controller.update({
        conversationId: 'conv-1',
        updatedAt: '',
        items: [
          {
            runId: 'run-1',
            rootRunId: 'run-1',
            botId: 'codex-dev',
            botName: '<script>Codex</script>',
            agent: 'codex',
            permissionMode: 'full',
            avatarSlot: 3,
            startedAt: '2023-11-14T22:13:20.000Z',
            startedAtMs: 1_700_000_000_000,
            elapsedMs: 15_000,
            lastProgress: '正在编辑源码',
            taskPreview: 'Edit code',
            isChild: false,
          },
        ],
      });

      const rootEl = doc.querySelector('[data-zerogrok-overview-root]');
      assert.ok(rootEl);
      assert.equal(progressRoot.nextSibling, quotaRoot);
      assert.equal(rootEl.nextSibling, progressRoot);
      assert.equal(controller.getState().open, true);

      const row = doc.querySelector('[data-testid="zerogrok-overview-row-run-1"]');
      assert.ok(row);
      const svgBefore = row.querySelector('svg');
      assert.ok(svgBefore);
      assert.equal(row.querySelector('.zg-ov-name')?.textContent, '<script>Codex</script>');
      assert.equal(row.querySelector('.zg-ov-elapsed')?.textContent, '15s');
      assert.equal(row.querySelector('.zg-ov-engine')?.textContent, 'codex');
      assert.equal(row.getAttribute('data-pt-tip'), '正在编辑源码');

      // Incremental update keeps the exact same SVG element instance
      controller.update({
        conversationId: 'conv-1',
        updatedAt: '',
        items: [
          {
            runId: 'run-1',
            rootRunId: 'run-1',
            botId: 'codex-dev',
            botName: '<script>Codex</script>',
            agent: 'codex',
            permissionMode: 'full',
            avatarSlot: 3,
            startedAt: '2023-11-14T22:13:20.000Z',
            startedAtMs: 1_700_000_000_000,
            elapsedMs: 15_000,
            lastProgress: '已完成一半',
            taskPreview: 'Edit code',
            isChild: false,
          },
        ],
      });
      assert.equal(row.querySelector('svg'), svgBefore);
      assert.equal(row.getAttribute('data-pt-tip'), '已完成一半');

      // Click row -> focuses existing aux tab and notifies host
      row.click();
      assert.equal(tabClicked, 1);
      assert.equal(hostMessages.at(-1)?.type, 'open_manager');

      // Collapse manually, then hide (0 items), then re-show -> defaults back to expanded
      const toggleBtn = doc.querySelector('[data-testid="zerogrok-overview-toggle"]');
      assert.ok(toggleBtn);
      toggleBtn.click();
      assert.equal(controller.getState().open, false);
      assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false');

      controller.update({ conversationId: 'conv-1', updatedAt: '', items: [] });
      assert.equal(doc.querySelector('[data-zerogrok-overview-root]'), null);

      controller.update({
        conversationId: 'conv-1',
        updatedAt: '',
        items: [
          {
            runId: 'run-2',
            rootRunId: 'run-2',
            botId: 'pi-reviewer',
            botName: 'Pi 评审官',
            agent: 'pi',
            permissionMode: 'plan',
            avatarSlot: 7,
            startedAt: '2023-11-14T22:13:20.000Z',
            startedAtMs: 1_700_000_000_000,
            elapsedMs: 15_000,
            taskPreview: 'Review',
            isChild: false,
          },
        ],
      });
      assert.equal(controller.getState().open, true);
      assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true');

      // Also verify fallback click via Plugins -> ZeroGrok menu item when tab is absent
      zgTab.remove();
      let pluginsClicked = 0;
      let menuClicked = 0;
      pluginsBtn.addEventListener('click', () => {
        pluginsClicked += 1;
        const menuItem = doc.createElement('button');
        menuItem.setAttribute('role', 'menuitem');
        menuItem.textContent = 'ZeroGrok';
        menuItem.addEventListener('click', () => {
          menuClicked += 1;
        });
        doc.body.appendChild(menuItem);
      });
      const row2 = doc.querySelector('[data-testid="zerogrok-overview-row-run-2"]');
      assert.ok(row2);
      row2.click();
      await new Promise((resolve) => setTimeout(resolve, 120));
      assert.equal(pluginsClicked, 1);
      assert.equal(menuClicked, 1);
    } finally {
      controller.dispose();
    }
    assert.equal(doc.querySelector('[data-zerogrok-overview-root]'), null);
    assert.equal(doc.head.querySelector('style[data-zerogrok-overview-style]'), null);
  });

  it('re-syncs on a primary click on the active sidebar conversation only', () => {
    const doc = new FakeDoc();
    const conversationId = 'conv-active';
    const sidebar = doc.body.appendChild(doc.createElement('aside'));
    const link = sidebar.appendChild(doc.createElement('a'));
    link.setAttribute('href', `/c/${conversationId}`);
    const linkLabel = link.appendChild(doc.createElement('span'));
    const otherLink = sidebar.appendChild(doc.createElement('a'));
    otherLink.setAttribute('href', '/c/conv-other');

    const messages: Array<Record<string, unknown>> = [];
    const controller = mountZeroGrokOverview({
      doc: doc as unknown as Document,
      win: { location: { pathname: `/c/${conversationId}` } } as unknown as Window & typeof globalThis,
      notifyHost: (msg) => messages.push(msg),
    });

    try {
      const overviewRoot = doc.body.appendChild(doc.createElement('div'));
      overviewRoot.setAttribute('data-zerogrok-overview-root', '1');
      const overviewLink = overviewRoot.appendChild(doc.createElement('a'));
      overviewLink.setAttribute('href', `/c/${conversationId}`);
      messages.length = 0;
      for (const options of [
        { metaKey: true }, { ctrlKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }, { button: 2 },
      ]) {
        doc.dispatchClick(linkLabel, options);
      }
      doc.dispatchClick(otherLink, { button: 0 });
      doc.dispatchClick(overviewLink, { button: 0 });
      assert.deepEqual(messages, []);

      doc.dispatchClick(linkLabel, { button: 0 });
      assert.deepEqual(messages, [{ type: 'conversation', conversationId, force: true }]);

      // Fallback to [data-testid="conversation-row-sidebar"][data-cascade-id] excluding inner action buttons,
      // including when the row element itself has role="button"
      const sidebarRow = sidebar.appendChild(doc.createElement('div'));
      sidebarRow.setAttribute('data-testid', 'conversation-row-sidebar');
      sidebarRow.setAttribute('data-cascade-id', conversationId);
      sidebarRow.setAttribute('role', 'button');
      const rowText = sidebarRow.appendChild(doc.createElement('span'));
      const rowActionBtn = sidebarRow.appendChild(doc.createElement('button'));
      messages.length = 0;
      doc.dispatchClick(rowActionBtn, { button: 0 });
      assert.deepEqual(messages, [], 'Inner action button inside sidebar row must not trigger conversation refocus');
      doc.dispatchClick(rowText, { button: 0 });
      assert.deepEqual(messages, [{ type: 'conversation', conversationId, force: true }]);
    } finally {
      controller.dispose();
      assert.equal(controller.isDisposed(), true);
    }
  });

  it('recognizes loopback HTTP and HTTPS Hub pages by default without admitting other targets', () => {
    const target = {
      id: 'hub-1', type: 'page', url: 'http://127.0.0.1:51409/c/conv-cdp-1?project=test',
      webSocketDebuggerUrl: 'ws://127.0.0.1:51409/devtools/page/hub-1',
    };
    assert.equal(isAntigravityHubTarget(target), true);
    assert.equal(isAntigravityHubTarget(target, false), false);
    const https = { ...target, url: target.url.replace('http:', 'https:') };
    assert.equal(isAntigravityHubTarget(https), true);
    assert.equal(isAntigravityHubTarget(https, false), true);
    for (const hostname of ['localhost', '[::1]']) {
      assert.equal(isAntigravityHubTarget({ ...target, url: target.url.replace('127.0.0.1', hostname) }), true);
    }
    for (const url of [
      'https://example.com/c/conv-cdp-1', 'http://127.0.0.1.example.com/c/conv-cdp-1',
      'data:text/html,Antigravity', 'blob:http://127.0.0.1:51409/conv-cdp-1',
    ]) {
      assert.equal(isAntigravityHubTarget({ ...target, url, title: 'Antigravity' }), false, url);
    }
    assert.equal(isAntigravityHubTarget({ ...target, type: 'worker' }), false);
    assert.equal(isAntigravityHubTarget({ ...target, webSocketDebuggerUrl: undefined }), false);
    assert.equal(isAntigravityHubTarget({ ...target, url: 'http://localhost:51409/other' }), false);
    assert.equal(isAntigravityHubTarget({ ...target, url: 'http://localhost:51409/', title: 'Antigravity' }), true);
  });

  it('connects OverviewCdpBridge to mock CDP server, injects widget, tracks conversation binding, and pushes deduplicated updates', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'zg-cdp-test-'));
    tempDirs.push(tmp);
    const dataDir = path.join(tmp, 'data');
    const appDataDir = path.join(tmp, 'app');
    const convId = 'conv-cdp-1';
    const logsDir = path.join(appDataDir, 'brain', convId, '.system_generated', 'logs');
    await mkdir(dataDir, { recursive: true });
    await mkdir(logsDir, { recursive: true });

    const bots = makeBots();
    const runId = '34343434-3434-4434-8434-343434343434';
    await writeFile(path.join(dataDir, 'bots.json'), JSON.stringify({ version: 1, bots }), 'utf8');
    await writeFile(
      path.join(dataDir, 'runs.json'),
      JSON.stringify({
        version: 1,
        runs: [
          makeRun({
            runId,
            rootRunId: runId,
            botId: 'codex-dev',
            startedAt: new Date(Date.now() - 3_000).toISOString(),
            lastProgress: '正在运行单测',
            pid: process.pid,
          }),
        ],
      }),
      'utf8',
    );
    await writeFile(
      path.join(logsDir, 'transcript.jsonl'),
      `${JSON.stringify({
        type: 'GENERIC',
        content: `{"runId":"${runId}","botId":"codex-dev","executedBy":"external_cli"}`,
      })}\n`,
      'utf8',
    );

    const evaluatedExpressions: string[] = [];
    const addedBindings: string[] = [];
    let activeWs: import('node:stream').Duplex | null = null;

    const server = http.createServer((req, res) => {
      if (req.url === '/json/list') {
        const addr = server.address() as { port: number };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              id: 'hub-1',
              type: 'page',
              url: `http://127.0.0.1:${addr.port}/c/${convId}`,
              title: 'Antigravity',
              webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/page/hub-1`,
            },
          ]),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    server.on('upgrade', (req, socket) => {
      if (req.url !== '/devtools/page/hub-1') {
        socket.destroy();
        return;
      }
      const key = req.headers['sec-websocket-key'];
      const accept = crypto
        .createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      activeWs = socket;

      let buf = Buffer.alloc(0);
      socket.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        while (true) {
          const frame = parseWsClientFrame(buf);
          if (!frame) break;
          buf = buf.subarray(frame.bytesConsumed);
          if (frame.opcode === 8) {
            socket.end();
            return;
          }
          if (frame.opcode !== 1) continue;
          const rpc = JSON.parse(frame.text) as { id: number; method: string; params?: Record<string, unknown> };
          if (rpc.method === 'Runtime.addBinding') {
            addedBindings.push(String(rpc.params?.name ?? ''));
          }
          if (rpc.method === 'Runtime.evaluate') {
            evaluatedExpressions.push(String(rpc.params?.expression ?? ''));
          }
          const result = rpc.method === 'Runtime.evaluate' ? { result: { value: true } } : {};
          socket.write(encodeWsTextFrame(JSON.stringify({ id: rpc.id, result })));
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const portFile = path.join(tmp, 'DevToolsActivePort');
    await writeFile(portFile, `${port}\n/devtools/browser/test\n`, 'utf8');

    const bridge = new OverviewCdpBridge({
      dataDir,
      appDataDir,
      portFile,
      version: 'bridge-test-1',
      widgetSource: 'globalThis.__zeroGrokOverview={update(){},dispose(){}};',
      activeIntervalMs: 120,
      idleIntervalMs: 120,
      isPidAlive: () => true,
    });

    try {
      bridge.start();
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        if (evaluatedExpressions.some((expr) => expr.includes(runId))) break;
        await new Promise((resolve) => setTimeout(resolve, 40));
      }

      assert.equal(addedBindings.includes('__zeroGrokOverviewHost'), true);
      assert.equal(evaluatedExpressions.some((expr) => expr.includes(runId)), true);

      // Switch conversation via binding -> should push empty list for other conversation
      const ws = activeWs as import('node:stream').Duplex | null;
      assert.ok(ws);
      const sendConversation = (conversationId: string, force?: unknown) => {
        ws.write(encodeWsTextFrame(JSON.stringify({
          method: 'Runtime.bindingCalled',
          params: {
            name: '__zeroGrokOverviewHost',
            payload: JSON.stringify({ type: 'conversation', conversationId, force }),
          },
        })));
      };
      sendConversation('conv-other-2');

      const switchDeadline = Date.now() + 2_000;
      while (Date.now() < switchDeadline) {
        if (evaluatedExpressions.some((expr) => expr.includes('"conversationId":"conv-other-2"'))) break;
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      assert.equal(
        evaluatedExpressions.some((expr) => expr.includes('"conversationId":"conv-other-2","updatedAt":') && expr.includes('"items":[]')),
        true,
      );

      const before = bridge.getHostConversation();
      assert.equal(before?.conversationId, 'conv-other-2');
      sendConversation(before.conversationId, 'true');
      const unchanged = await bridge.waitForConversationChange(before.seq, 100);
      assert.equal(unchanged?.seq, before.seq, 'a non-boolean force does not bump seq');
      const refocus = bridge.waitForConversationChange(before.seq, 1_000);
      sendConversation(before.conversationId, true);
      const after = await refocus;
      assert.equal(after?.conversationId, before.conversationId);
      assert.equal(after.seq, before.seq + 1);
    } finally {
      await bridge.dispose();
      const wsToClose = activeWs as import('node:stream').Duplex | null;
      wsToClose?.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('keeps OverviewCdpBridge disabled for isolated temp dataDirs and when overviewBridge is false', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'zg-rt-guard-'));
    tempDirs.push(tmp);
    const prevEnv = process.env.ZEROGROK_ENABLE_OVERVIEW_BRIDGE;
    try {
      const rtDefault = createBotRuntime({
        dataDir: tmp,
        ui: { manager: '<html></html>', inlineCard: '<html></html>' },
        buildId: 'test-b1',
        uiBuildId: 'test-u1',
        loadedAt: new Date().toISOString(),
      });
      await rtDefault.dispose({ cancelActiveRuns: false });

      process.env.ZEROGROK_ENABLE_OVERVIEW_BRIDGE = '1';
      const rtExplicitFalse = createBotRuntime({
        dataDir: tmp,
        ui: { manager: '<html></html>', inlineCard: '<html></html>' },
        buildId: 'test-b2',
        uiBuildId: 'test-u2',
        loadedAt: new Date().toISOString(),
        overviewBridge: false,
      });
      await rtExplicitFalse.dispose({ cancelActiveRuns: false });
    } finally {
      if (prevEnv === undefined) delete process.env.ZEROGROK_ENABLE_OVERVIEW_BRIDGE;
      else process.env.ZEROGROK_ENABLE_OVERVIEW_BRIDGE = prevEnv;
    }
  });

  it('indexes dispatch_bot transcripts per conversation while ignoring get_bot_runs queries to avoid cross-chat merge', async () => {
    const appDir = await mkdtemp(path.join(os.tmpdir(), 'zg-conv-index-'));
    tempDirs.push(appDir);

    const convA = 'conv-alpha-1111';
    const convB = 'conv-beta-2222';
    const r1 = crypto.randomUUID();
    const r2 = crypto.randomUUID();
    const r3 = crypto.randomUUID();
    const nowMs = Date.now();

    await mkdir(path.join(appDir, 'brain', convA, '.system_generated', 'logs'), { recursive: true });
    await mkdir(path.join(appDir, 'brain', convB, '.system_generated', 'logs'), { recursive: true });

    await writeFile(
      path.join(appDir, 'brain', convA, '.system_generated', 'logs', 'transcript.jsonl'),
      [
        JSON.stringify({
          created_at: new Date(nowMs - 20_000).toISOString(),
          tool_calls: [{ name: 'call_mcp_tool', args: { ServerName: 'zerogrok_bots', ToolName: 'dispatch_bot', Arguments: { botId: 'backend-dev', cwd: '/ws/a', task: 't1' } } }],
        }),
        JSON.stringify({
          created_at: new Date(nowMs - 15_000).toISOString(),
          content: JSON.stringify({ runId: r1, botId: 'backend-dev', agent: 'codex', permissionMode: 'full', executedBy: 'external_cli' }),
        }),
        JSON.stringify({
          created_at: new Date(nowMs - 10_000).toISOString(),
          content: JSON.stringify({ runId: r2, botId: 'qa-expert', agent: 'codex', permissionMode: 'full', executedBy: 'external_cli' }),
        }),
      ].join('\n'),
    );

    // convB inspects convA's r1 via get_bot_runs AND dispatches its own in-flight r3.
    await writeFile(
      path.join(appDir, 'brain', convB, '.system_generated', 'logs', 'transcript.jsonl'),
      [
        JSON.stringify({
          created_at: new Date(nowMs - 8_000).toISOString(),
          tool_calls: [{ name: 'get_bot_runs', args: { runId: r1 } }],
        }),
        JSON.stringify({
          created_at: new Date(nowMs - 7_000).toISOString(),
          content: JSON.stringify({ projects: [{ projectId: '/ws/a' }], runs: [{ runId: r1, botId: 'backend-dev', agent: 'codex', permissionMode: 'full' }] }),
        }),
        JSON.stringify({
          created_at: new Date(nowMs - 5_000).toISOString(),
          tool_calls: [{ name: 'dispatch_bot', args: { botId: 'ui-dev', cwd: '/ws/b', task: 't3' } }],
        }),
      ].join('\n'),
    );

    const hintsB = extractConversationDispatchHints(
      await (await import('node:fs/promises')).readFile(
        path.join(appDir, 'brain', convB, '.system_generated', 'logs', 'transcript.jsonl'),
        'utf8',
      ),
    );
    assert.equal(hintsB.dispatchedRunIds.has(r1), false, 'get_bot_runs payload must never pollute dispatchedRunIds');
    assert.equal(hintsB.inFlightDispatches.length, 1);

    const index = new ConversationRunIndex({ appDataDir: appDir, rescanIntervalMs: 60_000 });
    const runs: BotRunRecord[] = [
      {
        runId: r1, botId: 'backend-dev', botName: 'Backend', agent: 'codex', permissionMode: 'full',
        cwd: '/ws/a', task: 't1', status: 'completed', exitCode: 0, output: '', commandPreview: 'codex',
        startedAt: new Date(nowMs - 20_000).toISOString(),
      },
      {
        runId: r2, botId: 'qa-expert', botName: 'QA', agent: 'codex', permissionMode: 'full',
        cwd: '/ws/a', task: 't2', status: 'completed', exitCode: 0, output: '', commandPreview: 'codex',
        startedAt: new Date(nowMs - 10_000).toISOString(),
      },
      {
        runId: r3, botId: 'ui-dev', botName: 'UI', agent: 'codex', permissionMode: 'full',
        cwd: '/ws/b', task: 't3', status: 'running', exitCode: null, output: '', commandPreview: 'codex',
        startedAt: new Date(nowMs - 4_000).toISOString(),
      },
    ];
    const resolved = await index.resolveConversationMap(runs, nowMs);
    assert.equal(resolved.get(r1), convA);
    assert.equal(resolved.get(r2), convA);
    assert.equal(resolved.get(r3), convB);

    // Cached lookup succeeds even with empty missing dir check
    const cachedAgain = await index.resolveConversationMap(runs, nowMs + 100);
    assert.equal(cachedAgain.get(r1), convA);
  });

  it('ignores UUIDs/runs literals inside dispatch output and widens cutoff when older runs are queried', async () => {
    const appDir = await mkdtemp(path.join(os.tmpdir(), 'zg-conv-edge-'));
    tempDirs.push(appDir);
    const convOld = 'conv-old-3333';
    const rOld = crypto.randomUUID();
    const rForeign = crypto.randomUUID();
    const rRecent = crypto.randomUUID();
    const nowMs = Date.now();
    const oldMs = nowMs - 10 * 86_400_000;

    await mkdir(path.join(appDir, 'brain', convOld, '.system_generated', 'logs'), { recursive: true });
    const oldLog = path.join(appDir, 'brain', convOld, '.system_generated', 'logs', 'transcript.jsonl');
    await writeFile(
      oldLog,
      [
        JSON.stringify({
          created_at: new Date(oldMs).toISOString(),
          tool_calls: [{ name: 'dispatch_bot', args: { botId: 'backend-dev', cwd: '/ws/a', task: 'old' } }],
        }),
        JSON.stringify({
          created_at: new Date(oldMs + 1000).toISOString(),
          content: JSON.stringify({
            runId: rOld,
            botId: 'backend-dev',
            agent: 'codex',
            permissionMode: 'full',
            executedBy: 'external_cli',
            output: `Checked "runs": [] and "projects": [] referencing "runId": "${rForeign}"`,
          }),
        }),
      ].join('\n'),
    );
    await utimes(oldLog, new Date(oldMs + 2000), new Date(oldMs + 2000));

    const recentRun: BotRunRecord = {
      runId: rRecent, botId: 'backend-dev', botName: 'Backend', agent: 'codex', permissionMode: 'full',
      cwd: '/ws/a', task: 'recent', status: 'completed', exitCode: 0, output: '', commandPreview: 'codex',
      startedAt: new Date(nowMs - 5_000).toISOString(),
    };
    const oldRun: BotRunRecord = {
      runId: rOld, botId: 'backend-dev', botName: 'Backend', agent: 'codex', permissionMode: 'full',
      cwd: '/ws/a', task: 'old', status: 'completed', exitCode: 0, output: '', commandPreview: 'codex',
      startedAt: new Date(oldMs).toISOString(),
    };
    const foreignRun: BotRunRecord = {
      runId: rForeign, botId: 'backend-dev', botName: 'Backend', agent: 'codex', permissionMode: 'full',
      cwd: '/ws/a', task: 'foreign', status: 'completed', exitCode: 0, output: '', commandPreview: 'codex',
      startedAt: new Date(oldMs).toISOString(),
    };

    const index = new ConversationRunIndex({ appDataDir: appDir, rescanIntervalMs: 60_000 });
    // 1. Narrow recent query first sets lastCutoffMs near nowMs.
    await index.resolveConversationMap([recentRun], nowMs);
    // 2. Immediate older query within rescanIntervalMs must widen cutoff and resolve rOld, without pulling rForeign from output!
    const widened = await index.resolveConversationMap([recentRun, oldRun, foreignRun], nowMs + 50);
    assert.equal(widened.get(rOld), convOld, 'Wider cutoff triggers supplemental scan and accepts output containing "runs":');
    assert.equal(widened.get(rForeign), undefined, 'UUID mentioned only in output text must not be attributed');
  });

  it('tracks active host conversation seq across bindings, open_manager, and resolves waiters on change or dispose', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'zg-cdp-conv-seq-'));
    tempDirs.push(tmp);
    const dataDir = path.join(tmp, 'data');
    const appDataDir = path.join(tmp, 'app');
    await mkdir(dataDir, { recursive: true });
    await mkdir(appDataDir, { recursive: true });

    let activeWs: import('node:stream').Duplex | null = null;
    const server = http.createServer((req, res) => {
      if (req.url === '/json/list') {
        const addr = server.address() as { port: number };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              id: 'hub-seq-1',
              type: 'page',
              title: 'Antigravity',
              url: `http://127.0.0.1:${addr.port}/c/conv-init-1`,
              webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/page/hub-seq-1`,
            },
          ]),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.on('upgrade', (_req, socket) => {
      const reqKey = _req.headers['sec-websocket-key'];
      const accept = crypto.createHash('sha1').update(`${reqKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      activeWs = socket;
      let buf = Buffer.alloc(0);
      socket.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        while (true) {
          const frame = parseWsClientFrame(buf);
          if (!frame) break;
          buf = buf.subarray(frame.bytesConsumed);
          if (frame.opcode === 8) {
            socket.end();
            return;
          }
          if (frame.opcode !== 1) continue;
          const rpc = JSON.parse(frame.text) as { id: number; method: string };
          const result = rpc.method === 'Runtime.evaluate' ? { result: { value: true } } : {};
          socket.write(encodeWsTextFrame(JSON.stringify({ id: rpc.id, result })));
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const portFile = path.join(tmp, 'DevToolsActivePort');
    await writeFile(portFile, `${port}\n/devtools/browser/test\n`, 'utf8');

    const bridge = new OverviewCdpBridge({
      dataDir,
      appDataDir,
      portFile,
      version: 'bridge-seq-1',
      widgetSource: 'globalThis.__zeroGrokOverview={update(){},dispose(){}};',
      allowHttpTargets: true,
      activeIntervalMs: 200,
      idleIntervalMs: 200,
    });

    try {
      bridge.start();
      const initDeadline = Date.now() + 3_000;
      while (Date.now() < initDeadline && !bridge.getHostConversation()) {
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      assert.equal(bridge.getHostConversation()?.conversationId, 'conv-init-1');
      const seq1 = bridge.getHostConversation()!.seq;
      assert.equal(seq1, 1);

      // Waiting for change wakes immediately when binding reports a new conversation
      const waiterPromise = bridge.waitForConversationChange(seq1, 5_000);
      assert.ok(activeWs);
      (activeWs as import('node:stream').Duplex).write(
        encodeWsTextFrame(
          JSON.stringify({
            method: 'Runtime.bindingCalled',
            params: {
              name: '__zeroGrokOverviewHost',
              payload: JSON.stringify({ type: 'conversation', conversationId: 'conv-next-2' }),
            },
          }),
        ),
      );
      const changed = await waiterPromise;
      assert.equal(changed?.conversationId, 'conv-next-2');
      assert.equal(changed?.seq, 2);

      // open_manager force-bumps seq even for the same conversation and captures rootRunId
      (activeWs as import('node:stream').Duplex).write(
        encodeWsTextFrame(
          JSON.stringify({
            method: 'Runtime.bindingCalled',
            params: {
              name: '__zeroGrokOverviewHost',
              payload: JSON.stringify({ type: 'open_manager', conversationId: 'conv-next-2', rootRunId: 'root-xyz' }),
            },
          }),
        ),
      );
      const bumpDeadline = Date.now() + 2_000;
      while (Date.now() < bumpDeadline && (bridge.getHostConversation()?.seq ?? 0) < 3) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.equal(bridge.getHostConversation()?.seq, 3);
      assert.equal(bridge.getHostConversation()?.rootRunId, 'root-xyz');

      // Dispose unblocks any pending conversation waiter immediately
      const pendingBeforeDispose = bridge.waitForConversationChange(3, 10_000);
      await bridge.dispose();
      const afterDispose = await pendingBeforeDispose;
      assert.equal(afterDispose?.seq, 3);
    } finally {
      await bridge.dispose();
      (activeWs as import('node:stream').Duplex | null)?.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('extracts clean sidebar conversation titles, filters noise/placeholders, falls back to doc.title, and debounces DOM sync', async () => {
    const doc = new FakeDoc();
    const sidebar = doc.createElement('nav');
    doc.body.appendChild(sidebar);

    const addLink = (href: string, build: (a: FakeEl) => void) => {
      const a = doc.createElement('a');
      a.setAttribute('href', href);
      build(a);
      sidebar.appendChild(a);
      return a;
    };

    // 1. Standard sidebar item with svg, .agy-* injected tag, aria-hidden dot, unread badge, and relative times (4m / 19m / 3h)
    addLink('/c/conv-a', (a) => {
      const svg = doc.createElementNS('http://www.w3.org/2000/svg', 'svg');
      const svgTitle = doc.createElementNS('http://www.w3.org/2000/svg', 'title');
      svgTitle.textContent = 'Chat Icon';
      svg.appendChild(svgTitle);
      const label = doc.createElement('span');
      label.textContent = '  修复登录页\n  样式  ';
      const agyTag = doc.createElement('span');
      agyTag.className = 'pill agy-status-pill';
      agyTag.textContent = 'Running';
      const hidden = doc.createElement('span');
      hidden.setAttribute('aria-hidden', 'true');
      hidden.textContent = '•';
      const unread = doc.createElement('span');
      unread.textContent = '3';
      const time = doc.createElement('span');
      time.textContent = '4m';
      a.appendChild(svg);
      a.appendChild(label);
      a.appendChild(agyTag);
      a.appendChild(hidden);
      a.appendChild(unread);
      a.appendChild(time);
    });

    // 2. Separate timestamp token "19m" preserves legitimate "3d" inside title
    addLink('/c/conv-b', (a) => {
      const label = doc.createElement('span');
      label.textContent = 'Intro to 3d';
      const time = doc.createElement('span');
      time.textContent = '19m';
      a.appendChild(label);
      a.appendChild(time);
    });

    // 3. Single text node with trailing relative time "3h" and Chinese relative time
    addLink('/c/conv-c', (a) => {
      a.textContent = '排查并发死锁 3h';
    });
    addLink('/c/conv-zh-time', (a) => {
      const label = doc.createElement('span');
      label.textContent = '重构数据库索引';
      const time = doc.createElement('span');
      time.textContent = '5分钟前';
      a.appendChild(label);
      a.appendChild(time);
    });

    // 4. data-agy-original-title and truncated text + title attribute fallback
    addLink('/c/conv-orig', (a) => {
      a.setAttribute('data-agy-original-title', '原始完整标题');
      a.textContent = '被插件改写 19m';
    });
    addLink('/c/conv-trunc', (a) => {
      a.setAttribute('title', '完整的超长对话标题用于验证属性回退');
      const label = doc.createElement('span');
      label.textContent = '完整的超长...';
      const time = doc.createElement('span');
      time.textContent = '2h';
      a.appendChild(label);
      a.appendChild(time);
    });

    // 5. Over-200-char title truncated cleanly to <= 200 chars
    addLink('/c/conv-long', (a) => {
      a.textContent = `${'A'.repeat(240)} 4m`;
    });

    // 5b. Native sidebar link with empty textContent and exact aria-label
    addLink('/c/conv-aria', (a) => {
      a.setAttribute('aria-label', '左侧卡片自动互换原因咨询');
    });

    // 5c. Top running card with .pt-run-top + .pt-run-meta (must not leak workspace/steps)
    addLink('/c/conv-run-card', (a) => {
      const top = doc.createElement('div');
      top.className = 'pt-run-top';
      top.textContent = 'ZeroGrok界面Agent展示逻辑咨询';
      const meta = doc.createElement('div');
      meta.className = 'pt-run-meta';
      meta.textContent = 'CoOrbit401 步';
      a.appendChild(top);
      a.appendChild(meta);
    });

    // 5d. Placeholder aria-label falls through to .pt-run-top, and .pt-run-meta is excluded in fallback walk too
    addLink('/c/conv-aria-ph', (a) => {
      a.setAttribute('aria-label', 'New Conversation');
      const top = doc.createElement('div');
      top.className = 'pt-run-top';
      top.textContent = '占位符回退到运行卡片';
      const meta = doc.createElement('div');
      meta.className = 'pt-run-meta';
      meta.textContent = 'CoOrbit401 步';
      a.appendChild(top);
      a.appendChild(meta);
    });
    addLink('/c/conv-meta-excluded', (a) => {
      const label = doc.createElement('span');
      label.textContent = '仅排除元信息卡片';
      const meta = doc.createElement('div');
      meta.className = 'pt-run-meta';
      meta.textContent = 'CoOrbit401 步';
      a.appendChild(label);
      a.appendChild(meta);
    });

    // 5e. Exact title sources (aria-label / data-agy-original-title / .pt-run-top / title) preserve trailing time-like tokens
    addLink('/c/conv-aria-3d', (a) => {
      a.setAttribute('aria-label', 'Intro to 3d');
    });
    addLink('/c/conv-aria-only-3d', (a) => {
      a.setAttribute('aria-label', '3D');
    });
    addLink('/c/conv-orig-30s', (a) => {
      a.setAttribute('data-agy-original-title', '导出 2D 图纸 30s');
      a.textContent = '导出 2D 图纸 30s 4m';
    });
    addLink('/c/conv-run-top-7d', (a) => {
      const top = doc.createElement('div');
      top.className = 'pt-run-top';
      top.textContent = '日志保留 7天';
      const meta = doc.createElement('div');
      meta.className = 'pt-run-meta';
      meta.textContent = 'CoOrbit 12 步';
      a.appendChild(top);
      a.appendChild(meta);
    });
    addLink('/c/conv-title-30s', (a) => {
      a.setAttribute('title', '轮询间隔调整为 30s');
      const label = doc.createElement('span');
      label.textContent = '轮询间隔...';
      const time = doc.createElement('span');
      time.textContent = '5m';
      a.appendChild(label);
      a.appendChild(time);
    });

    // 6. Placeholders & invalid IDs are filtered out
    for (const [id, text] of [
      ['conv-ph-1', 'New Conversation'],
      ['conv-ph-2', 'New chat...'],
      ['conv-ph-3', 'Untitled Conversation'],
      ['conv-ph-4', 'Loading…'],
      ['conv-ph-5', 'Thinking...'],
      ['conv-ph-6', 'Generating'],
      ['conv-ph-7', '新对话'],
      ['conv-ph-8', '新建会话…'],
      ['conv-ph-9', '未命名会话'],
      ['conv-time-only', '19m'],
    ]) {
      addLink(`/c/${id}`, (a) => {
        a.textContent = text;
      });
    }
    addLink('/c/-invalid-leading-dash', (a) => {
      a.textContent = 'Should Skip';
    });

    // 7. doc.title fallback for currentConversationId when absent from sidebar links
    doc.title = '零凭据标题采集改造 — Antigravity (SSH: prod-box)';
    const extracted = extractSidebarConversationTitles(doc as unknown as Document, 'conv-current');
    assert.deepEqual(extracted, {
      'conv-a': '修复登录页 样式',
      'conv-b': 'Intro to 3d',
      'conv-c': '排查并发死锁',
      'conv-zh-time': '重构数据库索引',
      'conv-orig': '原始完整标题',
      'conv-trunc': '完整的超长对话标题用于验证属性回退',
      'conv-long': 'A'.repeat(200),
      'conv-aria': '左侧卡片自动互换原因咨询',
      'conv-run-card': 'ZeroGrok界面Agent展示逻辑咨询',
      'conv-aria-ph': '占位符回退到运行卡片',
      'conv-meta-excluded': '仅排除元信息卡片',
      'conv-aria-3d': 'Intro to 3d',
      'conv-aria-only-3d': '3D',
      'conv-orig-30s': '导出 2D 图纸 30s',
      'conv-run-top-7d': '日志保留 7天',
      'conv-title-30s': '轮询间隔调整为 30s',
      'conv-current': '零凭据标题采集改造',
    });

    // doc.title fallback strips leading unread count "(17) ", WSL/SSH host suffixes, and trailing Antigravity suffix
    doc.title = '(17) 网站下拉菜单样式修改 - 询盘助手-新版 - Antigravity';
    assert.equal(
      extractSidebarConversationTitles(doc as unknown as Document, 'conv-current')['conv-current'],
      '网站下拉菜单样式修改 - 询盘助手-新版',
    );
    doc.title = '(17) 网站下拉菜单样式修改 - Antigravity';
    assert.equal(
      extractSidebarConversationTitles(doc as unknown as Document, 'conv-current')['conv-current'],
      '网站下拉菜单样式修改',
    );
    doc.title = '零凭据标题采集改造 — Antigravity (WSL: Ubuntu)';
    assert.equal(
      extractSidebarConversationTitles(doc as unknown as Document, 'conv-current')['conv-current'],
      '零凭据标题采集改造',
    );
    doc.title = '(3) Intro to 3d (WSL: Ubuntu) - Antigravity';
    assert.equal(
      extractSidebarConversationTitles(doc as unknown as Document, 'conv-current')['conv-current'],
      'Intro to 3d',
    );
    doc.title = '3D - Antigravity';
    assert.equal(
      extractSidebarConversationTitles(doc as unknown as Document, 'conv-current')['conv-current'],
      '3D',
    );

    // doc.title fallback does NOT overwrite sidebar match and rejects literal "Antigravity" / placeholders (including workspace-suffixed placeholders)
    const alreadyInSidebar = extractSidebarConversationTitles(doc as unknown as Document, 'conv-a');
    assert.equal(alreadyInSidebar['conv-a'], '修复登录页 样式');

    for (const ignoredDocTitle of [
      'Antigravity',
      '(17) Antigravity',
      'Antigravity (SSH: dev)',
      'Antigravity (WSL: Ubuntu)',
      '(5) Antigravity [WSL: Ubuntu]',
      'New Conversation - Antigravity',
      '(17) New Conversation - Antigravity',
      '(17) New Conversation - 询盘助手-新版 - Antigravity',
      'New Conversation — 询盘助手-新版 - Antigravity (WSL: Ubuntu)',
      'New chat... – workspace - Antigravity',
      '新建对话 - 询盘助手-新版 - Antigravity',
      '新建对话 | Antigravity [SSH: host]',
    ]) {
      doc.title = ignoredDocTitle;
      const res = extractSidebarConversationTitles(doc as unknown as Document, 'conv-current');
      assert.equal(res['conv-current'], undefined, `Expected doc.title "${ignoredDocTitle}" to be ignored`);
    }

    // Sidebar placeholder for currentConversationId blocks doc.title fallback completely (even for workspace-suffixed or stale doc.title)
    const placeholderDoc = new FakeDoc();
    const placeholderNav = placeholderDoc.createElement('nav');
    const placeholderLink = placeholderDoc.createElement('a');
    placeholderLink.setAttribute('href', '/c/conv-brand-new');
    placeholderLink.setAttribute('aria-label', 'New Conversation');
    placeholderNav.appendChild(placeholderLink);
    placeholderDoc.body.appendChild(placeholderNav);

    placeholderDoc.title = '(17) New Conversation - 询盘助手-新版 - Antigravity';
    assert.deepEqual(
      extractSidebarConversationTitles(placeholderDoc as unknown as Document, 'conv-brand-new'),
      {},
      'Sidebar placeholder must never fall back to workspace-suffixed doc.title',
    );
    placeholderDoc.title = '上一个会话残留标题 - Antigravity';
    assert.deepEqual(
      extractSidebarConversationTitles(placeholderDoc as unknown as Document, 'conv-brand-new'),
      {},
      'Sidebar placeholder must block fallback even when doc.title still carries a non-placeholder title',
    );

    // Verify mountZeroGrokOverview initial sync + deduplication + 400ms MutationObserver debounce + dispose cleanup
    const observers: Array<{ callback: (mutations: Array<{ target: unknown }>) => void }> = [];
    const prevMutationObserver = globalThis.MutationObserver;
    class FakeMutationObserver {
      callback: (mutations: Array<{ target: unknown }>) => void;
      constructor(cb: (mutations: Array<{ target: unknown }>) => void) {
        this.callback = cb;
        observers.push(this);
      }
      observe() {}
      disconnect() {}
    }
    globalThis.MutationObserver = FakeMutationObserver as unknown as typeof MutationObserver;

    const hostMessages: Array<Record<string, unknown>> = [];
    const win = {
      location: { pathname: '/c/conv-current' },
      addEventListener() {},
      removeEventListener() {},
    } as unknown as Window & typeof globalThis;

    doc.title = '当前会话标题 - Antigravity';
    const controller = mountZeroGrokOverview({
      doc: doc as unknown as Document,
      win,
      version: 'title-sync-v1',
      notifyHost: (msg) => hostMessages.push(msg),
    });

    try {
      const titleMsgs = () => hostMessages.filter((m) => m.type === 'conversation_titles');
      assert.equal(titleMsgs().length, 1, 'Initial mount emits conversation_titles once');
      assert.equal((titleMsgs()[0].titles as Record<string, string>)['conv-current'], '当前会话标题');

      // Mutate sidebar externally -> debounced by 400ms
      addLink('/c/conv-dynamic', (a) => {
        a.textContent = '动态新增会话 2m';
      });
      assert.equal(observers.length, 1);
      observers[0].callback([{ target: sidebar }]);

      await new Promise((resolve) => setTimeout(resolve, 120));
      assert.equal(titleMsgs().length, 1, 'External DOM mutation must debounce for 400ms');

      await new Promise((resolve) => setTimeout(resolve, 360));
      assert.equal(titleMsgs().length, 2, 'Debounced sync emits updated titles after 400ms');
      assert.equal((titleMsgs()[1].titles as Record<string, string>)['conv-dynamic'], '动态新增会话');

      // Same DOM again -> deduplicated via lastSentTitlesJson
      observers[0].callback([{ target: sidebar }]);
      await new Promise((resolve) => setTimeout(resolve, 460));
      assert.equal(titleMsgs().length, 2, 'Unchanged titles must not emit duplicate binding calls');

      // Pending debounce timer is cancelled cleanly on dispose
      addLink('/c/conv-after-dispose', (a) => {
        a.textContent = '释放后不应发送';
      });
      observers[0].callback([{ target: sidebar }]);
      controller.dispose();
      await new Promise((resolve) => setTimeout(resolve, 460));
      assert.equal(titleMsgs().length, 2, 'dispose() must cancel pending debounced title sync');
    } finally {
      controller.dispose();
      globalThis.MutationObserver = prevMutationObserver;
    }
  });

  it('caches and persists conversation_titles via OverviewCdpBridge, reloads on restart, and feeds runtime trees without LS env', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'zg-cdp-titles-'));
    tempDirs.push(tmp);
    const dataDir = path.join(tmp, 'data');
    const appDataDir = path.join(tmp, 'app');
    await mkdir(dataDir, { recursive: true });
    await mkdir(appDataDir, { recursive: true });

    let activeWs: import('node:stream').Duplex | null = null;
    const server = http.createServer((req, res) => {
      if (req.url === '/json/list') {
        const addr = server.address() as { port: number };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              id: 'hub-titles-1',
              type: 'page',
              title: 'Antigravity',
              url: `http://127.0.0.1:${addr.port}/c/conv-live`,
              webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/page/hub-titles-1`,
            },
          ]),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.on('upgrade', (req, socket) => {
      const reqKey = req.headers['sec-websocket-key'];
      const accept = crypto.createHash('sha1').update(`${reqKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      activeWs = socket;
      let buf = Buffer.alloc(0);
      socket.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        while (true) {
          const frame = parseWsClientFrame(buf);
          if (!frame) break;
          buf = buf.subarray(frame.bytesConsumed);
          if (frame.opcode === 8) {
            socket.end();
            return;
          }
          if (frame.opcode !== 1) continue;
          const rpc = JSON.parse(frame.text) as { id: number; method: string };
          const result = rpc.method === 'Runtime.evaluate' ? { result: { value: true } } : {};
          socket.write(encodeWsTextFrame(JSON.stringify({ id: rpc.id, result })));
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const portFile = path.join(tmp, 'DevToolsActivePort');
    await writeFile(portFile, `${port}\n/devtools/browser/test\n`, 'utf8');

    const prevLsAddr = process.env.ANTIGRAVITY_LS_ADDRESS;
    const prevLsToken = process.env.ANTIGRAVITY_CSRF_TOKEN;
    const prevDisable = process.env.ZEROGROK_DISABLE_CONVERSATION_TITLES;
    delete process.env.ANTIGRAVITY_LS_ADDRESS;
    delete process.env.ANTIGRAVITY_CSRF_TOKEN;
    delete process.env.ZEROGROK_DISABLE_CONVERSATION_TITLES;

    const sendBinding = (payload: Record<string, unknown>) => {
      assert.ok(activeWs);
      (activeWs as import('node:stream').Duplex).write(
        encodeWsTextFrame(
          JSON.stringify({
            method: 'Runtime.bindingCalled',
            params: {
              name: '__zeroGrokOverviewHost',
              payload: JSON.stringify(payload),
            },
          }),
        ),
      );
    };

    const bridge = new OverviewCdpBridge({
      dataDir,
      appDataDir,
      portFile,
      version: 'bridge-titles-1',
      widgetSource: 'globalThis.__zeroGrokOverview={update(){},dispose(){}};',
      allowHttpTargets: true,
      activeIntervalMs: 120,
      idleIntervalMs: 120,
    });

    try {
      bridge.start();
      const connectDeadline = Date.now() + 3_000;
      while (Date.now() < connectDeadline && !activeWs) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok(activeWs);

      // Malformed titles payload is ignored safely
      sendBinding({ type: 'conversation_titles', titles: ['not-an-object'] });

      // Valid + invalid entries: invalid IDs, empty titles, and >200-char titles are dropped
      sendBinding({
        type: 'conversation_titles',
        titles: {
          'conv-live': '  实时侧边栏\n  标题  ',
          'conv-persisted': '持久化历史标题',
          '../escape': 'Drop Bad ID',
          'conv-too-long': 'X'.repeat(201),
          'conv-blank': '   \t ',
          'conv-ph-direct': 'New Conversation',
          'conv-ph-workspace': 'New Conversation - 询盘助手-新版',
        },
      });

      const titleDeadline = Date.now() + 2_000;
      while (Date.now() < titleDeadline && !bridge.getConversationTitle('conv-live')) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(bridge.getConversationTitle('conv-live'), '实时侧边栏 标题');
      assert.equal(bridge.getConversationTitle('conv-persisted'), '持久化历史标题');
      assert.equal(bridge.getConversationTitle('../escape'), undefined);
      assert.equal(bridge.getConversationTitle('conv-too-long'), undefined);
      assert.equal(bridge.getConversationTitle('conv-blank'), undefined);
      assert.equal(bridge.getConversationTitle('conv-ph-direct'), undefined);
      assert.equal(bridge.getConversationTitle('conv-ph-workspace'), undefined);

      // 500ms debounced flush persists to disk even before dispose()
      const cachePath = path.join(dataDir, '.hook-state', CONVERSATION_TITLES_CACHE_FILE);
      const flushDeadline = Date.now() + 2_000;
      let flushedJson: { updatedAtMs: number; titles: Record<string, string> } | undefined;
      while (Date.now() < flushDeadline) {
        try {
          flushedJson = JSON.parse(await readFile(cachePath, 'utf8')) as {
            updatedAtMs: number;
            titles: Record<string, string>;
          };
          break;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 40));
        }
      }
      assert.ok(flushedJson, 'Expected debounced 500ms flush to write conversation-titles.json');
      assert.equal(flushedJson.titles['conv-live'], '实时侧边栏 标题');

      // Cap at 2000 entries (evicts oldest keys) + dispose() immediately flushes dirty updates
      const bulkTitles: Record<string, string> = {};
      for (let i = 0; i < 2_002; i += 1) {
        bulkTitles[`conv-cap-${i}`] = `Title ${i}`;
      }
      sendBinding({ type: 'conversation_titles', titles: bulkTitles });
      const capDeadline = Date.now() + 2_000;
      while (Date.now() < capDeadline && !bridge.getConversationTitle('conv-cap-2001')) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(bridge.getConversationTitle('conv-live'), undefined, 'Oldest keys evicted beyond 2000 cap');
      assert.equal(bridge.getConversationTitle('conv-cap-0'), undefined);
      assert.equal(bridge.getConversationTitle('conv-cap-1'), undefined);
      assert.equal(bridge.getConversationTitle('conv-cap-2'), 'Title 2');
      assert.equal(bridge.getConversationTitle('conv-cap-2001'), 'Title 2001');

      // Re-add core keys so immediate dispose() flush test verifies latest persisted state
      sendBinding({
        type: 'conversation_titles',
        titles: {
          'conv-live': '实时侧边栏 标题',
          'conv-persisted': '持久化历史标题',
        },
      });
      const reAddDeadline = Date.now() + 2_000;
      while (Date.now() < reAddDeadline && !bridge.getConversationTitle('conv-persisted')) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      // Dispose immediately flushes dirty cache atomically with 0o600 permissions
      await bridge.dispose();
      const cacheJson = JSON.parse(await readFile(cachePath, 'utf8')) as {
        updatedAtMs: number;
        titles: Record<string, string>;
      };
      assert.equal(typeof cacheJson.updatedAtMs, 'number');
      assert.equal(Object.keys(cacheJson.titles).length, 2_000);
      assert.equal(cacheJson.titles['conv-live'], '实时侧边栏 标题');
      assert.equal(cacheJson.titles['conv-persisted'], '持久化历史标题');
      assert.equal((await stat(cachePath)).mode & 0o777, 0o600);

      // New bridge instance loads persisted cache immediately on startup without connecting CDP
      const reloadedBridge = new OverviewCdpBridge({
        dataDir,
        appDataDir,
        portFile: path.join(tmp, 'nonexistent-port'),
        version: 'bridge-titles-2',
        widgetSource: 'globalThis.__zeroGrokOverview={update(){},dispose(){}};',
      });
      assert.equal(reloadedBridge.getConversationTitle('conv-live'), '实时侧边栏 标题');
      assert.equal(reloadedBridge.getConversationTitle('conv-persisted'), '持久化历史标题');
      await reloadedBridge.dispose();

      // Runtime integration without LS env: populates trees[].conversationTitle from live overviewBridge & .hook-state cache
      const rtDataDir = path.join(tmp, 'rt-data');
      await mkdir(path.join(rtDataDir, '.hook-state'), { recursive: true });
      await writeFile(
        path.join(rtDataDir, '.hook-state', CONVERSATION_TITLES_CACHE_FILE),
        JSON.stringify({
          updatedAtMs: Date.now(),
          titles: {
            'conv-live': 'Stale Disk Title',
            'conv-disk-only': '磁盘缓存标题',
          },
        }),
        'utf8',
      );

      activeWs = null;
      const runtime = createBotRuntime({
        dataDir: rtDataDir,
        ui: { manager: '<html></html>', inlineCard: '<html></html>' },
        buildId: 'rt-title-b1',
        uiBuildId: 'rt-title-u1',
        loadedAt: new Date().toISOString(),
        conversationIndex: false,
        overviewBridge: {
          portFile,
          appDataDir,
          widgetSource: 'globalThis.__zeroGrokOverview={update(){},dispose(){}};',
          allowHttpTargets: true,
          activeIntervalMs: 120,
          idleIntervalMs: 120,
        },
      });

      try {
        await runtime.store.appendRun(makeRun({
          runId: 'run-live-1',
          projectId: '/proj/titles',
          conversationId: 'conv-live',
          status: 'completed',
          exitCode: 0,
        }));
        await runtime.store.appendRun(makeRun({
          runId: 'run-disk-1',
          projectId: '/proj/titles',
          conversationId: 'conv-disk-only',
          status: 'completed',
          exitCode: 0,
        }));

        const rtConnectDeadline = Date.now() + 3_000;
        while (Date.now() < rtConnectDeadline && !activeWs) {
          await new Promise((resolve) => setTimeout(resolve, 25));
        }
        assert.ok(activeWs);

        // Push live updated title via CDP binding (overrides stale disk value immediately before 500ms flush)
        sendBinding({
          type: 'conversation_titles',
          titles: { 'conv-live': '实时桥接覆盖标题' },
        });

        let liveTitle: string | undefined;
        let diskTitle: string | undefined;
        const pollDeadline = Date.now() + 2_000;
        while (Date.now() < pollDeadline) {
          const histRes = await runtime.callTool(
            {
              method: 'tools/call',
              params: { name: 'bots_run_history', arguments: { projectId: '/proj/titles' } },
            },
            { signal: new AbortController().signal } as never,
          );
          const trees = (histRes.structuredContent as { trees: ProjectRunTree[] }).trees;
          liveTitle = trees.find((tr) => tr.conversationId === 'conv-live')?.conversationTitle;
          diskTitle = trees.find((tr) => tr.conversationId === 'conv-disk-only')?.conversationTitle;
          if (liveTitle === '实时桥接覆盖标题') break;
          await new Promise((resolve) => setTimeout(resolve, 30));
        }

        assert.equal(liveTitle, '实时桥接覆盖标题');
        assert.equal(diskTitle, '磁盘缓存标题');

        // Also verify get_bot_runs returns the same titles
        const runsRes = await runtime.callTool(
          {
            method: 'tools/call',
            params: { name: 'get_bot_runs', arguments: { projectId: '/proj/titles' } },
          },
          { signal: new AbortController().signal } as never,
        );
        const runsTrees = (runsRes.structuredContent as { trees: ProjectRunTree[] }).trees;
        assert.equal(runsTrees.find((tr) => tr.conversationId === 'conv-live')?.conversationTitle, '实时桥接覆盖标题');
        assert.equal(runsTrees.find((tr) => tr.conversationId === 'conv-disk-only')?.conversationTitle, '磁盘缓存标题');
      } finally {
        await runtime.dispose({ cancelActiveRuns: false });
      }
    } finally {
      await bridge.dispose();
      if (prevLsAddr === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
      else process.env.ANTIGRAVITY_LS_ADDRESS = prevLsAddr;
      if (prevLsToken === undefined) delete process.env.ANTIGRAVITY_CSRF_TOKEN;
      else process.env.ANTIGRAVITY_CSRF_TOKEN = prevLsToken;
      if (prevDisable === undefined) delete process.env.ZEROGROK_DISABLE_CONVERSATION_TITLES;
      else process.env.ZEROGROK_DISABLE_CONVERSATION_TITLES = prevDisable;
      (activeWs as import('node:stream').Duplex | null)?.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('flushes in-flight conversation_titles received during dispose() and prunes stale placeholder cache entries', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'zg-cdp-dispose-flush-'));
    tempDirs.push(tmp);
    const dataDir = path.join(tmp, 'data');
    const appDataDir = path.join(tmp, 'app');
    const stateDir = path.join(dataDir, '.hook-state');
    await mkdir(stateDir, { recursive: true });
    await mkdir(appDataDir, { recursive: true });

    // Seed disk cache with one valid entry and one stale placeholder entry from an older version
    const cachePath = path.join(stateDir, CONVERSATION_TITLES_CACHE_FILE);
    await writeFile(
      cachePath,
      JSON.stringify({
        updatedAtMs: Date.now() - 10_000,
        titles: {
          'conv-seeded-valid': '保留的有效标题',
          'conv-seeded-ph': 'New Conversation - 询盘助手-新版',
        },
      }),
      'utf8',
    );

    let activeWs: import('node:stream').Duplex | null = null;
    const server = http.createServer((req, res) => {
      if (req.url === '/json/list') {
        const addr = server.address() as { port: number };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              id: 'hub-dispose-1',
              type: 'page',
              title: 'Antigravity',
              url: `http://127.0.0.1:${addr.port}/c/conv-inflight`,
              webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/page/hub-dispose-1`,
            },
          ]),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });

    server.on('upgrade', (req, socket) => {
      const reqKey = req.headers['sec-websocket-key'];
      const accept = crypto.createHash('sha1').update(`${reqKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      activeWs = socket;
      let buf = Buffer.alloc(0);
      socket.on('data', (chunk: Buffer) => {
        buf = Buffer.concat([buf, chunk]);
        while (true) {
          const frame = parseWsClientFrame(buf);
          if (!frame) break;
          buf = buf.subarray(frame.bytesConsumed);
          if (frame.opcode === 8) {
            socket.end();
            return;
          }
          if (frame.opcode !== 1) continue;
          const rpc = JSON.parse(frame.text) as {
            id: number;
            method: string;
            params?: { expression?: string };
          };
          if (rpc.method === 'Runtime.evaluate' && rpc.params?.expression?.includes('__zeroGrokOverview?.dispose')) {
            // Simulate an in-flight conversation_titles binding arriving while dispose() awaits Runtime.evaluate
            socket.write(
              encodeWsTextFrame(
                JSON.stringify({
                  method: 'Runtime.bindingCalled',
                  params: {
                    name: '__zeroGrokOverviewHost',
                    payload: JSON.stringify({
                      type: 'conversation_titles',
                      titles: {
                        'conv-inflight-dispose': '销毁在途不丢失标题',
                        'conv-inflight-ph': 'New Conversation - 询盘助手-新版',
                      },
                    }),
                  },
                }),
              ),
            );
            setTimeout(() => {
              if (!socket.destroyed) {
                socket.write(encodeWsTextFrame(JSON.stringify({ id: rpc.id, result: { result: { value: true } } })));
              }
            }, 30);
            continue;
          }
          const result = rpc.method === 'Runtime.evaluate' ? { result: { value: true } } : {};
          socket.write(encodeWsTextFrame(JSON.stringify({ id: rpc.id, result })));
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const portFile = path.join(tmp, 'DevToolsActivePort');
    await writeFile(portFile, `${port}\n/devtools/browser/test\n`, 'utf8');

    const bridge = new OverviewCdpBridge({
      dataDir,
      appDataDir,
      portFile,
      version: 'bridge-dispose-flush-1',
      widgetSource: 'globalThis.__zeroGrokOverview={update(){},dispose(){}};',
      allowHttpTargets: true,
      activeIntervalMs: 120,
      idleIntervalMs: 120,
    });

    try {
      // Stale placeholder entry was dropped immediately on startup load
      assert.equal(bridge.getConversationTitle('conv-seeded-valid'), '保留的有效标题');
      assert.equal(bridge.getConversationTitle('conv-seeded-ph'), undefined);

      bridge.start();
      const connectDeadline = Date.now() + 3_000;
      while (Date.now() < connectDeadline && !activeWs) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.ok(activeWs);
      // Wait for initial attach RPCs to settle before calling dispose()
      await new Promise((resolve) => setTimeout(resolve, 60));

      await bridge.dispose();

      const persisted = JSON.parse(await readFile(cachePath, 'utf8')) as {
        updatedAtMs: number;
        titles: Record<string, string>;
      };
      assert.equal(persisted.titles['conv-seeded-valid'], '保留的有效标题');
      assert.equal(persisted.titles['conv-seeded-ph'], undefined, 'Stale placeholder must be pruned from persisted cache');
      assert.equal(persisted.titles['conv-inflight-dispose'], '销毁在途不丢失标题', 'In-flight titles arriving during dispose() must be flushed by second flush');
      assert.equal(persisted.titles['conv-inflight-ph'], undefined, 'Placeholder binding arriving during dispose() must be ignored');
    } finally {
      await bridge.dispose();
      (activeWs as import('node:stream').Duplex | null)?.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('detects main composer Stop button clicks and host Redux RUN_STATE_CANCELLING transitions cleanly', () => {
    const doc = new FakeDoc();
    const convView = doc.createElement('div');
    convView.setAttribute('data-testid', 'conversation-view');
    const composer = doc.createElement('div');
    composer.className = 'surface-composer-card';
    const input = doc.createElement('textarea');
    input.setAttribute('aria-label', 'Message input');
    const stopBtn = doc.createElement('button');
    stopBtn.setAttribute('aria-label', 'Stop generating');
    const stopBtnIcon = doc.createElement('span');
    stopBtn.appendChild(stopBtnIcon);
    const stopZhBtn = doc.createElement('button');
    stopZhBtn.setAttribute('title', '停止');
    const voiceStopBtn = doc.createElement('button');
    voiceStopBtn.setAttribute('aria-label', 'Stop Recording');
    const editStopBtn = doc.createElement('button');
    editStopBtn.setAttribute('aria-label', 'Stop Editing');

    composer.appendChild(input);
    composer.appendChild(stopBtn);
    composer.appendChild(stopZhBtn);
    composer.appendChild(voiceStopBtn);
    composer.appendChild(editStopBtn);
    convView.appendChild(composer);
    doc.body.appendChild(convView);

    const subagentTab = doc.createElement('div');
    subagentTab.setAttribute('data-testid', 'subagent-tab-conversation');
    const subagentStopBtn = doc.createElement('button');
    subagentStopBtn.setAttribute('aria-label', 'Stop');
    subagentTab.appendChild(subagentStopBtn);
    doc.body.appendChild(subagentTab);

    const dialog = doc.createElement('div');
    dialog.setAttribute('role', 'dialog');
    const dialogStopBtn = doc.createElement('button');
    dialogStopBtn.setAttribute('aria-label', 'Stop');
    dialog.appendChild(dialogStopBtn);
    doc.body.appendChild(dialog);

    assert.equal(isMainConversationStopButton(stopBtnIcon as unknown as Element, doc as unknown as Document), true);
    assert.equal(isMainConversationStopButton(stopZhBtn as unknown as Element, doc as unknown as Document), true);
    assert.equal(isMainConversationStopButton(voiceStopBtn as unknown as Element, doc as unknown as Document), false);
    assert.equal(isMainConversationStopButton(editStopBtn as unknown as Element, doc as unknown as Document), false);
    assert.equal(isMainConversationStopButton(subagentStopBtn as unknown as Element, doc as unknown as Document), false);
    assert.equal(isMainConversationStopButton(dialogStopBtn as unknown as Element, doc as unknown as Document), false);

    // Attach mock Redux store provider on React Fiber chain of input
    let currentState = {
      trajectorySummaries: {
        summaries: {
          'conv-live-a': { status: 2 },
          'conv-history-3': { status: 3 },
        } as Record<string, { status: number; terminationReason?: string }>,
      },
    };
    const storeSubscribers = new Set<() => void>();
    const fakeStore = {
      getState: () => currentState,
      subscribe: (cb: () => void) => {
        storeSubscribers.add(cb);
        return () => storeSubscribers.delete(cb);
      },
    };
    (input as unknown as Record<string, unknown>).__reactFiber$test = {
      tag: 10,
      memoizedProps: { value: { store: fakeStore } },
      return: null,
    };

    const messages: Array<Record<string, unknown>> = [];
    let nowMs = 1_000;
    const controller = mountZeroGrokOverview({
      doc: doc as unknown as Document,
      win: {
        location: { pathname: '/c/conv-live-a' },
        addEventListener() {},
        removeEventListener() {},
      } as unknown as Window & typeof globalThis,
      now: () => nowMs,
      notifyHost: (msg) => messages.push(msg),
    });

    try {
      // Initial seeded status=3 must NOT trigger a stop event.
      assert.equal(messages.some((m) => m.type === 'conversation_stop'), false);

      // Click stop button -> emits once and deduplicates within 500ms.
      doc.dispatchClick(stopBtnIcon);
      nowMs += 150;
      doc.dispatchClick(stopBtnIcon);
      assert.deepEqual(
        messages.filter((m) => m.type === 'conversation_stop'),
        [{ type: 'conversation_stop', conversationId: 'conv-live-a', source: 'stop_button' }],
      );

      // Normal 2 -> 1 completion must NOT emit stop.
      currentState = {
        trajectorySummaries: {
          summaries: {
            'conv-live-a': { status: 1, terminationReason: 'NO_TOOL_CALL' },
            'conv-live-b': { status: 2 },
            'conv-history-3': { status: 3 },
          },
        },
      };
      for (const cb of storeSubscribers) cb();
      assert.equal(messages.filter((m) => m.type === 'conversation_stop').length, 1);

      // 2 -> 3 transition for conv-live-b emits host_cancelling for conv-live-b only,
      // while newly appearing status=3 historical entry does NOT false-trigger.
      nowMs += 600;
      currentState = {
        trajectorySummaries: {
          summaries: {
            'conv-live-a': { status: 1, terminationReason: 'NO_TOOL_CALL' },
            'conv-live-b': { status: 3 },
            'conv-history-3': { status: 3 },
            'conv-new-hist-3': { status: 3 },
          },
        },
      };
      for (const cb of storeSubscribers) cb();
      assert.deepEqual(
        messages.filter((m) => m.type === 'conversation_stop'),
        [
          { type: 'conversation_stop', conversationId: 'conv-live-a', source: 'stop_button' },
          { type: 'conversation_stop', conversationId: 'conv-live-b', source: 'host_cancelling' },
        ],
      );
    } finally {
      controller.dispose();
    }
  });

  it('routes CDP conversation_stop bindings to onConversationStop and triggers runtime cancel-signal watcher', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'agb-stop-bridge-'));
    const dataDir = path.join(tmp, 'data');
    const appDataDir = path.join(tmp, 'app');
    await mkdir(path.join(dataDir, '.hook-state'), { recursive: true });
    await mkdir(path.join(appDataDir, 'brain'), { recursive: true });

    let activeWs: import('node:stream').Duplex | null = null;
    const server = http.createServer((req, res) => {
      if (req.url === '/json/list') {
        const port = (server.address() as { port: number }).port;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              id: 'target-stop',
              type: 'page',
              url: `http://127.0.0.1:${port}/c/conv-bridge-stop`,
              title: 'Antigravity',
              webSocketDebuggerUrl: `ws://127.0.0.1:${port}/devtools/page/target-stop`,
            },
          ]),
        );
        return;
      }
      res.writeHead(404).end();
    });
    server.on('upgrade', (req, socket) => {
      const key = req.headers['sec-websocket-key'];
      const accept = crypto
        .createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      activeWs = socket;
      let recv = Buffer.alloc(0);
      socket.on('data', (chunk: Buffer) => {
        recv = Buffer.concat([recv, chunk]);
        while (true) {
          const frame = parseWsClientFrame(recv);
          if (!frame) break;
          recv = recv.subarray(frame.bytesConsumed);
          if (frame.opcode !== 1) continue;
          const rpc = JSON.parse(frame.text) as { id: number; method: string };
          const result = rpc.method === 'Runtime.evaluate' ? { result: { value: true } } : {};
          socket.write(encodeWsTextFrame(JSON.stringify({ id: rpc.id, result })));
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const portFile = path.join(tmp, 'DevToolsActivePort');
    await writeFile(portFile, `${port}\n/devtools/browser/test\n`, 'utf8');

    const stoppedCalls: Array<{ conversationId: string; source?: string }> = [];
    const bridge = new OverviewCdpBridge({
      dataDir,
      appDataDir,
      portFile,
      version: 'bridge-stop-1',
      widgetSource: 'globalThis.__zeroGrokOverview={update(){},dispose(){}};',
      allowHttpTargets: true,
      activeIntervalMs: 120,
      idleIntervalMs: 120,
      onConversationStop: (conversationId, source) => {
        stoppedCalls.push({ conversationId, source });
      },
    });

    // Also test runtime cancel-signal watcher cancels matching conversation via BotRouter
    const runtime = createBotRuntime({
      dataDir,
      antigravityAppDataDir: appDataDir,
      overviewBridge: false,
      conversationTitleResolver: false,
      enableAutoUpdateScheduler: false,
      ui: {
        manager: '<!doctype html><html><body>M</body></html>',
        inlineCard: '<!doctype html><html><body>C</body></html>',
      },
      buildId: 'test-build',
      uiBuildId: 'test-ui',
      loadedAt: new Date().toISOString(),
    });

    try {
      bridge.start();
      const wsDeadline = Date.now() + 3_000;
      while (Date.now() < wsDeadline && !activeWs) {
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.ok(activeWs);
      await new Promise((r) => setTimeout(r, 60));

      (activeWs as import('node:stream').Duplex).write(
        encodeWsTextFrame(
          JSON.stringify({
            method: 'Runtime.bindingCalled',
            params: {
              name: '__zeroGrokOverviewHost',
              payload: JSON.stringify({
                type: 'conversation_stop',
                conversationId: 'conv-bridge-stop',
                source: 'stop_button',
              }),
            },
          }),
        ),
      );
      const stopDeadline = Date.now() + 2_000;
      while (Date.now() < stopDeadline && stoppedCalls.length === 0) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.deepEqual(stoppedCalls, [{ conversationId: 'conv-bridge-stop', source: 'stop_button' }]);

      // Exercise runtime.ts cancel-signal watcher path
      const convSig = 'conv-signal-watch';
      const bot = await runtime.store.createBot({
        id: 'watch-bot',
        name: 'Watch Bot',
        agent: 'pi',
        permissionMode: 'full',
        routingPrompt: 'Watch',
      });
      await runtime.store.appendRun({
        runId: '33333333-3333-4333-8333-333333333333',
        conversationId: convSig,
        botId: bot.id,
        botName: bot.name,
        agent: 'pi',
        permissionMode: 'full',
        cwd: tmp,
        task: 'stale-owner task',
        status: 'running',
        ownerPid: 999_999_999,
        exitCode: null,
        output: '',
        commandPreview: 'pi',
        startedAt: new Date().toISOString(),
      });
      const sigName = conversationCancelSignalFileName(convSig);
      assert.ok(sigName.startsWith(CONVERSATION_CANCEL_SIGNAL_PREFIX));
      await writeFile(
        path.join(dataDir, '.hook-state', sigName),
        JSON.stringify({ conversationId: convSig, requestedAtMs: Date.now(), reason: 'user_canceled' }),
        'utf8',
      );
      const watchDeadline = Date.now() + 3_000;
      let runAfter = await runtime.store.getRun('33333333-3333-4333-8333-333333333333');
      while (Date.now() < watchDeadline && runAfter?.status === 'running') {
        await new Promise((r) => setTimeout(r, 30));
        runAfter = await runtime.store.getRun('33333333-3333-4333-8333-333333333333');
      }
      assert.equal(runAfter?.status, 'cancelled');

      // Rapid sequential cancel signal for another run in convSig should NOT be dropped by watcher lock.
      await runtime.store.appendRun({
        runId: '44444444-4444-4444-8444-444444444444',
        conversationId: convSig,
        botId: bot.id,
        botName: bot.name,
        agent: 'pi',
        permissionMode: 'full',
        cwd: path.join(tmp, 'cwd-sig-2'),
        task: 'stale-owner task 2',
        status: 'running',
        ownerPid: 999_999_999,
        exitCode: null,
        output: '',
        commandPreview: 'pi',
        startedAt: new Date().toISOString(),
      });
      await writeFile(
        path.join(dataDir, '.hook-state', sigName),
        JSON.stringify({ conversationId: convSig, requestedAtMs: Date.now(), reason: 'user_canceled' }),
        'utf8',
      );
      const watchDeadline2 = Date.now() + 3_000;
      let runAfter2 = await runtime.store.getRun('44444444-4444-4444-8444-444444444444');
      while (Date.now() < watchDeadline2 && runAfter2?.status === 'running') {
        await new Promise((r) => setTimeout(r, 30));
        runAfter2 = await runtime.store.getRun('44444444-4444-4444-8444-444444444444');
      }
      assert.equal(runAfter2?.status, 'cancelled');
    } finally {
      await runtime.dispose({ cancelActiveRuns: false });
      await bridge.dispose();
      (activeWs as import('node:stream').Duplex | null)?.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('lazily attaches runtime cancel-signal watcher when dataDir did not exist at startup', async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'agb-lazy-watch-'));
    const missingDataDir = path.join(tmp, 'fresh-plugin-data');
    const appDataDir = path.join(tmp, 'app');
    const workspaceDir = path.join(tmp, 'ws');
    await Promise.all([mkdir(appDataDir, { recursive: true }), mkdir(workspaceDir, { recursive: true })]);

    const runtime = createBotRuntime({
      dataDir: missingDataDir,
      antigravityAppDataDir: appDataDir,
      overviewBridge: false,
      conversationTitleResolver: false,
      enableAutoUpdateScheduler: false,
      runner: async (spec) =>
        new Promise((resolve) => {
          const finish = (exitCode: number | null) =>
            resolve({ exitCode, stdout: '', stderr: '' });
          if (spec.signal?.aborted) {
            finish(null);
            return;
          }
          spec.signal?.addEventListener('abort', () => finish(null), { once: true });
        }),
      ui: {
        manager: '<!doctype html><html><body>M</body></html>',
        inlineCard: '<!doctype html><html><body>C</body></html>',
      },
      buildId: 'test-build',
      uiBuildId: 'test-ui',
      loadedAt: new Date().toISOString(),
    });

    try {
      const bot = await runtime.store.createBot({
        id: 'lazy-bot',
        name: 'Lazy Bot',
        agent: 'pi',
        permissionMode: 'plan',
        routingPrompt: 'Lazy',
      });
      const convLazy = 'conv-lazy-watch';
      // Trigger dispatch_bot via MCP callTool so ensureCancelSignalWatcher() runs now that dataDir exists.
      const res = await runtime.callTool(
        {
          method: 'tools/call',
          params: {
            name: 'dispatch_bot',
            arguments: {
              botId: bot.id,
              task: 'sleep',
              cwd: workspaceDir,
              conversationId: convLazy,
              waitMs: 0,
            },
          },
        },
        { signal: new AbortController().signal } as never,
      );
      const runId = (res.structuredContent as { runId?: string } | undefined)?.runId;
      assert.ok(runId);

      await writeFile(
        path.join(missingDataDir, '.hook-state', conversationCancelSignalFileName(convLazy)),
        JSON.stringify({ conversationId: convLazy, requestedAtMs: Date.now(), reason: 'user_canceled' }),
        'utf8',
      );
      const deadline = Date.now() + 3_000;
      let runRec = await runtime.store.getRun(runId);
      while (Date.now() < deadline && runRec?.status === 'running') {
        await new Promise((r) => setTimeout(r, 30));
        runRec = await runtime.store.getRun(runId);
      }
      assert.equal(runRec?.status, 'cancelled');
    } finally {
      await runtime.dispose({ cancelActiveRuns: false });
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it('cleans global widget state on dispose, protects active ownerId across concurrent bridges, and self-heals via liveness probe', async () => {
    const doc = new FakeDoc();
    const g = globalThis as unknown as {
      __zeroGrokOverview?: {
        version: string;
        ownerId?: string;
        isDisposed?: () => boolean;
        dispose: () => void;
        getState?: () => { conversationId: string };
      };
    };
    const prevGlobal = g.__zeroGrokOverview;
    try {
      const owned = mountZeroGrokOverview({
        doc: doc as unknown as Document,
        win: { location: { pathname: '/c/conv-owned' } } as unknown as Window & typeof globalThis,
        version: 'v-test',
        ownerId: 'owner-B',
      });
      g.__zeroGrokOverview = owned;
      assert.equal(owned.isDisposed(), false);
      assert.equal(owned.ownerId, 'owner-B');
      owned.dispose();
      assert.equal(owned.isDisposed(), true);
      assert.equal(g.__zeroGrokOverview, undefined, 'dispose deletes matching globalThis.__zeroGrokOverview');
    } finally {
      if (prevGlobal === undefined) delete g.__zeroGrokOverview;
      else g.__zeroGrokOverview = prevGlobal;
    }

    // Bridge-level cross-owner protection + getOverviewWidgetSource + production Boolean(o.ownerId) self-healing
    const tmp = await mkdtemp(path.join(os.tmpdir(), 'zg-owner-heal-'));
    tempDirs.push(tmp);
    const dataDir = path.join(tmp, 'data');
    const appDataDir = path.join(tmp, 'app');
    await Promise.all([mkdir(dataDir, { recursive: true }), mkdir(appDataDir, { recursive: true })]);
    await writeFile(path.join(dataDir, 'bots.json'), JSON.stringify({ version: 1, bots: [] }), 'utf8');
    await writeFile(path.join(dataDir, 'runs.json'), JSON.stringify({ version: 1, runs: [] }), 'utf8');

    const mockWidgetBundle = `(() => {
      const version = globalThis.__ZEROGROK_OVERVIEW_WIDGET_VERSION__ || 'dev';
      const ownerId = globalThis.__ZEROGROK_OVERVIEW_WIDGET_OWNER__ || undefined;
      let disposed = false;
      const ctrl = {
        version,
        ...(ownerId ? { ownerId } : {}),
        updates: [],
        update(payload) { this.updates.push(payload); },
        isDisposed() { return disposed; },
        dispose() {
          if (disposed) return;
          disposed = true;
          globalThis.__disposeCalls = (globalThis.__disposeCalls || 0) + 1;
          if (globalThis.__zeroGrokOverview === ctrl) delete globalThis.__zeroGrokOverview;
        },
      };
      globalThis.__zeroGrokOverview = ctrl;
      globalThis.__mounts = (globalThis.__mounts || []);
      globalThis.__mounts.push({ version, ownerId: ownerId ?? null });
    })();`;

    const globalAny = globalThis as Record<string, unknown>;
    const hadWidgetJs = Object.prototype.hasOwnProperty.call(globalAny, '__ZEROGROK_OVERVIEW_WIDGET_JS__');
    const prevWidgetJs = globalAny.__ZEROGROK_OVERVIEW_WIDGET_JS__;
    globalAny.__ZEROGROK_OVERVIEW_WIDGET_JS__ = mockWidgetBundle;

    // Directly exercise getOverviewWidgetSource wrapper semantics (unowned replacement & same-version owned sharing)
    const wrapperCtx = vm.createContext({
      __mounts: [] as Array<{ version: string; ownerId: string | null }>,
      __disposeCalls: 0,
    });
    vm.runInContext(
      `globalThis.__zeroGrokOverview = { version: 'v-same', isDisposed: () => false, update() {}, dispose() { globalThis.__disposeCalls += 1; delete globalThis.__zeroGrokOverview; } };`,
      wrapperCtx,
    );
    vm.runInContext(getOverviewWidgetSource('v-same', 'owner-1'), wrapperCtx);
    assert.equal(wrapperCtx.__disposeCalls, 1, 'getOverviewWidgetSource replaces unowned legacy widget');
    assert.equal((wrapperCtx.__zeroGrokOverview as { ownerId?: string })?.ownerId, 'owner-1');
    vm.runInContext(getOverviewWidgetSource('v-same', 'owner-2'), wrapperCtx);
    assert.equal(wrapperCtx.__mounts.length, 1, 'getOverviewWidgetSource keeps alive owned same-version widget');
    assert.equal((wrapperCtx.__zeroGrokOverview as { ownerId?: string })?.ownerId, 'owner-1');

    let hubUrlPath = '/c/conv-live-1';
    const pageContext = vm.createContext({
      __mounts: [] as Array<{ version: string; ownerId: string | null }>,
      __disposeCalls: 0,
    });
    // Seed an unowned legacy widget before bridgeB starts to verify production ownerId upgrade
    vm.runInContext(
      `globalThis.__zeroGrokOverview = { version: 'v-same', isDisposed: () => false, update() {}, dispose() { globalThis.__disposeCalls += 1; delete globalThis.__zeroGrokOverview; } };`,
      pageContext,
    );
    const sockets = new Set<import('node:stream').Duplex>();

    const server = http.createServer((req, res) => {
      if (req.url === '/json/list') {
        const addr = server.address() as { port: number };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              id: 'hub-1',
              type: 'page',
              url: `http://127.0.0.1:${addr.port}${hubUrlPath}`,
              title: 'Antigravity',
              webSocketDebuggerUrl: `ws://127.0.0.1:${addr.port}/devtools/page/hub-1`,
            },
          ]),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.on('upgrade', (_req, socket) => {
      const key = _req.headers['sec-websocket-key'];
      const accept = crypto.createHash('sha1').update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
      sockets.add(socket);
      socket.on('close', () => sockets.delete(socket));
      let recv = Buffer.alloc(0);
      socket.on('data', (chunk: Buffer) => {
        recv = Buffer.concat([recv, chunk]);
        while (true) {
          const frame = parseWsClientFrame(recv);
          if (!frame) break;
          recv = recv.subarray(frame.bytesConsumed);
          if (frame.opcode === 8) {
            socket.end();
            return;
          }
          if (frame.opcode !== 1) continue;
          const rpc = JSON.parse(frame.text) as { id: number; method: string; params?: { expression?: string } };
          let val: unknown = undefined;
          if (rpc.method === 'Runtime.evaluate') {
            val = vm.runInContext(String(rpc.params?.expression ?? ''), pageContext);
          }
          socket.write(encodeWsTextFrame(JSON.stringify({ id: rpc.id, result: rpc.method === 'Runtime.evaluate' ? { result: { value: val } } : {} })));
        }
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const portFile = path.join(tmp, 'DevToolsActivePort');
    await writeFile(portFile, `${port}\n/devtools/browser/test\n`, 'utf8');

    // Omit widgetSource so both bridges use getOverviewWidgetSource(version, instanceId) and production Boolean(o.ownerId) liveness check
    const bridgeA = new OverviewCdpBridge({
      dataDir,
      appDataDir,
      portFile,
      version: 'v-same',
      activeIntervalMs: 80,
      idleIntervalMs: 80,
    });
    const bridgeB = new OverviewCdpBridge({
      dataDir,
      appDataDir,
      portFile,
      version: 'v-same',
      activeIntervalMs: 80,
      idleIntervalMs: 80,
    });

    const currentWidget = () => pageContext.__zeroGrokOverview as
      | { version: string; ownerId?: string; isDisposed: () => boolean; dispose: () => void }
      | undefined;

    try {
      bridgeB.start();
      const readyDeadline = Date.now() + 3_000;
      while (Date.now() < readyDeadline && !currentWidget()?.ownerId) {
        await new Promise((r) => setTimeout(r, 20));
      }
      const bridgeBOwnerId = currentWidget()?.ownerId;
      assert.ok(bridgeBOwnerId, 'bridgeB must replace unowned legacy widget with an owned widget');
      assert.equal(pageContext.__mounts.length, 1);

      // Concurrent bridgeA must share bridgeB's alive owned widget without stealing, and bridgeA.dispose() must NOT kill bridgeB's widget
      bridgeA.start();
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(currentWidget()?.ownerId, bridgeBOwnerId, 'Concurrent bridgeA must not steal active bridgeB widget');
      assert.equal(pageContext.__mounts.length, 1, 'Concurrent bridgeA must not remount alive same-version owned widget');

      const widgetBeforeADispose = currentWidget()!;
      await bridgeA.dispose();
      assert.equal(widgetBeforeADispose.isDisposed(), false, 'Non-owner bridgeA.dispose() must not kill bridgeB widget');
      assert.equal(currentWidget(), widgetBeforeADispose, 'globalThis.__zeroGrokOverview must remain bridgeB widget after non-owner dispose');

      // External dispose while payload stays identical -> bridgeB liveness probe self-heals
      widgetBeforeADispose.dispose();
      assert.equal(currentWidget(), undefined);
      const healDeadline = Date.now() + 3_000;
      while (Date.now() < healDeadline && !currentWidget()) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(currentWidget()?.ownerId, bridgeBOwnerId, 'bridgeB re-injects owned widget after external dispose');
      assert.equal(currentWidget()?.isDisposed(), false);
      assert.equal(pageContext.__mounts.length, 2);

      // External overwrite with an unowned legacy widget while payload stays identical -> production Boolean(o.ownerId) probe replaces it
      vm.runInContext(
        `globalThis.__zeroGrokOverview = { version: 'v-same', isDisposed: () => false, update() {}, dispose() { globalThis.__disposeCalls += 1; delete globalThis.__zeroGrokOverview; } };`,
        pageContext,
      );
      const ownerHealDeadline = Date.now() + 3_000;
      while (Date.now() < ownerHealDeadline && !currentWidget()?.ownerId) {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(currentWidget()?.ownerId, bridgeBOwnerId, 'production Boolean(o.ownerId) probe replaces unowned widget');
      assert.equal(pageContext.__mounts.length, 3);

      // /json/list target.url change updates host conversation even without binding call, and waitForConversationChange wakes on afterSeq > currentSeq
      hubUrlPath = '/c/conv-url-2';
      const urlDeadline = Date.now() + 3_000;
      while (Date.now() < urlDeadline && bridgeB.getHostConversation()?.conversationId !== 'conv-url-2') {
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(bridgeB.getHostConversation()?.conversationId, 'conv-url-2');
      const restartedWait = await bridgeB.waitForConversationChange(99, 2_000);
      assert.equal(restartedWait?.conversationId, 'conv-url-2');

      // Actual owner bridgeB.dispose() MUST dispose its own widget and clear globalThis.__zeroGrokOverview
      const ownedBeforeSelfDispose = currentWidget()!;
      await bridgeB.dispose();
      assert.equal(ownedBeforeSelfDispose.isDisposed(), true, 'Owner bridgeB.dispose() must dispose its own widget');
      assert.equal(currentWidget(), undefined, 'Owner bridgeB.dispose() must clear globalThis.__zeroGrokOverview');
    } finally {
      await bridgeA.dispose();
      await bridgeB.dispose();
      for (const s of sockets) s.destroy();
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (hadWidgetJs) globalAny.__ZEROGROK_OVERVIEW_WIDGET_JS__ = prevWidgetJs;
      else delete globalAny.__ZEROGROK_OVERVIEW_WIDGET_JS__;
    }
  });
});
