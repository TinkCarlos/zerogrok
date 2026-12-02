import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import type { BotConfig, BotRunRecord } from '../../../src/shared/types.ts';
import { mountInlineCardApp, type InlineCardBridge } from '../../../src/ui/inline-card.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

class FakeText {
  textContent: string;
  constructor(text: string) {
    this.textContent = text;
  }
}

class FakeEl {
  tagName: string;
  ownerDocument: FakeDoc;
  attrs = new Map<string, string>();
  children: Array<FakeEl | FakeText> = [];
  listeners = new Map<string, Array<() => void>>();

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

  get textContent(): string {
    return this.children.map((c) => c.textContent).join('');
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  appendChild(child: FakeEl | FakeText): FakeEl | FakeText {
    this.children.push(child);
    return child;
  }

  replaceChildren(...nodes: Array<FakeEl | FakeText>): void {
    this.children = nodes;
  }

  addEventListener(type: string, cb: () => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(cb);
    this.listeners.set(type, arr);
  }

  findAll(predicate: (el: FakeEl) => boolean): FakeEl[] {
    const out: FakeEl[] = [];
    for (const child of this.children) {
      if (child instanceof FakeEl) {
        if (predicate(child)) out.push(child);
        out.push(...child.findAll(predicate));
      }
    }
    return out;
  }
}

class FakeDoc {
  documentElement = new FakeEl('html', this);
  createElement(tag: string): FakeEl {
    return new FakeEl(tag, this);
  }
  createElementNS(_ns: string, tag: string): FakeEl {
    return new FakeEl(tag, this);
  }
  createTextNode(text: string): FakeText {
    return new FakeText(text);
  }
}

describe('Inline Bot Conversation Card', () => {
  it('built dist/ui/inline-card.html satisfies CSP, inline script syntax, and storage prohibitions', async () => {
    const [distHtml, srcTs, srcCss] = await Promise.all([
      readFile(path.join(REPO_ROOT, 'dist/ui/inline-card.html'), 'utf8'),
      readFile(path.join(REPO_ROOT, 'src/ui/inline-card.ts'), 'utf8'),
      readFile(path.join(REPO_ROOT, 'src/ui/inline-card.css'), 'utf8'),
    ]);

    assert.ok(Buffer.byteLength(distHtml, 'utf8') < 10 * 1024 * 1024);
    assert.ok(!/<script[^>]+src\s*=\s*["']https?:\/\//i.test(distHtml));
    assert.ok(!/<link[^>]+href\s*=\s*["']https?:\/\//i.test(distHtml));
    assert.ok(!/@import\s+url\(["']?https?:\/\//i.test(distHtml));
    for (const content of [distHtml, srcTs, srcCss]) {
      assert.ok(!/\blocalStorage\b|\bsessionStorage\b|\bindexedDB\b/.test(content));
    }
    const scriptMatch = distHtml.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, 'Expected inline <script> in dist/ui/inline-card.html');
    new vm.Script(scriptMatch[1]);
  });

  it('renders bot SVG avatars, active running bots strip, peer children, and stops polling once done', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const doc = new FakeDoc();
    const root = new FakeEl('main', doc);

    const bots: BotConfig[] = [
      {
        id: 'backend',
        name: '后端开发',
        agent: 'codex',
        permissionMode: 'full',
        routingPrompt: 'Backend work',
        enabled: true,
        createdAt: '2026-11-28T00:00:00Z',
        updatedAt: '2026-11-28T00:00:00Z',
      },
      {
        id: 'reviewer',
        name: '<img src=x onerror=alert(1)>',
        agent: 'pi',
        permissionMode: 'plan',
        routingPrompt: 'Review',
        enabled: true,
        createdAt: '2026-11-28T00:01:00Z',
        updatedAt: '2026-11-28T00:01:00Z',
      },
    ];

    let runs: BotRunRecord[] = [
      {
        runId: 'run-1',
        rootRunId: 'run-1',
        botId: 'backend',
        botName: '后端开发',
        agent: 'codex',
        permissionMode: 'full',
        cwd: '/tmp',
        task: 'Build feature',
        status: 'running',
        exitCode: null,
        alive: true,
        lastProgress: 'Running unit tests...',
        commandPreview: 'codex exec',
        output: '',
        startedAt: '2026-11-29T04:00:00Z',
      },
      {
        runId: 'run-2',
        rootRunId: 'run-1',
        parentRunId: 'run-1',
        callDepth: 1,
        callerBotId: 'backend',
        botId: 'reviewer',
        botName: '<img src=x onerror=alert(1)>',
        agent: 'pi',
        permissionMode: 'plan',
        cwd: '/tmp',
        task: 'Review diff',
        status: 'running',
        exitCode: null,
        alive: true,
        commandPreview: 'pi -p',
        output: '',
        startedAt: '2026-11-29T04:00:05Z',
      },
    ];

    const unrelated = {
      ...runs[0], runId: 'run-project-b', rootRunId: 'run-project-b', projectId: '/project-b',
      lastProgress: 'Only project B',
    };
    runs.unshift(unrelated);
    const historyCalls: Record<string, unknown>[] = [];
    const bridge: InlineCardBridge = {
      async connect() {},
      getHostContext: () => ({ theme: 'light', locale: 'zh-CN' }),
      async callServerTool({ name, arguments: args = {} }) {
        if (name === 'bots_list') {
          return { content: [], structuredContent: { bots, locale: 'zh' } };
        }
        if (name === 'bots_run_history') {
          historyCalls.push(args);
          return { content: [], structuredContent: { runs, projects: [] } };
        }
        return { content: [], structuredContent: {} };
      },
    };

    const settle = async () => {
      for (let i = 0; i < 6; i += 1) await new Promise<void>((r) => setImmediate(r));
    };

    await mountInlineCardApp(root as unknown as HTMLElement, bridge, { initialLocale: 'zh' });
    bridge.ontoolinput?.({ arguments: { botId: 'backend', task: 'Build feature' } });
    await settle();

    assert.ok(root.textContent.includes('后端开发'));
    assert.match(root.textContent, /等待派发/);
    assert.equal(historyCalls.length, 0);
    assert.doesNotMatch(root.textContent, /正在执行|Only project B/);

    bridge.ontoolresult?.({ content: [], structuredContent: { runId: 'run-1', status: 'running' } });
    await settle();
    assert.deepEqual(historyCalls, [{ rootRunId: 'run-1' }]);
    assert.doesNotMatch(root.textContent, /Only project B/);
    assert.ok(root.textContent.includes('正在执行 (2)'));
    assert.ok(root.textContent.includes('Running unit tests...'));
    assert.ok(root.findAll((e) => e.tagName === 'SVG' && e.className === 'bot-avatar').length >= 3);
    assert.equal(root.findAll((e) => e.tagName === 'IMG').length, 0, 'Must escape XSS in bot names');

    runs = runs.map((r) => r === unrelated ? r : { ...r, status: 'completed', exitCode: 0, durationMs: 3200, output: 'All green' });
    bridge.ontoolresult?.({
      content: [],
      structuredContent: {
        runId: 'run-1',
        botId: 'backend',
        agent: 'codex',
        permissionMode: 'full',
        executedBy: 'external_cli',
        status: 'completed',
        exitCode: 0,
        durationMs: 3200,
        output: 'All green',
      },
    });
    await settle();

    assert.ok(root.textContent.includes('已完成'));
    assert.ok(!root.textContent.includes('正在执行 ('));
    const callsAfterComplete = historyCalls.length;
    t.mock.timers.tick(10_000);
    await settle();
    assert.equal(historyCalls.length, callsAfterComplete, 'Stops polling once all runs finish');

    bridge.ontoolinput?.({ arguments: { botId: 'backend', task: 'Another dispatch' } });
    bridge.ontoolresult?.({
      isError: true, content: [], structuredContent: { code: 'busy', status: 'failed', error: 'engine_limit: codex concurrency is full' },
    });
    await settle();
    assert.match(root.textContent, /失败.*engine_limit: codex concurrency is full/);
    assert.doesNotMatch(root.textContent, /等待派发/);
    assert.equal(historyCalls.length, callsAfterComplete, 'Admission refusal never starts polling');

    bridge.ontoolinput?.({ arguments: { botId: 'missing', task: 'Not dispatched' } });
    bridge.ontoolresult?.({
      isError: true, content: [], structuredContent: { code: 'bot_not_found', error: 'Bot not found' },
    });
    await settle();
    assert.match(root.textContent, /失败.*Bot not found/);
    assert.doesNotMatch(root.textContent, /等待派发/);
  });

  it('applies persisted explicit theme preference and isolates against host theme changes', async () => {
    const doc = new FakeDoc();
    const root = doc.createElement('div');
    const bridge: InlineCardBridge = {
      connect: async () => {},
      getHostContext: () => ({ theme: 'dark', locale: 'en' }),
      callServerTool: async ({ name }) => {
        if (name === 'bots_list') {
          return { content: [], structuredContent: { bots: [], locale: 'en', theme: 'light' } };
        }
        return { content: [], structuredContent: { runs: [] } };
      },
    };

    await mountInlineCardApp(root as unknown as HTMLElement, bridge);
    assert.equal(doc.documentElement.getAttribute('data-theme-mode'), 'light');
    assert.equal(doc.documentElement.getAttribute('data-theme'), 'light');

    bridge.onhostcontextchanged?.({ theme: 'dark' });
    assert.equal(doc.documentElement.getAttribute('data-theme'), 'light');
  });
});
