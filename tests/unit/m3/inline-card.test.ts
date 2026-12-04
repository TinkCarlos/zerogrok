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

  it('renders multi-model dispatch results cleanly in zh and en without breaking single-run cards', async () => {
    const doc = new FakeDoc();
    const root = doc.createElement('div');
    const bridge: InlineCardBridge = {
      connect: async () => {},
      getHostContext: () => ({ theme: 'light', locale: 'zh' }),
      callServerTool: async ({ name }) => {
        if (name === 'bots_list') {
          return { content: [], structuredContent: { bots: [], locale: 'zh' } };
        }
        return { content: [], structuredContent: { runs: [] } };
      },
    };

    await mountInlineCardApp(root as unknown as HTMLElement, bridge, { initialLocale: 'zh' });
    bridge.ontoolresult?.({
      isError: false,
      content: [],
      structuredContent: {
        multiModel: true,
        multiModelGroupId: 'grp-ic-1',
        multiModelTaskHash: 'hash-ic',
        botId: 'code-reviewer',
        botName: '代码评审',
        permissionMode: 'full',
        status: 'completed',
        skipMerge: true,
        runIds: ['r1', 'r2'],
        summary: { total: 2, running: 0, completed: 2, failed: 0, denied: 0 },
        output: 'cross-check ready',
        runs: [
          {
            runId: 'r1',
            botId: 'code-reviewer',
            agent: 'antigravity',
            model: 'gemini-4-carbon-high',
            modelProfileKey: 'antigravity:gemini-4-carbon-high',
            permissionMode: 'full',
            status: 'completed',
            exitCode: 0,
            output: 'ok1',
            durationMs: 120,
            mergeStatus: 'skipped',
            diffPatchPath: '/tmp/r1.patch',
          },
          {
            runId: 'r2',
            botId: 'code-reviewer',
            agent: 'codex',
            model: 'gpt-6.1-terra',
            modelProfileKey: 'codex:gpt-6.1-terra',
            permissionMode: 'full',
            status: 'completed',
            exitCode: 0,
            output: 'ok2',
            durationMs: 150,
            mergeStatus: 'skipped',
            diffPatchPath: '/tmp/r2.patch',
          },
        ],
      },
    });
    assert.match(root.textContent, /2 模型同任务/);
    assert.match(root.textContent, /多模型（不自动合并）/);
    assert.match(root.textContent, /antigravity\/gemini-4-carbon-high/);
    assert.match(root.textContent, /codex\/gpt-6\.1-terra/);
  });

  it('updates multi-model pills on refresh and keeps aggregate status running until all models settle', async () => {
    const doc = new FakeDoc();
    const root = doc.createElement('div');
    let phase = 1;
    const bridge: InlineCardBridge = {
      connect: async () => {},
      getHostContext: () => ({ theme: 'light', locale: 'zh' }),
      callServerTool: async ({ name }) => {
        if (name === 'bots_list') {
          return { content: [], structuredContent: { bots: [], locale: 'zh' } };
        }
        if (name === 'bots_run_history') {
          const runs: Partial<BotRunRecord>[] =
            phase === 1
              ? [
                  { runId: 'r1', rootRunId: 'grp-poll-1', botId: 'code-reviewer', agent: 'antigravity', permissionMode: 'full', status: 'completed', durationMs: 100, handoff: { status: 'done', summary: 'model 1 ok', artifacts: [], evidence: [], source: 'mcp_tool' } },
                  { runId: 'r2', rootRunId: 'grp-poll-1', botId: 'code-reviewer', agent: 'codex', permissionMode: 'full', status: 'running', durationMs: 110 },
                ]
              : [
                  { runId: 'r1', rootRunId: 'grp-poll-1', botId: 'code-reviewer', agent: 'antigravity', permissionMode: 'full', status: 'completed', durationMs: 100 },
                  { runId: 'r2', rootRunId: 'grp-poll-1', botId: 'code-reviewer', agent: 'codex', permissionMode: 'full', status: 'completed', durationMs: 220, diffPatchPath: '/tmp/r2.patch', mergeStatus: 'skipped' },
                ];
          return { content: [], structuredContent: { runs, projects: [] } };
        }
        return { content: [], structuredContent: {} };
      },
    };

    const { refresh } = await mountInlineCardApp(root as unknown as HTMLElement, bridge, { initialLocale: 'zh' });
    bridge.ontoolresult?.({
      isError: false,
      content: [],
      structuredContent: {
        multiModel: true,
        multiModelGroupId: 'grp-poll-1',
        multiModelTaskHash: 'hash-poll',
        botId: 'code-reviewer',
        botName: '代码评审',
        permissionMode: 'full',
        status: 'running',
        skipMerge: true,
        runIds: ['r1', 'r2'],
        summary: { total: 2, running: 2, completed: 0, failed: 0, denied: 0 },
        output: 'cross-check running',
        runs: [
          { runId: 'r1', botId: 'code-reviewer', agent: 'antigravity', model: 'm1', modelProfileKey: 'antigravity:m1', permissionMode: 'full', status: 'running', exitCode: null, output: '', durationMs: 0 },
          { runId: 'r2', botId: 'code-reviewer', agent: 'codex', model: 'm2', modelProfileKey: 'codex:m2', permissionMode: 'full', status: 'running', exitCode: null, output: '', durationMs: 0 },
        ],
      },
    });
    await refresh();
    // Model 1 finished, Model 2 still running -> overall badge MUST still show 运行中 (running), NOT 已完成
    assert.match(root.textContent, /运行中/);
    assert.match(root.textContent, /antigravity\/m1 · 已完成/);
    assert.match(root.textContent, /codex\/m2 · 运行中/);

    phase = 2;
    await refresh();
    assert.match(root.textContent, /已完成/);
    assert.match(root.textContent, /codex\/m2 · 已完成/);
    assert.match(root.textContent, /共 2 模型 · 完成 2 · 不自动合并/);
    bridge.onteardown?.({} as never, {} as never);
  });

  it('never dumps raw JSON on multi-model partial failure (isError=true) and clears stale epoch error on supersededByRunId recovery', async () => {
    const doc = new FakeDoc();
    const root = doc.createElement('div');
    let phase = 1;
    const bridge: InlineCardBridge = {
      connect: async () => {},
      getHostContext: () => ({ theme: 'light', locale: 'zh' }),
      callServerTool: async ({ name }) => {
        if (name === 'bots_list') {
          return { content: [], structuredContent: { bots: [], locale: 'zh' } };
        }
        if (name === 'bots_run_history') {
          const runs: Partial<BotRunRecord>[] =
            phase === 1
              ? [
                  { runId: 'mm-e1-a', rootRunId: 'grp-fail', botId: 'reviewer', agent: 'pi', permissionMode: 'full', status: 'completed', durationMs: 90 },
                  { runId: 'mm-e1-b', rootRunId: 'grp-fail', botId: 'reviewer', agent: 'codex', permissionMode: 'full', status: 'failed', durationMs: 80, error: 'rate limit', supersededByRunId: 'mm-e2-b' },
                  { runId: 'mm-e2-b', rootRunId: 'grp-fail', botId: 'reviewer', agent: 'codex', permissionMode: 'full', status: 'running', durationMs: 30 },
                ]
              : [
                  { runId: 'mm-e1-a', rootRunId: 'grp-fail', botId: 'reviewer', agent: 'pi', permissionMode: 'full', status: 'completed', durationMs: 90 },
                  { runId: 'mm-e1-b', rootRunId: 'grp-fail', botId: 'reviewer', agent: 'codex', permissionMode: 'full', status: 'failed', durationMs: 80, error: 'rate limit', supersededByRunId: 'mm-e2-b' },
                  { runId: 'mm-e2-b', rootRunId: 'grp-fail', botId: 'reviewer', agent: 'codex', permissionMode: 'full', status: 'completed', durationMs: 140, diffPatchPath: '/tmp/e2.patch', mergeStatus: 'skipped' },
                ];
          return { content: [], structuredContent: { runs, projects: [] } };
        }
        return { content: [], structuredContent: {} };
      },
    };

    const { refresh } = await mountInlineCardApp(root as unknown as HTMLElement, bridge, { initialLocale: 'zh' });
    const rawJsonPayload = {
      multiModel: true,
      multiModelGroupId: 'grp-fail',
      multiModelTaskHash: 'hash-fail',
      botId: 'reviewer',
      botName: '代码评审',
      permissionMode: 'full',
      status: 'failed',
      skipMerge: true,
      runIds: ['mm-e1-a', 'mm-e1-b'],
      summary: { total: 2, running: 0, completed: 1, failed: 1, denied: 0 },
      runs: [
        { runId: 'mm-e1-a', botId: 'reviewer', agent: 'pi', model: 'm1', modelProfileKey: 'pi:m1', permissionMode: 'full', status: 'completed', exitCode: 0, output: 'ok', durationMs: 90 },
        { runId: 'mm-e1-b', botId: 'reviewer', agent: 'codex', model: 'm2', modelProfileKey: 'codex:m2', permissionMode: 'full', status: 'failed', exitCode: 1, output: '', error: 'rate limit', durationMs: 80 },
      ],
    };
    bridge.ontoolresult?.({
      isError: true,
      content: [{ type: 'text', text: JSON.stringify(rawJsonPayload) }],
      structuredContent: rawJsonPayload,
    });
    assert.doesNotMatch(root.textContent, /"multiModelGroupId"/);
    assert.match(root.textContent, /共 2 模型 · 完成 1 · 失败 1 · 不自动合并/);

    await refresh();
    assert.match(root.textContent, /运行中/);
    assert.match(root.textContent, /共 2 模型 · 完成 1 · 运行中 1 · 不自动合并/);

    phase = 2;
    await refresh();
    assert.match(root.textContent, /已完成/);
    assert.match(root.textContent, /共 2 模型 · 完成 2 · 不自动合并/);
    assert.doesNotMatch(root.textContent, /rate limit/);
    bridge.onteardown?.({} as never, {} as never);
  });
});
