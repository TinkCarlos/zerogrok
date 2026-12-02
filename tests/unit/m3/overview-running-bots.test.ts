import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import {
  ConversationRunIndex,
  extractConversationDispatchHints,
  extractConversationRunHints,
  resolveConversationRunningBots,
  TranscriptHintsCache,
} from '../../../src/overview/conversation-runs.ts';
import { OverviewCdpBridge } from '../../../src/overview/cdp-bridge.ts';
import { createBotRuntime } from '../../../src/mcp/runtime.ts';
import { mountZeroGrokOverview } from '../../../src/overview/overview-widget.ts';
import type { BotConfig, BotRunRecord } from '../../../src/shared/types.ts';
import { assignAvatarSlots } from '../../../src/ui/avatar.ts';

class FakeText {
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
    const attrMatch = part.match(/^([a-zA-Z0-9_-]+)?\[([a-zA-Z0-9_-]+)(?:="([^"]*)")?\]$/);
    if (attrMatch) {
      if (attrMatch[1] && el.tagName.toLowerCase() !== attrMatch[1].toLowerCase()) continue;
      const val = el.getAttribute(attrMatch[2]);
      if (attrMatch[3] === undefined) {
        if (val !== null) return true;
      } else if (val === attrMatch[3]) {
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
  addEventListener(type: string, cb: () => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(cb);
    this.listeners.set(type, arr);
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
  head: FakeEl;
  body: FakeEl;
  constructor() {
    this.head = new FakeEl('head', this);
    this.body = new FakeEl('body', this);
  }
  createElement(tag: string): FakeEl {
    return new FakeEl(tag, this);
  }
  createElementNS(_ns: string, tag: string): FakeEl {
    return new FakeEl(tag, this);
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
      allowHttpTargets: true,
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
      ws.write(
        encodeWsTextFrame(
          JSON.stringify({
            method: 'Runtime.bindingCalled',
            params: {
              name: '__zeroGrokOverviewHost',
              payload: JSON.stringify({ type: 'conversation', conversationId: 'conv-other-2' }),
            },
          }),
        ),
      );

      const switchDeadline = Date.now() + 2_000;
      while (Date.now() < switchDeadline) {
        if (evaluatedExpressions.some((expr) => expr.includes('"conversationId":"conv-other-2"'))) break;
        await new Promise((resolve) => setTimeout(resolve, 40));
      }
      assert.equal(
        evaluatedExpressions.some((expr) => expr.includes('"conversationId":"conv-other-2","updatedAt":') && expr.includes('"items":[]')),
        true,
      );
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
});
