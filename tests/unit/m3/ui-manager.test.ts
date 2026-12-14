import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import type { BotConfig, BotRunRecord, HealthStatus } from '../../../src/shared/types.ts';
import { ALL_PROJECTS, UNATTRIBUTED_PROJECT, summarizeProjects } from '../../../src/shared/run-projects.ts';
import { advanceLiveFocus } from '../../../src/ui/live-focus.ts';
import { buildRunTrees } from '../../../src/ui/flow.ts';
import { PERMISSION_MODES } from '../../../src/shared/types.ts';
import {
  AGENT_SUMMARIES,
  PERMISSION_DESCRIPTIONS,
  filterCatalogModels,
  formatExtraArgsInput,
  mountManagerApp,
  parseExtraArgsInput,
  slugifyPreview,
  unwrapToolResult,
  type AppCallToolResult,
  type HostCapabilities,
  type HostContext,
  type McpAppBridge,
} from '../../../src/ui/app.ts';
import {
  createCustomSelect,
  createCustomSelectRegistry,
  positionFloatingPopover,
} from '../../../src/ui/custom-select.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

// Minimal DOM shim for Node unit tests of mountManagerApp (zero jsdom dependency).
class FakeTextNode {
  textContent: string;
  constructor(text: string) {
    this.textContent = text;
  }
}

class FakeElement {
  tagName: string;
  ownerDocument: FakeDocument;
  parentNode: FakeElement | null = null;
  attrs = new Map<string, string>();
  children: Array<FakeElement | FakeTextNode> = [];
  listeners = new Map<string, Array<(ev: Record<string, unknown> & { preventDefault: () => void; defaultPrevented: boolean }) => void>>();
  style: Record<string, unknown> = {};
  clientWidth = 0;
  offsetHeight = 0;
  scrollHeight = 0;
  value = '';
  checked = false;
  indeterminate = false;
  selected = false;
  readOnly = false;
  disabled = false;

  constructor(tagName: string, ownerDocument: FakeDocument) {
    this.tagName = tagName.toUpperCase();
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

  set textContent(val: string) {
    this.children = [new FakeTextNode(val)];
  }

  setAttribute(name: string, value: string): void {
    this.attrs.set(name, value);
    if (name === 'readonly') this.readOnly = true;
    if (name === 'disabled') this.disabled = true;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }

  appendChild(child: FakeElement | FakeTextNode): FakeElement | FakeTextNode {
    if (child instanceof FakeElement) child.parentNode = this;
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeElement | FakeTextNode): FakeElement | FakeTextNode {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      if (child instanceof FakeElement) child.parentNode = null;
    }
    return child;
  }

  replaceChildren(...nodes: Array<FakeElement | FakeTextNode>): void {
    for (const old of this.children) {
      if (old instanceof FakeElement) old.parentNode = null;
    }
    for (const node of nodes) {
      if (node instanceof FakeElement) node.parentNode = this;
    }
    this.children = nodes;
  }

  isEqualNode(other: FakeElement): boolean {
    return this.tagName === other.tagName
      && JSON.stringify([...this.attrs]) === JSON.stringify([...other.attrs])
      && this.children.length === other.children.length
      && this.children.every((child, index) => {
        const next = other.children[index];
        return child instanceof FakeElement && next instanceof FakeElement
          ? child.isEqualNode(next) : child.textContent === next.textContent;
      });
  }

  addEventListener(
    type: string,
    cb: (ev: Record<string, unknown> & { preventDefault: () => void; defaultPrevented: boolean }) => void,
  ): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(cb);
    this.listeners.set(type, arr);
  }

  dispatch(type: string, init: Record<string, unknown> = {}): { defaultPrevented: boolean } {
    const ev: Record<string, unknown> & { preventDefault: () => void; defaultPrevented: boolean } = {
      ...init,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    for (const cb of this.listeners.get(type) ?? []) {
      cb(ev);
    }
    return { defaultPrevented: ev.defaultPrevented };
  }

  click(): void {
    this.dispatch('click');
  }

  focus(): void {
    this.ownerDocument.activeElement = this;
  }

  findAll(predicate: (el: FakeElement) => boolean): FakeElement[] {
    const out: FakeElement[] = [];
    for (const child of this.children) {
      if (child instanceof FakeElement) {
        if (predicate(child)) out.push(child);
        out.push(...child.findAll(predicate));
      }
    }
    return out;
  }

  findOne(predicate: (el: FakeElement) => boolean): FakeElement | undefined {
    return this.findAll(predicate)[0];
  }

  querySelectorAll(selector: string): FakeElement[] {
    if (selector.startsWith('[')) {
      const attrs = [...selector.matchAll(/\[([^=]+)="([^"]*)"\]/g)];
      return this.findAll((element) => attrs.length > 0 && attrs.every(([, key, value]) => element.getAttribute(key) === value));
    }
    return this.findAll((element) => selector.startsWith('.')
      ? element.className.split(' ').includes(selector.slice(1)) : element.tagName === selector.toUpperCase());
  }

  querySelector(selector: string): FakeElement | null {
    return this.querySelectorAll(selector)[0] ?? null;
  }
}

class FakeDocument {
  activeElement: FakeElement | null = null;
  uiBuildId?: string;
  documentElement = new FakeElement('html', this);

  querySelector(selector: string): FakeElement | null {
    if (selector !== 'meta[name="zerogrok-ui-build"]' || !this.uiBuildId) return null;
    const meta = this.createElement('meta');
    meta.setAttribute('content', this.uiBuildId);
    return meta;
  }

  listeners = new Map<string, Array<(ev: Record<string, unknown> & { preventDefault: () => void; defaultPrevented: boolean }) => void>>();

  createElement(tag: string): FakeElement {
    return new FakeElement(tag, this);
  }

  createTextNode(text: string): FakeTextNode {
    return new FakeTextNode(text);
  }

  addEventListener(
    type: string,
    cb: (ev: Record<string, unknown> & { preventDefault: () => void; defaultPrevented: boolean }) => void,
  ): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(cb);
    this.listeners.set(type, arr);
  }

  dispatch(type: string, init: Record<string, unknown> = {}): { defaultPrevented: boolean } {
    const ev: Record<string, unknown> & { preventDefault: () => void; defaultPrevented: boolean } = {
      ...init,
      defaultPrevented: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    for (const cb of this.listeners.get(type) ?? []) {
      cb(ev);
    }
    return { defaultPrevented: ev.defaultPrevented };
  }
}

function makeFakeHealth(): HealthStatus[] {
  const caps = Object.fromEntries(
    PERMISSION_MODES.map((m) => [m, { supported: true, enforcement: `enforced-${m}` }]),
  ) as HealthStatus['capabilities'];
  return [
    {
      agent: 'pi',
      installed: true,
      binaryPath: '/usr/local/bin/pi',
      version: '1.6.0',
      authenticated: true,
      authDetail: 'OK',
      capabilities: caps,
    },
    {
      agent: 'codex',
      installed: false,
      authenticated: false,
      authDetail: 'missing',
      capabilities: caps,
    },
    {
      agent: 'cursor',
      installed: true,
      binaryPath: '/usr/local/bin/cursor-agent',
      version: '2026.11.22',
      authenticated: true,
      authDetail: 'OK',
      capabilities: caps,
    },
    {
      agent: 'opencode',
      installed: true,
      binaryPath: '/usr/local/bin/opencode',
      version: '2.3.0',
      authenticated: true,
      authDetail: 'OK',
      capabilities: caps,
    },
    {
      agent: 'antigravity',
      installed: true,
      binaryPath: '/Users/example/.local/bin/agy',
      version: '1.5.20',
      authenticated: true,
      authDetail: 'OK',
      capabilities: caps,
    },
    {
      agent: 'claude',
      installed: false,
      authenticated: false,
      authDetail: 'missing',
      capabilities: caps,
    },
  ];
}

function jsonRes(payload: Record<string, unknown>, isError = false): AppCallToolResult {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

function flushMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitFor(predicate: () => boolean, label = 'condition'): Promise<void> {
  for (let i = 0; i < 50; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

describe('UI Manager Static Invariants, Helpers, and Controller Flows', () => {
  for (const trigger of ['legacy snapshot', 'missing reload tool', 'missing plugin switch tool'] as const) {
    it(`guides host plugin activation after a ${trigger} and recovers on a versioned snapshot`, async () => {
      const doc = new FakeDocument();
      doc.uiBuildId = 'ui-current';
      const root = doc.createElement('div');
      const control = (action: string) => {
        const button = root.querySelector(`[data-action="${action}"]`);
        assert.ok(button, `Missing ${action}`);
        return button;
      };
      const warning = () => root.querySelector('[data-role="legacy-mcp-status"]');
      const bots: BotConfig[] = [{
        id: 'first', name: 'First', enabled: true, agent: 'pi', permissionMode: 'full',
        routingPrompt: 'Test', createdAt: '2026-01-01', updatedAt: '2026-01-01',
      }];
      const startsLegacy = trigger === 'legacy snapshot';
      const missingPluginSwitch = trigger === 'missing plugin switch tool';
      const modern = { bots, buildId: 'build-current', uiBuildId: doc.uiBuildId, pluginEnabled: true };
      let snapshot: Record<string, unknown> = startsLegacy ? { bots, locale: 'zh' } : modern;
      let reloadRequests = 0;
      let pluginSwitchRequests = 0;
      let projectHistoryRequests = 0;
      const bridge: McpAppBridge = {
        async connect() {},
        getHostCapabilities: () => ({ serverTools: {} }),
        getHostContext: () => undefined,
        async callServerTool({ name, arguments: args }) {
          if (name === 'bots_list') return jsonRes(snapshot);
          if (name === 'bots_check_health') return jsonRes({ statuses: [] });
          if (name === 'bots_run_history') {
            if (args?.projectId) projectHistoryRequests += 1;
            return jsonRes({ runs: [] });
          }
          if (name === 'bots_set_plugin_enabled') {
            pluginSwitchRequests += 1;
            if (missingPluginSwitch && pluginSwitchRequests === 1) {
              throw new Error('MCP error 7: [permission_denied] permission_denied: tool "bots_set_plugin_enabled" not found on mcp server "zerogrok_bots"');
            }
            return jsonRes({ pluginEnabled: Boolean(args?.enabled) });
          }
          if (name === 'bots_reload') {
            reloadRequests += 1;
            if (trigger === 'missing reload tool' && reloadRequests === 1) {
              throw new Error('MCP error 7: [permission_denied] permission_denied: tool "bots_reload" not found on mcp server "zerogrok_bots"');
            }
            return jsonRes({ reloaded: true, buildId: modern.buildId, uiBuildId: modern.uiBuildId, cancelledRunsCount: 0 });
          }
          assert.fail(`Unexpected MCP call ${name}`);
        },
      };
      const mounted = await mountManagerApp(root as unknown as HTMLElement, bridge, {
        initialView: 'bots',
        initialLocale: missingPluginSwitch ? 'zh' : 'en',
      });
      if (startsLegacy) {
        assert.equal(control('toggle-plugin').disabled, true);
        assert.match(warning()?.textContent ?? '', /插件 → ZeroGrok.*关闭再开启.*「重新加载」/);
      } else if (missingPluginSwitch) {
        assert.equal(warning(), null);
        assert.equal(control('toggle-plugin').disabled, false);
        control('toggle-plugin').click();
        await flushMicrotasks();
        assert.match(warning()?.textContent ?? '', /右上角「启用 ZeroGrok」用于暂停派单.*插件 → ZeroGrok.*关闭再开启.*「重新加载」/);
      } else {
        assert.equal(warning(), null);
        assert.equal(control('reload').disabled, false);
        control('reload').click();
        await flushMicrotasks();
        assert.match(warning()?.textContent ?? '', /Plugins → ZeroGrok.*off and back on.*Reload/);
      }
      assert.match(warning()?.className ?? '', /banner-warn/);
      assert.doesNotMatch(root.textContent, /permission_denied/);
      assert.equal(control('toggle-plugin').disabled, true);
      assert.equal(control('toggle-all-bots').disabled, true);
      assert.equal(control('reload').disabled, true);
      assert.equal(control('toggle-bot').disabled, false);
      control('reload').click();
      assert.equal(reloadRequests, trigger === 'missing reload tool' ? 1 : 0);

      snapshot = startsLegacy
        ? { bots, buildId: modern.buildId }
        : { bots, uiBuildId: modern.uiBuildId };
      const previousProjectRequests = projectHistoryRequests;
      await mounted.refreshAll();
      assert.equal(projectHistoryRequests, previousProjectRequests + 1);
      assert.equal(warning(), null);
      assert.equal(control('toggle-plugin').disabled, startsLegacy);
      assert.equal(control('reload').disabled, false);
      assert.equal(control('toggle-all-bots').disabled, false);

      snapshot = modern;
      control('reload').click();
      await waitFor(() => root.textContent.includes(modern.buildId), 'successful reload');
      assert.equal(reloadRequests, trigger === 'missing reload tool' ? 2 : 1);
      assert.equal(control('toggle-plugin').disabled, false);
      if (missingPluginSwitch) {
        control('toggle-plugin').click();
        await waitFor(() => control('toggle-plugin').getAttribute('aria-checked') === 'false', 'plugin paused after recovery');
        assert.equal(pluginSwitchRequests, 2);
      }
      assert.equal(warning(), null);
    });
  }

  it('recovers legacy controls on a refresh that overlaps a single-bot update', async () => {
    const doc = new FakeDocument();
    doc.uiBuildId = 'ui-current';
    const root = doc.createElement('div');
    const control = (action: string) => {
      const button = root.querySelector(`[data-action="${action}"]`);
      assert.ok(button, `Missing ${action}`);
      return button;
    };
    const warning = () => root.querySelector('[data-role="legacy-mcp-status"]');
    const bot: BotConfig = {
      id: 'first', name: 'First', enabled: true, agent: 'pi', permissionMode: 'full',
      routingPrompt: 'Test', createdAt: '2026-01-01', updatedAt: '2026-01-01',
    };
    const modernResponse = Promise.withResolvers<AppCallToolResult>();
    let listRequests = 0;
    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities: () => ({ serverTools: {} }),
      getHostContext: () => undefined,
      async callServerTool({ name, arguments: args }) {
        if (name === 'bots_list') {
          listRequests += 1;
          return listRequests === 1 ? jsonRes({ bots: [bot] }) : modernResponse.promise;
        }
        if (name === 'bots_update') {
          assert.deepEqual(args, { id: bot.id, enabled: false });
          return jsonRes({ bot: { ...bot, enabled: false } });
        }
        if (name === 'bots_check_health') return jsonRes({ statuses: [] });
        if (name === 'bots_run_history') return jsonRes({ runs: [] });
        assert.fail(`Unexpected MCP call ${name}`);
      },
    };

    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'bots' });
    assert.ok(warning());
    const legacyControls = ['reload', 'toggle-plugin', 'toggle-all-bots'];
    for (const action of legacyControls) assert.equal(control(action).disabled, true, action);
    assert.equal(control('toggle-bot').getAttribute('aria-checked'), 'true');

    control('refresh').click();
    assert.equal(listRequests, 2);
    control('toggle-bot').click();
    await flushMicrotasks();
    assert.equal(control('toggle-bot').getAttribute('aria-checked'), 'false');
    assert.ok(warning());

    modernResponse.resolve(jsonRes({
      bots: [bot], buildId: 'build-current', uiBuildId: doc.uiBuildId, pluginEnabled: true,
    }));
    await flushMicrotasks();
    assert.equal(warning(), null);
    for (const action of legacyControls) assert.equal(control(action).disabled, false, action);
    assert.equal(control('toggle-bot').getAttribute('aria-checked'), 'false');
    assert.equal(listRequests, 2);
  });

  it('keeps switch focus and authoritative state across pending, failure, pause and reload', async () => {
    const doc = new FakeDocument();
    doc.uiBuildId = 'ui-v1';
    const root = doc.createElement('div');
    const controls = (action: string, id?: string) => {
      const control = root.findOne((el) => el.getAttribute('data-action') === action && (!id || el.getAttribute('data-bot-id') === id));
      assert.ok(control, `Missing ${action}`);
      return control;
    };
    const panel = (role: string) => root.findOne((el) => el.getAttribute('data-role') === role);
    const row = (id: string, enabled: boolean): BotConfig => ({
      id, name: id, enabled, agent: 'pi', permissionMode: 'full', routingPrompt: 'Test',
      createdAt: '2026-01-01', updatedAt: '2026-01-01',
    });
    let bots = [row('first', true), row('second', false)];
    let pluginEnabled = true;
    let settingsError: string | undefined;
    let uiBuildId = 'ui-v1';
    let updates = 0;
    let failBulk = true;
    const firstSnapshot = Promise.withResolvers<void>();
    const singleResponse = Promise.withResolvers<void>();
    const editResponse = Promise.withResolvers<void>();
    const reloadResponse = Promise.withResolvers<void>();
    const snapshot = () => ({ bots, pluginEnabled, settingsError, uiBuildId });
    const ok = (payload: Record<string, unknown>): AppCallToolResult => ({ content: [], structuredContent: payload });
    const failed = (message: string): AppCallToolResult => ({ isError: true, content: [{ type: 'text', text: message }] });
    let editArgs: Record<string, unknown> | undefined;
    let pluginRequests = 0;
    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities: () => ({ serverTools: {} }),
      getHostContext: () => undefined,
      async callServerTool({ name, arguments: args = {} }) {
        if (name === 'bots_list') { await firstSnapshot.promise; return ok(snapshot()); }
        if (name === 'bots_check_health') return ok({ statuses: [] });
        if (name === 'bots_run_history') return ok({ runs: [] });
        if (name === 'bots_agent_options') return ok({ catalogs: [] });
        if (name === 'bots_update') {
          if ('name' in args) {
            editArgs = args;
            await editResponse.promise;
            return ok({ bot: bots[0] });
          }
          updates += 1;
          await singleResponse.promise;
          bots = [{ ...bots[0], enabled: Boolean(args.enabled) }, bots[1]];
          return ok({ bot: bots[0] });
        }
        if (name === 'bots_set_all_enabled') {
          if (failBulk) return failed('Bulk fixture failure');
          bots = bots.map((bot) => ({ ...bot, enabled: Boolean(args.enabled) }));
          return ok({ bots, changedCount: 2, enabledCount: 2, total: 2 });
        }
        if (name === 'bots_set_plugin_enabled') {
          pluginRequests += 1;
          if (settingsError) return failed(settingsError);
          pluginEnabled = Boolean(args.enabled);
          return ok({ pluginEnabled });
        }
        if (name === 'bots_reload') {
          await reloadResponse.promise;
          uiBuildId = 'ui-v2';
          return ok({ reloaded: true, buildId: 'build-v2', uiBuildId, cancelledRunsCount: 2, cancellationWarnings: ['History write failed'] });
        }
        assert.fail(`Unexpected MCP call ${name}`);
      },
    };
    const mounting = mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'bots', initialLocale: 'en' });
    await flushMicrotasks();
    assert.equal(controls('toggle-plugin').disabled, true);
    controls('toggle-plugin').click();
    assert.equal(pluginRequests, 0);
    firstSnapshot.resolve();
    const mounted = await mounting;
    assert.equal(controls('toggle-all-bots').indeterminate, true);
    assert.match(root.textContent, /1\/2 enabled/);

    controls('edit-bot', 'first').click();
    await flushMicrotasks();
    const first = controls('toggle-bot', 'first');
    first.focus();
    assert.equal(first.tagName, 'BUTTON');
    assert.equal(first.getAttribute('role'), 'switch');
    assert.equal(first.getAttribute('aria-checked'), 'true');
    const name = first.getAttribute('aria-label');
    first.click();
    controls('toggle-bot', 'first').click();
    assert.equal(updates, 1);
    assert.equal(doc.activeElement, controls('toggle-bot', 'first'));
    singleResponse.resolve();
    await waitFor(() => controls('toggle-bot', 'first').getAttribute('aria-checked') === 'false');
    assert.equal(controls('toggle-bot', 'first').getAttribute('aria-label'), name);
    assert.equal(doc.activeElement, controls('toggle-bot', 'first'));
    assert.equal(root.findOne((el) => el.getAttribute('name') === 'enabled')?.checked, false);
    root.findOne((el) => el.getAttribute('data-role') === 'bot-form')?.dispatch('submit');
    await waitFor(() => !!editArgs, 'edit receipt');
    assert.ok(!('enabled' in editArgs!), 'unrelated edits must preserve the independently saved switch');
    assert.equal(controls('cancel-form').disabled, true);
    controls('cancel-form').click();
    controls('new-bot').click();
    assert.equal(panel('bot-form')?.findOne((el) => el.getAttribute('name') === 'name')?.value, 'first');
    controls('toggle-bot', 'first').click();
    assert.equal(updates, 1, 'a delayed save retains the switch guard');
    editResponse.resolve();
    await waitFor(() => !panel('bot-form'), 'edit dialog closed after save');

    controls('toggle-all-bots').dispatch('change');
    await waitFor(() => root.textContent.includes('Bulk fixture failure'));
    assert.equal(controls('toggle-all-bots').checked, false);
    failBulk = false;
    controls('toggle-all-bots').dispatch('change');
    await waitFor(() => controls('toggle-all-bots').checked);
    assert.equal(controls('toggle-all-bots').indeterminate, false);

    controls('test-bot', 'first').click();
    controls('toggle-plugin').click();
    await waitFor(() => !!panel('plugin-status'));
    assert.equal(controls('toggle-plugin').getAttribute('aria-checked'), 'false');
    assert.equal(controls('test-bot', 'first').disabled, true);
    assert.equal(controls('edit-bot', 'first').disabled, false);
    assert.equal(controls('refresh').disabled, false);
    assert.equal(panel('test-form')?.findOne((el) => el.getAttribute('type') === 'submit')?.disabled, true);

    controls('reload').click();
    assert.equal(controls('reload').getAttribute('aria-busy'), 'true');
    reloadResponse.resolve();
    await waitFor(() => root.textContent.includes('History write failed'));
    assert.match(root.textContent, /build-v2.*cancelled runs: 2/);
    assert.match(panel('ui-update')?.textContent ?? '', /Close and reopen/);
    assert.equal(controls('toggle-plugin').getAttribute('aria-checked'), 'false');
    await mounted.refreshAll();
    assert.ok(panel('ui-update'));
    mounted.setView('runs');
    assert.match(root.textContent, /Runs/);
    mounted.setView('bots');

    settingsError = 'Invalid settings.json';
    bots = [];
    await mounted.refreshAll();
    assert.match(panel('plugin-status')?.textContent ?? '', /Invalid settings.json/);
    assert.equal(controls('toggle-plugin').disabled, false);
    assert.equal(controls('toggle-all-bots').disabled, true);
  });

  it('built dist/ui/manager.html satisfies CSP and confines persistent focus to the session', async () => {
    const [distHtml, srcApp, srcI18n, srcCss, srcHtml] = await Promise.all([
      readFile(path.join(REPO_ROOT, 'dist/ui/manager.html'), 'utf8'),
      readFile(path.join(REPO_ROOT, 'src/ui/app.ts'), 'utf8'),
      readFile(path.join(REPO_ROOT, 'src/ui/i18n.ts'), 'utf8'),
      readFile(path.join(REPO_ROOT, 'src/ui/styles.css'), 'utf8'),
      readFile(path.join(REPO_ROOT, 'src/ui/manager.html'), 'utf8'),
    ]);

    assert.ok(Buffer.byteLength(distHtml, 'utf8') < 10 * 1024 * 1024);
    assert.ok(!/<script[^>]+src\s*=\s*["']https?:\/\//i.test(distHtml));
    assert.ok(!/<link[^>]+href\s*=\s*["']https?:\/\//i.test(distHtml));
    assert.ok(!/@import\s+url\(["']?https?:\/\//i.test(distHtml));
    assert.ok(!/fetch\(\s*["']https?:\/\//i.test(distHtml));

    for (const content of [distHtml, srcApp, srcI18n, srcCss, srcHtml]) {
      assert.ok(!/\blocalStorage\b/.test(content), 'Must not reference localStorage');
      assert.ok(!/\bindexedDB\b/.test(content), 'Must not reference indexedDB');
    }

    const btnRule = srcCss.match(/\.btn\s*\{([^}]*)\}/);
    assert.ok(btnRule, 'Expected .btn CSS rule in src/ui/styles.css');
    assert.ok(!/transition\s*:[^;]*\bbackground-color\b/i.test(btnRule[1]), '.btn must not transition background-color');

    assert.ok(!srcApp.includes('../shared/validation.ts'), 'UI must not import Node-dependent validation.ts');
    assert.ok(!/node:/.test(srcApp), 'UI must not import Node built-ins');
    assert.ok(!srcI18n.includes('../shared/validation.ts'), 'i18n must not import Node-dependent validation.ts');
    assert.ok(!/node:/.test(srcI18n), 'i18n must not import Node built-ins');

    const scriptMatch = distHtml.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, 'Expected inline <script> tag');
    new vm.Script(scriptMatch[1]);

    for (const token of [
      'pi',
      'codex',
      'cursor',
      'opencode',
      'antigravity',
      'chat',
      'plan',
      'ask',
      'agent',
      'full',
      'ui/initialize',
      'bots_list',
      'bots_create',
      'bots_update',
      'bots_delete',
      'bots_check_health',
      'bots_run_history',
      'bots_test_dispatch',
      'bots_set_locale',
      'bots_agent_options',
    ]) {
      assert.ok(distHtml.includes(token), `Missing token ${token} in dist/ui/manager.html`);
    }

    const titleCssMatch = srcCss.match(/\.panel-title,\s*\.card-title\s*\{([^}]*)\}/);
    assert.ok(titleCssMatch, 'Expected .panel-title, .card-title CSS rule');
    assert.ok(/min-width:\s*0\s*;/.test(titleCssMatch[1]), 'Expected min-width: 0 on .card-title');
    assert.ok(/max-width:\s*100%\s*;/.test(titleCssMatch[1]), 'Expected max-width: 100% on .card-title');
    assert.ok(/overflow-wrap:\s*anywhere\s*;/.test(titleCssMatch[1]), 'Expected overflow-wrap: anywhere on .card-title');
    assert.ok(/word-break:\s*break-word\s*;/.test(titleCssMatch[1]), 'Expected word-break: break-word on .card-title');

    const titleGroupCssMatch = srcCss.match(/\.card-title-group\s*\{([^}]*)\}/);
    assert.ok(titleGroupCssMatch, 'Expected .card-title-group CSS rule');
    assert.ok(/min-width:\s*0\s*;/.test(titleGroupCssMatch[1]), 'Expected min-width: 0 on .card-title-group');
    assert.ok(/max-width:\s*100%\s*;/.test(titleGroupCssMatch[1]), 'Expected max-width: 100% on .card-title-group');
    assert.ok(distHtml.includes('overflow-wrap:anywhere'), 'Expected overflow-wrap:anywhere in built CSS');
  });

  it('pure helpers slugifyPreview, parseExtraArgsInput, formatExtraArgsInput, unwrapToolResult behave accurately', () => {
    assert.equal(slugifyPreview('  Codex Backend Reviewer!! '), 'codex-backend-reviewer');
    assert.equal(slugifyPreview('---'), '');
    assert.ok(slugifyPreview('a'.repeat(100)).length <= 64);

    assert.deepEqual(parseExtraArgsInput(''), { args: [] });
    assert.deepEqual(parseExtraArgsInput('--flag "hello world" \'single arg\' --k=v'), {
      args: ['--flag', 'hello world', 'single arg', '--k=v'],
    });
    assert.ok(parseExtraArgsInput('--flag "" --ok').error, 'Empty quoted arg must be rejected');
    assert.ok(parseExtraArgsInput('--flag " "').error, 'Whitespace-only quoted arg must be rejected');
    assert.ok(parseExtraArgsInput('"unterminated').error);
    assert.ok(parseExtraArgsInput(Array.from({ length: 65 }, (_, i) => `--a${i}`).join(' ')).error);

    const sampleArgs = ['--plain', 'two words', 'quote"here'];
    assert.deepEqual(parseExtraArgsInput(formatExtraArgsInput(sampleArgs)), { args: sampleArgs });

    assert.deepEqual(unwrapToolResult<{ ok: boolean }>(jsonRes({ ok: true })), { ok: true });
    assert.deepEqual(
      unwrapToolResult<{ fromText: number }>({ content: [{ type: 'text', text: '{"fromText":42}' }] }),
      { fromText: 42 },
    );
    assert.throws(
      () => unwrapToolResult({ isError: true, content: [{ type: 'text', text: 'Duplicate bot name' }] }),
      /Duplicate bot name/,
    );
    assert.deepEqual(
      unwrapToolResult<{ status: string }>(jsonRes({ status: 'failed' }, true), true),
      { status: 'failed' },
    );

    assert.equal(Object.keys(AGENT_SUMMARIES).length, 7);
    assert.equal(Object.keys(PERMISSION_DESCRIPTIONS).length, 5);
  });

  it('defaults to Live, reopens it from the host, and polls independent history while preserving selection', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const settle = () => new Promise<void>((resolve) => setImmediate(resolve));
    const root = new FakeElement('main', new FakeDocument());
    root.clientWidth = 600;
    const bot: BotConfig = {
      id: 'web', name: 'Web Bot', agent: 'pi', permissionMode: 'full', enabled: true,
      routingPrompt: 'Build UI', createdAt: '2026-11-28T00:00:00Z', updatedAt: '2026-11-28T00:00:00Z',
    };
    const parent: BotRunRecord = {
      runId: 'parent', botId: bot.id, botName: bot.name, agent: bot.agent, permissionMode: bot.permissionMode,
      cwd: '/tmp', task: '', status: 'running', exitCode: null, output: '', commandPreview: '',
      startedAt: '2026-11-28T01:00:00Z', alive: true, idleMs: 120_000, lastProgress: 'Checking the UI',
    };
    const child: BotRunRecord = {
      ...parent, runId: 'child', botId: 'qa', botName: 'QA Bot', rootRunId: 'parent',
      parentRunId: 'parent', callerBotId: 'web', callDepth: 1, startedAt: '2026-11-28T01:01:00Z',
      status: 'completed', idleMs: undefined, lastProgress: undefined, finishedAt: '2026-11-28T01:02:00Z',
    };
    const earlier: BotRunRecord = {
      ...parent, runId: 'earlier', botName: 'Earlier Call', status: 'completed',
      startedAt: '2026-11-28T00:10:00Z', idleMs: undefined, lastProgress: undefined,
    };
    const historyCalls: Record<string, unknown>[] = [];
    let runs = [child, parent, earlier];
    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities: () => undefined,
      getHostContext: () => undefined,
      async callServerTool({ name, arguments: args = {} }) {
        if (name === 'bots_list') return jsonRes({ bots: [bot] });
        if (name === 'bots_check_health') return jsonRes({ statuses: [] });
        if (name === 'bots_run_history') {
          historyCalls.push(args);
          return jsonRes({ runs: args.botId ? runs.filter((run) => run.botId === args.botId) : runs });
        }
        throw new Error(`Unexpected tool: ${name}`);
      },
    };
    const manager = await mountManagerApp(root as unknown as HTMLElement, bridge, { initialLocale: 'en' });
    const tabs = root.findAll((node) => node.getAttribute('data-tab') !== null);
    assert.deepEqual(tabs.map((node) => node.getAttribute('data-tab')), ['live', 'bots', 'health', 'runs']);
    assert.equal(tabs[0].getAttribute('aria-selected'), 'true');
    manager.setView('runs');
    const filter = root.findOne((node) => node.getAttribute('name') === 'runsBotFilter')!;
    filter.value = 'web';
    filter.dispatch('change');
    await settle();
    assert.deepEqual(historyCalls.at(-1), { limit: 50 });

    historyCalls.length = 0;
    bridge.ontoolinput?.({ arguments: { view: 'live' } });
    bridge.ontoolresult?.(jsonRes({ view: 'live' }));
    await settle();
    const getPill = () => root.findOne((node) => node.getAttribute('data-live-focus') === '/tmp')!;
    const pill = getPill();
    assert.deepEqual(historyCalls, [{ limit: 50 }]);
    assert.equal(pill.getAttribute('aria-pressed'), 'true');
    assert.match(root.textContent, /QA Bot/);
    assert.match(root.textContent, /\/stalledWeb Bot · Idle for 2 minChecking the UI/);
    assert.equal(root.findOne((node) => node.className === 'flow-log'), undefined, 'Live view omits team log panel');
    const style = root.findOne((node) => node.className === 'flow-canvas flow-canvas-compact')?.getAttribute('style') ?? '';
    assert.match(style, /--flow-node-w:170px/);
    assert.ok(Number(style.match(/^width:(\d+)px/)?.[1]) <= 566);

    runs = [child, { ...parent, idleMs: 129_999 }, earlier];
    t.mock.timers.tick(4_000);
    await settle();
    assert.equal(historyCalls.length, 2);
    assert.equal(getPill(), pill, 'unchanged idle bucket leaves the project button in the DOM');

    runs = [child, { ...parent, idleMs: 180_000 }, earlier];
    t.mock.timers.tick(4_000);
    await settle();
    assert.match(root.textContent, /Idle for 3 min/);
    assert.equal(getPill(), pill, 'a changed graph leaves unchanged project controls mounted');

    const historyBeforeLeave = historyCalls.length;
    manager.setView('bots');
    t.mock.timers.tick(8_000);
    await settle();
    assert.equal(historyCalls.length, historyBeforeLeave, 'leaving Live cancels the next refresh');
    bridge.ontoolresult?.(jsonRes({ view: 'live' }));
    await settle();
    assert.equal(historyCalls.length, historyBeforeLeave + 1, 'the host result can open Live without a preceding tool input');
    assert.equal(getPill().getAttribute('aria-pressed'), 'true', 'reopening Live preserves the project');
    assert.ok(root.findOne((node) => node.getAttribute('data-run-id') === 'parent'));
    manager.setView('bots');
  });

  it('switches stats and graph by project without stealing focus during concurrent updates', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const root = new FakeElement('main', new FakeDocument());
    const node = (runId: string, projectId: string, startedAt: string): BotRunRecord => ({
      runId, projectId, startedAt, botId: 'worker', botName: runId, cwd: projectId,
      agent: 'pi', permissionMode: 'full', task: '', status: 'running', output: '',
      commandPreview: '', exitCode: null,
    });
    const a1 = node('project-a-first', '/a/web', '2026-11-29T01:00:00Z');
    const b1 = node('project-b-first', '/b/web', '2026-11-29T02:00:00Z');
    const a2 = node('project-a-second', '/a/web', '2026-11-29T02:30:00Z');
    const aChild: BotRunRecord = {
      ...a1, runId: 'a-child', rootRunId: a1.runId, parentRunId: a1.runId, botId: 'reviewer',
      status: 'completed',
    };
    const bChild: BotRunRecord = {
      ...b1, runId: 'b-child', rootRunId: b1.runId, parentRunId: b1.runId, status: 'failed',
    };
    let rows = [a1, aChild];
    let delayA: ((result: AppCallToolResult) => void) | undefined;
    let holdA = false;
    const history = ({ projectId, rootRunId }: Record<string, unknown>) => {
      const trees = buildRunTrees(rows);
      const filtered = trees.filter((tree) => projectId === ALL_PROJECTS || tree.projectId === projectId);
      return jsonRes({
        projects: summarizeProjects(trees), trees: filtered,
        runs: rootRunId ? filtered.find((tree) => tree.rootRunId === rootRunId)?.runs ?? [] : rows,
      });
    };
    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities: () => undefined,
      getHostContext: () => ({ workspacePath: '/a/web' }),
      async callServerTool({ name, arguments: args = {} }) {
        if (name === 'bots_list') return jsonRes({ bots: [] });
        if (name === 'bots_check_health') return jsonRes({ statuses: [] });
        if (name !== 'bots_run_history') throw new Error(name);
        const response = history(args);
        if (holdA && args.rootRunId === a1.runId) return new Promise((resolve) => { delayA = resolve; });
        return response;
      },
    };
    const settle = async () => {
      for (let i = 0; i < 8; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    };
    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'live', initialLocale: 'zh' });
    const pill = (scope: string) => root.findOne((el) => el.getAttribute('data-live-focus') === scope)!;
    const displayed = (id: string) => Boolean(root.findOne((el) => el.getAttribute('data-run-id') === id));
    const stats = () => root.querySelector('.flow-stats')!;
    const statCounts = () => stats().querySelectorAll('dd').map((el) => el.textContent);
    assert.ok(displayed(a1.runId));
    assert.deepEqual(statCounts(), ['2', '1', '1', '0']);
    assert.doesNotMatch(root.textContent, /zerogrok live|本次调用的 Bot|固定当前流程/);
    assert.equal(root.querySelector('select'), null, 'Live renders no project or run-tree dropdown');
    assert.equal(root.querySelector('.live-bots-bar'), null);
    assert.equal(root.querySelector('.flow-called-panel'), null);
    assert.equal(root.querySelector('.flow-cmdbar'), null);
    assert.equal(root.querySelector('.flow-project-bar')?.querySelector('.flow-live')?.textContent, 'LIVE · 自动刷新');

    const graph = root.querySelector('.flow-scroll');
    const cards = stats();
    rows = [a2, b1, bChild, a1, aChild];
    t.mock.timers.tick(4_000);
    await settle();
    assert.match(root.textContent, /其他项目 · 1 运行 · 1 异常/);
    assert.match(pill('/b/web').textContent, /b\/web运行中1/);
    assert.equal(pill('/a/web').getAttribute('aria-pressed'), 'true');
    assert.equal(root.querySelector('.flow-scroll'), graph);
    assert.equal(stats(), cards);
    assert.ok(!displayed(a2.runId));

    pill('/a/web').focus();
    const pills = root.querySelector('.flow-project-pills')!;
    assert.equal(pills.dispatch('keydown', { key: 'ArrowRight', target: pill('/a/web') }).defaultPrevented, true);
    assert.equal(root.ownerDocument.activeElement, pill('/b/web'));
    assert.equal(pill('/a/web').getAttribute('aria-pressed'), 'true', 'moving keyboard focus does not change selection');

    holdA = true;
    t.mock.timers.tick(4_000);
    await settle();
    assert.ok(delayA);
    pill('/b/web').click();
    await settle();
    assert.deepEqual(statCounts(), ['1', '1', '0', '1']);
    assert.ok(displayed(b1.runId));
    delayA(history({ projectId: '/a/web', rootRunId: a1.runId }));
    await settle();
    assert.equal(pill('/b/web').getAttribute('aria-pressed'), 'true');
    assert.ok(displayed(b1.runId));
    assert.ok(!displayed(a1.runId));
    holdA = false;

    pill(ALL_PROJECTS).click();
    await settle();
    assert.equal(root.querySelectorAll('.flow-project-group').length, 2);
    const card = root.findOne((el) => el.getAttribute('data-root-run-id') === a1.runId)!;
    card.click();
    await settle();
    assert.equal(pill('/a/web').getAttribute('aria-pressed'), 'true');
    assert.ok(displayed(a1.runId), 'opening a card shows its exact tree even when another tree is newer');

    rows = [{ ...a1, status: 'completed', finishedAt: '2026-11-29T03:00:00Z' }, aChild, a2, b1, bChild];
    t.mock.timers.tick(4_000);
    await settle();
    assert.ok(displayed(a2.runId), 'finishing a tree follows the active tree in the same project');
    rows = rows.map((run) => run.runId === a2.runId ? { ...run, status: 'completed' } : run);
    t.mock.timers.tick(4_000);
    await settle();
    assert.ok(displayed(a2.runId), 'without an active tree, show the most recently started call');
    assert.equal(pill('/a/web').getAttribute('aria-pressed'), 'true');
    bridge.onteardown?.({} as never, {} as never);
  });

  it('migrates stale pinned session storage and restores only a tree opened from the overview', async (t) => {
    const storageKey = 'zerogrok.liveFocus';
    const stored = new Map([[storageKey, JSON.stringify({
      projectScope: '/b', focusMode: 'pinned', activeRootRunId: 'old-b',
    })]]);
    const oldWindow = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {
      configurable: true, value: { sessionStorage: {
        getItem: (key: string) => stored.get(key) ?? null,
        setItem: (key: string, value: string) => stored.set(key, value),
      } },
    });
    t.after(() => {
      if (oldWindow) Object.defineProperty(globalThis, 'window', oldWindow);
      else Reflect.deleteProperty(globalThis, 'window');
    });

    const old: BotRunRecord = {
      runId: 'old-b', botId: 'bot', botName: 'Old B', cwd: '/b', projectId: '/b',
      agent: 'pi', permissionMode: 'full', task: '', status: 'completed', output: '',
      commandPreview: '', exitCode: 0, startedAt: '2026-11-29T01:00:00Z',
    };
    const current: BotRunRecord = { ...old, runId: 'new-b', status: 'running', startedAt: '2026-11-29T02:00:00Z' };
    const rows = [old, current];
    const trees = buildRunTrees(rows);
    const open = async () => {
      const root = new FakeElement('main', new FakeDocument());
      const bridge: McpAppBridge = {
        async connect() {},
        getHostCapabilities: () => undefined,
        getHostContext: () => ({ workspacePath: '/a' }),
        async callServerTool({ name, arguments: args = {} }) {
          if (name === 'bots_list') return jsonRes({ bots: [] });
          if (name === 'bots_check_health') return jsonRes({ statuses: [] });
          return jsonRes({
            projects: summarizeProjects(trees), trees,
            runs: args.rootRunId ? rows.filter((run) => run.runId === args.rootRunId) : rows,
          });
        },
      };
      await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'live', initialLocale: 'en' });
      return { root, close: () => bridge.onteardown?.({} as never, {} as never) };
    };

    const first = await open();
    assert.ok(first.root.querySelector('[data-run-id="new-b"]'), 'legacy pinned root is ignored');
    assert.equal(first.root.querySelector('[data-live-focus="/b"]')?.getAttribute('aria-pressed'), 'true');
    assert.equal(Object.hasOwn(JSON.parse(stored.get(storageKey)!), 'focusMode'), false);
    first.root.querySelector('[data-live-focus="__all__"]')!.click();
    await new Promise<void>((resolve) => setImmediate(resolve));
    first.root.querySelector('[data-root-run-id="old-b"]')!.click();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.ok(first.root.querySelector('[data-run-id="old-b"]'));
    assert.equal(JSON.parse(stored.get(storageKey)!).overviewRootRunId, 'old-b');
    first.close();

    const reopened = await open();
    assert.ok(reopened.root.querySelector('[data-run-id="old-b"]'), 'the chosen overview card survives reload');
    reopened.close();

    stored.set(storageKey, JSON.stringify({ projectScope: 'invalid', overviewRootRunId: 'old-b' }));
    const invalid = await open();
    assert.equal(invalid.root.querySelector('[data-live-focus="/a"]')?.getAttribute('aria-pressed'), 'true');
    assert.equal(invalid.root.querySelector('[data-run-id="old-b"]'), null);
    invalid.close();
  });

  it('falls back to the old limit-only history arguments after schema rejection', async () => {
    const root = new FakeElement('main', new FakeDocument());
    const argsSeen: Record<string, unknown>[] = [];
    const legacy: BotRunRecord = {
      runId: 'legacy', botId: 'old', botName: '老任务', cwd: '/legacy/project',
      agent: 'pi', permissionMode: 'full', task: '', status: 'completed', output: '',
      commandPreview: '', exitCode: 0, startedAt: '2026-11-29T01:00:00Z',
    };
    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities: () => undefined,
      getHostContext: () => undefined,
      async callServerTool({ name, arguments: args = {} }) {
        if (name === 'bots_list') return jsonRes({ bots: [] });
        if (name === 'bots_check_health') return jsonRes({ statuses: [] });
        argsSeen.push(args);
        return args.projectId
          ? { isError: true, content: [{ type: 'text', text: 'Invalid arguments: unknown key projectId' }] }
          : jsonRes({ runs: [legacy] });
      },
    };
    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'live', initialLocale: 'zh' });
    assert.deepEqual(argsSeen, [{ projectId: ALL_PROJECTS, limit: 50 }, { limit: 50 }]);
    assert.equal(root.querySelector('[data-live-focus="/legacy/project"]')?.getAttribute('aria-pressed'), 'true');
    assert.ok(root.querySelector('[data-run-id="legacy"]'));
    assert.doesNotMatch(root.textContent, /无法刷新/);
    bridge.onteardown?.({} as never, {} as never);
  });

  it('starts Live history on connection even when the bot roster fails to load', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const root = new FakeElement('main', new FakeDocument());
    let historyCalls = 0;
    const bridge: McpAppBridge = {
      async connect() {
        bridge.ontoolinput?.({ arguments: { view: 'live' } });
      },
      getHostCapabilities: () => undefined,
      getHostContext: () => undefined,
      async callServerTool({ name }) {
        if (name !== 'bots_run_history') throw new Error('Could not load the roster');
        historyCalls += 1;
        return jsonRes({ runs: [] });
      },
    };
    const manager = await mountManagerApp(root as unknown as HTMLElement, bridge, { initialLocale: 'en' });
    assert.equal(historyCalls, 1);
    assert.match(root.textContent, /No bots have been called yet/);
    t.mock.timers.tick(4_000);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(historyCalls, 2);
    manager.setView('bots');
  });

  it('registers MCP App handlers before connect(), keeps <=2 calls in flight, and handles CRUD/Health/Test/Runs', async () => {
    const bots: BotConfig[] = [
      {
        id: 'pi-reviewer',
        name: 'Pi Reviewer',
        agent: 'pi',
        model: 'gpt-5',
        routingPrompt: 'Review diffs',
        systemPrompt: 'Be concise',
        permissionMode: 'plan',
        enabled: true,
        timeoutMs: 30_000,
        extraArgs: ['--thinking', 'low'],
        createdAt: '2026-11-27T00:00:00.000Z',
        updatedAt: '2026-11-27T00:00:00.000Z',
      },
    ];
    const runs: BotRunRecord[] = [
      {
        runId: 'run-1',
        botId: 'pi-reviewer',
        botName: 'Pi Reviewer',
        agent: 'pi',
        permissionMode: 'plan',
        cwd: '/tmp/ws',
        task: 'Review file',
        status: 'completed',
        exitCode: 0,
        output: 'Looks clean',
        commandPreview: 'pi -p Review file',
        startedAt: '2026-11-27T00:01:00.000Z',
        finishedAt: '2026-11-27T00:01:01.000Z',
        durationMs: 1000,
      },
    ];

    let handlersAtConnect = false;
    let maxInFlight = 0;
    let currentInFlight = 0;
    const calls: Array<{ name: string; arguments?: Record<string, unknown> }> = [];
    let lastUpdatePayload: Record<string, unknown> | undefined;

    const bridge: McpAppBridge = {
      async connect() {
        handlersAtConnect = Boolean(
          this.ontoolinput && this.ontoolresult && this.ontoolcancelled && this.onhostcontextchanged,
        );
      },
      getHostCapabilities(): HostCapabilities | undefined {
        return { serverTools: {} };
      },
      getHostContext(): HostContext | undefined {
        return { theme: 'dark' };
      },
      async callServerTool(params) {
        calls.push(params);
        currentInFlight += 1;
        if (currentInFlight > maxInFlight) maxInFlight = currentInFlight;
        await flushMicrotasks();
        try {
          if (params.name === 'bots_list') {
            return jsonRes({ bots: [...bots] });
          }
          if (params.name === 'bots_check_health') {
            return jsonRes({ statuses: makeFakeHealth() });
          }
          if (params.name === 'bots_run_history') {
            const filterId = params.arguments?.botId;
            return jsonRes({
              runs: filterId ? runs.filter((r) => r.botId === filterId) : [...runs],
            });
          }
          if (params.name === 'bots_create') {
            const input = params.arguments ?? {};
            if (bots.some((b) => b.name.toLowerCase() === String(input.name).toLowerCase())) {
              return { isError: true, content: [{ type: 'text', text: 'Duplicate bot name' }] };
            }
            const created: BotConfig = {
              id: String(input.id || slugifyPreview(String(input.name))),
              name: String(input.name),
              agent: input.agent as BotConfig['agent'],
              permissionMode: input.permissionMode as BotConfig['permissionMode'],
              routingPrompt: String(input.routingPrompt),
              enabled: input.enabled !== false,
              createdAt: '2026-11-27T00:02:00.000Z',
              updatedAt: '2026-11-27T00:02:00.000Z',
            };
            bots.push(created);
            return jsonRes({ bot: created });
          }
          if (params.name === 'bots_update') {
            lastUpdatePayload = params.arguments;
            const target = bots.find((b) => b.id === params.arguments?.id);
            if (!target) return { isError: true, content: [{ type: 'text', text: 'Not found' }] };
            if (typeof params.arguments?.enabled === 'boolean') target.enabled = params.arguments.enabled;
            if (params.arguments?.model === null) delete target.model;
            if (params.arguments?.systemPrompt === null) delete target.systemPrompt;
            if (params.arguments?.timeoutMs === null) delete target.timeoutMs;
            if (params.arguments?.extraArgs === null) delete target.extraArgs;
            return jsonRes({ bot: { ...target } });
          }
          if (params.name === 'bots_delete') {
            const idx = bots.findIndex((b) => b.id === params.arguments?.id);
            if (idx >= 0) bots.splice(idx, 1);
            return jsonRes({ deleted: true, id: String(params.arguments?.id) });
          }
          if (params.name === 'bots_test_dispatch') {
            return jsonRes(
              {
                runId: 'run-test-1',
                botId: String(params.arguments?.botId),
                agent: 'pi',
                permissionMode: 'plan',
                executedBy: 'external_cli',
                status: 'denied',
                exitCode: 1,
                output: 'Write blocked in plan mode',
                durationMs: 42,
                enforcementNote: 'pi:plan-read-only',
              },
              true,
            );
          }
          throw new Error(`Unexpected tool ${params.name}`);
        } finally {
          currentInFlight -= 1;
        }
      },
    };

    const doc = new FakeDocument();
    const root = doc.createElement('div');
    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'bots' });

    assert.equal(handlersAtConnect, true, 'Handlers must be registered before connect()');
    assert.ok(maxInFlight <= 2, `Expected <=2 concurrent tool calls, saw ${maxInFlight}`);

    // 1. Toggle enabled -> disabled
    root.findOne((e) => e.getAttribute('data-action') === 'toggle-bot')?.click();
    await waitFor(() => bots[0].enabled === false, 'toggle bot disabled');

    // 2. Open Edit form and clear optional fields -> sends null
    root.findOne((e) => e.getAttribute('data-action') === 'edit-bot')?.click();
    const editForm = root.findOne((e) => e.getAttribute('data-role') === 'bot-form')!;
    const idField = editForm.findOne((e) => e.getAttribute('name') === 'id')!;
    assert.equal(idField.readOnly, true);

    for (const optField of ['model', 'systemPrompt', 'timeoutMs', 'extraArgs']) {
      const inp = editForm.findOne((e) => e.getAttribute('name') === optField)!;
      inp.value = '';
      inp.dispatch('input');
    }
    editForm.dispatch('submit');
    await waitFor(() => lastUpdatePayload !== undefined && !root.findOne((e) => e.getAttribute('data-role') === 'bot-form'), 'edit submit');
    assert.equal(lastUpdatePayload?.model, null);
    assert.equal(lastUpdatePayload?.systemPrompt, null);
    assert.equal(lastUpdatePayload?.timeoutMs, null);
    assert.equal(lastUpdatePayload?.extraArgs, null);

    // 3. Open Create form, test duplicate server error, then create new bot
    root.findOne((e) => e.getAttribute('data-action') === 'new-bot')?.click();
    const createForm = root.findOne((e) => e.getAttribute('data-role') === 'bot-form')!;
    const nameInp = createForm.findOne((e) => e.getAttribute('name') === 'name')!;
    const routingInp = createForm.findOne((e) => e.getAttribute('name') === 'routingPrompt')!;
    nameInp.value = 'Pi Reviewer';
    nameInp.dispatch('input');
    routingInp.value = 'Duplicate name check';
    routingInp.dispatch('input');
    createForm.dispatch('submit');
    await waitFor(() => Boolean(root.findOne((e) => e.className.includes('form-error'))), 'duplicate error banner');
    assert.ok(root.findOne((e) => e.className.includes('form-error'))?.textContent.includes('Duplicate bot name'));

    const nameInp2 = root.findOne((e) => e.getAttribute('name') === 'name')!;
    nameInp2.value = 'Codex Builder';
    nameInp2.dispatch('input');
    const idInp2 = root.findOne((e) => e.getAttribute('name') === 'id')!;
    assert.equal(idInp2.value, 'codex-builder');
    root.findOne((e) => e.getAttribute('data-role') === 'bot-form')!.dispatch('submit');
    await waitFor(() => bots.length === 2, 'bot created');

    // 4. Quick test dispatch showing denied result + enforcementNote
    root.findOne((e) => e.getAttribute('data-action') === 'test-bot' && e.getAttribute('data-bot-id') === 'pi-reviewer')?.click();
    const testForm = root.findOne((e) => e.getAttribute('data-role') === 'test-form')!;
    const taskInp = testForm.findOne((e) => e.getAttribute('name') === 'testTask')!;
    taskInp.value = 'Try write';
    taskInp.dispatch('input');
    testForm.dispatch('submit');
    await waitFor(() => Boolean(root.findOne((e) => e.className.includes('test-result'))), 'test result rendered');
    const resultBox = root.findOne((e) => e.className.includes('test-result'))!;
    assert.ok(resultBox.textContent.includes('pi:plan-read-only'));
    assert.ok(resultBox.textContent.includes('Write blocked in plan mode'));

    // 5. 2-step delete confirmation
    root.findOne((e) => e.getAttribute('data-action') === 'delete-bot' && e.getAttribute('data-bot-id') === 'codex-builder')?.click();
    root.findOne((e) => e.getAttribute('data-action') === 'confirm-delete-bot' && e.getAttribute('data-bot-id') === 'codex-builder')?.click();
    await waitFor(() => bots.length === 1, 'bot deleted');

    // 6. Switch to Health & Runs tabs
    root.findOne((e) => e.getAttribute('data-tab') === 'health')?.click();
    assert.equal(root.findAll((e) => e.className.includes('health-card')).length, 6);

    root.findOne((e) => e.getAttribute('data-tab') === 'runs')?.click();
    const runCard = root.findOne((e) => e.className.includes('run-card'))!;
    assert.ok(runCard.textContent.includes('pi:plan'), 'Expected fallback enforcementNote pi:plan');

    // 7. Host tool notifications switch views & show cancellation
    bridge.ontoolinput?.({ arguments: { view: 'health' } });
    assert.equal(root.findAll((e) => e.className.includes('health-card')).length, 6);
    bridge.ontoolcancelled?.({ reason: 'User cancelled' });
    assert.ok(root.findOne((e) => e.className.includes('banner-warn'))?.textContent.includes('User cancelled'));
  });

  it('resets runsBotFilter and omits botId on subsequent bots_run_history after deleting the filtered bot', async () => {
    const bots: BotConfig[] = [
      {
        id: 'bot-a',
        name: 'Bot A',
        agent: 'pi',
        routingPrompt: 'Task A',
        permissionMode: 'chat',
        enabled: true,
        createdAt: '2026-11-27T00:00:00.000Z',
        updatedAt: '2026-11-27T00:00:00.000Z',
      },
      {
        id: 'bot-b',
        name: 'Bot B',
        agent: 'codex',
        routingPrompt: 'Task B',
        permissionMode: 'plan',
        enabled: true,
        createdAt: '2026-11-27T00:00:00.000Z',
        updatedAt: '2026-11-27T00:00:00.000Z',
      },
    ];
    const runs: BotRunRecord[] = [
      {
        runId: 'run-a',
        botId: 'bot-a',
        botName: 'Bot A',
        agent: 'pi',
        permissionMode: 'chat',
        cwd: '/tmp/ws',
        task: 'Run A',
        status: 'completed',
        exitCode: 0,
        output: 'A ok',
        commandPreview: 'pi -p Run A',
        startedAt: '2026-11-27T00:01:00.000Z',
      },
      {
        runId: 'run-b',
        botId: 'bot-b',
        botName: 'Bot B',
        agent: 'codex',
        permissionMode: 'plan',
        cwd: '/tmp/ws',
        task: 'Run B',
        status: 'completed',
        exitCode: 0,
        output: 'B ok',
        commandPreview: 'codex exec Run B',
        startedAt: '2026-11-27T00:02:00.000Z',
      },
    ];
    const runHistoryCalls: Array<Record<string, unknown> | undefined> = [];

    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities() {
        return { serverTools: {} };
      },
      getHostContext() {
        return { theme: 'light' };
      },
      async callServerTool(params) {
        await flushMicrotasks();
        if (params.name === 'bots_list') return jsonRes({ bots: [...bots] });
        if (params.name === 'bots_check_health') return jsonRes({ statuses: makeFakeHealth() });
        if (params.name === 'bots_run_history') {
          runHistoryCalls.push(params.arguments);
          const filterId = params.arguments?.botId;
          return jsonRes({
            runs: filterId ? runs.filter((r) => r.botId === filterId) : [...runs],
          });
        }
        if (params.name === 'bots_delete') {
          const idx = bots.findIndex((b) => b.id === params.arguments?.id);
          if (idx >= 0) bots.splice(idx, 1);
          return jsonRes({ deleted: true, id: String(params.arguments?.id) });
        }
        throw new Error(`Unexpected tool ${params.name}`);
      },
    };

    const doc = new FakeDocument();
    const root = doc.createElement('div');
    await mountManagerApp(root as unknown as HTMLElement, bridge);

    // Select bot-a in Runs filter
    root.findOne((e) => e.getAttribute('data-tab') === 'runs')?.click();
    const filterSelect = root.findOne((e) => e.getAttribute('name') === 'runsBotFilter')!;
    filterSelect.value = 'bot-a';
    filterSelect.dispatch('change');
    await waitFor(
      () => runHistoryCalls.length >= 2 && root.findAll((e) => e.className.includes('run-card')).length === 1,
      'filtered runs loaded and rendered',
    );
    assert.deepEqual(runHistoryCalls.at(-1), { limit: 50 });
    assert.equal(root.findAll((e) => e.className.includes('run-card')).length, 1);

    // Delete bot-a in Bots view
    root.findOne((e) => e.getAttribute('data-tab') === 'bots')?.click();
    root.findOne((e) => e.getAttribute('data-action') === 'delete-bot' && e.getAttribute('data-bot-id') === 'bot-a')?.click();
    root
      .findOne((e) => e.getAttribute('data-action') === 'confirm-delete-bot' && e.getAttribute('data-bot-id') === 'bot-a')
      ?.click();
    await waitFor(
      () => bots.length === 1 && Boolean(root.findOne((e) => e.className.includes('banner-info'))?.textContent.includes('Deleted bot "bot-a"')),
      'bot-a deleted',
    );

    // Return to Runs view: filter resets to '' and bots_run_history omits botId
    const callsBeforeReturn = runHistoryCalls.length;
    root.findOne((e) => e.getAttribute('data-tab') === 'runs')?.click();
    await waitFor(
      () => runHistoryCalls.length > callsBeforeReturn && root.findAll((e) => e.className.includes('run-card')).length === 2,
      'runs re-fetched and rendered after deleting filtered bot',
    );
    assert.deepEqual(runHistoryCalls.at(-1), { limit: 50 });
    assert.equal('botId' in (runHistoryCalls.at(-1) ?? {}), false);
    assert.equal(root.findOne((e) => e.getAttribute('name') === 'runsBotFilter')?.value, '');
    assert.equal(root.findAll((e) => e.className.includes('run-card')).length, 2);

    // Explicit Refresh also omits botId
    const callsBeforeRefresh = runHistoryCalls.length;
    root.findOne((e) => e.getAttribute('data-action') === 'refresh-runs')?.click();
    await waitFor(() => runHistoryCalls.length > callsBeforeRefresh, 'runs refreshed');
    await flushMicrotasks();
    assert.deepEqual(runHistoryCalls.at(-1), { limit: 50 });
  });

  it('validates name/routingPrompt length limits and empty quoted extraArgs before calling bots_create', async () => {
    let createCalled = false;
    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities() {
        return { serverTools: {} };
      },
      getHostContext() {
        return { theme: 'light' };
      },
      async callServerTool(params) {
        await flushMicrotasks();
        if (params.name === 'bots_list') return jsonRes({ bots: [] });
        if (params.name === 'bots_check_health') return jsonRes({ statuses: makeFakeHealth() });
        if (params.name === 'bots_run_history') return jsonRes({ runs: [] });
        if (params.name === 'bots_create') {
          createCalled = true;
          return jsonRes({ bot: params.arguments });
        }
        throw new Error(`Unexpected tool ${params.name}`);
      },
    };

    const doc = new FakeDocument();
    const root = doc.createElement('div');
    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'bots' });

    root.findOne((e) => e.getAttribute('data-action') === 'new-bot')?.click();
    const form = root.findOne((e) => e.getAttribute('data-role') === 'bot-form')!;
    const nameInp = form.findOne((e) => e.getAttribute('name') === 'name')!;
    const routingInp = form.findOne((e) => e.getAttribute('name') === 'routingPrompt')!;
    const extraInp = form.findOne((e) => e.getAttribute('name') === 'extraArgs')!;

    nameInp.value = 'x'.repeat(101);
    nameInp.dispatch('input');
    routingInp.value = 'valid prompt';
    routingInp.dispatch('input');
    form.dispatch('submit');
    await flushMicrotasks();
    assert.ok(root.findOne((e) => e.className.includes('form-error'))?.textContent.includes('100 characters'));

    nameInp.value = 'Valid Name';
    nameInp.dispatch('input');
    routingInp.value = 'r'.repeat(10_001);
    routingInp.dispatch('input');
    form.dispatch('submit');
    await flushMicrotasks();
    assert.ok(root.findOne((e) => e.className.includes('form-error'))?.textContent.includes('10000 characters'));

    routingInp.value = 'Valid prompt';
    routingInp.dispatch('input');
    extraInp.value = '--flag "" --ok';
    extraInp.dispatch('input');
    form.dispatch('submit');
    await flushMicrotasks();
    assert.ok(root.findOne((e) => e.className.includes('form-error'))?.textContent.includes('Empty or whitespace-only'));
    assert.equal(createCalled, false);
  });

  it('executes built dist/ui/manager.html <script> over real postMessage JSON-RPC bridge', async () => {
    const distHtml = await readFile(path.join(REPO_ROOT, 'dist/ui/manager.html'), 'utf8');
    const scriptMatch = distHtml.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, 'Expected inline <script> in dist/ui/manager.html');

    const doc = Object.assign(new FakeDocument(), {
      createElementNS: (_namespace: string, tag: string) => doc.createElement(tag),
    });
    const appRoot = doc.createElement('div');
    appRoot.setAttribute('id', 'app');
    const htmlEl = doc.createElement('html') as FakeElement & {
      style: { setProperty: () => void; colorScheme?: string; height?: string };
      dataset: Record<string, string>;
      classList: { add: () => void; remove: () => void; contains: () => boolean };
      getBoundingClientRect: () => { width: number; height: number };
    };
    htmlEl.style = { setProperty() {} };
    htmlEl.dataset = {};
    htmlEl.classList = { add() {}, remove() {}, contains: () => false };
    htmlEl.getBoundingClientRect = () => ({ width: 800, height: 600 });

    let scrollerWidth = 0;
    let nodeHeight = 0;
    const createElement = doc.createElement.bind(doc);
    doc.createElement = (tag) => {
      const element = createElement(tag);
      Object.defineProperties(element, {
        clientWidth: { get: () => element.className === 'flow-scroll' ? scrollerWidth : 0 },
        offsetHeight: { get: () => element.className === 'flow-node' ? nodeHeight : 0 },
      });
      return element;
    };
    const docShim = {
      createElement: (tag: string) => doc.createElement(tag),
      createTextNode: (text: string) => doc.createTextNode(text),
      getElementById: (id: string) => (id === 'app' ? appRoot : null),
      documentElement: htmlEl,
      head: doc.createElement('head'),
      body: doc.createElement('body'),
    };

    const bots: BotConfig[] = [
      {
        id: 'xss-bot',
        name: '<img src=x onerror=alert(1)>',
        agent: 'pi',
        routingPrompt: '<script>evil()</script>',
        permissionMode: 'chat',
        enabled: true,
        createdAt: '2026-11-27T00:00:00.000Z',
        updatedAt: '2026-11-27T00:00:00.000Z',
      },
    ];
    let runsFetchCount = 0;
    let savedLocale: string | undefined;
    const sentMethods: string[] = [];
    const messageListeners: Array<(ev: { data: unknown; source: unknown }) => void> = [];

    const parentWindow: Record<string, unknown> = {};
    const deliverFromHost = (data: unknown) => {
      for (const listener of [...messageListeners]) {
        listener({ data, source: parentWindow });
      }
    };

    parentWindow.postMessage = (msg: { jsonrpc?: string; id?: unknown; method?: string; params?: Record<string, unknown> }) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.method) sentMethods.push(msg.method);

      if (msg.method === 'ui/initialize') {
        queueMicrotask(() =>
          deliverFromHost({
            jsonrpc: '2.0',
            id: msg.id,
            result: {
              protocolVersion: '2026-01-26',
              hostInfo: { name: 'vm-host', version: '1.0.0' },
              hostCapabilities: { serverTools: {} },
              hostContext: { theme: 'dark' },
            },
          }),
        );
      } else if (msg.method === 'tools/call') {
        const toolName = String(msg.params?.name ?? '');
        const toolArgs = (msg.params?.arguments ?? {}) as Record<string, unknown>;
        let resPayload: AppCallToolResult;
        if (toolName === 'bots_list') {
          resPayload = jsonRes({ bots: [...bots] });
        } else if (toolName === 'bots_check_health') {
          resPayload = jsonRes({ statuses: makeFakeHealth() });
        } else if (toolName === 'bots_run_history') {
          runsFetchCount += 1;
          resPayload = jsonRes({
            runs: [
              {
                runId: `run-${runsFetchCount}`,
                botId: 'xss-bot',
                botName: '<img src=x onerror=alert(1)>',
                agent: 'pi',
                permissionMode: 'chat',
                cwd: '/tmp/ws',
                task: 'Check',
                status: 'completed',
                exitCode: 0,
                output: `Runs refresh #${runsFetchCount}`,
                commandPreview: 'pi -p Check',
                startedAt: '2026-11-27T00:01:00.000Z',
              },
            ],
          });
        } else if (toolName === 'bots_delete') {
          const targetId = String(toolArgs.id ?? '');
          resPayload = jsonRes(
            { error: `Bot "${targetId}" not found.`, deleted: false, id: targetId },
            true,
          );
        } else if (toolName === 'bots_set_locale') {
          savedLocale = String(toolArgs.locale ?? 'en');
          resPayload = jsonRes({ locale: savedLocale });
        } else {
          resPayload = jsonRes({ error: `Unexpected tool ${toolName}` }, true);
        }
        queueMicrotask(() =>
          deliverFromHost({
            jsonrpc: '2.0',
            id: msg.id,
            result: resPayload,
          }),
        );
      }
    };

    const winShim: Record<string, unknown> = {
      parent: parentWindow,
      innerWidth: 800,
      addEventListener: (type: string, cb: (ev: { data: unknown; source: unknown }) => void) => {
        if (type === 'message') messageListeners.push(cb);
      },
      removeEventListener: (type: string, cb: (ev: { data: unknown; source: unknown }) => void) => {
        if (type === 'message') {
          const idx = messageListeners.indexOf(cb);
          if (idx >= 0) messageListeners.splice(idx, 1);
        }
      },
      document: docShim,
    };
    winShim.window = winShim;

    let resizeApp: (() => void) | undefined;
    const sandbox = {
      window: winShim,
      document: docShim,
      globalThis: undefined as unknown,
      console,
      setTimeout,
      clearTimeout,
      queueMicrotask,
      requestAnimationFrame: (cb: () => void) => setTimeout(cb, 0),
      ResizeObserver: class {
        callback: () => void;
        constructor(callback: () => void) {
          this.callback = callback;
        }
        observe(target: FakeElement) {
          if (target === appRoot) resizeApp = this.callback;
        }
        disconnect() {}
      },
      Promise,
      URL,
      TextEncoder,
      JSON,
      Object,
      Array,
      Map,
      Set,
      Error,
      Number,
      String,
      Boolean,
      Math,
    };
    sandbox.globalThis = sandbox;

    vm.runInNewContext(scriptMatch[1], sandbox);

    await waitFor(() => sentMethods.includes('ui/initialize') && runsFetchCount >= 1, 'built bundle initialized');
    appRoot.querySelector('[data-tab="bots"]')!.click();
    await waitFor(
      () => appRoot.findAll((e) => e.className.includes('bot-card')).length === 1,
      'built bundle rendered bot card',
    );

    // XSS payloads must render only as text nodes, never raw <img> or <script> DOM elements
    assert.equal(appRoot.findAll((e) => e.tagName === 'IMG' || e.tagName === 'SCRIPT').length, 0);
    assert.ok(appRoot.textContent.includes('<img src=x onerror=alert(1)>'));
    const avatar = appRoot.findOne((e) => e.className === 'bot-avatar')!;
    assert.equal(avatar.tagName, 'SVG');
    assert.equal(avatar.getAttribute('width'), '32');
    assert.match(avatar.getAttribute('style') ?? '', /--av-l-body:.+--av-d-body:/);
    assert.equal(avatar.findOne((e) => e.className === 'av-eyes')?.children.length, 2);

    // Triggering bots_delete on missing bot renders clean human-readable error message (not raw JSON)
    appRoot.findOne((e) => e.getAttribute('data-action') === 'delete-bot' && e.getAttribute('data-bot-id') === 'xss-bot')?.click();
    appRoot.findOne((e) => e.getAttribute('data-action') === 'confirm-delete-bot' && e.getAttribute('data-bot-id') === 'xss-bot')?.click();
    await waitFor(
      () => Boolean(appRoot.findOne((e) => e.className.includes('banner-error'))),
      'missing-bot delete error banner',
    );
    const errText = appRoot.findOne((e) => e.className.includes('banner-error'))?.textContent ?? '';
    assert.ok(errText.includes('Bot "xss-bot" not found.'), `Unexpected error banner text: ${errText}`);
    assert.ok(!errText.includes('"deleted"'), `Expected human-readable error instead of raw JSON: ${errText}`);

    // Host tool-input notification switching to runs must refresh runs (runsFetchCount increments)
    const runsBefore = runsFetchCount;
    deliverFromHost({
      jsonrpc: '2.0',
      method: 'ui/notifications/tool-input',
      params: { arguments: { view: 'runs' } },
    });
    await waitFor(
      () => runsFetchCount > runsBefore && appRoot.findAll((e) => e.className.includes('run-card')).length === 1,
      'ontoolinput refreshed runs view',
    );
    assert.ok(appRoot.textContent.includes(`Runs refresh #${runsFetchCount}`));
    assert.equal(appRoot.findOne((e) => e.className === 'bot-avatar')?.getAttribute('width'), '24');

    // Clicking 中文 in compiled dist/ui/manager.html switches UI text and persists locale via bots_set_locale
    appRoot.findOne((e) => e.getAttribute('data-action') === 'set-locale' && e.getAttribute('data-locale') === 'zh')?.click();
    await waitFor(() => savedLocale === 'zh', 'dist bundle persisted zh locale');
    assert.ok(appRoot.textContent.includes('ZeroGrok'));
    assert.ok(appRoot.textContent.includes('执行记录'));

    try {
      deliverFromHost({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-input',
        params: { arguments: { view: 'live' } },
      });
      await waitFor(() => Boolean(appRoot.findOne((e) => e.className === 'flow-canvas')), 'dist bundle rendered Live graph');
      assert.ok(appRoot.querySelector('.flow-project-bar')?.querySelector('.flow-live'));
      assert.equal(appRoot.querySelector('.flow-stats')?.querySelectorAll('dd').length, 4);
      assert.equal(appRoot.querySelector('select'), null);
      assert.doesNotMatch(appRoot.textContent, /zerogrok live|本次调用的 Bot|固定当前流程/);
      assert.ok(appRoot.textContent.includes('<img src=x onerror=alert(1)>'));
      assert.equal(appRoot.findOne((e) => e.className === 'flow-log'), undefined);
      assert.equal(appRoot.findAll((e) => e.tagName === 'IMG').length, 0);
      const edges = appRoot.findAll((e) => e.tagName === 'PATH' && e.className === 'flow-edge');
      assert.equal(edges.length, 2);
      assert.ok(edges.every((edge) => edge.getAttribute('d')?.includes(' C')));
      const getCanvas = () => appRoot.findOne((e) => e.className.startsWith('flow-canvas'));
      assert.ok(resizeApp);
      appRoot.clientWidth = 600;
      resizeApp();
      const resized = getCanvas();
      assert.match(resized?.getAttribute('style') ?? '', /^width:566px;.*--flow-coord-d:50px/);
      assert.equal(resized?.findOne((e) => e.className === 'bot-avatar')?.getAttribute('width'), '22');

      appRoot.clientWidth = 599;
      resizeApp();
      assert.equal(getCanvas(), resized);
      appRoot.clientWidth = 598;
      resizeApp();
      assert.match(getCanvas()?.getAttribute('style') ?? '', /^width:564px;/);

      scrollerWidth = 1006;
      appRoot.clientWidth = 1200;
      appRoot.findOne((e) => e.getAttribute('data-action') === 'refresh')?.click();
      await waitFor(() => getCanvas()?.getAttribute('style')?.startsWith('width:1006px;') === true,
        'full refresh uses the mounted scroller width');

      scrollerWidth = 566;
      nodeHeight = 107;
      appRoot.clientWidth = 600;
      resizeApp();
      assert.match(getCanvas()?.getAttribute('style') ?? '', /^width:566px;height:230px;/);
    } finally {
      deliverFromHost({
        jsonrpc: '2.0',
        method: 'ui/notifications/tool-input',
        params: { arguments: { view: 'bots' } },
      });
    }
  });

  it('switches UI between English and Chinese, preserves user data/drafts, persists locale, and follows host locale until pinned', async () => {
    const bots: BotConfig[] = [
      {
        id: 'custom-bot',
        name: 'My Custom Bot',
        agent: 'codex',
        routingPrompt: 'Keep this custom prompt verbatim',
        permissionMode: 'agent',
        enabled: true,
        createdAt: '2026-11-27T00:00:00.000Z',
        updatedAt: '2026-11-27T00:00:00.000Z',
      },
    ];
    const runs: BotRunRecord[] = [
      {
        runId: 'run-i18n',
        botId: 'custom-bot',
        botName: 'My Custom Bot',
        agent: 'codex',
        permissionMode: 'agent',
        cwd: '/tmp/ws',
        task: 'Run task',
        status: 'completed',
        exitCode: 0,
        output: 'Raw CLI output',
        commandPreview: 'codex exec',
        startedAt: '2026-11-27T00:01:00.000Z',
        durationMs: 120,
      },
    ];

    let persistedLocale: 'en' | 'zh' | undefined;
    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities() {
        return { serverTools: {} };
      },
      getHostContext() {
        return { theme: 'light', locale: 'zh-CN' };
      },
      async callServerTool(params) {
        await flushMicrotasks();
        if (params.name === 'bots_list') {
          return jsonRes({ bots: [...bots], ...(persistedLocale ? { locale: persistedLocale } : {}) });
        }
        if (params.name === 'bots_check_health') {
          return jsonRes({ statuses: makeFakeHealth() });
        }
        if (params.name === 'bots_run_history') {
          return jsonRes({ runs: [...runs] });
        }
        if (params.name === 'bots_set_locale') {
          persistedLocale = params.arguments?.locale as 'en' | 'zh';
          return jsonRes({ locale: persistedLocale });
        }
        throw new Error(`Unexpected tool ${params.name}`);
      },
    };

    const doc = new FakeDocument();
    const root1 = doc.createElement('div');
    const ctrl1 = await mountManagerApp(root1 as unknown as HTMLElement, bridge, { initialView: 'bots' });

    // Auto-selects Chinese from hostContext.locale = 'zh-CN' when server has no saved locale
    assert.equal(ctrl1.getLocale(), 'zh');
    assert.ok(root1.textContent.includes('ZeroGrok'));
    assert.ok(root1.textContent.includes('Bot 列表'));
    assert.ok(root1.textContent.includes('My Custom Bot'));
    assert.ok(root1.textContent.includes('Keep this custom prompt verbatim'));

    // Before user explicitly pins a locale, host context change updates locale
    bridge.onhostcontextchanged?.({ locale: 'en-US' });
    assert.equal(ctrl1.getLocale(), 'en');
    assert.ok(root1.textContent.includes('+ New Bot'));

    // Open Create form, enter draft + trigger validation error, then switch to Chinese -> draft & error translate cleanly
    root1.findOne((e) => e.getAttribute('data-action') === 'new-bot')?.click();
    const form = root1.findOne((e) => e.getAttribute('data-role') === 'bot-form')!;
    const nameInp = form.findOne((e) => e.getAttribute('name') === 'name')!;
    nameInp.value = 'Draft Name';
    nameInp.dispatch('input');
    form.dispatch('submit');
    await flushMicrotasks();
    assert.ok(root1.findOne((e) => e.className.includes('form-error'))?.textContent.includes('Routing / trigger prompt is required.'));

    root1.findOne((e) => e.getAttribute('data-action') === 'set-locale' && e.getAttribute('data-locale') === 'zh')?.click();
    await waitFor(() => persistedLocale === 'zh', 'persistedLocale saved to zh');
    assert.equal(root1.findOne((e) => e.getAttribute('name') === 'name')?.value, 'Draft Name');
    assert.ok(root1.findOne((e) => e.className.includes('form-error'))?.textContent.includes('请填写路由 / 触发提示词。'));
    assert.ok(root1.textContent.includes('对话权限模式 *'));

    // Check Health and Runs tabs in Chinese while keeping user/CLI payloads untouched
    root1.findOne((e) => e.getAttribute('data-tab') === 'health')?.click();
    assert.ok(root1.textContent.includes('外部 CLI 环境检测与权限能力'));
    assert.ok(root1.textContent.includes('已安装'));

    root1.findOne((e) => e.getAttribute('data-tab') === 'runs')?.click();
    assert.ok(root1.textContent.includes('执行记录'));
    assert.ok(root1.textContent.includes('已完成'));
    assert.ok(root1.textContent.includes('Raw CLI output'));

    // Once user pinned a choice, host context change does not override it
    bridge.onhostcontextchanged?.({ locale: 'en-US' });
    assert.equal(ctrl1.getLocale(), 'zh');

    // Remounting a fresh app instance restores saved 'zh' from server even if hostContext is 'en-US'
    const enHostBridge: McpAppBridge = {
      ...bridge,
      getHostContext() {
        return { theme: 'dark', locale: 'en-US' };
      },
    };
    const root2 = doc.createElement('div');
    const ctrl2 = await mountManagerApp(root2 as unknown as HTMLElement, enHostBridge, { initialView: 'bots' });
    assert.equal(ctrl2.getLocale(), 'zh');
    assert.ok(root2.textContent.includes('ZeroGrok'));
    assert.ok(root2.textContent.includes('Bot 列表'));
  });

  it('discovers full models, reasoning efforts, and speed modes per agent and maps Cursor variants + persistence cleanly', async () => {
    const bots: BotConfig[] = [];
    let createdPayload: Record<string, unknown> | undefined;

    const catalogsByAgent = {
      pi: {
        agent: 'pi',
        source: 'pi --list-models',
        supportsContextWindow: true,
        supportsReasoningEffort: true,
        supportsSpeedMode: false,
        defaultReasoningEfforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
        models: [
          {
            id: 'cursor/grok-4.7',
            label: 'cursor/grok-4.7 (256K)',
            contextWindows: [
              { value: '256k', label: '256K' },
              { value: '500k', label: '500K' },
            ],
            defaultContextWindow: '256k',
            reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
          },
          {
            id: 'gemini-app/gemini-neon',
            label: 'gemini-app/gemini-neon (512K)',
            contextWindows: [],
            reasoningEfforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
          },
          {
            id: 'cursor/composer-2.5',
            label: 'cursor/composer-2.5 (200K)',
            contextWindows: [],
            reasoningEfforts: [],
          },
        ],
      },
      codex: {
        agent: 'codex',
        source: '~/.codex/models_cache.json',
        supportsContextWindow: true,
        supportsReasoningEffort: true,
        supportsSpeedMode: true,
        models: [
          {
            id: 'gpt-6.2-sol',
            label: 'gpt-6.2-sol — GPT-6.2-Sol',
            contextWindows: [
              { value: '500000', label: '500K' },
              { value: '872000', label: '872K (max)' },
            ],
            defaultContextWindow: '500000',
            reasoningEfforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'],
            defaultReasoningEffort: 'low',
            speedModes: [
              { value: 'default', label: 'Standard (default)' },
              { value: 'priority', label: 'Fast (priority)' },
              { value: 'ultrafast', label: 'Ultrafast (ultrafast)' },
            ],
          },
        ],
      },
      cursor: {
        agent: 'cursor',
        source: 'cursor-agent models',
        supportsContextWindow: true,
        supportsReasoningEffort: true,
        supportsSpeedMode: true,
        models: [
          {
            id: 'grok-4.7-high',
            label: 'grok-4.7 — Grok 4.7',
            contextWindows: [
              { value: '256k', label: '256K' },
              { value: '500k', label: '500K' },
            ],
            defaultContextWindow: '256k',
            reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
            defaultReasoningEffort: 'high',
            speedModes: [
              { value: 'standard', label: 'Standard' },
              { value: 'fast', label: 'Fast' },
            ],
            variantModelIds: {
              'low|standard': 'grok-4.7-low',
              'low|fast': 'grok-4.7-low-fast',
              'high|standard': 'grok-4.7-high',
              'high|fast': 'grok-4.7-high-fast',
              'xhigh|standard': 'grok-4.7-xhigh',
              'xhigh|fast': 'grok-4.7-xhigh-fast',
            },
            cursorParamMeta: {
              baseModelId: 'grok-4.7',
              contextParamId: 'context',
              effortParamId: 'reasoning_effort',
              hasFastParam: true,
            },
          },
        ],
      },
      opencode: {
        agent: 'opencode',
        source: 'opencode api /api/model',
        supportsContextWindow: false,
        supportsReasoningEffort: true,
        supportsSpeedMode: false,
        models: [
          {
            id: 'opencode/hy4-flash-free',
            label: 'opencode/hy4-flash-free',
            contextWindows: [],
            reasoningEfforts: ['none', 'high'],
            speedModes: [],
          },
          {
            id: 'opencode/no-variant-model',
            label: 'opencode/no-variant-model',
            contextWindows: [],
            reasoningEfforts: [],
            speedModes: [],
          },
        ],
      },
      antigravity: {
        agent: 'antigravity',
        source: 'agy models',
        supportsContextWindow: false,
        supportsReasoningEffort: true,
        supportsSpeedMode: false,
        defaultModel: 'gemini-4-neon-high',
        models: [
          {
            id: 'gemini-4-neon-high',
            label: 'gemini-4-neon — Gemini 4 Neon',
            provider: 'antigravity',
            reasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
            defaultReasoningEffort: 'high',
            speedModes: [],
            variantModelIds: {
              'low|standard': 'gemini-4-neon-low',
              'medium|standard': 'gemini-4-neon-medium',
              'high|standard': 'gemini-4-neon-high',
              'xhigh|standard': 'gemini-4-neon-xhigh',
            },
          },
        ],
      },
    };

    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities() {
        return { serverTools: {} };
      },
      getHostContext() {
        return { theme: 'light', locale: 'zh-CN' };
      },
      async callServerTool(params) {
        await flushMicrotasks();
        if (params.name === 'bots_list') return jsonRes({ bots: [...bots] });
        if (params.name === 'bots_check_health') return jsonRes({ statuses: makeFakeHealth() });
        if (params.name === 'bots_run_history') return jsonRes({ runs: [] });
        if (params.name === 'bots_agent_options') {
          const agent = params.arguments?.agent as 'pi' | 'codex' | 'cursor' | 'opencode' | 'antigravity';
          return jsonRes({ catalogs: [catalogsByAgent[agent]] });
        }
        if (params.name === 'bots_create') {
          createdPayload = params.arguments;
          const created: BotConfig = {
            id: 'codex-pro',
            name: String(params.arguments?.name ?? 'Codex Pro'),
            agent: params.arguments?.agent as BotConfig['agent'],
            model: String(params.arguments?.model ?? ''),
            contextWindow: String(params.arguments?.contextWindow ?? ''),
            reasoningEffort: String(params.arguments?.reasoningEffort ?? ''),
            speedMode: String(params.arguments?.speedMode ?? ''),
            routingPrompt: String(params.arguments?.routingPrompt ?? ''),
            permissionMode: params.arguments?.permissionMode as BotConfig['permissionMode'],
            enabled: true,
            createdAt: '2026-11-27T00:00:00.000Z',
            updatedAt: '2026-11-27T00:00:00.000Z',
          };
          bots.push(created);
          return jsonRes({ bot: created });
        }
        throw new Error(`Unexpected tool ${params.name}`);
      },
    };

    const doc = new FakeDocument();
    const root = doc.createElement('div');
    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'bots' });

    const pickModelFromSearch = (query: string, valueToPick: string) => {
      root.findOne((e) => e.getAttribute('data-action') === 'toggle-model-picker')?.click();
      const popover = root.findOne((e) => e.getAttribute('data-role') === 'model-picker-popover');
      assert.ok(popover, 'Expected model-picker-popover to open below trigger');
      const searchInp = popover.findOne((e) => e.getAttribute('data-role') === 'model-search')!;
      assert.ok(searchInp, 'Expected search input inside popover');
      searchInp.value = query;
      searchInp.dispatch('input');
      const optionBtn = popover.findOne(
        (e) => e.getAttribute('data-action') === 'pick-model' && e.getAttribute('data-model-value') === valueToPick,
      );
      assert.ok(optionBtn, `Expected filtered option "${valueToPick}" for query "${query}"`);
      optionBtn.click();
    };

    root.findOne((e) => e.getAttribute('data-action') === 'new-bot')?.click();
    await waitFor(
      () => Boolean(root.findOne((e) => e.getAttribute('data-action') === 'toggle-model-picker')),
      'pi model picker loaded',
    );

    assert.equal(filterCatalogModels(catalogsByAgent.pi.models, 'gemini neon').length, 1);
    assert.equal(filterCatalogModels(catalogsByAgent.pi.models, 'nonexistent-xyz').length, 0);

    root.findOne((e) => e.getAttribute('data-action') === 'toggle-model-picker')?.click();
    const piPopover = root.findOne((e) => e.getAttribute('data-role') === 'model-picker-popover')!;
    const piSearch = piPopover.findOne((e) => e.getAttribute('data-role') === 'model-search')!;
    piSearch.value = 'does-not-match';
    piSearch.dispatch('input');
    assert.ok(piPopover.textContent.includes('未找到匹配的模型'));
    piSearch.value = 'neon';
    piSearch.dispatch('input');
    assert.equal(piPopover.findAll((e) => e.getAttribute('data-action') === 'pick-model').length, 1);
    piPopover
      .findOne((e) => e.getAttribute('data-action') === 'pick-model' && e.getAttribute('data-model-value') === 'gemini-app/gemini-neon')
      ?.click();

    assert.equal(root.findOne((e) => e.getAttribute('name') === 'model')?.value, 'gemini-app/gemini-neon');
    assert.equal(root.findOne((e) => e.getAttribute('name') === 'contextWindow')?.disabled, true);
    assert.equal(root.findOne((e) => e.getAttribute('name') === 'reasoningEffort')?.disabled, false);
    assert.equal(root.findOne((e) => e.getAttribute('name') === 'speedMode')?.disabled, true);
    assert.ok(!root.textContent.includes('Pi CLI does not expose'), 'Expected localized Chinese unsupported hint');
    assert.ok(!root.textContent.includes('Uses --thinking'), 'Expected localized Chinese reasoning hint');

    // Pi cursor/grok-4.7 enables 256k/500k contextWindow
    pickModelFromSearch('grok', 'cursor/grok-4.7');
    assert.equal(root.findOne((e) => e.getAttribute('name') === 'contextWindow')?.disabled, false);
    const piCtxSel = root.findOne((e) => e.getAttribute('name') === 'contextWindow')!;
    piCtxSel.value = '500k';
    piCtxSel.dispatch('change');

    pickModelFromSearch('composer', 'cursor/composer-2.5');
    assert.equal(root.findOne((e) => e.getAttribute('name') === 'reasoningEffort')?.disabled, true);

    const agentSel = root.findOne((e) => e.getAttribute('name') === 'agent')!;
    agentSel.value = 'opencode';
    agentSel.dispatch('change');
    await waitFor(
      () => Boolean(root.findOne((e) => e.getAttribute('data-action') === 'toggle-model-picker')) &&
        (root.findOne((e) => e.className.includes('model-control-stack'))?.textContent.includes('opencode api /api/model') ?? false),
      'opencode catalog loaded',
    );
    assert.equal(root.findOne((e) => e.getAttribute('name') === 'contextWindow')?.disabled, true);
    assert.equal(root.findOne((e) => e.getAttribute('name') === 'reasoningEffort')?.disabled, true);
    assert.equal(root.findOne((e) => e.getAttribute('name') === 'speedMode')?.disabled, true);

    pickModelFromSearch('hy4-flash', 'opencode/hy4-flash-free');
    const opencodeEffortSel = root.findOne((e) => e.getAttribute('name') === 'reasoningEffort')!;
    assert.equal(opencodeEffortSel.disabled, false);
    opencodeEffortSel.click();
    const effortMenu = root.findOne((e) => e.getAttribute('data-role') === 'custom-select-menu' && e.getAttribute('data-select-name') === 'reasoningEffort')!;
    assert.ok(effortMenu, 'Expected custom dropdown menu to open for reasoningEffort');
    const opencodeEffortValues = effortMenu
      .findAll((e) => e.getAttribute('role') === 'option')
      .map((e) => e.getAttribute('data-value'));
    assert.deepEqual(opencodeEffortValues, ['', 'none', 'high']);
    doc.dispatch('keydown', { key: 'Escape' });
    assert.ok(root.textContent.includes('#<variant>'));
    assert.ok(!root.textContent.includes('映射到 Cursor'));

    pickModelFromSearch('no-variant', 'opencode/no-variant-model');
    assert.equal(root.findOne((e) => e.getAttribute('name') === 'reasoningEffort')?.disabled, true);

    root.findOne((e) => e.getAttribute('name') === 'agent')!.value = 'cursor';
    root.findOne((e) => e.getAttribute('name') === 'agent')!.dispatch('change');
    await waitFor(
      () => root.findOne((e) => e.className.includes('model-control-stack'))?.textContent.includes('cursor-agent models') ?? false,
      'cursor catalog loaded',
    );
    pickModelFromSearch('grok', 'grok-4.7-high');
    const cursorEffortSel = root.findOne((e) => e.getAttribute('name') === 'reasoningEffort')!;
    cursorEffortSel.value = 'xhigh';
    cursorEffortSel.dispatch('change');
    const cursorSpeedSel = root.findOne((e) => e.getAttribute('name') === 'speedMode')!;
    cursorSpeedSel.value = 'fast';
    cursorSpeedSel.dispatch('change');
    assert.equal(root.findOne((e) => e.getAttribute('name') === 'model')?.value, 'grok-4.7-xhigh-fast');

    // Selecting 500k contextWindow on Cursor switches model to parameterized bracket override
    const cursorCtxSel = root.findOne((e) => e.getAttribute('name') === 'contextWindow')!;
    cursorCtxSel.value = '500k';
    cursorCtxSel.dispatch('change');
    assert.equal(
      root.findOne((e) => e.getAttribute('name') === 'model')?.value,
      'grok-4.7[context=500k,reasoning_effort=xhigh,fast=true]',
    );

    root.findOne((e) => e.getAttribute('name') === 'agent')!.value = 'codex';
    root.findOne((e) => e.getAttribute('name') === 'agent')!.dispatch('change');
    await waitFor(
      () => root.findOne((e) => e.className.includes('model-control-stack'))?.textContent.includes('models_cache.json') ?? false,
      'codex catalog loaded',
    );
    pickModelFromSearch('6.2', 'gpt-6.2-sol');
    const codexCtxSel = root.findOne((e) => e.getAttribute('name') === 'contextWindow')!;
    codexCtxSel.value = '872000';
    codexCtxSel.dispatch('change');
    const codexEffortSel = root.findOne((e) => e.getAttribute('name') === 'reasoningEffort')!;
    codexEffortSel.value = 'xhigh';
    codexEffortSel.dispatch('change');
    const codexSpeedSel = root.findOne((e) => e.getAttribute('name') === 'speedMode')!;
    codexSpeedSel.value = 'priority';
    codexSpeedSel.dispatch('change');

    const formEl = root.findOne((e) => e.getAttribute('data-role') === 'bot-form')!;
    const nameEl = formEl.findOne((e) => e.getAttribute('name') === 'name')!;
    nameEl.value = 'Codex Pro';
    nameEl.dispatch('input');
    const routingEl = formEl.findOne((e) => e.getAttribute('name') === 'routingPrompt')!;
    routingEl.value = 'Deep backend tasks';
    routingEl.dispatch('input');
    formEl.dispatch('submit');
    await waitFor(() => Boolean(createdPayload), 'codex bot submitted with effort & speed');

    assert.equal(createdPayload?.model, 'gpt-6.2-sol');
    assert.equal(createdPayload?.contextWindow, '872000');
    assert.equal(createdPayload?.reasoningEffort, 'xhigh');
    assert.equal(createdPayload?.speedMode, 'priority');
    assert.ok(root.textContent.includes('上下文：872000'));
    assert.ok(root.textContent.includes('思考：xhigh'));
    assert.ok(root.textContent.includes('速度：priority'));

    // Switching agent to antigravity loads agy models, enables reasoningEffort, and disables context/speed
    root.findOne((e) => e.getAttribute('data-action') === 'new-bot')?.click();
    await waitFor(() => Boolean(root.findOne((e) => e.getAttribute('data-role') === 'bot-form')), 'reopen form');
    const agyAgentSel = root.findOne((e) => e.getAttribute('name') === 'agent')!;
    agyAgentSel.value = 'antigravity';
    agyAgentSel.dispatch('change');
    await waitFor(
      () => root.findOne((e) => e.className.includes('model-control-stack'))?.textContent.includes('agy models') ?? false,
      'antigravity catalog loaded',
    );
    pickModelFromSearch('neon', 'gemini-4-neon-high');
    assert.equal(root.findOne((e) => e.getAttribute('name') === 'contextWindow')?.disabled, true);
    assert.equal(root.findOne((e) => e.getAttribute('name') === 'speedMode')?.disabled, true);
    const agyEffortSel = root.findOne((e) => e.getAttribute('name') === 'reasoningEffort')!;
    assert.equal(agyEffortSel.disabled, false);
    agyEffortSel.value = 'xhigh';
    agyEffortSel.dispatch('change');
    assert.equal(root.findOne((e) => e.getAttribute('name') === 'model')?.value, 'gemini-4-neon-xhigh');
  });

  it('does not intercept Enter or Escape during IME composition in model search, then filters and selects normally after composition ends', async () => {
    const piCatalog = {
      agent: 'pi',
      source: 'pi --list-models',
      supportsContextWindow: true,
      supportsReasoningEffort: true,
      supportsSpeedMode: false,
      models: [
        {
          id: 'gemini-app/gemini-neon',
          label: 'gemini-app/gemini-neon (512K)',
          contextWindows: [],
          reasoningEfforts: ['high'],
        },
        {
          id: 'cursor/grok-4.7',
          label: 'cursor/grok-4.7 (256K)',
          contextWindows: [{ value: '256k', label: '256K' }],
          reasoningEfforts: ['high'],
        },
      ],
    };

    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities() {
        return { serverTools: {} };
      },
      getHostContext() {
        return { theme: 'light', locale: 'zh-CN' };
      },
      async callServerTool(params) {
        await flushMicrotasks();
        if (params.name === 'bots_list') return jsonRes({ bots: [] });
        if (params.name === 'bots_check_health') return jsonRes({ statuses: makeFakeHealth() });
        if (params.name === 'bots_run_history') return jsonRes({ runs: [] });
        if (params.name === 'bots_agent_options') return jsonRes({ catalogs: [piCatalog] });
        throw new Error(`Unexpected tool ${params.name}`);
      },
    };

    const doc = new FakeDocument();
    const root = doc.createElement('div');
    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'bots' });

    root.findOne((e) => e.getAttribute('data-action') === 'new-bot')?.click();
    await waitFor(
      () => Boolean(root.findOne((e) => e.getAttribute('data-action') === 'toggle-model-picker')),
      'pi model picker loaded for IME test',
    );

    root.findOne((e) => e.getAttribute('data-action') === 'toggle-model-picker')?.click();
    const searchInput = root.findOne((e) => e.getAttribute('data-role') === 'model-search')!;
    assert.ok(searchInput, 'Expected model search input');

    // 1. Enter while Chinese IME is composing (`g ro k`) must not be preventDefaulted or select/close popover
    searchInput.dispatch('compositionstart');
    searchInput.value = 'g ro k';
    searchInput.dispatch('input');
    const imeEnterRes = searchInput.dispatch('keydown', { key: 'Enter', isComposing: true, keyCode: 229 });
    assert.equal(imeEnterRes.defaultPrevented, false);
    assert.ok(root.findOne((e) => e.getAttribute('data-role') === 'model-picker-popover'));
    assert.equal(root.findOne((e) => e.getAttribute('name') === 'model')?.value, '');

    // 2. Safari/WebKit order: compositionend updates list immediately, and Enter with keyCode 229 right after is ignored
    searchInput.value = 'grok';
    searchInput.dispatch('compositionend');
    const filteredButtons = root.findAll((e) => e.getAttribute('data-action') === 'pick-model');
    assert.equal(filteredButtons.length, 1);
    assert.equal(filteredButtons[0].getAttribute('data-model-value'), 'cursor/grok-4.7');
    const safariPostCompositionEnter = searchInput.dispatch('keydown', {
      key: 'Enter',
      isComposing: false,
      keyCode: 229,
    });
    assert.equal(safariPostCompositionEnter.defaultPrevented, false);
    assert.ok(root.findOne((e) => e.getAttribute('data-role') === 'model-picker-popover'));
    assert.equal(searchInput.value, 'grok');

    // 3. Escape during composition must not cancel/close popover on searchInput or document listener
    searchInput.dispatch('compositionstart');
    const imeEscapeInput = searchInput.dispatch('keydown', { key: 'Escape', isComposing: true, keyCode: 229 });
    const imeEscapeDoc = doc.dispatch('keydown', { key: 'Escape', isComposing: true, keyCode: 229 });
    assert.equal(imeEscapeInput.defaultPrevented, false);
    assert.equal(imeEscapeDoc.defaultPrevented, false);
    assert.ok(root.findOne((e) => e.getAttribute('data-role') === 'model-picker-popover'));
    searchInput.dispatch('compositionend');

    // 4. Normal Enter after composition finishes prevents form submit, selects first matched model, and closes popover
    const normalEnter = searchInput.dispatch('keydown', { key: 'Enter', isComposing: false, keyCode: 13 });
    assert.equal(normalEnter.defaultPrevented, true);
    assert.equal(root.findOne((e) => e.getAttribute('data-role') === 'model-picker-popover'), undefined);
    assert.equal(root.findOne((e) => e.getAttribute('name') === 'model')?.value, 'cursor/grok-4.7');

    // 5. Normal Escape after reopening closes popover
    root.findOne((e) => e.getAttribute('data-action') === 'toggle-model-picker')?.click();
    const reopenedSearch = root.findOne((e) => e.getAttribute('data-role') === 'model-search')!;
    const normalEscape = reopenedSearch.dispatch('keydown', { key: 'Escape', isComposing: false, keyCode: 27 });
    assert.equal(normalEscape.defaultPrevented, true);
    assert.equal(root.findOne((e) => e.getAttribute('data-role') === 'model-picker-popover'), undefined);

    // 6. Mid-composition host re-render resets modelSearchComposing instead of leaving it stuck true
    root.findOne((e) => e.getAttribute('data-action') === 'toggle-model-picker')?.click();
    const composingSearch = root.findOne((e) => e.getAttribute('data-role') === 'model-search')!;
    composingSearch.dispatch('compositionstart');
    bridge.onhostcontextchanged?.({ locale: 'en-US' });
    const searchAfterRerender = root.findOne((e) => e.getAttribute('data-role') === 'model-search')!;
    const enterAfterRerender = searchAfterRerender.dispatch('keydown', {
      key: 'Enter',
      isComposing: false,
      keyCode: 13,
    });
    assert.equal(enterAfterRerender.defaultPrevented, true);
    assert.equal(root.findOne((e) => e.getAttribute('data-role') === 'model-picker-popover'), undefined);
  });

  it('polls bots_run_history when bots_test_dispatch hands off as running and renders final result', async () => {
    const bots: BotConfig[] = [
      {
        id: 'web-bot',
        name: 'Web Bot',
        agent: 'pi',
        routingPrompt: 'web',
        permissionMode: 'full',
        enabled: true,
        createdAt: '2026-11-27T00:00:00.000Z',
        updatedAt: '2026-11-27T00:00:00.000Z',
      },
    ];
    let pollCalls = 0;

    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities() {
        return { serverTools: {} };
      },
      getHostContext() {
        return { theme: 'light' };
      },
      async callServerTool(params) {
        await flushMicrotasks();
        if (params.name === 'bots_list') return jsonRes({ bots });
        if (params.name === 'bots_check_health') return jsonRes({ statuses: makeFakeHealth() });
        if (params.name === 'bots_test_dispatch') {
          return jsonRes({
            runId: 'run-slow-ui',
            botId: 'web-bot',
            agent: 'pi',
            permissionMode: 'full',
            executedBy: 'external_cli',
            status: 'running',
            exitCode: null,
            output: 'Task is still running in the background',
            durationMs: 120000,
            enforcementNote: 'pi:full',
          });
        }
        if (params.name === 'bots_run_history') {
          if (params.arguments?.runId === 'run-slow-ui') {
            pollCalls += 1;
            return jsonRes({
              runs: [
                {
                  runId: 'run-slow-ui',
                  botId: 'web-bot',
                  botName: 'Web Bot',
                  agent: 'pi',
                  permissionMode: 'full',
                  cwd: '/tmp',
                  task: 'Slow task',
                  status: 'completed',
                  exitCode: 0,
                  output: 'UI slow task completed',
                  commandPreview: 'pi -p Slow task',
                  enforcementNote: 'pi:full',
                  startedAt: '2026-11-27T00:00:00.000Z',
                  durationMs: 185000,
                },
              ],
            });
          }
          return jsonRes({ runs: [] });
        }
        throw new Error(`Unexpected tool ${params.name}`);
      },
    };

    const doc = new FakeDocument();
    const root = doc.createElement('div');
    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'bots' });

    root.findOne((e) => e.getAttribute('data-action') === 'test-bot' && e.getAttribute('data-bot-id') === 'web-bot')?.click();
    const testForm = root.findOne((e) => e.getAttribute('data-role') === 'test-form')!;
    const taskInp = testForm.findOne((e) => e.getAttribute('name') === 'testTask')!;
    taskInp.value = 'Slow task';
    taskInp.dispatch('input');
    testForm.dispatch('submit');

    await waitFor(
      () => Boolean(root.findOne((e) => e.className.includes('test-result'))?.textContent.includes('UI slow task completed')),
      'polled final result rendered',
    );
    assert.equal(pollCalls, 1);

    // Also verify timeoutMs='0' (unlimited) is accepted in create form and displayed cleanly
    root.findOne((e) => e.getAttribute('data-action') === 'new-bot')?.click();
    const createForm = root.findOne((e) => e.getAttribute('data-role') === 'bot-form')!;
    const nameInp = createForm.findOne((e) => e.getAttribute('name') === 'name')!;
    nameInp.value = 'Unlimited Bot';
    nameInp.dispatch('input');
    const routingInp = createForm.findOne((e) => e.getAttribute('name') === 'routingPrompt')!;
    routingInp.value = 'Unlimited work';
    routingInp.dispatch('input');
    const timeoutInp = createForm.findOne((e) => e.getAttribute('name') === 'timeoutMs')!;
    timeoutInp.value = '0';
    timeoutInp.dispatch('input');
    assert.equal(timeoutInp.value, '0');
    bridge.callServerTool = async (params) => {
      await flushMicrotasks();
      if (params.name === 'bots_create') {
        const created: BotConfig = {
          id: 'unlimited-bot',
          name: 'Unlimited Bot',
          agent: 'pi',
          routingPrompt: 'Unlimited work',
          permissionMode: 'agent',
          enabled: true,
          timeoutMs: params.arguments?.timeoutMs as number,
          createdAt: '2026-11-27T00:00:00.000Z',
          updatedAt: '2026-11-27T00:00:00.000Z',
        };
        bots.push(created);
        return jsonRes({ bot: created });
      }
      return jsonRes({ runs: [] });
    };
    createForm.dispatch('submit');
    await waitFor(() => bots.some((b) => b.id === 'unlimited-bot'), 'unlimited bot created');
    assert.equal(bots.find((b) => b.id === 'unlimited-bot')?.timeoutMs, 0);
    assert.ok(root.textContent.includes('unlimited') || root.textContent.includes('不限时'));
  });

  it('renders Grok Studio topbar, pastel character cards, keyed Live DOM reuse, checkmarks, edge packets, and 3-row terminal', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const settle = async () => {
      for (let i = 0; i < 6; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    };
    const doc = Object.assign(new FakeDocument(), {
      createElementNS: (_ns: string, tag: string) => doc.createElement(tag),
    });
    const root = doc.createElement('main');
    root.clientWidth = 960;

    let bots: BotConfig[] = [];
    let runs: BotRunRecord[] = [
      {
        runId: 'root-run',
        projectId: '/ws/demo',
        botId: 'trend-bot',
        botName: 'Trend Hunter',
        agent: 'pi',
        permissionMode: 'full',
        cwd: '/ws/demo',
        task: 'Analyze',
        status: 'running',
        exitCode: null,
        output: '',
        commandPreview: 'pi',
        startedAt: '2026-11-29T13:00:01.000Z',
        lastActivityAt: '2026-11-29T13:00:03.000Z',
        lastProgress: 'scanning x.trends',
        alive: true,
      },
      {
        runId: 'child-done',
        rootRunId: 'root-run',
        parentRunId: 'root-run',
        callerBotId: 'trend-bot',
        callDepth: 1,
        projectId: '/ws/demo',
        botId: 'analyst-bot',
        botName: 'Content Analyst',
        agent: 'codex',
        permissionMode: 'agent',
        cwd: '/ws/demo',
        task: 'Map cuts',
        status: 'completed',
        exitCode: 0,
        output: '',
        handoff: { status: 'done', summary: 'hook 3s + fast cuts', artifacts: [], evidence: [], source: 'mcp_tool' },
        commandPreview: 'codex',
        startedAt: '2026-11-29T13:00:02.000Z',
        finishedAt: '2026-11-29T13:00:05.000Z',
        lastActivityAt: '2026-11-29T13:00:05.000Z',
      },
    ];

    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities: () => ({ serverTools: {} }),
      getHostContext: () => ({ workspacePath: '/ws/demo' }),
      async callServerTool({ name }) {
        if (name === 'bots_list') {
          return jsonRes({ bots, buildId: 'b1', uiBuildId: 'u1', pluginEnabled: true });
        }
        if (name === 'bots_check_health') return jsonRes({ statuses: [] });
        if (name === 'bots_run_history') {
          const trees = buildRunTrees(runs);
          return jsonRes({ projects: summarizeProjects(trees), trees, runs });
        }
        throw new Error(`Unexpected tool ${name}`);
      },
    };

    const manager = await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'bots', initialLocale: 'zh' });
    await settle();

    // 1. Topbar omits new-bot while empty-state Bots toolbar still provides [data-action="new-bot"]
    const topbar = root.querySelector('.topbar')!;
    assert.equal(topbar.querySelector('[data-action="new-bot"]'), null);
    assert.ok(topbar.querySelector('[data-action="toggle-plugin"]'));
    assert.ok(topbar.querySelector('[data-action="reload"]'));
    assert.ok(topbar.querySelector('[data-action="refresh"]'));
    assert.ok(root.querySelector('.bots-toolbar')?.querySelector('[data-action="new-bot"]'));

    // 2. Pastel gradient header + glossy avatar badge on Bot cards
    bots = [{
      id: 'trend-bot',
      name: 'Trend Hunter',
      agent: 'pi',
      permissionMode: 'full',
      enabled: true,
      routingPrompt: 'Scan trends',
      createdAt: '2026-11-29T00:00:00Z',
      updatedAt: '2026-11-29T00:00:00Z',
    }];
    await manager.refreshAll();
    const botCard = root.querySelector('.bot-card')!;
    assert.ok(botCard.querySelector('.bot-header-band'));
    assert.ok(botCard.querySelector('.bot-avatar-badge')?.querySelector('.bot-avatar'));
    assert.ok(botCard.querySelector('.bot-body'));

    // 3. Live view: keyed DOM reuse, edge packets, completed checkmarks, and 3-row terminal
    let mountedScrollerWidth = 1026;
    const origCreate = doc.createElement.bind(doc);
    doc.createElement = (tag: string) => {
      const el = origCreate(tag);
      Object.defineProperty(el, 'clientWidth', {
        get: () => (el.className === 'flow-scroll' ? mountedScrollerWidth : 0),
      });
      return el;
    };
    root.clientWidth = 1080;
    manager.setView('live');
    await settle();
    assert.ok(root.querySelector('.live-view')?.className.includes('anim-enter'), 'Cold async Live load preserves anim-enter across calibration');
    // Re-entering Live when liveRuns are already cached also preserves anim-enter across synchronous fitMountedFlow()
    manager.setView('bots');
    manager.setView('live');
    assert.ok(root.querySelector('.live-view')?.className.includes('anim-enter'), 'Synchronous fitMountedFlow preserves anim-enter on first frame');

    const canvasBefore = root.querySelector('.flow-canvas')!;
    const statsBefore = root.querySelector('.flow-stats')!;
    const termBefore = root.querySelector('.flow-terminal')!;
    const rootNodeBefore = canvasBefore.findOne((el) => el.getAttribute('data-node-id') === 'root-run')!;
    const doneNodeBefore = canvasBefore.findOne((el) => el.getAttribute('data-node-id') === 'child-done')!;
    const activeEdgePathBefore = canvasBefore.findOne((el) => el.getAttribute('data-edge-key') === '__antigravity__->root-run')!;
    const activePacketBefore = canvasBefore.findOne((el) => el.getAttribute('data-packet-key') === '__antigravity__->root-run')!;

    assert.ok(activePacketBefore, 'Active edge renders glowing motion packet');
    assert.equal(rootNodeBefore.querySelector('.flow-node-check'), null, 'Running node omits completed checkmark');
    assert.ok(rootNodeBefore.querySelector('.flow-node-running-dot'), 'Running node shows pulsing dot without text');
    assert.equal(rootNodeBefore.textContent.includes('进行中'), false, 'Running node omits running status text');
    assert.ok(doneNodeBefore.querySelector('.flow-node-check'), 'Completed node renders green checkmark badge');
    assert.equal(doneNodeBefore.textContent.includes('已完成'), false, 'Completed node omits completed status text');

    const coordRing = canvasBefore.querySelector('[data-anchor="coordinator"]')?.querySelector('.flow-coordinator');
    const coordIcon = coordRing?.querySelector('.antigravity-icon');
    assert.ok(coordIcon, 'Coordinator node renders Antigravity SVG icon');
    assert.ok(coordIcon.querySelector('mask')?.getAttribute('id'), 'Coordinator Antigravity SVG defines a unique mask id');
    assert.equal(coordRing?.querySelector('.brand-icon'), null, 'Coordinator node no longer uses ZeroGrok brand-icon');
    assert.ok(topbar.querySelector('.brand-title-wrap')?.querySelector('.brand-icon'), 'Topbar retains ZeroGrok brand-icon');

    // Terminal renders 3 rows: root start (running spinner), child start (completed -> ok), child done (ok)
    const rowsBefore = termBefore.querySelectorAll('.flow-terminal-row');
    assert.equal(rowsBefore.length, 3);
    assert.ok(rowsBefore[0].querySelector('.flow-term-state-running'));
    assert.match(rowsBefore[0].textContent, /scanning x\.trends/);
    assert.equal(rowsBefore[1].querySelector('.flow-term-state-ok')?.textContent, 'ok');
    assert.equal(rowsBefore[2].querySelector('.flow-term-state-ok')?.textContent, 'ok');
    assert.match(rowsBefore[2].textContent, /hook 3s \+ fast cuts/);

    // Advance poll: root-run finishes and a 3rd failed child appears (>3 total events -> capped at latest 3)
    runs = [
      {
        ...runs[0],
        status: 'completed',
        finishedAt: '2026-11-29T13:00:06.000Z',
        lastActivityAt: '2026-11-29T13:00:06.000Z',
        handoff: { status: 'done', summary: 'compact view · <script>x</script>', artifacts: [], evidence: [], source: 'mcp_tool' },
      },
      runs[1],
      {
        runId: 'child-err',
        rootRunId: 'root-run',
        parentRunId: 'root-run',
        callerBotId: 'trend-bot',
        callDepth: 1,
        projectId: '/ws/demo',
        botId: 'qa-bot',
        botName: 'QA Gate',
        agent: 'pi',
        permissionMode: 'ask',
        cwd: '/ws/demo',
        task: 'Verify',
        status: 'failed',
        exitCode: 1,
        output: '',
        error: 'quota exhausted',
        commandPreview: 'pi',
        startedAt: '2026-11-29T13:00:07.000Z',
        finishedAt: '2026-11-29T13:00:08.000Z',
        lastActivityAt: '2026-11-29T13:00:08.000Z',
      },
    ];
    t.mock.timers.tick(4_000);
    await settle();

    // Exact DOM instances are reused across live polling and anim-enter is cleared on content poll
    assert.equal(root.querySelector('.live-view')?.className, 'view-section live-view');
    assert.equal(root.querySelector('.flow-canvas'), canvasBefore);
    assert.equal(root.querySelector('.flow-stats'), statsBefore);
    assert.equal(root.querySelector('.flow-terminal'), termBefore);
    assert.equal(canvasBefore.findOne((el) => el.getAttribute('data-node-id') === 'root-run'), rootNodeBefore);
    assert.equal(canvasBefore.findOne((el) => el.getAttribute('data-edge-key') === '__antigravity__->root-run'), activeEdgePathBefore);
    assert.ok(rootNodeBefore.querySelector('.flow-node-check'), 'Completed root node gains checkmark in place');
    assert.equal(canvasBefore.findAll((el) => el.className === 'flow-edge-packet').length, 0, 'Settled tree removes active motion packets');

    const rowsAfter = termBefore.querySelectorAll('.flow-terminal-row');
    assert.equal(rowsAfter.length, 3, 'Terminal stays capped at latest 3 events');
    assert.equal(rowsAfter[2].querySelector('.flow-term-state-err')?.textContent, 'err');
    assert.match(rowsAfter[2].textContent, /quota exhausted/);
    assert.equal(root.findAll((el) => el.tagName === 'SCRIPT' || el.tagName === 'IMG').length, 0);

    bridge.onteardown?.({} as never, {} as never);
  });

  it('supports Plan B wide-viewport expanded card toggle, inline/narrow fallback, and stage-mounted live node detail popover', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const settle = async () => {
      for (let i = 0; i < 6; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    };
    const doc = Object.assign(new FakeDocument(), {
      createElementNS: (_ns: string, tag: string) => doc.createElement(tag),
    });
    const root = doc.createElement('main');
    root.clientWidth = 1080;
    let mountedScrollerWidth = 1026;
    const origCreate = doc.createElement.bind(doc);
    doc.createElement = (tag: string) => {
      const elem = origCreate(tag);
      Object.defineProperty(elem, 'clientWidth', {
        get: () => (elem.className === 'flow-scroll' ? mountedScrollerWidth : 0),
      });
      return elem;
    };

    let runs: BotRunRecord[] = [
      {
        runId: 'run-live',
        projectId: '/ws/demo',
        botId: 'web',
        botName: 'Web Engineer',
        agent: 'pi',
        permissionMode: 'full',
        cwd: '/ws/demo',
        task: 'Implement Plan B popover and expanded cards',
        status: 'running',
        exitCode: null,
        output: 'partial stdout line',
        commandPreview: 'pi',
        startedAt: '2026-11-30T01:00:00.000Z',
        lastActivityAt: '2026-11-30T01:00:04.000Z',
        lastProgress: 'building layout',
        recentStderr: 'warn: retrying font',
        alive: true,
        idleMs: 12_000,
      },
      {
        runId: 'run-done',
        rootRunId: 'run-live',
        parentRunId: 'run-live',
        callerBotId: 'web',
        callDepth: 1,
        projectId: '/ws/demo',
        botId: 'qa',
        botName: 'QA Verifier',
        agent: 'codex',
        permissionMode: 'plan',
        cwd: '/ws/demo',
        task: 'Verify Plan B behavior',
        status: 'completed',
        exitCode: 0,
        output: '',
        durationMs: 4200,
        handoff: {
          status: 'partial',
          summary: 'Checked narrow popover <script>alert(1)</script>',
          evidence: ['npm run typecheck ok'],
          openIssues: ['Check dark contrast'],
          unblock: 'Verify dark theme',
          artifacts: [{ path: 'src/ui/app.ts', kind: 'file', note: 'popover sync' }],
          source: 'mcp_tool',
        },
        commandPreview: 'codex',
        startedAt: '2026-11-30T01:00:01.000Z',
        finishedAt: '2026-11-30T01:00:05.000Z',
        lastActivityAt: '2026-11-30T01:00:05.000Z',
      },
    ];

    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities: () => ({ serverTools: {} }),
      getHostContext: () => ({ workspacePath: '/ws/demo', displayMode: 'fullscreen' } as HostContext),
      async callServerTool({ name }) {
        if (name === 'bots_list') {
          return jsonRes({ bots: [], buildId: 'b1', uiBuildId: 'u1', pluginEnabled: true });
        }
        if (name === 'bots_check_health') return jsonRes({ statuses: [] });
        if (name === 'bots_run_history') {
          const trees = buildRunTrees(runs);
          return jsonRes({ projects: summarizeProjects(trees), trees, runs });
        }
        throw new Error(`Unexpected tool ${name}`);
      },
    };

    const manager = await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'live', initialLocale: 'zh' });
    await settle();

    // 1. Wide viewport (>=1020px) defaults to capsule mode and shows mode toggle
    const stageBefore = root.querySelector('.flow-stage')!;
    const scrollBefore = root.querySelector('.flow-scroll')!;
    const canvasBefore = root.querySelector('.flow-canvas')!;
    const statsBefore = root.querySelector('.flow-stats')!;
    const termBefore = root.querySelector('.flow-terminal')!;
    const liveNodeBefore = canvasBefore.findOne((el) => el.getAttribute('data-node-id') === 'run-live')!;
    const liveCardBefore = liveNodeBefore.querySelector('.flow-node-card')!;
    const toggleBtn = () => root.querySelector('[data-action="toggle-flow-node-mode"]');

    assert.ok(toggleBtn(), 'Wide viewport renders expanded/capsule toggle');
    assert.equal(toggleBtn()!.getAttribute('aria-pressed'), 'false');
    assert.equal(canvasBefore.className.includes('flow-canvas-expanded'), false);
    assert.equal(liveCardBefore.querySelector('.flow-node-excerpt'), null);

    // Toggle to expanded cards in place
    toggleBtn()!.click();
    assert.equal(toggleBtn()!.getAttribute('aria-pressed'), 'true');
    assert.ok(canvasBefore.className.includes('flow-canvas-expanded'));
    assert.equal(root.querySelector('.flow-scroll'), scrollBefore);
    assert.equal(root.querySelector('.flow-canvas'), canvasBefore);
    assert.equal(canvasBefore.findOne((el) => el.getAttribute('data-node-id') === 'run-live'), liveNodeBefore);
    assert.equal(liveNodeBefore.querySelector('.flow-node-card'), liveCardBefore);
    assert.match(liveCardBefore.querySelector('.flow-node-excerpt')?.textContent ?? '', /building layout/);
    assert.match(
      canvasBefore.findOne((el) => el.getAttribute('data-node-id') === 'run-done')?.querySelector('.flow-node-excerpt')?.textContent ?? '',
      /Checked narrow popover/,
    );

    // Switching host displayMode to inline hides toggle and falls back to capsule mode
    bridge.onhostcontextchanged?.({ displayMode: 'inline' } as HostContext);
    assert.equal(toggleBtn(), null);
    assert.equal(canvasBefore.className.includes('flow-canvas-expanded'), false);
    assert.equal(liveCardBefore.querySelector('.flow-node-excerpt'), null);

    // Switching back to fullscreen restores expanded mode
    bridge.onhostcontextchanged?.({ displayMode: 'fullscreen' } as HostContext);
    assert.ok(toggleBtn());
    assert.equal(toggleBtn()!.getAttribute('aria-pressed'), 'true');
    assert.ok(canvasBefore.className.includes('flow-canvas-expanded'));

    // Toggle back to capsule mode
    toggleBtn()!.click();
    assert.equal(toggleBtn()!.getAttribute('aria-pressed'), 'false');
    assert.equal(canvasBefore.className.includes('flow-canvas-expanded'), false);

    // 2. Click node card to open popover inside .flow-stage (NOT inside .flow-scroll/.flow-canvas)
    assert.equal(liveCardBefore.getAttribute('role'), 'button');
    assert.equal(liveCardBefore.getAttribute('tabindex'), '0');
    assert.equal(liveCardBefore.getAttribute('aria-expanded'), 'false');
    liveCardBefore.click();

    const popover = root.querySelector('.flow-node-popover')!;
    assert.ok(popover, 'Clicking node opens detail popover');
    assert.equal(popover.getAttribute('data-popover-run-id'), 'run-live');
    assert.equal(liveCardBefore.getAttribute('aria-expanded'), 'true');
    assert.ok(liveCardBefore.className.includes('flow-node-selected'));
    assert.ok(stageBefore.children.includes(popover), 'Popover mounts directly under .flow-stage');
    assert.equal(scrollBefore.querySelector('.flow-node-popover'), null, 'Popover is never nested inside .flow-scroll');
    assert.equal(root.querySelector('.flow-canvas'), canvasBefore);
    assert.equal(root.querySelector('.flow-stats'), statsBefore);
    assert.equal(root.querySelector('.flow-terminal'), termBefore);
    assert.match(popover.textContent, /building layout/);
    assert.match(popover.textContent, /warn: retrying font/);
    assert.match(popover.textContent, /Implement Plan B popover/);

    // 3. 4s poll with progress/stderr/handoff updates triggers in-place popover & canvas refresh
    runs = [
      {
        ...runs[0],
        lastProgress: 'syncing popover live',
        recentStderr: 'stderr updated',
      },
      {
        ...runs[1],
        handoff: {
          ...runs[1].handoff!,
          evidence: ['npm run typecheck ok', 'm3 40/40'],
        },
      },
    ];
    t.mock.timers.tick(4_000);
    await settle();
    assert.equal(root.querySelector('.flow-node-popover'), popover, 'Same run popover reuses DOM element on poll');
    assert.equal(root.querySelector('.flow-canvas'), canvasBefore);
    assert.match(popover.textContent, /syncing popover live/);
    assert.match(popover.textContent, /stderr updated/);

    // 4. Switch to completed node via keyboard Enter and inspect handoff details (XSS-safe)
    const doneCard = canvasBefore.findOne((el) => el.getAttribute('data-node-id') === 'run-done')!.querySelector('.flow-node-card')!;
    doneCard.dispatch('keydown', { key: 'Enter' });
    const donePopover = root.querySelector('.flow-node-popover')!;
    assert.equal(donePopover.getAttribute('data-popover-run-id'), 'run-done');
    assert.equal(liveCardBefore.getAttribute('aria-expanded'), 'false');
    assert.equal(doneCard.getAttribute('aria-expanded'), 'true');
    assert.match(donePopover.textContent, /Checked narrow popover/);
    assert.match(donePopover.textContent, /m3 40\/40/);
    assert.match(donePopover.textContent, /Check dark contrast/);
    assert.match(donePopover.textContent, /Verify dark theme/);
    assert.match(donePopover.textContent, /src\/ui\/app\.ts/);
    assert.equal(root.findAll((el) => el.tagName === 'SCRIPT').length, 0);

    // 5. Escape closes popover and restores focus to node card
    doc.dispatch('keydown', { key: 'Escape' });
    assert.equal(root.querySelector('.flow-node-popover'), null);
    assert.equal(doneCard.getAttribute('aria-expanded'), 'false');
    assert.equal(doc.activeElement, doneCard);

    // 6. Space opens popover; close button closes and restores focus; outside click closes
    doneCard.dispatch('keydown', { key: ' ' });
    assert.ok(root.querySelector('.flow-node-popover'));
    root.querySelector('[data-action="close-node-popover"]')!.click();
    assert.equal(root.querySelector('.flow-node-popover'), null);
    assert.equal(doc.activeElement, doneCard);

    liveCardBefore.click();
    assert.ok(root.querySelector('.flow-node-popover'));
    doc.dispatch('click', { target: { closest: () => null } });
    assert.equal(root.querySelector('.flow-node-popover'), null);

    // 7. Narrow viewport (<1020px) hides mode toggle but keeps popover working
    root.clientWidth = 380;
    mountedScrollerWidth = 346;
    manager.setView('live');
    assert.equal(toggleBtn(), null);
    const narrowCard = root.querySelector('.flow-node-card')!;
    narrowCard.click();
    assert.ok(root.querySelector('.flow-node-popover'));

    // Switching to ALL_PROJECTS hides toggle and closes popover
    root.clientWidth = 1080;
    mountedScrollerWidth = 1026;
    root.querySelector('[data-live-focus="__all__"]')!.click();
    await settle();
    assert.equal(root.querySelector('.flow-node-popover'), null);
    assert.equal(toggleBtn(), null);

    bridge.onteardown?.({} as never, {} as never);
  });

  it('renders unified workbench with model/thinking node specs, per-agent telemetry, and scrollable incremental stream', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const settle = async () => {
      for (let i = 0; i < 6; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    };
    const doc = Object.assign(new FakeDocument(), {
      createElementNS: (_ns: string, tag: string) => doc.createElement(tag),
    });
    const root = new FakeElement('main', doc);
    root.clientWidth = 960;

    const bots: BotConfig[] = [
      {
        id: 'architect',
        name: '架构师',
        agent: 'codex',
        model: 'gpt-6.2-astra',
        reasoningEffort: 'high',
        routingPrompt: 'Design architecture',
        permissionMode: 'plan',
        enabled: true,
        createdAt: '2026-11-30T01:00:00Z',
        updatedAt: '2026-11-30T01:00:00Z',
      },
      {
        id: 'web',
        name: 'web端开发',
        agent: 'pi',
        model: 'gemini-neon',
        reasoningEffort: 'xhigh',
        routingPrompt: 'Build UI',
        permissionMode: 'full',
        enabled: true,
        createdAt: '2026-11-30T01:00:00Z',
        updatedAt: '2026-11-30T01:00:00Z',
      },
    ];

    let runs: BotRunRecord[] = [
      {
        runId: 'run-arch',
        rootRunId: 'run-arch',
        projectId: '/ws/coorbit',
        botId: 'architect',
        botName: '架构师',
        agent: 'codex',
        permissionMode: 'plan',
        cwd: '/ws/coorbit',
        task: '检查数据模型',
        status: 'completed',
        exitCode: 0,
        output: '完成',
        commandPreview: 'codex',
        startedAt: '2026-11-30T01:58:00.000Z',
        finishedAt: '2026-11-30T01:59:18.000Z',
        durationMs: 78_000,
        telemetry: {
          requestedModel: 'gpt-6.2-astra',
          requestedReasoningEffort: 'high',
          usage: { inputTokens: 29_800, outputTokens: 8_400, cacheReadTokens: 14_000, totalTokens: 38_200 },
          steps: { value: 9, unit: 'turn' },
          tools: [
            { name: 'read_file', count: 5, running: 0, errors: 0 },
            { name: 'submit_handoff', count: 1, running: 0, errors: 0 },
          ],
          totalToolCalls: 6,
          throughSeq: 4,
        },
      },
      {
        runId: 'run-web',
        rootRunId: 'run-arch',
        parentRunId: 'run-arch',
        callerBotId: 'architect',
        callDepth: 1,
        projectId: '/ws/coorbit',
        botId: 'web',
        botName: 'web端开发',
        agent: 'pi',
        permissionMode: 'full',
        cwd: '/ws/coorbit',
        task: '实现一体化面板',
        status: 'running',
        alive: true,
        exitCode: null,
        output: '',
        commandPreview: 'pi',
        startedAt: '2026-11-30T01:59:20.000Z',
        lastActivityAt: '2026-11-30T02:00:00.000Z',
        durationMs: 40_000,
        telemetry: {
          requestedModel: 'gemini-neon',
          reportedModel: 'gemini-neon',
          requestedReasoningEffort: 'xhigh',
          reportedReasoningEffort: 'xhigh',
          usage: { inputTokens: 10_000, outputTokens: 2_400, totalTokens: 12_400 },
          steps: { value: 3, unit: 'turn' },
          tools: [{ name: 'read_file', count: 2, running: 1, errors: 0 }],
          totalToolCalls: 2,
          throughSeq: 3,
        },
      },
    ];

    let pollStep = 0;
    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities: () => undefined,
      getHostContext: () => ({ locale: 'zh' }),
      async callServerTool({ name, arguments: args = {} }) {
        if (name === 'bots_list') return jsonRes({ bots });
        if (name === 'bots_check_health') return jsonRes({ statuses: [] });
        if (name === 'bots_run_events') {
          const cursorMap = (args.afterSeqByRun as Record<string, number> | undefined) ?? {};
          if (pollStep === 0) {
            return jsonRes({
              rootRunId: 'run-arch',
              streams: [
                {
                  runId: 'run-arch',
                  nextSeq: 2,
                  earliestSeq: 1,
                  hasMore: false,
                  events: [
                    { seq: 1, at: '2026-11-30T01:58:00.000Z', runId: 'run-arch', botId: 'architect', botName: '架构师', kind: 'task', text: '检查数据模型' },
                    { seq: 2, at: '2026-11-30T01:59:15.000Z', runId: 'run-arch', botId: 'architect', botName: '架构师', kind: 'handoff', text: '[done] 六项字段梳理完毕' },
                  ],
                },
                {
                  runId: 'run-web',
                  nextSeq: 2,
                  earliestSeq: 1,
                  hasMore: false,
                  events: [
                    { seq: 1, at: '2026-11-30T01:59:22.000Z', runId: 'run-web', botId: 'web', botName: 'web端开发', kind: 'thinking', text: '正在合并面板容器', messageId: 'think:m1' },
                    { seq: 2, at: '2026-11-30T01:59:30.000Z', runId: 'run-web', botId: 'web', botName: 'web端开发', kind: 'message', text: '初步生成样式', messageId: 'msg:m1' },
                  ],
                },
              ],
            });
          }
          const webAfter = cursorMap['run-web'] ?? 0;
          return jsonRes({
            rootRunId: 'run-arch',
            streams: [
              { runId: 'run-arch', nextSeq: 2, earliestSeq: 1, hasMore: false, events: [] },
              {
                runId: 'run-web',
                nextSeq: 3,
                earliestSeq: 1,
                hasMore: false,
                events: webAfter < 3
                  ? [{ seq: 3, at: '2026-11-30T02:00:05.000Z', runId: 'run-web', botId: 'web', botName: 'web端开发', kind: 'message', text: '初步生成样式并完成构建', messageId: 'msg:m1' }]
                  : [],
              },
            ],
          });
        }
        return jsonRes({
          projects: [{ projectId: '/ws/coorbit', label: 'coorbit', activeTreeCount: 1, runningCount: 1, abnormalCount: 0, totalTreeCount: 1, lastActivityAt: '2026-11-30T02:00:00.000Z' }],
          trees: [{ rootRunId: 'run-arch', projectId: '/ws/coorbit', botId: 'architect', botName: '架构师', startedAt: '2026-11-30T01:58:00.000Z', lastActivityAt: '2026-11-30T02:00:00.000Z', totalCount: 2, runningCount: 1, completedCount: 1, abnormalCount: 0, cancelledCount: 0 }],
          runs,
        });
      },
    };

    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'live', initialLocale: 'zh' });
    await settle();

    // 1. Unified workbench head + body & no redundant section header bars
    assert.ok(root.querySelector('.flow-workbench-head'));
    assert.ok(root.querySelector('.flow-workbench-body'));
    assert.equal(root.querySelectorAll('.flow-section-bar').length, 0);
    assert.equal(root.querySelector('.flow-stats')?.querySelectorAll('dd').length, 4);
    const usageSummaryEl = root.querySelector('.flow-usage-summary');
    assert.ok(usageSummaryEl);
    assert.ok(usageSummaryEl.querySelector('.flow-usage-label'));
    assert.ok(usageSummaryEl.querySelector('.flow-usage-val'));
    assert.equal(usageSummaryEl.querySelector('.flow-usage-meta'), null);
    assert.equal(usageSummaryEl.querySelector('.flow-usage-main'), null);
    assert.match(usageSummaryEl.textContent ?? '', /50\.6k\s*tok/);
    assert.doesNotMatch(usageSummaryEl.textContent ?? '', /工具|执行步骤|tools|Steps/);
    const nodeModels = root.findAll((el) => el.className === 'flow-node-model');
    assert.equal(nodeModels.length, 2);
    assert.match(nodeModels[0].textContent, /gpt-6\.2-astra/);
    assert.match(nodeModels[1].textContent, /gemini-neon/);

    // 2. Per-agent telemetry cards: token/step color classes, tools collapsed by default & independently toggleable
    const telCards = root.findAll((el) => el.className.startsWith('flow-telemetry-card'));
    assert.equal(telCards.length, 2);
    assert.ok(telCards[0].querySelector('.tc-m-value-tokens'));
    assert.ok(telCards[0].querySelector('.tc-m-value-steps'));
    assert.match(telCards[0].textContent, /38\.2k/);
    assert.match(telCards[0].textContent, /9步 \(轮\)/);
    assert.equal(telCards[0].querySelector('.tc-tools-list'), null, 'Tools list is collapsed by default');
    const toggleToolsBtn = telCards[0].querySelector('[data-action="toggle-tools"]')!;
    assert.ok(toggleToolsBtn);
    assert.equal(toggleToolsBtn.getAttribute('aria-expanded'), 'false');
    toggleToolsBtn.click();
    const telCard0AfterExpand = root.findAll((el) => el.className.startsWith('flow-telemetry-card'))[0];
    assert.equal(telCard0AfterExpand.getAttribute('aria-pressed'), 'false', 'Toggling tools must not select stream filter');
    assert.match(telCard0AfterExpand.querySelector('.tc-tools-list')?.textContent ?? '', /read_file×5|read_file ×5/);

    // Bubbled Enter keydown from nested toggle button must NOT preventDefault or toggle card selection
    let prevented = false;
    telCard0AfterExpand.dispatch('keydown', {
      key: 'Enter',
      target: { closest: (sel: string) => (sel === 'button' ? toggleToolsBtn : null) },
      preventDefault() { prevented = true; },
    });
    assert.equal(prevented, false);
    assert.equal(telCard0AfterExpand.getAttribute('aria-pressed'), 'false');

    // Switching to ALL_PROJECTS clears expandedToolsRunIds when returning
    root.findOne((el) => el.getAttribute('data-live-focus') === '__all__')!.click();
    await settle();
    root.findOne((el) => Boolean(el.getAttribute('data-live-focus')?.startsWith('tree:')))!.click();
    await settle();
    assert.equal(root.findAll((el) => el.className.startsWith('flow-telemetry-card'))[0].querySelector('.tc-tools-list'), null);
    assert.match(telCards[1].textContent, /12\.4k/);

    // 3. Stream renders all 4 events initially, filters by Dialogue mode, and updates messageId in place on poll
    const termBefore = root.querySelector('.flow-terminal')!;
    const telSectionBefore = root.querySelector('.flow-telemetry-section')!;
    assert.equal(termBefore.querySelectorAll('.flow-terminal-row').length, 4);

    // Click dialogue-only mode -> hides 'thinking' row
    root.querySelector('[data-live-focus="stream-mode:dialogue"]')!.click();
    assert.equal(termBefore.querySelectorAll('.flow-terminal-row').length, 3);

    // Telemetry card click locks slot and toggles filter; clicking outside unpins immediately
    const spotlightCards = root.findAll((el) => el.className.startsWith('flow-telemetry-card'));
    assert.equal(spotlightCards.length, 2);
    assert.equal(spotlightCards[0].getAttribute('data-spotlight-slot'), '1');
    assert.equal(spotlightCards[1].getAttribute('data-spotlight-slot'), 'rest');
    spotlightCards[0].click();
    assert.equal(root.findAll((el) => el.className.startsWith('flow-telemetry-card'))[0].getAttribute('data-spotlight-locked'), 'true');
    assert.equal(root.findAll((el) => el.className.startsWith('flow-telemetry-card'))[0].querySelector('.tc-lock-badge'), null);
    // Clicking outside cards/popover immediately unpins the agent
    doc.dispatch('click', { target: termBefore });
    assert.equal(root.findAll((el) => el.className.startsWith('flow-telemetry-card'))[0].getAttribute('data-spotlight-locked'), 'false');
    root.querySelector('[data-live-focus="stream-mode:all"]')!.click();
    root.findAll((el) => el.className.startsWith('flow-telemetry-card'))[1].click();
    assert.equal(termBefore.querySelectorAll('.flow-terminal-row').length, 2);
    assert.match(termBefore.textContent, /初步生成样式/);
    assert.ok(
      root.findOne((el) => el.getAttribute('data-run-id') === 'run-web' && el.className.includes('flow-node-selected')),
      'Node card highlights when synced from telemetry card filter',
    );

    // Poll update coalesces messageId='msg:m1' in place, adds late .flow-stream-step, & reuses DOM containers
    pollStep = 1;
    t.mock.timers.tick(4_000);
    await settle();
    assert.equal(root.querySelector('.flow-terminal'), termBefore);
    assert.equal(root.querySelector('.flow-telemetry-section'), telSectionBefore);
    assert.equal(termBefore.querySelectorAll('.flow-terminal-row').length, 2);
    assert.match(termBefore.textContent, /初步生成样式并完成构建/);

    // Clear dialogue stream events and verify filtered empty state renders t.live.streamEmpty
    root.querySelector('[data-live-focus="stream-mode:dialogue"]')!.click();
    assert.equal(termBefore.querySelectorAll('.flow-terminal-row').length, 1);

    bridge.onteardown?.({} as never, {} as never);
  });

  it('hosts create/edit bot forms inside a persistent native modal dialog, preserves scroll & focus, guards cancel/close, and returns focus', async () => {
    const doc = new FakeDocument();
    let showModalCalls = 0;
    let closeCalls = 0;
    let pendingUpdateResolve: (() => void) | undefined;
    const origCreateElement = doc.createElement.bind(doc);
    doc.createElement = (tag: string) => {
      const node = origCreateElement(tag) as FakeElement & {
        open?: boolean;
        returnValue?: string;
        scrollTop?: number;
        showModal?: () => void;
        close?: (rv?: string) => void;
        contains?: (target: unknown) => boolean;
      };
      if (tag === 'dialog') {
        node.open = false;
        node.returnValue = '';
        node.showModal = () => {
          showModalCalls += 1;
          node.open = true;
        };
        node.close = (rv = '') => {
          closeCalls += 1;
          node.open = false;
          node.returnValue = rv;
          node.dispatch('close');
        };
        node.contains = (target: unknown) => Boolean(node.findOne((c) => c === target));
      } else {
        node.scrollTop = 0;
        node.contains = (target: unknown) => node === target || Boolean(node.findOne((c) => c === target));
      }
      return node;
    };

    const root = doc.createElement('div');
    const bots: BotConfig[] = [
      {
        id: 'web',
        name: 'web端开发',
        agent: 'pi',
        routingPrompt: 'Frontend tasks',
        permissionMode: 'full',
        enabled: true,
        createdAt: '2026-11-27T00:00:00.000Z',
        updatedAt: '2026-11-27T00:00:00.000Z',
      },
    ];
    const bridge: McpAppBridge = {
      connect: async () => {},
      getHostContext: () => ({}),
      getHostCapabilities: () => ({}),
      callServerTool: async (params) => {
        if (params.name === 'bots_list') return jsonRes({ bots, pluginEnabled: true, buildId: 'b1' });
        if (params.name === 'bots_check_health') return jsonRes({ statuses: makeFakeHealth() });
        if (params.name === 'bots_run_history') return jsonRes({ runs: [] });
        if (params.name === 'bots_agent_options') {
          return jsonRes({
            catalogs: [{
              agent: 'pi',
              source: 'pi --list-models',
              supportsContextWindow: false,
              supportsReasoningEffort: true,
              supportsSpeedMode: false,
              models: [{ id: 'gemini-neon', label: 'gemini-neon', contextWindows: [], reasoningEfforts: ['high', 'xhigh'] }],
            }],
          });
        }
        if (params.name === 'bots_update') {
          await new Promise<void>((resolve) => {
            pendingUpdateResolve = resolve;
          });
          return jsonRes({ bot: bots[0] });
        }
        return jsonRes({});
      },
    };

    const mounted = await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'bots', initialLocale: 'zh' });

    // 1. Opening Edit Bot opens <dialog> inside .modal-host, never inside .view-section
    const editBtn = root.querySelector('[data-action="edit-bot"][data-bot-id="web"]')!;
    editBtn.focus();
    editBtn.click();
    await flushMicrotasks();

    const modalHost = root.querySelector('.modal-host')!;
    const viewSection = root.querySelector('.view-section')!;
    const dialog = modalHost.querySelector('[data-role="bot-form-dialog"]') as FakeElement & {
      open: boolean;
      returnValue: string;
    };
    assert.ok(dialog, 'dialog mounted in .modal-host');
    assert.equal(dialog.tagName, 'DIALOG');
    assert.equal(dialog.open, true);
    assert.equal(showModalCalls, 1);
    assert.equal(dialog.getAttribute('aria-labelledby'), 'bot-form-title');
    assert.equal(dialog.getAttribute('closedby'), 'any');
    assert.equal(dialog.getAttribute('role'), null);
    assert.equal(dialog.getAttribute('aria-modal'), null);
    assert.equal(viewSection.querySelector('[data-role="bot-form"]'), null, 'form must not render inline above bot list');
    assert.ok(dialog.findOne((el) => el.tagName === 'H1' && el.getAttribute('id') === 'bot-form-title'));
    assert.ok(dialog.querySelector('.modal-header'));
    assert.ok(dialog.querySelector('.modal-body'));
    assert.ok(dialog.querySelector('.modal-footer'));

    // 2. Re-render preserves same dialog node, single showModal() call, and .modal-body scrollTop
    const bodyBefore = dialog.querySelector('.modal-body') as FakeElement & { scrollTop: number };
    bodyBefore.scrollTop = 180;
    dialog.querySelector('[data-action="toggle-model-picker"]')!.click();
    assert.equal(modalHost.querySelector('[data-role="bot-form-dialog"]'), dialog, 'dialog node reused across re-renders');
    assert.equal(showModalCalls, 1);
    assert.equal(dialog.getAttribute('closedby'), 'closerequest');
    const bodyAfterPicker = dialog.querySelector('.modal-body') as FakeElement & { scrollTop: number };
    assert.equal(bodyAfterPicker.scrollTop, 180);

    // 3. cancel event with modelPickerOpen calls preventDefault() and only closes the model picker
    const pickerCancel = dialog.dispatch('cancel');
    assert.equal(pickerCancel.defaultPrevented, true);
    assert.equal(dialog.open, true);
    assert.equal(dialog.querySelector('[data-role="model-picker-popover"]'), null);
    assert.equal(dialog.getAttribute('closedby'), 'any');

    // 4. Validation error resets .modal-body scrollTop to 0 so the error banner is visible
    const bodyScrolled = dialog.querySelector('.modal-body') as FakeElement & { scrollTop: number };
    bodyScrolled.scrollTop = 140;
    const nameInput = dialog.querySelector('[name="name"]')!;
    nameInput.value = '   ';
    nameInput.dispatch('input');
    dialog.querySelector('[data-role="bot-form"]')!.dispatch('submit');
    await flushMicrotasks();
    assert.ok(dialog.querySelector('.form-error'));
    assert.equal((dialog.querySelector('.modal-body') as FakeElement & { scrollTop: number }).scrollTop, 0);

    // 5. While submitting, closedby="none" and cancel is prevented; after completion dialog closes & focus returns
    nameInput.value = 'web端开发';
    nameInput.dispatch('input');
    dialog.querySelector('[data-role="bot-form"]')!.dispatch('submit');
    await flushMicrotasks();
    assert.equal(dialog.getAttribute('closedby'), 'none');
    assert.equal(dialog.dispatch('cancel').defaultPrevented, true);
    pendingUpdateResolve?.();
    await flushMicrotasks();
    assert.equal(modalHost.querySelector('[data-role="bot-form-dialog"]'), null);
    assert.equal(closeCalls, 1);
    assert.equal(dialog.returnValue, '');
    assert.equal(doc.activeElement, root.querySelector('[data-action="edit-bot"][data-bot-id="web"]'));

    // 6. Create Bot also opens in modal, close-form button closes it and restores focus to new-bot
    const newBtn = root.querySelector('[data-action="new-bot"]')!;
    newBtn.focus();
    newBtn.click();
    const createDialog = modalHost.querySelector('[data-role="bot-form-dialog"]')!;
    assert.ok(createDialog);
    createDialog.querySelector('[data-action="close-form"]')!.click();
    assert.equal(modalHost.querySelector('[data-role="bot-form-dialog"]'), null);
    assert.equal(doc.activeElement, root.querySelector('[data-action="new-bot"]'));

    // 7. Switching view unmounts/closes open modal cleanly
    root.querySelector('[data-action="new-bot"]')!.click();
    assert.ok(modalHost.querySelector('[data-role="bot-form-dialog"]'));
    mounted.setView('health');
    assert.equal(modalHost.querySelector('[data-role="bot-form-dialog"]'), null);

    bridge.onteardown?.({} as never, {} as never);
  });

  it('hot-swaps UI in place via bots_read_ui_chunk while reusing bridge, and rolls back cleanly when script is blocked', async () => {
    const g = globalThis as { __ZEROGROK_HOT_SWAP__?: Record<string, unknown> };
    delete g.__ZEROGROK_HOT_SWAP__;

    const makeDocWithHeadBody = (oldBuildId: string, onScriptAppend: (scriptText: string) => void) => {
      const doc = new FakeDocument();
      const head = doc.createElement('head');
      const body = doc.createElement('body');
      const meta = doc.createElement('meta');
      meta.setAttribute('name', 'zerogrok-ui-build');
      meta.setAttribute('content', oldBuildId);
      const styleEl = doc.createElement('style');
      styleEl.textContent = 'body{color:old}';
      head.appendChild(meta);
      head.appendChild(styleEl);

      const listeners = new Map<string, Set<unknown>>();
      const origCreate = doc.createElement.bind(doc);
      const docWithDom = Object.assign(doc, {
        head,
        body,
        querySelector(sel: string) {
          if (sel === 'meta[name="zerogrok-ui-build"]') return meta;
          if (sel === 'style') return styleEl;
          return null;
        },
        addEventListener(type: string, cb: unknown) {
          if (!listeners.has(type)) listeners.set(type, new Set());
          listeners.get(type)!.add(cb);
          FakeDocument.prototype.addEventListener.call(doc, type, cb as never);
        },
        removeEventListener(type: string, cb: unknown) {
          listeners.get(type)?.delete(cb);
        },
        createElement(tag: string) {
          return origCreate(tag);
        },
      });
      const origBodyAppend = body.appendChild.bind(body);
      body.appendChild = (child: FakeElement | FakeTextNode) => {
        const out = origBodyAppend(child);
        if (child instanceof FakeElement && child.tagName === 'SCRIPT') {
          onScriptAppend(child.textContent);
        }
        return out;
      };
      return { doc: docWithDom, meta, styleEl, listeners };
    };

    const newHtml = `<!doctype html><html><head><meta name="zerogrok-ui-build" content="ui-v2"><style>body{color:new}</style></head><body><main id="app"></main><script>/* __ZEROGROK_HOT_SWAP__ */</script></body></html>`;

    // Case A: Script blocked (e.g. CSP) -> rolls back metadata, style, listeners, and displays mismatch banner
    const blockedEnv = makeDocWithHeadBody('ui-v1', () => {});
    const blockedRoot = blockedEnv.doc.createElement('div');
    let blockedServerUiBuildId = 'ui-v1';
    const blockedBridge: McpAppBridge = {
      connect: async () => {},
      getHostContext: () => ({}),
      getHostCapabilities: () => ({}),
      callServerTool: async (params) => {
        if (params.name === 'bots_list') return jsonRes({ bots: [], pluginEnabled: true, buildId: 'b1', uiBuildId: blockedServerUiBuildId });
        if (params.name === 'bots_check_health') return jsonRes({ statuses: makeFakeHealth() });
        if (params.name === 'bots_run_history') return jsonRes({ runs: [] });
        if (params.name === 'bots_reload') {
          blockedServerUiBuildId = 'ui-v2';
          return jsonRes({ reloaded: true, buildId: 'b2', uiBuildId: 'ui-v2', cancelledRunsCount: 0 });
        }
        if (params.name === 'bots_read_ui_chunk') {
          return jsonRes({ uiBuildId: 'ui-v2', chunkIndex: 0, totalChunks: 1, chunk: newHtml });
        }
        return jsonRes({});
      },
    };
    await mountManagerApp(blockedRoot as unknown as HTMLElement, blockedBridge, { initialLocale: 'en' });
    blockedRoot.querySelector('[data-action="reload"]')!.click();
    await waitFor(() => Boolean(blockedRoot.querySelector('[data-role="ui-update"]')), 'fallback mismatch banner shown after rollback');
    assert.equal(blockedEnv.meta.getAttribute('content'), 'ui-v1');
    assert.equal(blockedEnv.styleEl.textContent, 'body{color:old}');
    assert.equal(g.__ZEROGROK_HOT_SWAP__, undefined);
    assert.ok((blockedEnv.listeners.get('keydown')?.size ?? 0) > 0, 'doc listeners reattached on rollback');
    blockedBridge.onteardown?.({} as never, {} as never);

    // Case B: New bundle consumes __ZEROGROK_HOT_SWAP__ -> mounts with alreadyConnected without re-calling connect()
    let connectCalls = 0;
    let hotEnv!: ReturnType<typeof makeDocWithHeadBody>;
    let hotRoot!: FakeElement;
    let mountedSecond: Awaited<ReturnType<typeof mountManagerApp>> | undefined;
    hotEnv = makeDocWithHeadBody('ui-v1', () => {
      const payload = g.__ZEROGROK_HOT_SWAP__ as {
        bridge: McpAppBridge;
        view: 'bots' | 'runs' | 'health' | 'live';
        locale: 'en' | 'zh';
        banner?: { kind: 'info' | 'warn' | 'error'; text: unknown };
      };
      delete g.__ZEROGROK_HOT_SWAP__;
      void mountManagerApp(hotRoot as unknown as HTMLElement, payload.bridge, {
        initialView: payload.view,
        initialLocale: payload.locale,
        alreadyConnected: true,
        initialBanner: payload.banner as never,
      }).then((m) => {
        mountedSecond = m;
      });
    });
    hotRoot = hotEnv.doc.createElement('div');
    const hotBridge: McpAppBridge = {
      connect: async () => {
        connectCalls += 1;
      },
      getHostContext: () => ({ locale: 'zh-CN' }),
      getHostCapabilities: () => ({}),
      callServerTool: async (params) => {
        if (params.name === 'bots_list') return jsonRes({ bots: [], pluginEnabled: true, buildId: 'b2', uiBuildId: 'ui-v2' });
        if (params.name === 'bots_check_health') return jsonRes({ statuses: makeFakeHealth() });
        if (params.name === 'bots_run_history') return jsonRes({ runs: [] });
        if (params.name === 'bots_reload') return jsonRes({ reloaded: true, buildId: 'b2', uiBuildId: 'ui-v2', cancelledRunsCount: 0 });
        if (params.name === 'bots_read_ui_chunk') {
          const half = Math.ceil(newHtml.length / 2);
          const idx = Number(params.arguments?.chunkIndex ?? 0);
          return jsonRes({
            uiBuildId: 'ui-v2',
            chunkIndex: idx,
            totalChunks: 2,
            chunk: idx === 0 ? newHtml.slice(0, half) : newHtml.slice(half),
          });
        }
        return jsonRes({});
      },
    };
    await mountManagerApp(hotRoot as unknown as HTMLElement, hotBridge, { initialLocale: 'zh' });
    assert.equal(connectCalls, 1);
    hotRoot.querySelector('[data-action="reload"]')!.click();
    await waitFor(() => Boolean(mountedSecond) && hotEnv.meta.getAttribute('content') === 'ui-v2', 'hot-swap mounted');
    assert.equal(connectCalls, 1, 'hot-swap reuses connected bridge without calling connect() again');
    assert.equal(hotEnv.styleEl.textContent, 'body{color:new}');
    assert.equal(hotRoot.querySelector('[data-role="ui-update"]'), null, 'no stale UI banner after successful hot-swap');
    assert.match(hotRoot.textContent, /已重载 ZeroGrok|Reloaded/);
    hotBridge.onteardown?.({} as never, {} as never);
  });

  it('auto-dismisses transient banners (4s info/warn, 8s error), pauses on hover, omits permanent paused banner on load, and keeps settingsError persistent', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const flushAsync = async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    };

    const doc = new FakeDocument();
    const root = doc.createElement('div');
    let pluginEnabled = false;
    let settingsError: string | undefined;
    let failReload = false;

    const bridge: McpAppBridge = {
      connect: async () => {},
      getHostContext: () => ({}),
      getHostCapabilities: () => ({}),
      callServerTool: async (params) => {
        if (params.name === 'bots_list') {
          return jsonRes({ bots: [], pluginEnabled, settingsError, buildId: 'b1', uiBuildId: 'u1' });
        }
        if (params.name === 'bots_check_health') return jsonRes({ statuses: makeFakeHealth() });
        if (params.name === 'bots_run_history') return jsonRes({ runs: [] });
        if (params.name === 'bots_set_plugin_enabled') {
          pluginEnabled = Boolean(params.arguments?.enabled);
          return jsonRes({ pluginEnabled });
        }
        if (params.name === 'bots_reload') {
          if (failReload) return jsonRes({ error: 'Manifest mismatch' }, true);
          return jsonRes({ reloaded: true, buildId: 'b1', uiBuildId: 'u1', cancelledRunsCount: 0 });
        }
        return jsonRes({});
      },
    };

    const mounted = await mountManagerApp(root as unknown as HTMLElement, bridge, { initialLocale: 'zh' });
    await flushAsync();

    // 1. Paused on initial load: topbar badge shows paused, no permanent plugin-status banner stacked
    assert.match(root.textContent, /已停用/);
    assert.equal(root.querySelector('[data-role="plugin-status"]'), null);

    // 2. Toggle plugin ON -> info toast appears, unrelated re-render at 2s does not reset 4s countdown
    root.querySelector('[data-action="toggle-plugin"]')!.click();
    await flushAsync();
    assert.ok(root.querySelector('[data-role="toast-banner"]'));
    t.mock.timers.tick(2_000);
    mounted.setView('health');
    await flushAsync();
    assert.ok(root.querySelector('[data-role="toast-banner"]'), 'still visible at 2s after view re-render');
    t.mock.timers.tick(2_000);
    assert.equal(root.querySelector('[data-role="toast-banner"]'), null, 'auto-dismissed at 4s total');

    // 3. Toggle plugin OFF -> transient plugin-status banner pauses on pointerenter and resumes on pointerleave
    root.querySelector('[data-action="toggle-plugin"]')!.click();
    await flushAsync();
    const pausedToast = root.querySelector('[data-role="plugin-status"]')!;
    assert.ok(pausedToast);
    pausedToast.dispatch('pointerenter');
    t.mock.timers.tick(6_000);
    assert.ok(root.querySelector('[data-role="plugin-status"]'), 'hover pauses auto-dismiss');
    root.querySelector('[data-role="plugin-status"]')!.dispatch('pointerleave');
    t.mock.timers.tick(3_999);
    assert.ok(root.querySelector('[data-role="plugin-status"]'));
    t.mock.timers.tick(1);
    assert.equal(root.querySelector('[data-role="plugin-status"]'), null, 'resumed timer dismisses after 4s');

    // 4. Error banner stays past 4s and auto-dismisses at 8s
    failReload = true;
    root.querySelector('[data-action="reload"]')!.click();
    await flushAsync();
    assert.ok(root.querySelector('.banner-error'));
    t.mock.timers.tick(5_000);
    assert.ok(root.querySelector('.banner-error'), 'error banner still visible at 5s');
    t.mock.timers.tick(3_000);
    assert.equal(root.querySelector('.banner-error'), null, 'error banner auto-dismissed at 8s');

    // 5. Corrupt settingsError remains persistent past 10s
    settingsError = 'Corrupt settings.json';
    const refreshing = mounted.refreshAll();
    await flushAsync();
    await refreshing;
    assert.match(root.querySelector('[data-role="plugin-status"]')?.textContent ?? '', /Corrupt settings\.json/);
    t.mock.timers.tick(10_000);
    assert.match(root.querySelector('[data-role="plugin-status"]')?.textContent ?? '', /Corrupt settings\.json/);

    bridge.onteardown?.({} as never, {} as never);
  });

  it('syncs data-display-mode on documentElement from host context', async () => {
    const doc = new FakeDocument();
    const htmlEl = doc.createElement('html');
    htmlEl.setAttribute('data-display-mode', 'stale');
    (doc as unknown as { documentElement: FakeElement }).documentElement = htmlEl;
    const root = doc.createElement('div');

    const bridge: McpAppBridge = {
      connect: async () => {},
      getHostContext: () => ({ displayMode: undefined }),
      getHostCapabilities: () => ({}),
      callServerTool: async (params) => {
        if (params.name === 'bots_list') {
          return jsonRes({ bots: [], pluginEnabled: true, buildId: 'b1', uiBuildId: 'u1' });
        }
        if (params.name === 'bots_check_health') return jsonRes({ statuses: makeFakeHealth() });
        if (params.name === 'bots_run_history') return jsonRes({ runs: [] });
        return jsonRes({});
      },
    };

    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'live' });
    assert.equal(htmlEl.getAttribute('data-display-mode'), null);
    assert.equal(htmlEl.getAttribute('data-inline-capped'), null);

    // Antigravity side pane and global view send displayMode='inline' without containerDimensions.maxHeight
    bridge.onhostcontextchanged?.({ displayMode: 'inline' } as never);
    assert.equal(htmlEl.getAttribute('data-display-mode'), 'inline');
    assert.equal(htmlEl.getAttribute('data-inline-capped'), null);

    // Inline conversation cards carry containerDimensions.maxHeight (auto-resize capped at 800px)
    bridge.onhostcontextchanged?.({ displayMode: 'inline', containerDimensions: { maxHeight: 800 } } as never);
    assert.equal(htmlEl.getAttribute('data-inline-capped'), 'true');

    // Partial updates without containerDimensions preserve data-inline-capped
    bridge.onhostcontextchanged?.({ theme: 'dark' } as never);
    assert.equal(htmlEl.getAttribute('data-inline-capped'), 'true');

    // Fixed-height containerDimensions.height clears data-inline-capped
    bridge.onhostcontextchanged?.({ displayMode: 'inline', containerDimensions: { height: 1200 } } as never);
    assert.equal(htmlEl.getAttribute('data-inline-capped'), null);

    // Explicit non-inline displayMode also clears data-inline-capped
    bridge.onhostcontextchanged?.({ displayMode: 'inline', containerDimensions: { maxHeight: 800 } } as never);
    assert.equal(htmlEl.getAttribute('data-inline-capped'), 'true');
    bridge.onhostcontextchanged?.({ displayMode: 'side' } as never);
    assert.equal(htmlEl.getAttribute('data-display-mode'), 'side');
    assert.equal(htmlEl.getAttribute('data-inline-capped'), null);

    bridge.onteardown?.({} as never, {} as never);
  });

  it('caches agent model catalogs across agent switches and create/edit modals, and preserves cached models when refresh fails', async () => {
    const bots: BotConfig[] = [
      {
        id: 'pi-bot',
        name: 'Pi Reviewer',
        agent: 'pi',
        model: 'pi-v1',
        routingPrompt: 'Review code',
        permissionMode: 'ask',
        enabled: true,
        createdAt: '2026-11-30T00:00:00.000Z',
        updatedAt: '2026-11-30T00:00:00.000Z',
      },
    ];
    const optionCalls: Array<{ agent: string; refresh: boolean }> = [];
    let piVersion = 'v1';
    let initialPiShouldFail = true;
    let nextPiRefreshBehavior: 'ok' | 'error-payload' | 'empty-error' | 'reject' = 'ok';

    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities() {
        return { serverTools: {} };
      },
      getHostContext() {
        return { theme: 'light', locale: 'zh-CN' };
      },
      async callServerTool(params) {
        if (params.name === 'bots_agent_options') {
          const agent = String(params.arguments?.agent ?? 'pi') as 'pi' | 'codex';
          const refresh = Boolean(params.arguments?.refresh);
          optionCalls.push({ agent, refresh });
          await flushMicrotasks();
          if (agent === 'pi' && !refresh && initialPiShouldFail) {
            initialPiShouldFail = false;
            return jsonRes({
              catalogs: [{
                agent: 'pi',
                source: 'pi --list-models',
                models: [],
                supportsReasoningEffort: true,
                supportsSpeedMode: false,
                error: 'initial probe failed',
              }],
            });
          }
          if (agent === 'pi' && refresh) {
            if (nextPiRefreshBehavior === 'reject') {
              throw new Error('network timeout');
            }
            if (nextPiRefreshBehavior === 'error-payload') {
              return jsonRes({
                catalogs: [{
                  agent: 'pi',
                  source: 'pi --list-models',
                  models: [{ id: `pi-${piVersion}`, label: `Pi ${piVersion}` }],
                  supportsReasoningEffort: true,
                  supportsSpeedMode: false,
                  error: 'cli exited 1',
                }],
              });
            }
            if (nextPiRefreshBehavior === 'empty-error') {
              return jsonRes({
                catalogs: [{
                  agent: 'pi',
                  source: 'pi --list-models',
                  models: [{ id: `pi-${piVersion}`, label: `Pi ${piVersion}` }],
                  supportsReasoningEffort: true,
                  supportsSpeedMode: false,
                  error: '',
                }],
              });
            }
          }
          if (agent === 'pi') {
            return jsonRes({
              catalogs: [{
                agent: 'pi',
                source: 'pi --list-models',
                models: [{ id: `pi-${piVersion}`, label: `Pi ${piVersion}` }],
                supportsReasoningEffort: true,
                supportsSpeedMode: false,
              }],
            });
          }
          return jsonRes({
            catalogs: [{
              agent: 'codex',
              source: '~/.codex/models_cache.json',
              models: [{ id: 'codex-v1', label: 'Codex v1' }],
              supportsReasoningEffort: true,
              supportsSpeedMode: true,
            }],
          });
        }
        await flushMicrotasks();
        if (params.name === 'bots_list') return jsonRes({ bots: [...bots] });
        if (params.name === 'bots_check_health') return jsonRes({ statuses: makeFakeHealth() });
        if (params.name === 'bots_run_history') return jsonRes({ runs: [] });
        throw new Error(`Unexpected tool ${params.name}`);
      },
    };

    const doc = new FakeDocument();
    const root = doc.createElement('div');
    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'bots', initialLocale: 'zh' });

    // 1. Open Create Bot (defaults to pi): first fetch fails, does not lock cache so reopening retries automatically
    root.findOne((e) => e.getAttribute('data-action') === 'new-bot')?.click();
    await waitFor(
      () => (root.findOne((e) => e.className.includes('model-control-stack'))?.textContent.includes('initial probe failed') ?? false),
      'initial pi failure rendered',
    );
    assert.deepEqual(optionCalls, [{ agent: 'pi', refresh: false }]);

    root.findOne((e) => e.getAttribute('data-action') === 'cancel-form')?.click();
    root.findOne((e) => e.getAttribute('data-action') === 'new-bot')?.click();
    await waitFor(
      () => Boolean(root.findOne((e) => e.getAttribute('data-action') === 'toggle-model-picker')),
      'pi catalog recovered on reopen without manual refresh',
    );
    assert.deepEqual(optionCalls, [
      { agent: 'pi', refresh: false },
      { agent: 'pi', refresh: false },
    ]);

    // 2. Switch to codex -> fetches codex once
    const agentSel = root.findOne((e) => e.getAttribute('name') === 'agent')!;
    agentSel.value = 'codex';
    agentSel.dispatch('change');
    await waitFor(
      () => (root.findOne((e) => e.className.includes('model-control-stack'))?.textContent.includes('models_cache') ?? false),
      'codex catalog loaded',
    );
    assert.deepEqual(optionCalls, [
      { agent: 'pi', refresh: false },
      { agent: 'pi', refresh: false },
      { agent: 'codex', refresh: false },
    ]);

    // 3. Switch back to pi -> reuses cached pi models without re-fetching (after flushing async ticks)
    const agentSel2 = root.findOne((e) => e.getAttribute('name') === 'agent')!;
    agentSel2.value = 'pi';
    agentSel2.dispatch('change');
    await flushMicrotasks();
    assert.equal(optionCalls.length, 3);
    assert.ok(root.findOne((e) => e.className.includes('model-control-stack'))?.textContent.includes('pi --list-models'));

    // 4. Close Create Bot and open Edit Bot for a pi bot -> still no re-fetch and existing model stays selected
    root.findOne((e) => e.getAttribute('data-action') === 'cancel-form')?.click();
    root.findOne((e) => e.getAttribute('data-action') === 'edit-bot' && e.getAttribute('data-bot-id') === 'pi-bot')?.click();
    await flushMicrotasks();
    assert.equal(optionCalls.length, 3);
    assert.equal(root.findOne((e) => e.getAttribute('name') === 'model')?.value, 'pi-v1');

    // 5. Click Refresh Models with error-payload -> keeps cached pi-v1 models and shows warning hint
    nextPiRefreshBehavior = 'error-payload';
    root.findOne((e) => e.getAttribute('data-action') === 'refresh-agent-options')?.click();
    await waitFor(
      () => Boolean(root.findOne((e) => e.getAttribute('data-role') === 'model-refresh-error')),
      'warning hint shown after refresh error payload',
    );
    assert.equal(optionCalls.length, 4);
    assert.deepEqual(optionCalls[3], { agent: 'pi', refresh: true });
    assert.ok(root.findOne((e) => e.getAttribute('data-role') === 'model-refresh-error')?.textContent.includes('cli exited 1'));
    assert.ok(root.findOne((e) => e.getAttribute('data-action') === 'toggle-model-picker'));

    // 5b. Empty error string (`error: ''`) still shows warning hint instead of pretending refresh succeeded
    nextPiRefreshBehavior = 'empty-error';
    root.findOne((e) => e.getAttribute('data-action') === 'refresh-agent-options')?.click();
    await waitFor(
      () => (root.findOne((e) => e.getAttribute('data-role') === 'model-refresh-error')?.textContent.includes('刷新未返回模型列表') ?? false),
      'warning hint shown after empty refresh error',
    );
    assert.equal(optionCalls.length, 5);

    // 6. Click Refresh Models when RPC rejects -> still keeps cached models and shows warning hint
    nextPiRefreshBehavior = 'reject';
    root.findOne((e) => e.getAttribute('data-action') === 'refresh-agent-options')?.click();
    await waitFor(
      () => (root.findOne((e) => e.getAttribute('data-role') === 'model-refresh-error')?.textContent.includes('network timeout') ?? false),
      'warning hint shown after refresh rejection',
    );
    assert.equal(optionCalls.length, 6);
    assert.ok(root.findOne((e) => e.getAttribute('data-action') === 'toggle-model-picker'));

    // 7. Switching agent away and back clears transient refresh error hint while keeping cached models
    const agentSel3 = root.findOne((e) => e.getAttribute('name') === 'agent')!;
    agentSel3.value = 'codex';
    agentSel3.dispatch('change');
    const agentSel4 = root.findOne((e) => e.getAttribute('name') === 'agent')!;
    agentSel4.value = 'pi';
    agentSel4.dispatch('change');
    await flushMicrotasks();
    assert.equal(root.findOne((e) => e.getAttribute('data-role') === 'model-refresh-error'), undefined);
    assert.equal(optionCalls.length, 6);

    // 8. Click Refresh Models with success -> updates model list to v2
    nextPiRefreshBehavior = 'ok';
    piVersion = 'v2';
    root.findOne((e) => e.getAttribute('data-action') === 'refresh-agent-options')?.click();
    await waitFor(
      () =>
        optionCalls.length === 7 &&
        root.findOne((e) => e.getAttribute('data-action') === 'refresh-agent-options')?.disabled === false,
      'pi refresh completed',
    );
    assert.deepEqual(optionCalls[6], { agent: 'pi', refresh: true });
    assert.equal(root.findOne((e) => e.getAttribute('data-role') === 'model-refresh-error'), undefined);
    root.findOne((e) => e.getAttribute('data-action') === 'toggle-model-picker')?.click();
    assert.ok(
      root.findOne((e) => e.getAttribute('data-action') === 'pick-model' && e.getAttribute('data-model-value') === 'pi-v2'),
      'expected refreshed pi-v2 option in picker',
    );
  });

  it('shows busy feedback, deduplicates concurrent calls, and reports timestamp/banners for health recheck and topbar refresh', async () => {
    const doc = new FakeDocument();
    const root = doc.createElement('div');
    let healthCalls = 0;
    let botsCalls = 0;
    let runsCalls = 0;
    const makeGate = <T>() => {
      let resolve!: (val: T) => void;
      const promise = new Promise<T>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    };
    let pendingHealth = makeGate<ReturnType<typeof jsonRes>>();
    let nextHealthError: string | undefined;
    let nextBotsError: string | undefined;
    let mounted = false;

    const bridge: McpAppBridge = {
      connect: async () => {},
      getHostContext: () => ({ theme: 'light', locale: 'zh-CN' }),
      getHostCapabilities: () => ({}),
      callServerTool: async (params) => {
        if (params.name === 'bots_list') {
          botsCalls += 1;
          if (nextBotsError) throw new Error(nextBotsError);
          return jsonRes({
            bots: [{
              id: 'helper',
              name: 'Helper',
              agent: 'pi',
              permissionMode: 'full',
              enabled: true,
              routingPrompt: 'Assist',
              createdAt: '2026-11-30T00:00:00Z',
              updatedAt: '2026-11-30T00:00:00Z',
            }],
            pluginEnabled: true,
            buildId: 'b1',
            uiBuildId: 'u1',
          });
        }
        if (params.name === 'bots_check_health') {
          healthCalls += 1;
          if (!mounted) {
            return jsonRes({ statuses: makeFakeHealth() });
          }
          if (nextHealthError) {
            return pendingHealth.promise.then(() => {
              throw new Error(nextHealthError);
            });
          }
          return pendingHealth.promise;
        }
        if (params.name === 'bots_run_history') {
          runsCalls += 1;
          return jsonRes({ runs: [] });
        }
        if (params.name === 'bots_set_locale') {
          return jsonRes({ locale: params.arguments?.locale ?? 'zh' });
        }
        throw new Error(`Unexpected tool ${params.name}`);
      },
    };

    const ctrl = await mountManagerApp(root as unknown as HTMLElement, bridge, {
      initialView: 'health',
      initialLocale: 'zh',
    });
    mounted = true;

    // Initial mount stays silent without a refresh banner, while Health records its timestamp
    assert.equal(root.querySelector('[data-role="toast-banner"]'), null);
    assert.match(root.querySelector('[data-role="health-checked-at"]')?.textContent ?? '', /^上次检测 \d{2}:\d{2}:\d{2}$/);
    const initialRefreshBtn = root.querySelector('[data-action="refresh"]')!;
    assert.equal(initialRefreshBtn.disabled, false);
    assert.equal(initialRefreshBtn.textContent, '刷新');

    // 1. Click 「重新检测」 -> disabled + aria-busy + 检测中…, ignores duplicate click
    pendingHealth = makeGate();
    const healthBtn = root.querySelector('[data-action="refresh-health"]')!;
    assert.equal(healthBtn.textContent, '重新检测');
    healthBtn.click();
    const busyHealthBtn = root.querySelector('[data-action="refresh-health"]')!;
    assert.equal(busyHealthBtn.disabled, true);
    assert.equal(busyHealthBtn.getAttribute('aria-busy'), 'true');
    assert.equal(busyHealthBtn.textContent, '检测中…');
    busyHealthBtn.click();
    assert.equal(healthCalls, 2, 'duplicate click while checking must not trigger another bots_check_health');

    pendingHealth.resolve(jsonRes({ statuses: makeFakeHealth() }));
    await waitFor(
      () => root.querySelector('[data-action="refresh-health"]')?.disabled === false,
      'health recheck completes',
    );
    const doneHealthBtn = root.querySelector('[data-action="refresh-health"]')!;
    assert.equal(doneHealthBtn.getAttribute('aria-busy'), null);
    assert.equal(doneHealthBtn.textContent, '重新检测');
    assert.match(root.querySelector('[data-role="health-checked-at"]')?.textContent ?? '', /^上次检测 \d{2}:\d{2}:\d{2}$/);
    const healthToast = root.querySelector('[data-role="toast-banner"]')!;
    assert.ok(healthToast.className.includes('banner-info'));
    assert.match(healthToast.textContent, /^环境检测完成：4\/6 个 CLI 已安装（\d{2}:\d{2}:\d{2}）。/);

    // Locale switch updates both timestamp and completion banner immediately
    await ctrl.setLocale('en');
    assert.match(root.querySelector('[data-role="health-checked-at"]')?.textContent ?? '', /^Last checked \d{2}:\d{2}:\d{2}$/);
    assert.match(
      root.querySelector('[data-role="toast-banner"]')?.textContent ?? '',
      /^Health check complete: 4\/6 CLIs installed \(\d{2}:\d{2}:\d{2}\)\./,
    );
    assert.equal(root.querySelector('[data-action="refresh-health"]')?.textContent, 'Refresh Health');

    // 2. Click 「Refresh」 in topbar -> busy state on both refresh and refresh-health, deduplicates clicks
    pendingHealth = makeGate();
    const prevBotsCalls = botsCalls;
    const prevRunsCalls = runsCalls;
    const prevHealthCalls = healthCalls;
    root.querySelector('[data-action="refresh"]')!.click();
    await waitFor(
      () => healthCalls === prevHealthCalls + 1,
      'manual refresh enters loadHealth',
    );
    const busyRefreshBtn = root.querySelector('[data-action="refresh"]')!;
    assert.equal(busyRefreshBtn.disabled, true);
    assert.equal(busyRefreshBtn.getAttribute('aria-busy'), 'true');
    assert.equal(busyRefreshBtn.textContent, 'Refreshing...');
    assert.equal(root.querySelector('[data-action="refresh-health"]')?.disabled, true);
    assert.equal(root.querySelector('[data-action="refresh-health"]')?.getAttribute('aria-busy'), 'true');
    busyRefreshBtn.click();
    root.querySelector('[data-action="refresh-health"]')?.click();
    assert.equal(botsCalls, prevBotsCalls + 1);
    assert.equal(runsCalls, prevRunsCalls + 1);
    assert.equal(healthCalls, prevHealthCalls + 1);

    pendingHealth.resolve(jsonRes({ statuses: makeFakeHealth() }));
    await waitFor(
      () => root.querySelector('[data-action="refresh"]')?.disabled === false,
      'manual refresh completes',
    );
    assert.equal(root.querySelector('[data-action="refresh"]')?.getAttribute('aria-busy'), null);
    assert.equal(root.querySelector('[data-action="refresh"]')?.textContent, 'Refresh');
    assert.match(root.querySelector('[data-role="toast-banner"]')?.textContent ?? '', /^Refreshed at \d{2}:\d{2}:\d{2}\./);

    // 3. Error paths restore buttons and surface error banners (never overwritten by success)
    pendingHealth = makeGate();
    nextHealthError = 'CLI probe timed out';
    root.querySelector('[data-action="refresh-health"]')!.click();
    pendingHealth.resolve(jsonRes({ statuses: makeFakeHealth() }));
    await waitFor(
      () => root.querySelector('[data-action="refresh-health"]')?.disabled === false,
      'failed health recheck restores button',
    );
    assert.ok(root.querySelector('[data-role="toast-banner"]')?.className.includes('banner-error'));
    assert.match(root.querySelector('[data-role="toast-banner"]')?.textContent ?? '', /CLI probe timed out/);

    nextHealthError = undefined;
    nextBotsError = 'Host disconnected';
    root.querySelector('[data-action="refresh"]')!.click();
    await waitFor(
      () => root.querySelector('[data-action="refresh"]')?.disabled === false,
      'failed topbar refresh restores button',
    );
    assert.ok(root.querySelector('[data-role="toast-banner"]')?.className.includes('banner-error'));
    assert.match(root.querySelector('[data-role="toast-banner"]')?.textContent ?? '', /Host disconnected/);

    bridge.onteardown?.({} as never, {} as never);
  });

  it('renders optical link bridge between telemetry cards and dialogue rows, reusing existing links and animating new ones', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const settle = async () => {
      for (let i = 0; i < 6; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    };
    const origRaf = (globalThis as Record<string, unknown>).requestAnimationFrame;
    (globalThis as Record<string, unknown>).requestAnimationFrame = (cb: () => void) => {
      cb();
      return 1;
    };
    try {
      const doc = Object.assign(new FakeDocument(), {
        createElementNS: (_ns: string, tag: string) => doc.createElement(tag),
      });
      const root = doc.createElement('main');
      root.clientWidth = 1120;

      const makeBox = (left: number, top: number, width: number, height: number) => ({
        left,
        top,
        width,
        height,
        right: left + width,
        bottom: top + height,
      });

      const origCreate = doc.createElement.bind(doc);
      doc.createElement = (tag: string) => {
        const elem = origCreate(tag) as FakeElement & { getBoundingClientRect?: () => ReturnType<typeof makeBox> };
        elem.getBoundingClientRect = () => {
          const cls = elem.className;
          if (cls.includes('flow-workbench-body')) return makeBox(0, 0, 1100, 680);
          if (cls.includes('flow-telemetry-grid')) return makeBox(12, 160, 340, 460);
          if (cls.includes('flow-stream-viewport')) return makeBox(390, 160, 690, 460);
          if (cls.includes('flow-telemetry-card')) {
            const rid = elem.getAttribute('data-run-id');
            return makeBox(16, rid === 'run-be' ? 170 : 320, 326, 136);
          }
          if (cls.includes('flow-terminal-row')) {
            const key = elem.getAttribute('data-event-key') ?? '';
            const idx = key.includes('m3') ? 2 : key.includes('m2') ? 1 : 0;
            return makeBox(424, 175 + idx * 78, 636, 62);
          }
          return makeBox(0, 0, 0, 0);
        };
        return elem;
      };

      const runs: BotRunRecord[] = [
        {
          runId: 'run-be',
          rootRunId: 'tree-bridge',
          callDepth: 0,
          projectId: '/ws/demo',
          botId: 'backend',
          botName: '后端开发',
          agent: 'codex',
          permissionMode: 'full',
          cwd: '/ws/demo',
          task: 'Build API',
          status: 'running',
          exitCode: null,
          output: '',
          commandPreview: 'codex',
          startedAt: '2026-11-30T10:00:00.000Z',
          lastActivityAt: '2026-11-30T10:00:05.000Z',
          telemetry: { totalToolCalls: 1, throughSeq: 1, tools: [], usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200 } },
        },
        {
          runId: 'run-qa',
          rootRunId: 'tree-bridge',
          parentRunId: 'run-be',
          callDepth: 1,
          projectId: '/ws/demo',
          botId: 'reviewer',
          botName: '代码评审专家',
          agent: 'pi',
          permissionMode: 'plan',
          cwd: '/ws/demo',
          task: 'Review API',
          status: 'running',
          exitCode: null,
          output: '',
          commandPreview: 'pi',
          startedAt: '2026-11-30T10:00:02.000Z',
          lastActivityAt: '2026-11-30T10:00:06.000Z',
          telemetry: { totalToolCalls: 1, throughSeq: 1, tools: [], usage: { inputTokens: 800, outputTokens: 150, totalTokens: 950 } },
        },
      ];

      let pollStep = 0;
      const bridge: McpAppBridge = {
        connect: async () => {},
        getHostContext: () => ({ theme: 'light', displayMode: 'fullscreen' }),
        getHostCapabilities: () => ({}),
        callServerTool: async ({ name }) => {
          if (name === 'bots_list') {
            return jsonRes({
              bots: [
                { id: 'backend', name: '后端开发', agent: 'codex', permissionMode: 'full', enabled: true, createdAt: '2026-11-30T00:00:00Z', updatedAt: '2026-11-30T00:00:00Z', routingPrompt: 'backend' },
                { id: 'reviewer', name: '代码评审专家', agent: 'pi', permissionMode: 'plan', enabled: true, createdAt: '2026-11-30T00:01:00Z', updatedAt: '2026-11-30T00:01:00Z', routingPrompt: 'review' },
              ],
            });
          }
          if (name === 'bots_run_history') {
            return jsonRes({
              projects: [{ projectId: '/ws/demo', label: 'demo', activeTreeCount: 1, runningCount: 2, abnormalCount: 0, latestAt: '2026-11-30T10:00:06.000Z' }],
              trees: [{ rootRunId: 'tree-bridge', projectId: '/ws/demo', botId: 'backend', botName: '后端开发', totalRuns: 2, runningCount: 2, completedCount: 0, abnormalCount: 0, cancelledCount: 0, startedAt: '2026-11-30T10:00:00.000Z', lastActivityAt: '2026-11-30T10:00:06.000Z' }],
              runs,
            });
          }
          if (name === 'bots_run_events') {
            if (pollStep === 0) {
              return jsonRes({
                streams: [
                  {
                    runId: 'run-be',
                    nextSeq: 1,
                    hasMore: false,
                    events: [{ seq: 1, runId: 'run-be', botId: 'backend', botName: '后端开发', at: '2026-11-30T10:00:03.000Z', kind: 'message', messageId: 'm1', text: '接口已实现' }],
                  },
                  {
                    runId: 'run-qa',
                    nextSeq: 1,
                    hasMore: false,
                    events: [{ seq: 1, runId: 'run-qa', botId: 'reviewer', botName: '代码评审专家', at: '2026-11-30T10:00:04.000Z', kind: 'message', messageId: 'm2', text: '正在审查鉴权' }],
                  },
                ],
              });
            }
            return jsonRes({
              streams: [
                {
                  runId: 'run-qa',
                  nextSeq: 2,
                  hasMore: false,
                  events: [{ seq: 2, runId: 'run-qa', botId: 'reviewer', botName: '代码评审专家', at: '2026-11-30T10:00:08.000Z', kind: 'handoff', messageId: 'm3', text: '评审通过' }],
                },
              ],
            });
          }
          return jsonRes({});
        },
      };

      await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'live', initialLocale: 'zh' });
      await settle();

      const telCards = root.findAll((el) => el.className.startsWith('flow-telemetry-card'));
      assert.equal(telCards.length, 2);
      assert.ok(telCards[0].querySelector('.tc-link-port'), 'Telemetry card renders optical link port');

      const rowsBefore = root.querySelectorAll('.flow-terminal-row');
      assert.equal(rowsBefore.length, 2);
      assert.equal(rowsBefore[0].getAttribute('data-run-id'), 'run-be');
      assert.equal(rowsBefore[1].getAttribute('data-run-id'), 'run-qa');

      const svg = root.querySelector('.flow-link-bridge')!;
      assert.ok(svg, 'Workbench mounts SVG link bridge');
      assert.equal(svg.getAttribute('data-active'), 'true');
      const linksGroup = svg.querySelector('.flow-bridge-links')!;
      assert.equal(linksGroup.children.length, 2);
      const firstLink = linksGroup.children[0] as FakeElement;
      const secondLink = linksGroup.children[1] as FakeElement;
      assert.ok((firstLink.getAttribute('class') ?? '').includes('is-entering'));

      // Allow initial entrance animations to settle
      t.mock.timers.tick(1_200);
      assert.ok(!(firstLink.getAttribute('class') ?? '').includes('is-entering'));

      // Poll with a brand new dialogue event from run-qa -> spawns 3rd link with is-entering while reusing existing 2 links
      pollStep = 1;
      t.mock.timers.tick(4_000);
      await settle();

      assert.equal(linksGroup.children.length, 3);
      assert.equal(linksGroup.children[0], firstLink, 'Reuses existing link group in place');
      assert.equal(linksGroup.children[1], secondLink, 'Reuses second existing link group in place');
      assert.ok(!(firstLink.getAttribute('class') ?? '').includes('is-entering'), 'Existing link does not replay entrance animation');
      const thirdLink = linksGroup.children[2] as FakeElement;
      assert.ok((thirdLink.getAttribute('class') ?? '').includes('is-entering'), 'New dialogue event triggers link entrance animation');
      assert.ok((thirdLink.getAttribute('class') ?? '').includes('is-latest'), 'New dialogue link becomes latest for its run');

      bridge.onteardown?.({} as never, {} as never);
    } finally {
      (globalThis as Record<string, unknown>).requestAnimationFrame = origRaf;
    }
  });

  it('aborts Quick Test polling on close without blocking slots or rebuilding live DOM across views', async () => {
    const bots: BotConfig[] = [
      {
        id: 'web-bot',
        name: 'Web Bot',
        agent: 'pi',
        routingPrompt: 'web',
        permissionMode: 'full',
        enabled: true,
        createdAt: '2026-11-27T00:00:00.000Z',
        updatedAt: '2026-11-27T00:00:00.000Z',
      },
    ];
    let pollSignal: AbortSignal | undefined;
    let pollWaitMs: number | undefined;
    let pollRelease: (() => void) | undefined;
    let pollCount = 0;

    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities() {
        return { serverTools: {} };
      },
      getHostContext() {
        return { theme: 'light' };
      },
      async callServerTool(params, options) {
        if (params.name === 'bots_list') return jsonRes({ bots });
        if (params.name === 'bots_check_health') return jsonRes({ statuses: makeFakeHealth() });
        if (params.name === 'bots_run_history' && !params.arguments?.runId) return jsonRes({ runs: [] });
        if (params.name === 'bots_run_events') return jsonRes({ events: [], headSeq: 0, total: 0 });
        if (params.name === 'bots_test_dispatch') {
          return jsonRes({
            runId: 'run-abort-test',
            botId: 'web-bot',
            agent: 'pi',
            permissionMode: 'full',
            executedBy: 'external_cli',
            status: 'running',
            exitCode: null,
            output: 'running',
            durationMs: 100,
            enforcementNote: 'pi:full',
          });
        }
        if (params.name === 'bots_run_history' && params.arguments?.runId === 'run-abort-test') {
          pollCount += 1;
          pollSignal = options?.signal;
          pollWaitMs = params.arguments?.waitMs as number | undefined;
          return await new Promise((resolve) => {
            pollRelease = () => resolve(jsonRes({
              runs: [
                {
                  runId: 'run-abort-test',
                  botId: 'web-bot',
                  botName: 'Web Bot',
                  agent: 'pi',
                  permissionMode: 'full',
                  cwd: '/tmp',
                  task: 'Slow task',
                  status: 'running',
                  exitCode: null,
                  output: '',
                  commandPreview: 'pi -p Slow task',
                  enforcementNote: 'pi:full',
                  startedAt: '2026-11-27T00:00:00.000Z',
                },
              ],
            }));
            options?.signal?.addEventListener('abort', () => {
              const err = new Error('Aborted');
              err.name = 'AbortError';
              resolve(jsonRes({ runs: [] }));
            }, { once: true });
          });
        }
        throw new Error(`Unexpected tool ${params.name}`);
      },
    };

    const doc = new FakeDocument();
    const root = doc.createElement('div');
    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'bots' });

    // 1. Switch to Live view mid-poll -> Quick Test poll completion must not rebuild live-panel DOM
    root.findOne((e) => e.getAttribute('data-action') === 'test-bot' && e.getAttribute('data-bot-id') === 'web-bot')?.click();
    const testForm = root.findOne((e) => e.getAttribute('data-role') === 'test-form')!;
    const taskInp = testForm.findOne((e) => e.getAttribute('name') === 'testTask')!;
    taskInp.value = 'Slow task';
    taskInp.dispatch('input');
    testForm.dispatch('submit');

    await waitFor(() => pollCount === 1, 'first Quick Test poll started');
    assert.equal(pollWaitMs, 4_000);
    assert.ok(pollSignal);

    root.findOne((e) => e.getAttribute('data-tab') === 'live')?.click();
    await waitFor(() => Boolean(root.findOne((e) => e.className.includes('live-view'))), 'live view mounted');
    const livePanelBefore = root.findOne((e) => e.className.includes('live-view'));

    pollRelease?.();
    await waitFor(() => pollCount === 2, 'second Quick Test poll started while on live view');
    const livePanelAfter = root.findOne((e) => e.className.includes('live-view'));
    assert.equal(livePanelAfter, livePanelBefore, 'Quick Test poll must not rebuild Live DOM while on live tab');

    // 2. Switch back to Bots view and close test runner -> AbortSignal fires immediately and polling stops
    root.findOne((e) => e.getAttribute('data-tab') === 'bots')?.click();
    root.findOne((e) => e.getAttribute('data-action') === 'close-test')?.click();
    assert.equal(pollSignal?.aborted, true);
    await flushMicrotasks();
    assert.equal(pollCount, 2);

    bridge.onteardown?.({} as never, {} as never);
  });

  it('keeps form DOM and Chinese IME state intact on background re-renders and defers async catalog rebuild until compositionend', async (t) => {
    const settle = async () => {
      for (let i = 0; i < 8; i += 1) await Promise.resolve();
    };
    const bots: BotConfig[] = [
      {
        id: 'web-bot',
        name: 'Web Bot',
        agent: 'pi',
        routingPrompt: 'web',
        permissionMode: 'full',
        enabled: true,
        createdAt: '2026-11-27T00:00:00.000Z',
        updatedAt: '2026-11-27T00:00:00.000Z',
      },
    ];
    let resolveCatalog!: (val: AppCallToolResult) => void;
    let catalogMode: 'immediate' | 'deferred' = 'immediate';

    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities() {
        return { serverTools: {} };
      },
      getHostContext() {
        return { theme: 'light', locale: 'zh' };
      },
      async callServerTool(params) {
        if (params.name === 'bots_list') return jsonRes({ bots });
        if (params.name === 'bots_check_health') return jsonRes({ statuses: makeFakeHealth() });
        if (params.name === 'bots_update') {
          return jsonRes({ bot: { ...bots[0], enabled: false } });
        }
        if (params.name === 'bots_agent_options') {
          if (catalogMode === 'deferred') {
            return await new Promise<AppCallToolResult>((resolve) => {
              resolveCatalog = resolve;
            });
          }
          return jsonRes({
            catalogs: [
              {
                agent: 'pi',
                source: 'pi --list-models',
                models: [{ id: 'cursor/grok-4.7', label: 'grok-4.7' }],
                supportsReasoningEffort: false,
                supportsSpeedMode: false,
              },
            ],
          });
        }
        throw new Error(`Unexpected tool ${params.name}`);
      },
    };

    const doc = new FakeDocument();
    const root = doc.createElement('div');
    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'bots' });

    // Enable mock timers before triggering the toast banner so its 4s auto-dismiss timer is mocked
    t.mock.timers.enable({ apis: ['setTimeout'] });
    root.findOne((e) => e.getAttribute('data-action') === 'toggle-bot' && e.getAttribute('data-bot-id') === 'web-bot')?.click();
    await settle();
    assert.ok(root.findOne((e) => e.getAttribute('data-role') === 'toast-banner'), 'toast banner shown');

    root.findOne((e) => e.getAttribute('data-action') === 'new-bot')?.click();
    await settle();
    assert.ok(root.findOne((e) => e.getAttribute('data-action') === 'toggle-model-picker'), 'catalog ready');

    root.findOne((e) => e.getAttribute('data-action') === 'toggle-model-picker')?.click();
    const formBefore = root.findOne((e) => e.getAttribute('data-role') === 'bot-form')!;
    const searchInput = root.findOne((e) => e.getAttribute('data-role') === 'model-search')!;
    searchInput.dispatch('compositionstart');
    searchInput.value = 'zhong wen';

    // Banner auto-dismiss triggers render() -> must NOT replace form DOM or reset modelSearchComposing
    t.mock.timers.tick(4_500);
    await settle();
    assert.equal(root.findOne((e) => e.getAttribute('data-role') === 'toast-banner'), undefined);
    const formAfterBanner = root.findOne((e) => e.getAttribute('data-role') === 'bot-form')!;
    assert.equal(formAfterBanner, formBefore, 'background banner dismiss must not rebuild form DOM');
    const imeEnter = searchInput.dispatch('keydown', { key: 'Enter', isComposing: false, keyCode: 13 });
    assert.equal(imeEnter.defaultPrevented, false, 'modelSearchComposing must remain true across background render');
    assert.ok(root.findOne((e) => e.getAttribute('data-role') === 'model-picker-popover'));

    // Async catalog refresh completing while composing must defer rebuild until compositionend
    catalogMode = 'deferred';
    searchInput.dispatch('compositionend');
    root.findOne((e) => e.getAttribute('data-action') === 'refresh-agent-options')?.click();
    await settle();
    root.findOne((e) => e.getAttribute('data-action') === 'toggle-model-picker')?.click();
    const activeSearch = root.findOne((e) => e.getAttribute('data-role') === 'model-search')!;
    activeSearch.dispatch('compositionstart');
    const formBeforeCatalog = root.findOne((e) => e.getAttribute('data-role') === 'bot-form')!;

    resolveCatalog(jsonRes({
      catalogs: [
        {
          agent: 'pi',
          source: 'pi --list-models',
          models: [{ id: 'cursor/grok-4.8', label: 'grok-4.8' }],
          supportsReasoningEffort: false,
          supportsSpeedMode: false,
        },
      ],
    }));
    await settle();
    assert.equal(root.findOne((e) => e.getAttribute('data-role') === 'bot-form'), formBeforeCatalog, 'catalog completion deferred while composing');

    activeSearch.dispatch('compositionend');
    await settle();
    const formNow = root.findOne((e) => e.getAttribute('data-role') === 'bot-form');
    assert.ok(formNow && formNow !== formBeforeCatalog, 'deferred catalog sync flushed on compositionend');

    bridge.onteardown?.({} as never, {} as never);
  });

  it('supports cancel run/tree, retry run, and runtime diagnostics + GC actions from UI views', async () => {
    const bots: BotConfig[] = [
      {
        id: 'worker-a',
        name: 'Worker A',
        agent: 'pi',
        routingPrompt: 'worker',
        permissionMode: 'plan',
        enabled: true,
        createdAt: '2026-11-30T00:00:00.000Z',
        updatedAt: '2026-11-30T00:00:00.000Z',
      },
    ];
    let runs: BotRunRecord[] = [
      {
        runId: 'run-live-parent',
        botId: 'worker-a',
        botName: 'Worker A',
        agent: 'pi',
        permissionMode: 'plan',
        cwd: '/tmp/proj',
        task: 'Parent job',
        status: 'running',
        exitCode: null,
        output: '',
        commandPreview: 'pi -p',
        startedAt: '2026-11-30T01:00:00.000Z',
      },
      {
        runId: 'run-live-child',
        botId: 'worker-a',
        botName: 'Worker A',
        agent: 'pi',
        permissionMode: 'plan',
        cwd: '/tmp/proj',
        task: 'Child job',
        status: 'running',
        exitCode: null,
        output: '',
        commandPreview: 'pi -p',
        startedAt: '2026-11-30T01:00:05.000Z',
        parentRunId: 'run-live-parent',
        rootRunId: 'run-live-parent',
      },
      {
        runId: 'run-failed-1',
        botId: 'worker-a',
        botName: 'Worker A',
        agent: 'pi',
        permissionMode: 'plan',
        cwd: '/tmp/proj',
        task: 'Fix failing test',
        status: 'failed',
        exitCode: 1,
        output: '',
        error: 'rate limit',
        commandPreview: 'pi -p',
        startedAt: '2026-11-30T00:50:00.000Z',
      },
    ];

    const toolCalls: Array<{ name: string; args: Record<string, unknown> | undefined }> = [];
    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities() {
        return { serverTools: {} };
      },
      getHostContext() {
        return { theme: 'light', locale: 'zh' };
      },
      async callServerTool(params) {
        toolCalls.push({ name: params.name, args: params.arguments });
        if (params.name === 'bots_list') return jsonRes({ bots });
        if (params.name === 'bots_check_health') return jsonRes({ statuses: makeFakeHealth() });
        if (params.name === 'bots_run_history') return jsonRes({ runs });
        if (params.name === 'bots_run_events') return jsonRes({ streams: [] });
        if (params.name === 'bots_cancel_run') {
          const targetId = String(params.arguments?.runId ?? '');
          const cascade = Boolean(params.arguments?.cascade);
          runs = runs.map((r) => (
            r.runId === targetId || (cascade && (r.rootRunId ?? r.runId) === 'run-live-parent')
              ? { ...r, status: 'cancelled' as const }
              : r
          ));
          return jsonRes({
            cancelled: true,
            cascade,
            runId: targetId,
            rootRunId: 'run-live-parent',
            cancelledRunIds: cascade ? ['run-live-parent', 'run-live-child'] : [targetId],
          });
        }
        if (params.name === 'bots_retry_run') {
          return jsonRes({
            runId: 'run-retried-2',
            botId: 'worker-a',
            agent: 'pi',
            permissionMode: 'plan',
            executedBy: 'external_cli',
            status: 'running',
            exitCode: null,
            output: '',
            durationMs: 10,
            enforcementNote: 'pi:plan',
            retriedFromRunId: params.arguments?.runId,
          });
        }
        if (params.name === 'bots_diagnose') {
          const runGc = Boolean(params.arguments?.runGc);
          return jsonRes({
            runtime: {
              pid: 12345,
              nodeVersion: 'v24.0.0',
              platform: 'darwin',
              uptimeSec: 90,
              loadedBuildId: 'abcdef1234567890',
              loadedUiBuildId: 'ui123456',
              loadedAt: '2026-11-30T01:00:00.000Z',
              needsReload: false,
              serverRestartNeeded: false,
            },
            store: {
              dataDir: '/tmp/data',
              pluginEnabled: true,
              lock: { exists: false, stale: false },
            },
            summary: {
              botCount: 1,
              enabledBotCount: 1,
              totalRuns: runs.length,
              activeInProcessCount: 0,
              runningOnDiskCount: 0,
              deadRunningCount: 0,
            },
            gc: {
              executed: runGc,
              removedOutputs: runGc ? 2 : 2,
              removedEvents: 1,
              removedHookStates: 0,
              freedBytes: 512,
              remainingBytes: 1024,
            },
            issues: runGc ? [] : [{ severity: 'warn', code: 'reclaimable_disk_files', message: '3 orphan files' }],
          });
        }
        throw new Error(`Unexpected tool ${params.name}`);
      },
    };

    const doc = new FakeDocument();
    const root = doc.createElement('div');
    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'live', initialLocale: 'zh' });
    await waitFor(() => Boolean(root.findOne((e) => e.getAttribute('data-run-id') === 'run-live-parent')), 'live nodes mounted');

    // 1. Live node popover shows Cancel Run and Cancel Tree when >1 running node in tree
    root.findOne((e) => e.className.includes('flow-node') && e.getAttribute('data-run-id') === 'run-live-parent')?.click();
    await waitFor(() => Boolean(root.findOne((e) => e.getAttribute('data-action') === 'cancel-tree')), 'cancel-tree button rendered');
    root.findOne((e) => e.getAttribute('data-action') === 'cancel-tree')?.click();
    await waitFor(() => toolCalls.some((c) => c.name === 'bots_cancel_run' && c.args?.cascade === true), 'cancel-tree called');

    // 2. Runs view renders Retry button for failed run and calls bots_retry_run
    root.findOne((e) => e.getAttribute('data-tab') === 'runs')?.click();
    await waitFor(() => Boolean(root.findOne((e) => e.getAttribute('data-action') === 'retry-run' && e.getAttribute('data-run-id') === 'run-failed-1')), 'retry button rendered');
    root.findOne((e) => e.getAttribute('data-action') === 'retry-run' && e.getAttribute('data-run-id') === 'run-failed-1')?.click();
    await waitFor(() => toolCalls.some((c) => c.name === 'bots_retry_run' && c.args?.runId === 'run-failed-1'), 'retry-run called');

    // 3. Health view renders Diagnose panel and Clean Orphan Files button
    root.findOne((e) => e.getAttribute('data-tab') === 'health')?.click();
    await waitFor(() => Boolean(root.findOne((e) => e.getAttribute('data-action') === 'run-diagnose')), 'diagnose button rendered');
    root.findOne((e) => e.getAttribute('data-action') === 'run-diagnose')?.click();
    await waitFor(() => Boolean(root.findOne((e) => e.getAttribute('data-role') === 'diagnostics-panel')), 'diagnostics panel rendered');
    assert.ok(root.findOne((e) => e.getAttribute('data-role') === 'diagnostics-panel')?.textContent.includes('12345'));

    root.findOne((e) => e.getAttribute('data-action') === 'run-gc')?.click();
    await waitFor(() => toolCalls.some((c) => c.name === 'bots_diagnose' && c.args?.runGc === true), 'bots_diagnose(runGc:true) called');

    bridge.onteardown?.({} as never, {} as never);
  });

  it('pins terminal historical overview tree across 4s polls, throttles synced bots_run_events, and clears stream state on tree change', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const settle = async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    };
    const oldRun: BotRunRecord = {
      runId: 'hist-old',
      botId: 'worker-a',
      botName: 'Worker A',
      agent: 'pi',
      permissionMode: 'plan',
      cwd: '/tmp/proj-x',
      projectId: '/tmp/proj-x',
      task: 'Old job',
      status: 'completed',
      exitCode: 0,
      output: 'old ok',
      commandPreview: 'pi -p',
      startedAt: '2026-11-30T01:00:00.000Z',
      finishedAt: '2026-11-30T01:00:10.000Z',
      telemetry: { throughSeq: 2, totalToolCalls: 0, tools: [] },
    };
    const newRun: BotRunRecord = {
      ...oldRun,
      runId: 'curr-new',
      task: 'New job',
      status: 'running',
      finishedAt: undefined,
      startedAt: '2026-11-30T02:00:00.000Z',
      telemetry: { throughSeq: 1, totalToolCalls: 0, tools: [] },
    };
    let rows: BotRunRecord[] = [oldRun, newRun];
    let runEventsCalls = 0;

    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities: () => ({ serverTools: {} }),
      getHostContext: () => ({ theme: 'light', locale: 'en' }),
      async callServerTool({ name, arguments: args = {} }) {
        if (name === 'bots_list') return jsonRes({ bots: [] });
        if (name === 'bots_check_health') return jsonRes({ statuses: [] });
        if (name === 'bots_run_events') {
          runEventsCalls += 1;
          const rid = String(args.rootRunId);
          return jsonRes({
            rootRunId: rid,
            streams: [
              {
                runId: rid,
                events: [
                  { seq: 1, at: '2026-11-30T01:00:01.000Z', runId: rid, botId: 'worker-a', botName: 'Worker A', kind: 'task', text: `Task ${rid}` },
                  ...(rid === 'hist-old'
                    ? [{ seq: 2, at: '2026-11-30T01:00:02.000Z', runId: rid, botId: 'worker-a', botName: 'Worker A', kind: 'message', text: 'Old answer' }]
                    : []),
                ],
                nextSeq: rid === 'hist-old' ? 2 : 1,
                earliestSeq: 1,
                hasMore: false,
              },
            ],
          });
        }
        const trees = buildRunTrees(rows);
        return jsonRes({
          projects: summarizeProjects(trees),
          trees,
          runs: args.rootRunId ? rows.filter((r) => r.runId === args.rootRunId) : rows,
        });
      },
    };

    const doc = new FakeDocument();
    const root = doc.createElement('div');
    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'live', initialLocale: 'en' });
    await settle();

    // Switch to All Projects and open historical tree hist-old
    root.querySelector('[data-live-focus="__all__"]')!.click();
    await settle();
    root.querySelector('[data-root-run-id="hist-old"]')!.click();
    await settle();
    assert.ok(root.querySelector('[data-run-id="hist-old"]'), 'historical tree hist-old displayed');
    const callsAfterOpen = runEventsCalls;

    // 4s poll ticks: hist-old stays pinned and synced terminal tree does not re-fetch bots_run_events
    t.mock.timers.tick(4_000);
    await settle();
    assert.ok(root.querySelector('[data-run-id="hist-old"]'), 'hist-old remains pinned across 4s poll');
    assert.equal(runEventsCalls, callsAfterOpen, 'settled tree skips redundant bots_run_events RPCs');

    t.mock.timers.tick(4_000);
    await settle();
    assert.ok(root.querySelector('[data-run-id="hist-old"]'), 'hist-old remains pinned across second 4s poll');
    assert.equal(runEventsCalls, callsAfterOpen);

    // Re-clicking the project pill clears overview lock and resumes following curr-new, clearing old stream events
    root.querySelector('[data-live-focus="/tmp/proj-x"]')!.click();
    await settle();
    assert.ok(root.querySelector('[data-run-id="curr-new"]'));
    assert.equal(root.textContent.includes('Old answer'), false, 'old tree stream events cleared on switch');

    bridge.onteardown?.({} as never, {} as never);
  });

  it('exposes allowedPeerIds, idleTimeoutMs, preflight warnings in bot form, and includeFullOutput hydration in runs', async () => {
    const bots: BotConfig[] = [
      {
        id: 'peer-target',
        name: 'Peer Target',
        agent: 'codex',
        routingPrompt: 'peer',
        permissionMode: 'full',
        enabled: true,
        createdAt: '2026-11-30T00:00:00.000Z',
        updatedAt: '2026-11-30T00:00:00.000Z',
      },
    ];
    let createdPayload: Record<string, unknown> | undefined;
    let loadedFull = false;
    const truncatedRun: BotRunRecord = {
      runId: 'run-trunc-1',
      botId: 'peer-target',
      botName: 'Peer Target',
      agent: 'codex',
      permissionMode: 'full',
      cwd: '/tmp/ws',
      task: 'Big output',
      status: 'completed',
      exitCode: 0,
      output: 'Short summary',
      outputRef: { runId: 'run-trunc-1', path: '/tmp/run-trunc-1.txt', bytes: 4096, truncated: true },
      commandPreview: 'codex exec',
      startedAt: '2026-11-30T01:00:00.000Z',
    };

    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities: () => ({ serverTools: {} }),
      getHostContext: () => ({ theme: 'light', locale: 'en' }),
      async callServerTool({ name, arguments: args = {} }) {
        if (name === 'bots_list') return jsonRes({ bots });
        if (name === 'bots_check_health') return jsonRes({ statuses: makeFakeHealth() });
        if (name === 'bots_agent_options') {
          return jsonRes({
            catalogs: [{ agent: String(args.agent ?? 'pi'), source: 'stub', models: [], supportsReasoningEffort: false, supportsSpeedMode: false }],
          });
        }
        if (name === 'bots_create') {
          createdPayload = args;
          const created: BotConfig = {
            id: 'new-bot',
            name: String(args.name),
            agent: args.agent as BotConfig['agent'],
            permissionMode: args.permissionMode as BotConfig['permissionMode'],
            routingPrompt: String(args.routingPrompt),
            idleTimeoutMs: args.idleTimeoutMs as number | undefined,
            allowedPeerIds: args.allowedPeerIds as string[] | undefined,
            enabled: true,
            createdAt: '2026-11-30T01:00:00.000Z',
            updatedAt: '2026-11-30T01:00:00.000Z',
          };
          bots.push(created);
          return jsonRes({ bot: created });
        }
        if (name === 'bots_run_history') {
          if (args.includeFullOutput && args.runId === 'run-trunc-1') {
            loadedFull = true;
            return jsonRes({ runs: [{ ...truncatedRun, output: 'FULL_DISK_OUTPUT_LINE_999' }] });
          }
          return jsonRes({ runs: [truncatedRun] });
        }
        throw new Error(`Unexpected tool ${name}`);
      },
    };

    const doc = new FakeDocument();
    const root = doc.createElement('div');
    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'bots', initialLocale: 'en' });

    root.findOne((e) => e.getAttribute('data-action') === 'new-bot')?.click();
    await flushMicrotasks();

    const form = root.findOne((e) => e.getAttribute('data-role') === 'bot-form')!;
    const agentSel = form.findOne((e) => e.getAttribute('name') === 'agent')!;
    agentSel.value = 'antigravity';
    agentSel.dispatch('change');
    await flushMicrotasks();

    const permSel = root.findOne((e) => e.getAttribute('name') === 'permissionMode')!;
    permSel.value = 'plan';
    permSel.dispatch('change');

    const peersInp = root.findOne((e) => e.getAttribute('name') === 'allowedPeerIds')!;
    peersInp.value = 'peer-target';
    peersInp.dispatch('input');

    // Preflight warning box appears live for antigravity:plan + allowedPeerIds
    const preflightBox = root.findOne((e) => e.getAttribute('data-role') === 'form-preflight-warnings');
    assert.ok(preflightBox && preflightBox.textContent.includes('allowedPeerIds'));

    const nameInp = root.findOne((e) => e.getAttribute('name') === 'name')!;
    nameInp.value = 'New Bot';
    nameInp.dispatch('input');
    const routingInp = root.findOne((e) => e.getAttribute('name') === 'routingPrompt')!;
    routingInp.value = 'route tasks';
    routingInp.dispatch('input');
    const idleInp = root.findOne((e) => e.getAttribute('name') === 'idleTimeoutMs')!;
    idleInp.value = '45000';
    idleInp.dispatch('input');

    // Validate bad peer ID rejection first
    peersInp.value = 'INVALID_ID';
    peersInp.dispatch('input');
    root.findOne((e) => e.getAttribute('data-role') === 'bot-form')!.dispatch('submit');
    await flushMicrotasks();
    assert.ok(root.findOne((e) => e.className.includes('form-error')));

    // Submit valid values
    const peersInp2 = root.findOne((e) => e.getAttribute('name') === 'allowedPeerIds')!;
    peersInp2.value = 'peer-target';
    peersInp2.dispatch('input');
    root.findOne((e) => e.getAttribute('data-role') === 'bot-form')!.dispatch('submit');
    await waitFor(() => Boolean(createdPayload), 'bot created with idleTimeoutMs & allowedPeerIds');
    assert.equal(createdPayload?.idleTimeoutMs, 45_000);
    assert.deepEqual(createdPayload?.allowedPeerIds, ['peer-target']);

    // Runs view includeFullOutput button hydrates full output (including <=8KiB runs compacted by handoff)
    truncatedRun.handoff = {
      status: 'done',
      summary: 'Compact handoff summary',
      artifacts: [],
      evidence: [],
      source: 'mcp_tool',
    };
    truncatedRun.outputRef = { runId: 'run-trunc-1', path: '/tmp/run-trunc-1.txt', bytes: 512, truncated: false };
    root.findOne((e) => e.getAttribute('data-tab') === 'runs')?.click();
    await waitFor(() => Boolean(root.findOne((e) => e.getAttribute('data-action') === 'load-full-output')), 'full output button shown');
    root.findOne((e) => e.getAttribute('data-action') === 'load-full-output')?.click();
    await waitFor(() => loadedFull && root.textContent.includes('FULL_DISK_OUTPUT_LINE_999'), 'full output hydrated');

    // Also verify Live node popover shows hydrated output and load-full-output button even when run.handoff is present.
    root.findOne((e) => e.getAttribute('data-tab') === 'live')?.click();
    await waitFor(() => Boolean(root.findOne((e) => e.getAttribute('data-node-id') === 'run-trunc-1')), 'live node rendered');
    root.findOne((e) => e.getAttribute('data-node-id') === 'run-trunc-1')?.querySelector('.flow-node-card')?.click();
    await waitFor(
      () => (root.querySelector('.flow-node-popover')?.textContent ?? '').includes('FULL_DISK_OUTPUT_LINE_999'),
      'live popover renders hydrated full output alongside handoff',
    );
    bridge.onteardown?.({} as never, {} as never);
  });

  it('tracks stream scroll position per active stream filter tab instead of locking initial __all__', async () => {
    const runs: BotRunRecord[] = [
      {
        runId: 'run-tab-1',
        botId: 'worker-a',
        botName: 'Worker A',
        agent: 'pi',
        permissionMode: 'plan',
        cwd: '/tmp/ws',
        projectId: '/tmp/ws',
        task: 'Task 1',
        status: 'completed',
        exitCode: 0,
        output: 'ok',
        commandPreview: 'pi -p',
        startedAt: '2026-11-30T01:00:00.000Z',
        telemetry: { throughSeq: 1, totalToolCalls: 0, tools: [] },
      },
    ];
    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities: () => ({ serverTools: {} }),
      getHostContext: () => ({ theme: 'light', locale: 'en' }),
      async callServerTool({ name }) {
        if (name === 'bots_list') return jsonRes({ bots: [] });
        if (name === 'bots_check_health') return jsonRes({ statuses: [] });
        if (name === 'bots_run_events') {
          return jsonRes({
            rootRunId: 'run-tab-1',
            streams: [{
              runId: 'run-tab-1',
              events: [{ seq: 1, at: '2026-11-30T01:00:01.000Z', runId: 'run-tab-1', botId: 'worker-a', botName: 'Worker A', kind: 'message', text: 'msg' }],
              nextSeq: 1,
              hasMore: false,
            }],
          });
        }
        const trees = buildRunTrees(runs);
        return jsonRes({ projects: summarizeProjects(trees), trees, runs });
      },
    };
    const doc = new FakeDocument();
    const root = doc.createElement('div');
    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'live', initialLocale: 'en' });
    try {
      const findTabCard = () =>
        root.findOne((el) => el.className.includes('flow-telemetry-card') && el.getAttribute('data-run-id') === 'run-tab-1');
      await waitFor(() => Boolean(findTabCard()), 'telemetry card mounted');
      assert.equal(root.querySelector('.flow-stream-tabs'), null, 'agent filter tabs bar must be removed');
      assert.equal(root.querySelector('[data-live-focus="stream-tab:all"]'), null);

      const vp = root.querySelector('.flow-stream-viewport')!;
      assert.ok(vp, 'stream viewport mounted');
      (vp as unknown as { scrollHeight: number; clientHeight: number; scrollTop: number }).scrollHeight = 1000;
      (vp as unknown as { clientHeight: number }).clientHeight = 200;
      (vp as unknown as { scrollTop: number }).scrollTop = 120;
      vp.dispatch('scroll');

      findTabCard()!.click();
      (vp as unknown as { scrollTop: number }).scrollTop = 480;
      vp.dispatch('scroll');

      // Clicking outside unpins filter back to all agents -> resumes auto-follow and jumps to latest bottom
      doc.dispatch('click', { target: vp });
      assert.equal((vp as unknown as { scrollTop: number }).scrollTop, 1000);
      assert.equal(root.querySelector('[data-live-focus="stream-autofollow"]')?.getAttribute('aria-pressed'), 'true');
      assert.equal(findTabCard()!.getAttribute('data-spotlight-locked'), 'false');

      // When auto-follow is paused, re-selecting the pinned card restores its own per-agent saved scrollTop (480)
      root.querySelector('[data-live-focus="stream-autofollow"]')!.click();
      findTabCard()!.click();
      assert.equal((vp as unknown as { scrollTop: number }).scrollTop, 480);
    } finally {
      bridge.onteardown?.({} as never, {} as never);
    }
  });

  it('renders TaskSlot epoch, CoW merge status, superseded badges, and triggers hot_swap_slot from topology popover', async () => {
    const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];
    const bots = [
      {
        id: 'codex-impl',
        name: 'Codex Impl',
        agent: 'codex',
        permissionMode: 'full',
        routingPrompt: 'Implement feature',
        enabled: true,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
      {
        id: 'pi-backup',
        name: 'Pi Backup',
        agent: 'pi',
        permissionMode: 'full',
        routingPrompt: 'Fallback worker',
        enabled: true,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ];
    let runs: BotRunRecord[] = [
      {
        runId: 'run-ep1',
        botId: 'codex-impl',
        botName: 'Codex Impl',
        agent: 'codex',
        permissionMode: 'full',
        cwd: '/tmp/ws-cow',
        projectId: '/tmp/ws-cow',
        task: 'Implement API',
        status: 'cancelled',
        exitCode: null,
        output: 'Superseded',
        commandPreview: 'codex exec',
        startedAt: '2026-12-01T01:00:00.000Z',
        finishedAt: '2026-12-01T01:00:05.000Z',
        slotId: 'slot-api-1',
        slotEpoch: 1,
        isolationMode: 'cow',
        supersededByRunId: 'run-ep2',
      },
      {
        runId: 'run-ep2',
        rootRunId: 'run-ep1',
        botId: 'pi-backup',
        botName: 'Pi Backup',
        agent: 'pi',
        permissionMode: 'full',
        cwd: '/tmp/ws-cow',
        projectId: '/tmp/ws-cow',
        task: 'Implement API cleanly',
        status: 'completed',
        exitCode: 0,
        output: 'Done',
        commandPreview: 'pi -p',
        startedAt: '2026-12-01T01:00:05.000Z',
        finishedAt: '2026-12-01T01:00:12.000Z',
        slotId: 'slot-api-1',
        slotEpoch: 2,
        isolationMode: 'cow',
        mergeStatus: 'merged',
        telemetry: {
          reportedModel: 'gemini-hydrogen',
          usage: { inputTokens: 1200, outputTokens: 300, totalTokens: 1500 },
          steps: { value: 3, unit: 'turn' },
          tools: [{ name: 'edit', count: 2, running: 0, errors: 0 }],
          totalToolCalls: 2,
          throughSeq: 1,
        },
      },
    ];

    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities: () => ({ serverTools: {} }),
      getHostContext: () => ({ theme: 'light', locale: 'zh' }),
      async callServerTool({ name, arguments: args = {} }) {
        toolCalls.push({ name, args });
        if (name === 'bots_list') return jsonRes({ bots, pluginEnabled: true, buildId: 'b1', uiBuildId: 'u1' });
        if (name === 'bots_check_health') return jsonRes({ statuses: [] });
        if (name === 'bots_run_events') return jsonRes({ rootRunId: 'run-ep1', streams: [] });
        if (name === 'hot_swap_slot') {
          return jsonRes({
            slotId: 'slot-api-1',
            epoch: 3,
            oldRunId: 'run-ep2',
            newRunId: 'run-ep3',
            daemonRunId: 'd-run-3',
            botId: 'codex-impl',
            botName: 'Codex Impl',
            status: 'running',
            isolationMode: 'cow',
          });
        }
        const trees = buildRunTrees(runs);
        return jsonRes({ projects: summarizeProjects(trees), trees, runs });
      },
    };

    const doc = new FakeDocument();
    const root = doc.createElement('div');
    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'live', initialLocale: 'zh' });
    try {
      await waitFor(() => Boolean(root.findOne((e) => e.getAttribute('data-run-id') === 'run-ep2')), 'epoch 2 node mounted');
      const ep1Card = root.findOne((e) => e.className.includes('flow-node-card') && e.getAttribute('data-run-id') === 'run-ep1')!;
      const ep2Card = root.findOne((e) => e.className.includes('flow-node-card') && e.getAttribute('data-run-id') === 'run-ep2')!;
      const ep1Tel = root.findOne((e) => e.className.includes('flow-telemetry-card') && e.getAttribute('data-run-id') === 'run-ep1')!;
      const ep2Tel = root.findOne((e) => e.className.includes('flow-telemetry-card') && e.getAttribute('data-run-id') === 'run-ep2')!;
      assert.ok(ep1Card.className.includes('flow-node-superseded'));
      assert.equal(ep1Tel.querySelector('.tc-epoch-badge'), null);
      assert.equal(ep2Tel.querySelector('.tc-epoch-badge'), null);
      assert.ok(ep1Tel.querySelector('.tc-model-hint')?.getAttribute('title')?.includes('ep.1'));
      assert.ok(ep2Tel.querySelector('.tc-model-hint')?.getAttribute('title')?.includes('ep.2'));

      ep1Card.click();
      await waitFor(() => Boolean(root.querySelector('.flow-node-popover')), 'ep1 popover rendered');
      const ep1Popover = root.querySelector('.flow-node-popover')!;
      assert.ok(ep1Popover.textContent.includes('ep.1'));
      assert.ok(ep1Popover.textContent.includes('已热替换'));

      ep2Card.click();
      await waitFor(() => Boolean(root.findOne((e) => e.getAttribute('data-action') === 'open-hotswap')), 'open-hotswap button rendered');
      const ep2Popover = root.querySelector('.flow-node-popover')!;
      assert.ok(ep2Popover.textContent.includes('ep.2'));
      assert.ok(ep2Popover.textContent.includes('CoW'));
      assert.ok(ep2Popover.textContent.includes('已合并'));
      root.findOne((e) => e.getAttribute('data-action') === 'open-hotswap')!.click();
      await waitFor(() => Boolean(root.findOne((e) => e.getAttribute('data-action') === 'hotswap-bot')), 'hotswap form rendered');

      const botSelect = root.findOne((e) => e.getAttribute('data-action') === 'hotswap-bot')!;
      botSelect.value = 'codex-impl';
      botSelect.dispatch('change');
      const taskInput = root.findOne((e) => e.getAttribute('data-action') === 'hotswap-task')!;
      taskInput.value = 'Retry with revised prompt';
      taskInput.dispatch('input');

      root.findOne((e) => e.getAttribute('data-action') === 'confirm-hotswap')!.click();
      await waitFor(() => toolCalls.some((c) => c.name === 'hot_swap_slot'), 'hot_swap_slot invoked');
      const swapCall = toolCalls.find((c) => c.name === 'hot_swap_slot')!;
      assert.equal(swapCall.args.slotId, 'slot-api-1');
      assert.equal(swapCall.args.runId, 'run-ep2');
      assert.equal(swapCall.args.newBotId, 'codex-impl');
      assert.equal(swapCall.args.revisedTask, 'Retry with revised prompt');
    } finally {
      bridge.onteardown?.({} as never, {} as never);
    }
  });

  it('shows completed topology sink after hot-swap, deduplicates Codex tool aliases, and labels ep.1/ep.2 in telemetry & stream tabs', async () => {
    const bots = [
      {
        id: 'codex-ops',
        name: '电脑操作专家',
        agent: 'codex',
        permissionMode: 'full',
        routingPrompt: 'Ops worker',
        enabled: true,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ];
    const runs: BotRunRecord[] = [
      {
        runId: 'run-same-ep1',
        botId: 'codex-ops',
        botName: '电脑操作专家',
        agent: 'codex',
        permissionMode: 'full',
        cwd: '/tmp/ws-coorbit',
        projectId: '/tmp/ws-coorbit',
        task: 'Check workspace',
        status: 'cancelled',
        exitCode: null,
        output: '',
        commandPreview: 'codex exec',
        startedAt: '2026-12-01T04:05:59.152Z',
        finishedAt: '2026-12-01T04:06:33.300Z',
        slotId: 'slot-same-1',
        slotEpoch: 1,
        isolationMode: 'cow',
        supersededByRunId: 'run-same-ep2',
        telemetry: {
          requestedModel: 'gpt-6.1-terra',
          requestedReasoningEffort: 'medium',
          steps: { value: 7, unit: 'step' },
          tools: [{ name: 'bash', count: 6, running: 0, errors: 0 }],
          totalToolCalls: 6,
          throughSeq: 14,
        },
      },
      {
        runId: 'run-same-ep2',
        rootRunId: 'run-same-ep1',
        botId: 'codex-ops',
        botName: '电脑操作专家',
        agent: 'codex',
        permissionMode: 'full',
        cwd: '/tmp/ws-coorbit',
        projectId: '/tmp/ws-coorbit',
        task: 'Read Cargo.toml',
        status: 'completed',
        exitCode: 0,
        output: '[done] ok',
        commandPreview: 'codex exec',
        startedAt: '2026-12-01T04:06:33.503Z',
        finishedAt: '2026-12-01T04:06:59.574Z',
        slotId: 'slot-same-1',
        slotEpoch: 2,
        isolationMode: 'cow',
        mergeStatus: 'skipped',
        telemetry: {
          requestedModel: 'gpt-6.1-terra',
          requestedReasoningEffort: 'medium',
          usage: { inputTokens: 119397, outputTokens: 308, cacheReadTokens: 113792, totalTokens: 119705 },
          steps: { value: 4, unit: 'step' },
          tools: [
            { name: 'command_execution', count: 2, running: 0, errors: 0 },
            { name: 'zerogrok:submit_handoff', count: 1, running: 0, errors: 0 },
            { name: 'bash', count: 2, running: 0, errors: 0 },
            { name: 'submit_handoff', count: 1, running: 0, errors: 0 },
          ],
          totalToolCalls: 3,
          throughSeq: 11,
        },
      },
    ];
    const eventsByRun: Record<string, Array<{ seq: number; at: string; runId: string; botId: string; botName: string; kind: string; text: string; step?: number }>> = {
      'run-same-ep1': [
        { seq: 1, at: '2026-12-01T04:06:33.298Z', runId: 'run-same-ep1', botId: 'codex-ops', botName: '电脑操作专家', kind: 'message', text: '[SlotHotSwapped] epoch=2' },
      ],
      'run-same-ep2': [
        { seq: 1, at: '2026-12-01T04:06:42.000Z', runId: 'run-same-ep2', botId: 'codex-ops', botName: '电脑操作专家', kind: 'message', text: 'Read Cargo.toml', step: 1 },
      ],
    };

    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities: () => ({ serverTools: {} }),
      getHostContext: () => ({ theme: 'light', locale: 'zh' }),
      async callServerTool({ name, arguments: args = {} }) {
        if (name === 'bots_list') return jsonRes({ bots, pluginEnabled: true, buildId: 'b1', uiBuildId: 'u1' });
        if (name === 'bots_check_health') return jsonRes({ statuses: [] });
        if (name === 'bots_run_events') {
          const rid = String(args.rootRunId ?? 'run-same-ep1');
          return jsonRes({
            rootRunId: rid,
            streams: Object.entries(eventsByRun).map(([runId, events]) => ({ runId, events, nextSeq: 100 })),
          });
        }
        const trees = buildRunTrees(runs);
        return jsonRes({ projects: summarizeProjects(trees), trees, runs });
      },
    };

    const doc = new FakeDocument();
    const root = doc.createElement('div');
    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'live', initialLocale: 'zh' });
    try {
      await waitFor(() => Boolean(root.findOne((e) => e.getAttribute('data-run-id') === 'run-same-ep2')), 'ep2 mounted');
      const sink = root.findOne((e) => e.getAttribute('data-anchor') === 'sink')!;
      assert.ok(sink.textContent.includes('已完成'));
      assert.ok(!sink.textContent.includes('已取消'));

      const ep1Tel = root.findOne((e) => e.className.includes('flow-telemetry-card') && e.getAttribute('data-run-id') === 'run-same-ep1')!;
      const ep2Tel = root.findOne((e) => e.className.includes('flow-telemetry-card') && e.getAttribute('data-run-id') === 'run-same-ep2')!;
      assert.equal(ep1Tel.querySelector('.tc-epoch-badge'), null);
      assert.equal(ep2Tel.querySelector('.tc-epoch-badge'), null);
      assert.equal(ep1Tel.querySelector('.tc-instance-badge'), null);
      assert.equal(ep2Tel.querySelector('.tc-lock-badge'), null);
      assert.ok(ep1Tel.querySelector('.tc-slot-badge'));
      assert.ok(ep1Tel.querySelector('.tc-agent-name'));
      assert.ok(ep1Tel.querySelector('.tc-model-hint'));
      assert.ok(ep1Tel.textContent.includes('已取消 · 已热替换'));
      assert.ok(ep2Tel.textContent.includes('已调用工具（2 类 · 共 3 次）'));
      assert.ok(!ep2Tel.textContent.includes('command_execution'));
      assert.ok(!ep2Tel.textContent.includes('zerogrok:submit_handoff'));

      assert.equal(root.querySelector('.flow-stream-tabs'), null, 'stream tabs bar removed');

      const row2 = root.findOne((e) => e.className.includes('flow-stream-row') && e.getAttribute('data-run-id') === 'run-same-ep2')!;
      assert.ok(row2.findOne((e) => e.className.includes('flow-stream-author'))!.textContent.includes('ep.2'));

      const footer = root.findOne((e) => e.className.includes('flow-workbench-footer'))!;
      assert.ok(footer.textContent.includes('共 1 个协作 Agent'));
    } finally {
      bridge.onteardown?.({} as never, {} as never);
    }
  });

  it('renders single-project tree strip for failed sibling trees, supports live cancel controls, and confirms stopping active runs when disabling', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const settle = async () => {
      for (let i = 0; i < 12; i += 1) await Promise.resolve();
    };
    const projectA = '/Users/example/projects/ProjectA';
    const projectB = '/Users/example/projects/ProjectB';
    const bots: BotConfig[] = [
      {
        id: 'code-reviewer',
        name: '代码评审专家',
        agent: 'antigravity',
        permissionMode: 'plan',
        routingPrompt: 'Review code',
        enabled: true,
        createdAt: '2026-12-01T10:00:00.000Z',
        updatedAt: '2026-12-01T10:00:00.000Z',
      },
      {
        id: 'adversary-verifier',
        name: '对抗式验真专家',
        agent: 'pi',
        permissionMode: 'full',
        routingPrompt: 'Verify',
        enabled: true,
        createdAt: '2026-12-01T10:00:00.000Z',
        updatedAt: '2026-12-01T10:00:00.000Z',
      },
    ];
    let runs: BotRunRecord[] = [
      {
        runId: 'run-adv-live',
        botId: 'adversary-verifier',
        botName: '对抗式验真专家',
        agent: 'pi',
        permissionMode: 'full',
        cwd: projectA,
        projectId: projectA,
        task: 'Live check',
        status: 'running',
        exitCode: null,
        output: '',
        commandPreview: 'pi -p',
        startedAt: '2026-12-01T11:35:00.000Z',
        lastActivityAt: '2026-12-01T11:36:00.000Z',
      },
      {
        runId: 'run-cr-err',
        botId: 'code-reviewer',
        botName: '代码评审专家',
        agent: 'antigravity',
        permissionMode: 'plan',
        cwd: projectA,
        projectId: projectA,
        task: 'Read-only review',
        status: 'denied',
        exitCode: 0,
        output: 'permission check failed for mcp',
        error: 'permission check failed for mcp',
        commandPreview: 'agy -p',
        startedAt: '2026-12-01T11:34:00.000Z',
        finishedAt: '2026-12-01T11:34:30.000Z',
        lastActivityAt: '2026-12-01T11:34:30.000Z',
      },
      {
        runId: 'run-other-live',
        botId: 'adversary-verifier',
        botName: '对抗式验真专家',
        agent: 'pi',
        permissionMode: 'full',
        cwd: projectB,
        projectId: projectB,
        task: 'Other project running',
        status: 'running',
        exitCode: null,
        output: '',
        commandPreview: 'pi -p',
        startedAt: '2026-12-01T11:35:10.000Z',
        lastActivityAt: '2026-12-01T11:36:10.000Z',
      },
    ];
    let pluginEnabled = true;
    let liveTreeTitle: string | undefined;
    const toolCalls: Array<{ name: string; args: Record<string, unknown> }> = [];

    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities: () => ({ serverTools: {} }),
      getHostContext: () => ({ theme: 'light', locale: 'zh' }),
      async callServerTool({ name, arguments: args = {} }) {
        toolCalls.push({ name, args });
        if (name === 'bots_list') return jsonRes({ bots, pluginEnabled, buildId: 'b1', uiBuildId: 'u1' });
        if (name === 'bots_set_locale') return jsonRes({ locale: args.locale });
        if (name === 'bots_check_health') return jsonRes({ statuses: [] });
        if (name === 'bots_run_events') return jsonRes({ streams: [] });
        if (name === 'bots_cancel_run') {
          const cancelAll = Boolean(args.all);
          const rid = typeof args.runId === 'string' ? args.runId : '';
          const cancelledRunIds: string[] = [];
          runs = runs.map((r) => {
            if (r.status === 'running' && (cancelAll || r.runId === rid || (r.rootRunId ?? r.runId) === rid)) {
              cancelledRunIds.push(r.runId);
              return { ...r, status: 'cancelled' as const, finishedAt: '2026-12-01T11:37:00.000Z' };
            }
            return r;
          });
          return jsonRes({ cancelled: cancelledRunIds.length > 0, cascade: true, runId: rid || '__all__', rootRunId: rid || '__all__', cancelledRunIds });
        }
        if (name === 'bots_set_plugin_enabled') {
          pluginEnabled = Boolean(args.enabled);
          const cancelledRunIds: string[] = [];
          if (!pluginEnabled && args.cancelActiveRuns) {
            runs = runs.map((r) => {
              if (r.status === 'running') {
                cancelledRunIds.push(r.runId);
                return { ...r, status: 'cancelled' as const, finishedAt: '2026-12-01T11:37:10.000Z' };
              }
              return r;
            });
          }
          return jsonRes({
            pluginEnabled,
            ...(args.cancelActiveRuns ? { cancelledRunIds, cancelledCount: cancelledRunIds.length } : {}),
          });
        }
        if (name === 'bots_run_history') {
          const allTrees = buildRunTrees(runs).map((tree) => {
            if (tree.rootRunId === 'run-cr-err') {
              return { ...tree, nodeCount: 3, conversationTitle: '修复登录鉴权超时' };
            }
            if (tree.rootRunId === 'run-adv-live') {
              return { ...tree, nodeCount: 2, ...(liveTreeTitle ? { conversationTitle: liveTreeTitle } : {}) };
            }
            return tree;
          });
          const projects = summarizeProjects(allTrees);
          const scope = typeof args.projectId === 'string' ? args.projectId : '__all__';
          const rootRunId = typeof args.rootRunId === 'string' ? args.rootRunId : undefined;
          const filtered = runs.filter((r) =>
            (scope === '__all__' || r.projectId === scope) &&
            (!rootRunId || (r.rootRunId ?? r.runId) === rootRunId),
          );
          return jsonRes({ projects, trees: allTrees, runs: filtered });
        }
        throw new Error(`Unexpected tool ${name}`);
      },
    };

    const doc = new FakeDocument();
    const root = doc.createElement('div');
    const manager = await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'live', initialLocale: 'zh' });
    try {
      await settle();
      // Select TodoNotch project explicitly
      root.findOne((e) => e.getAttribute('data-live-focus') === projectA)?.click();
      await settle();

      // 1. Single-project view shows tree strip with title-only pills (or short ID fallback)
      const strip = root.findOne((e) => e.getAttribute('data-role') === 'project-tree-strip');
      assert.ok(strip, 'tree strip should render when project has >1 trees');
      assert.equal(strip.querySelector('.flow-tree-strip-label')?.textContent, '对话');
      const livePill = root.findOne((e) => e.getAttribute('data-live-focus') === 'tree-pill:run-adv-live')!;
      const errPill = root.findOne((e) => e.getAttribute('data-live-focus') === 'tree-pill:run-cr-err')!;
      assert.ok(livePill && errPill);

      assert.equal(errPill.className, 'btn btn-xs flow-tree-pill');
      assert.equal(errPill.className.includes('is-abnormal'), false);
      assert.equal(errPill.children.length, 1);
      assert.equal((errPill.children[0] as FakeElement).className, 'flow-tree-title');
      assert.equal(errPill.querySelector('.flow-tree-dot'), null);
      assert.equal(errPill.querySelector('.flow-tree-status'), null);
      assert.equal(errPill.querySelector('.flow-tree-id'), null);
      assert.equal(errPill.textContent, '修复登录鉴权超时');
      assert.equal(errPill.getAttribute('title'), '修复登录鉴权超时');
      assert.equal(errPill.textContent.includes('代码评审专家'), false);
      assert.equal(errPill.textContent.includes('#run-cr-e'), false);
      assert.equal(errPill.textContent.includes('异常'), false);
      assert.equal(errPill.textContent.includes('节点'), false);

      assert.equal(livePill.className, 'btn btn-xs flow-tree-pill');
      assert.equal(livePill.children.length, 1);
      assert.equal((livePill.children[0] as FakeElement).className, 'flow-tree-title');
      assert.equal(livePill.querySelector('.flow-tree-dot'), null);
      assert.equal(livePill.querySelector('.flow-tree-status'), null);
      assert.equal(livePill.querySelector('.flow-tree-id'), null);
      assert.equal(livePill.textContent, '#run-adv-');
      assert.equal(livePill.getAttribute('title'), '#run-adv-');
      assert.equal(livePill.textContent.includes('对抗式验真专家'), false);
      assert.equal(livePill.textContent.includes('运行'), false);
      assert.equal(livePill.textContent.includes('节点'), false);

      // ArrowLeft / ArrowRight keyboard navigation across tree pills
      const pillsGroup = strip.querySelector('.flow-tree-pills')!;
      assert.ok(pillsGroup);
      livePill.focus();
      assert.equal(pillsGroup.dispatch('keydown', { key: 'ArrowRight', target: livePill }).defaultPrevented, true);
      assert.equal(doc.activeElement, errPill);
      assert.equal(pillsGroup.dispatch('keydown', { key: 'ArrowLeft', target: errPill }).defaultPrevented, true);
      assert.equal(doc.activeElement, livePill);

      // Live controls show both Stop tree (for TodoNotch running tree) and Stop all (2 running across projects)
      assert.ok(root.findOne((e) => e.getAttribute('data-action') === 'cancel-active-tree'));
      assert.ok(root.findOne((e) => e.getAttribute('data-action') === 'cancel-all-runs'));

      // Click the denied sibling tree pill and verify aria-pressed="true" stays pinned across next poll
      // while a previously untitled sibling tree backfills conversationTitle in place on the 4s poll
      errPill.click();
      await settle();
      assert.ok(root.findOne((e) => e.getAttribute('data-run-id') === 'run-cr-err'));
      assert.equal(root.findOne((e) => e.getAttribute('data-live-focus') === 'tree-pill:run-cr-err')?.getAttribute('aria-pressed'), 'true');
      const livePillBeforePoll = root.findOne((e) => e.getAttribute('data-live-focus') === 'tree-pill:run-adv-live')!;
      assert.equal(livePillBeforePoll.getAttribute('aria-pressed'), 'false');
      assert.equal(livePillBeforePoll.textContent, '#run-adv-');
      assert.equal(livePillBeforePoll.getAttribute('title'), '#run-adv-');
      const projectBarBeforePoll = root.querySelector('.flow-project-bar');
      const workbenchBodyBeforePoll = root.querySelector('.flow-workbench-body');
      liveTreeTitle = '核验支付回调并发锁';
      t.mock.timers.tick(4_000);
      await settle();
      assert.ok(root.findOne((e) => e.getAttribute('data-run-id') === 'run-cr-err'));
      assert.equal(root.findOne((e) => e.getAttribute('data-live-focus') === 'tree-pill:run-cr-err')?.getAttribute('aria-pressed'), 'true');
      assert.equal(root.querySelector('.flow-project-bar'), projectBarBeforePoll);
      assert.equal(root.querySelector('.flow-workbench-body'), workbenchBodyBeforePoll);
      const updatedLivePill = root.findOne((e) => e.getAttribute('data-live-focus') === 'tree-pill:run-adv-live')!;
      assert.ok(updatedLivePill);
      assert.equal(updatedLivePill.getAttribute('aria-pressed'), 'false');
      assert.equal(updatedLivePill.className, 'btn btn-xs flow-tree-pill');
      assert.equal(updatedLivePill.className.includes('is-abnormal'), false);
      assert.equal(updatedLivePill.children.length, 1);
      assert.equal((updatedLivePill.children[0] as FakeElement).className, 'flow-tree-title');
      assert.equal(updatedLivePill.querySelector('.flow-tree-dot'), null);
      assert.equal(updatedLivePill.querySelector('.flow-tree-status'), null);
      assert.equal(updatedLivePill.querySelector('.flow-tree-id'), null);
      assert.equal(updatedLivePill.textContent, '核验支付回调并发锁');
      assert.equal(updatedLivePill.getAttribute('title'), '核验支付回调并发锁');

      // Switch back to running tree and click Stop tree
      root.findOne((e) => e.getAttribute('data-live-focus') === 'tree-pill:run-adv-live')?.click();
      await settle();
      root.findOne((e) => e.getAttribute('data-action') === 'cancel-active-tree')?.click();
      await settle();
      assert.ok(toolCalls.some((c) => c.name === 'bots_cancel_run' && c.args.runId === 'run-adv-live' && c.args.cascade === true));

      await manager.setLocale('en');
      assert.equal(root.querySelector('.flow-tree-strip-label')?.textContent, 'Conversations');

      // 2. Disable ZeroGrok while other project still has 1 running task -> shows confirmation bar
      root.findOne((e) => e.getAttribute('data-action') === 'toggle-plugin')?.click();
      await settle();
      const confirmBar = root.findOne((e) => e.getAttribute('data-role') === 'confirm-disable-plugin');
      assert.ok(confirmBar, 'confirm-disable-plugin bar should appear when active runs > 0');
      root.findOne((e) => e.getAttribute('data-action') === 'confirm-disable-cancel-runs')?.click();
      await settle();
      assert.ok(toolCalls.some((c) => c.name === 'bots_set_plugin_enabled' && c.args.enabled === false && c.args.cancelActiveRuns === true));
      assert.equal(runs.some((r) => r.status === 'running'), false);
    } finally {
      bridge.onteardown?.({} as never, {} as never);
    }
  });

  it('renders fit-to-view scaled canvas, bidirectional arrow markers, return/peer packets, and respects reduced motion', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const settle = async () => {
      for (let i = 0; i < 6; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    };

    const doc = Object.assign(new FakeDocument(), {
      createElementNS: (_ns: string, tag: string) => doc.createElement(tag),
    });
    const origCreate = doc.createElement.bind(doc);
    let scrollerWidth = 900;
    let scrollerHeight = 250;
    doc.createElement = (tag: string) => {
      const el = origCreate(tag);
      Object.defineProperty(el, 'clientWidth', {
        get: () => (el.className === 'flow-scroll' ? scrollerWidth : 0),
      });
      Object.defineProperty(el, 'clientHeight', {
        get: () => (el.className === 'flow-scroll' ? scrollerHeight : 0),
      });
      return el;
    };

    let reduceMotion = false;
    const prevWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = {
      matchMedia: () => ({ matches: reduceMotion }),
    };

    const runs: BotRunRecord[] = [
      {
        runId: 'root-lead',
        projectId: '/ws/bi',
        botId: 'lead',
        botName: 'Lead',
        agent: 'codex',
        permissionMode: 'full',
        cwd: '/ws/bi',
        task: 'Coordinate',
        status: 'completed',
        exitCode: 0,
        output: '',
        commandPreview: 'codex',
        startedAt: '2026-12-01T10:00:00.000Z',
        finishedAt: '2026-12-01T10:05:00.000Z',
        handoff: { status: 'done', summary: 'Lead done', artifacts: [], evidence: [], source: 'mcp_tool' },
        peerReadRunIds: ['c2'],
      },
      {
        runId: 'c1-ep1',
        rootRunId: 'root-lead',
        parentRunId: 'root-lead',
        callDepth: 1,
        projectId: '/ws/bi',
        botId: 'worker-a',
        botName: 'Worker A',
        agent: 'codex',
        permissionMode: 'full',
        cwd: '/ws/bi',
        task: 'Attempt 1',
        status: 'cancelled',
        exitCode: null,
        output: '',
        slotId: 's1',
        slotEpoch: 1,
        supersededByRunId: 'c2',
        commandPreview: 'codex',
        startedAt: '2026-12-01T10:01:00.000Z',
        finishedAt: '2026-12-01T10:01:30.000Z',
      },
      {
        runId: 'c2',
        rootRunId: 'root-lead',
        parentRunId: 'root-lead',
        callDepth: 1,
        projectId: '/ws/bi',
        botId: 'worker-a',
        botName: 'Worker A',
        agent: 'codex',
        permissionMode: 'full',
        cwd: '/ws/bi',
        task: 'Attempt 2',
        status: 'completed',
        exitCode: 0,
        output: '',
        slotId: 's1',
        slotEpoch: 2,
        commandPreview: 'codex',
        startedAt: '2026-12-01T10:01:35.000Z',
        finishedAt: '2026-12-01T10:02:30.000Z',
        handoff: { status: 'done', summary: 'Epoch 2 passed', artifacts: [], evidence: [], source: 'mcp_tool' },
      },
      {
        runId: 'c3',
        rootRunId: 'root-lead',
        parentRunId: 'root-lead',
        callDepth: 1,
        projectId: '/ws/bi',
        botId: 'worker-b',
        botName: 'Worker B',
        agent: 'pi',
        permissionMode: 'plan',
        cwd: '/ws/bi',
        task: 'Review',
        status: 'failed',
        exitCode: 1,
        output: '',
        error: 'failed gate',
        fromRunIds: ['c2'],
        commandPreview: 'pi',
        startedAt: '2026-12-01T10:02:35.000Z',
        finishedAt: '2026-12-01T10:03:00.000Z',
      },
      {
        runId: 'c4',
        rootRunId: 'root-lead',
        parentRunId: 'root-lead',
        callDepth: 1,
        projectId: '/ws/bi',
        botId: 'worker-c',
        botName: 'Worker C',
        agent: 'codex',
        permissionMode: 'plan',
        cwd: '/ws/bi',
        task: 'Pending check',
        status: 'running',
        exitCode: null,
        output: '',
        commandPreview: 'codex',
        startedAt: '2026-12-01T10:03:05.000Z',
      },
    ];

    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities: () => ({ serverTools: {} }),
      getHostContext: () => ({ workspacePath: '/ws/bi', displayMode: 'fullscreen' } as HostContext),
      async callServerTool({ name }) {
        if (name === 'bots_list') return jsonRes({ bots: [], pluginEnabled: true, buildId: 'b1', uiBuildId: 'u1' });
        if (name === 'bots_check_health') return jsonRes({ statuses: [] });
        if (name === 'bots_run_events') return jsonRes({ streams: [] });
        if (name === 'bots_run_history') {
          const trees = buildRunTrees(runs);
          return jsonRes({ projects: summarizeProjects(trees), trees, runs });
        }
        throw new Error(`Unexpected tool ${name}`);
      },
    };

    const root = origCreate('main');
    root.clientWidth = 960;
    try {
      await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'live', initialLocale: 'zh' });
      await settle();

      const fitBox = root.querySelector('.flow-fit-box')!;
      const canvas = root.querySelector('.flow-canvas')!;
      assert.ok(fitBox, 'flow-fit-box wrapper exists inside .flow-scroll');
      assert.match(canvas.getAttribute('style') ?? '', /transform:scale\(0\./, '4-row tree auto-scales down to fit 250px containerHeight');

      const svg = canvas.querySelector('.flow-edges')!;
      assert.ok(svg.findOne((el) => el.getAttribute('data-flow-defs') === 'true'), 'SVG arrow defs rendered');
      const returnCompleted = svg.findOne((el) => el.getAttribute('data-edge-key') === 'return:c2->root-lead');
      const returnFailed = svg.findOne((el) => el.getAttribute('data-edge-key') === 'return:c3->root-lead');
      const supersededReturn = svg.findOne((el) => el.getAttribute('data-edge-key') === 'return:c1-ep1->root-lead');
      const contextEdge = svg.findOne((el) => el.getAttribute('data-edge-key') === 'context:c2->c3');
      const readEdge = svg.findOne((el) => el.getAttribute('data-edge-key') === 'read:c2->root-lead');
      assert.ok(returnCompleted && returnCompleted.getAttribute('marker-end') === 'url(#flow-arrow-return)');
      assert.ok(returnFailed && returnFailed.className.includes('flow-edge-return-failed'));
      assert.equal(supersededReturn, undefined, 'Superseded epoch omits return arrow');
      assert.ok(contextEdge && contextEdge.getAttribute('marker-end') === 'url(#flow-arrow-peer)');
      assert.ok(readEdge && readEdge.getAttribute('marker-end') === 'url(#flow-arrow-peer)');
      assert.ok(svg.findOne((el) => el.className.includes('flow-edge-return-packet')));
      assert.ok(svg.findOne((el) => el.className.includes('flow-edge-peer-packet')));

      // Multi-child returns to same parent terminate at fanned-out distinct Y ports with anchor dots
      const endYOf = (d: string | null) => Number((d ?? '').trim().split(/[\s,]+/).at(-1));
      assert.notEqual(
        endYOf(returnCompleted!.getAttribute('d')),
        endYOf(returnFailed!.getAttribute('d')),
        'Sibling return edges terminate at distinct Y ports on parent',
      );
      assert.ok(svg.findOne((el) => el.getAttribute('data-anchor-key') === 'return:c2->root-lead'));
      assert.ok(svg.findOne((el) => el.getAttribute('data-anchor-key') === 'return:c3->root-lead'));

      // Cross-column edge (col 3 -> col 1, skipping col 2) uses single continuous sweeping Bezier arc
      runs.push({
        runId: 'grandchild-skip',
        rootRunId: 'root-lead',
        parentRunId: 'c4',
        callDepth: 2,
        projectId: '/ws/bi',
        botId: 'worker-d',
        botName: 'Worker D',
        agent: 'pi',
        permissionMode: 'plan',
        cwd: '/ws/bi',
        task: 'Verify and notify root directly',
        status: 'completed',
        exitCode: 0,
        output: '',
        fromRunIds: ['root-lead'],
        commandPreview: 'pi',
        startedAt: '2026-12-01T10:03:10.000Z',
        finishedAt: '2026-12-01T10:03:50.000Z',
      });
      t.mock.timers.tick(4_500);
      await settle();
      const skipContextEdge = svg.findOne((el) => el.getAttribute('data-edge-key') === 'context:root-lead->grandchild-skip');
      assert.ok(skipContextEdge, 'Skip-column context edge renders');
      const skipPath = skipContextEdge.getAttribute('d') ?? '';
      assert.equal((skipPath.match(/ C/g) ?? []).length, 1, 'Skip-column edge routes through single sweeping Bezier arc');
      assert.equal(skipPath.includes(' L'), false, 'Skip-column arc uses no straight orthogonal segments');

      // Clicking a node highlights connected edges and dims unrelated edges
      const targetCard = canvas.findOne((el) => el.getAttribute('data-run-id') === 'c2')!;
      targetCard.click();
      assert.ok(
        svg.findOne((el) => el.getAttribute('data-edge-key') === 'return:c2->root-lead')?.className.includes('is-edge-highlighted'),
      );
      assert.ok(
        svg.findOne((el) => el.getAttribute('data-edge-key') === 'return:c3->root-lead')?.className.includes('is-edge-dimmed'),
      );

      // Reduced motion keeps directional path + markers, removes moving packets
      reduceMotion = true;
      scrollerHeight = 260;
      runs[4] = { ...runs[4], lastActivityAt: '2026-12-01T10:03:20.000Z' };
      t.mock.timers.tick(4_500);
      await settle();
      assert.ok(svg.findOne((el) => el.getAttribute('data-edge-key') === 'return:c2->root-lead'));
      assert.equal(svg.findAll((el) => el.className.includes('-packet')).length, 0);
    } finally {
      if (prevWindow === undefined) delete (globalThis as Record<string, unknown>).window;
      else (globalThis as Record<string, unknown>).window = prevWindow;
      bridge.onteardown?.({} as never, {} as never);
    }
  });

  it('renders telemetry card SVG avatars, palette vars, multi-instance #1/#2 badges, and structured tool call cards', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const settle = async () => {
      for (let i = 0; i < 6; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    };
    const doc = Object.assign(new FakeDocument(), {
      createElementNS: (_ns: string, tag: string) => doc.createElement(tag),
    });
    const root = doc.createElement('main');
    root.clientWidth = 1120;

    let pollStep = 0;
    const baseRuns: BotRunRecord[] = [
      {
        runId: 'run-lead',
        projectId: '/ws/ui',
        botId: 'lead',
        botName: 'Lead',
        agent: 'codex',
        permissionMode: 'full',
        cwd: '/ws/ui',
        task: 'Coordinate',
        status: 'completed',
        exitCode: 0,
        output: '',
        commandPreview: 'codex',
        startedAt: '2026-12-01T12:00:00.000Z',
        finishedAt: '2026-12-01T12:05:00.000Z',
      },
      {
        runId: 'run-w1-ep1',
        rootRunId: 'run-lead',
        parentRunId: 'run-lead',
        callDepth: 1,
        projectId: '/ws/ui',
        botId: 'worker',
        botName: 'Worker',
        agent: 'codex',
        permissionMode: 'full',
        cwd: '/ws/ui',
        task: 'Slice 1',
        status: 'cancelled',
        exitCode: null,
        output: '',
        slotId: 'slot-1',
        slotEpoch: 1,
        supersededByRunId: 'run-w1-ep2',
        commandPreview: 'codex',
        startedAt: '2026-12-01T12:01:00.000Z',
        finishedAt: '2026-12-01T12:01:20.000Z',
      },
      {
        runId: 'run-w1-ep2',
        rootRunId: 'run-lead',
        parentRunId: 'run-lead',
        callDepth: 1,
        projectId: '/ws/ui',
        botId: 'worker',
        botName: 'Worker',
        agent: 'codex',
        permissionMode: 'full',
        cwd: '/ws/ui',
        task: 'Slice 1 resumed',
        status: 'running',
        exitCode: null,
        output: '',
        slotId: 'slot-1',
        slotEpoch: 2,
        commandPreview: 'codex',
        startedAt: '2026-12-01T12:01:25.000Z',
        telemetry: { totalToolCalls: 3, throughSeq: 3, tools: [] },
      },
    ];
    const secondInstanceRun: BotRunRecord = {
      runId: 'run-w2',
      rootRunId: 'run-lead',
      parentRunId: 'run-lead',
      callDepth: 1,
      projectId: '/ws/ui',
      botId: 'worker',
      botName: 'Worker',
      agent: 'codex',
      permissionMode: 'full',
      cwd: '/ws/ui',
      task: 'Slice 2',
      status: 'running',
      exitCode: null,
      output: '',
      slotId: 'slot-2',
      commandPreview: 'codex',
      startedAt: '2026-12-01T12:02:00.000Z',
    };

    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities: () => ({ serverTools: {} }),
      getHostContext: () => ({ workspacePath: '/ws/ui', theme: 'light', locale: 'zh' } as HostContext),
      async callServerTool({ name }) {
        if (name === 'bots_list') return jsonRes({ bots: [], pluginEnabled: true, buildId: 'b1', uiBuildId: 'u1' });
        if (name === 'bots_check_health') return jsonRes({ statuses: [] });
        if (name === 'bots_run_history') {
          const runs = pollStep === 0 ? baseRuns : [...baseRuns, secondInstanceRun];
          const trees = buildRunTrees(runs);
          return jsonRes({ projects: summarizeProjects(trees), trees, runs });
        }
        if (name === 'bots_run_events') {
          return jsonRes({
            streams: [
              {
                runId: 'run-w1-ep2',
                nextSeq: pollStep === 0 ? 3 : 4,
                hasMore: false,
                events: [
                  {
                    seq: 1,
                    runId: 'run-w1-ep2',
                    botId: 'worker',
                    botName: 'Worker',
                    at: '2026-12-01T12:01:30.000Z',
                    kind: 'tool_start',
                    toolName: 'read_file',
                    text: pollStep === 0 ? 'read_file: src/ui/app.ts' : 'read_file: src/ui/styles.css',
                  },
                  {
                    seq: 2,
                    runId: 'run-w1-ep2',
                    botId: 'worker',
                    botName: 'Worker',
                    at: '2026-12-01T12:01:35.000Z',
                    kind: 'tool_end',
                    text: 'bash: npm test',
                  },
                  {
                    seq: 3,
                    runId: 'run-w1-ep2',
                    botId: 'worker',
                    botName: 'Worker',
                    at: '2026-12-01T12:01:40.000Z',
                    kind: 'tool_end',
                    toolName: 'submit_handoff',
                    text: 'submit_handoff',
                  },
                ],
              },
            ],
          });
        }
        throw new Error(`Unexpected tool ${name}`);
      },
    };

    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'live', initialLocale: 'zh' });
    try {
      await settle();

      // 1. Telemetry card avatar + palette CSS variables (light & dark hue/shade)
      const w1Tel = root.findOne((el) => el.className.includes('flow-telemetry-card') && el.getAttribute('data-run-id') === 'run-w1-ep2')!;
      const avatarWrap = w1Tel.querySelector('.tc-avatar-wrap')!;
      assert.ok(avatarWrap, 'Telemetry card renders .tc-avatar-wrap');
      const avatarSvg = avatarWrap.querySelector('.bot-avatar')!;
      assert.ok(avatarSvg, 'Telemetry card renders .bot-avatar SVG inside .tc-avatar-wrap');
      assert.ok(avatarSvg.getAttribute('data-slot') !== null);
      assert.ok(avatarWrap.querySelector('.tc-dot'));
      const telStyle = w1Tel.getAttribute('style') ?? '';
      assert.match(telStyle, /--bot-hue-l:[^;]+;--bot-hue-d:[^;]+;--bot-shade-l:[^;]+;--bot-shade-d:/);

      // Single logical instance (even with ep.1 + ep.2 hot-swap) must NOT render #1
      assert.equal(root.querySelectorAll('.tc-instance-badge').length, 0);
      assert.equal(root.querySelectorAll('.flow-tab-instance').length, 0);

      // 2. Tool call cards render .flow-tool-line with .flow-tool-name & .flow-tool-detail
      const row1 = root.findOne((el) => el.className.includes('flow-stream-row') && el.getAttribute('data-event-key') === 'run-w1-ep2:seq:1')!;
      assert.equal(row1.querySelector('.flow-tool-name')?.textContent, 'read_file');
      assert.equal(row1.querySelector('.flow-tool-detail')?.textContent, 'src/ui/app.ts');

      const row2 = root.findOne((el) => el.className.includes('flow-stream-row') && el.getAttribute('data-event-key') === 'run-w1-ep2:seq:2')!;
      assert.equal(row2.querySelector('.flow-tool-name')?.textContent, 'bash');
      assert.equal(row2.querySelector('.flow-tool-detail')?.textContent, 'npm test');

      const row3 = root.findOne((el) => el.className.includes('flow-stream-row') && el.getAttribute('data-event-key') === 'run-w1-ep2:seq:3')!;
      assert.equal(row3.querySelector('.flow-tool-name')?.textContent, 'submit_handoff');
      assert.equal(row3.querySelector('.flow-tool-detail'), null);

      // 3. Poll adds 2nd logical instance of 'worker' and updates tool detail in place
      pollStep = 1;
      t.mock.timers.tick(4_000);
      await settle();

      const w1TelUpdated = root.findOne((el) => el.className.includes('flow-telemetry-card') && el.getAttribute('data-run-id') === 'run-w1-ep2')!;
      const w2Tel = root.findOne((el) => el.className.includes('flow-telemetry-card') && el.getAttribute('data-run-id') === 'run-w2')!;
      assert.equal(w1TelUpdated.querySelector('.tc-instance-badge'), null);
      assert.equal(w2Tel.querySelector('.tc-instance-badge'), null);
      assert.equal(w1TelUpdated.querySelector('.tc-epoch-badge'), null);
      assert.equal(w1TelUpdated.querySelector('.tc-lock-badge'), null);
      assert.ok(w2Tel.querySelector('.tc-slot-badge'));
      assert.ok(w2Tel.querySelector('.tc-agent-name'));
      assert.ok(w2Tel.querySelector('.tc-model-hint'));

      assert.equal(root.querySelector('.flow-stream-tabs'), null, 'stream tabs bar removed');

      // Existing stream row patches author instance badge AND tool detail in place
      assert.equal(row1.querySelector('.flow-stream-author')?.querySelector('.flow-tab-instance')?.textContent, '#1');
      assert.equal(row1.querySelector('.flow-tool-name')?.textContent, 'read_file');
      assert.equal(row1.querySelector('.flow-tool-detail')?.textContent, 'src/ui/styles.css');

      // Compact node card renders failed badge text ONLY for failed/timeout/denied
      runs: {
        const failDoc = Object.assign(new FakeDocument(), {
          createElementNS: (_ns: string, tag: string) => failDoc.createElement(tag),
        });
        const failRoot = failDoc.createElement('main');
        failRoot.clientWidth = 1100;
        const failRuns: BotRunRecord[] = [
          {
            runId: 'n-run', projectId: '/ws/c', botId: 'lead', botName: 'Lead', agent: 'codex', permissionMode: 'full',
            cwd: '/ws/c', task: 't', status: 'running', exitCode: null, output: '', commandPreview: 'codex',
            startedAt: '2026-12-02T09:00:00Z', telemetry: { requestedModel: 'gpt-5.4-codex', totalToolCalls: 0, throughSeq: 0, tools: [] },
          },
          {
            runId: 'n-ok', rootRunId: 'n-run', parentRunId: 'n-run', callDepth: 1, projectId: '/ws/c',
            botId: 'worker', botName: 'Worker', agent: 'pi', permissionMode: 'full', cwd: '/ws/c', task: 't',
            status: 'completed', exitCode: 0, output: '', commandPreview: 'pi', startedAt: '2026-12-02T09:00:05Z',
            telemetry: { reportedModel: 'gemini-neon', totalToolCalls: 0, throughSeq: 0, tools: [] },
          },
          {
            runId: 'n-fail', rootRunId: 'n-run', parentRunId: 'n-run', callDepth: 1, projectId: '/ws/c',
            botId: 'qa', botName: 'QA', agent: 'codex', permissionMode: 'full', cwd: '/ws/c', task: 't',
            status: 'failed', exitCode: 1, output: '', commandPreview: 'codex', startedAt: '2026-12-02T09:00:10Z',
            telemetry: { reportedModel: 'claude-sonnet-4', totalToolCalls: 0, throughSeq: 0, tools: [] },
          },
          {
            runId: 'n-timeout', rootRunId: 'n-run', parentRunId: 'n-run', callDepth: 1, projectId: '/ws/c',
            botId: 'qa', botName: 'QA Timeout', agent: 'codex', permissionMode: 'full', cwd: '/ws/c', task: 't',
            status: 'timeout', exitCode: null, output: '', commandPreview: 'codex', startedAt: '2026-12-02T09:00:11Z',
          },
          {
            runId: 'n-denied', rootRunId: 'n-run', parentRunId: 'n-run', callDepth: 1, projectId: '/ws/c',
            botId: 'qa', botName: 'QA Denied', agent: 'codex', permissionMode: 'plan', cwd: '/ws/c', task: 't',
            status: 'denied', exitCode: 0, output: '', commandPreview: 'codex', startedAt: '2026-12-02T09:00:12Z',
          },
          {
            runId: 'n-cancel', rootRunId: 'n-run', parentRunId: 'n-run', callDepth: 1, projectId: '/ws/c',
            botId: 'qa', botName: 'QA Cancel', agent: 'codex', permissionMode: 'full', cwd: '/ws/c', task: 't',
            status: 'cancelled', exitCode: null, output: '', commandPreview: 'codex', startedAt: '2026-12-02T09:00:13Z',
          },
        ];
        const failBridge: McpAppBridge = {
          async connect() {},
          getHostCapabilities: () => ({ serverTools: {} }),
          getHostContext: () => ({ workspacePath: '/ws/c', theme: 'light', locale: 'zh' } as HostContext),
          async callServerTool({ name }) {
            if (name === 'bots_list') return jsonRes({ bots: [], pluginEnabled: true, buildId: 'b1', uiBuildId: 'u1' });
            if (name === 'bots_check_health') return jsonRes({ statuses: [] });
            if (name === 'bots_run_events') return jsonRes({ streams: [] });
            const trees = buildRunTrees(failRuns);
            return jsonRes({ projects: summarizeProjects(trees), trees, runs: failRuns });
          },
        };
        await mountManagerApp(failRoot as unknown as HTMLElement, failBridge, { initialView: 'live', initialLocale: 'zh' });
        try {
          await settle();
          const cRun = failRoot.findOne((el) => el.className.includes('flow-node-card') && el.getAttribute('data-run-id') === 'n-run')!;
          const cOk = failRoot.findOne((el) => el.className.includes('flow-node-card') && el.getAttribute('data-run-id') === 'n-ok')!;
          const cFail = failRoot.findOne((el) => el.className.includes('flow-node-card') && el.getAttribute('data-run-id') === 'n-fail')!;
          const cTimeout = failRoot.findOne((el) => el.className.includes('flow-node-card') && el.getAttribute('data-run-id') === 'n-timeout')!;
          const cDenied = failRoot.findOne((el) => el.className.includes('flow-node-card') && el.getAttribute('data-run-id') === 'n-denied')!;
          const cCancel = failRoot.findOne((el) => el.className.includes('flow-node-card') && el.getAttribute('data-run-id') === 'n-cancel')!;
          assert.equal(cRun.querySelector('.flow-node-fail-badge'), null);
          assert.equal(cOk.querySelector('.flow-node-fail-badge'), null);
          assert.equal(cCancel.querySelector('.flow-node-fail-badge'), null);
          assert.equal(cCancel.textContent.includes('已取消'), false);
          assert.equal(cFail.querySelector('.flow-node-fail-badge')?.textContent, '失败');
          assert.equal(cTimeout.querySelector('.flow-node-fail-badge')?.textContent, '失败');
          assert.equal(cDenied.querySelector('.flow-node-fail-badge')?.textContent, '失败');
          assert.equal(cFail.querySelector('.flow-node-model')?.textContent, 'claude-sonnet-4');

          // In-place transitions: running -> failed, failed -> running, cancelled -> completed
          failRuns[0] = { ...failRuns[0], status: 'failed' };
          failRuns[2] = { ...failRuns[2], status: 'running' };
          failRuns[5] = { ...failRuns[5], status: 'completed' };
          t.mock.timers.tick(4_000);
          await settle();
          assert.equal(cRun.querySelector('.flow-node-running-dot'), null);
          assert.equal(cRun.querySelector('.flow-node-fail-badge')?.textContent, '失败');
          assert.equal(cFail.querySelector('.flow-node-fail-badge'), null);
          assert.ok(cFail.querySelector('.flow-node-running-dot'));
          assert.ok(cCancel.querySelector('.flow-node-check'));
        } finally {
          failBridge.onteardown?.({} as never, {} as never);
        }
        break runs;
      }
    } finally {
      bridge.onteardown?.({} as never, {} as never);
    }
  });

  it('renders conversation-grouped multi-root runs in one graph, strips conv: prefix, and cancels all active physical roots', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const settle = async () => {
      for (let i = 0; i < 6; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    };
    const doc = Object.assign(new FakeDocument(), {
      createElementNS: (_ns: string, tag: string) => doc.createElement(tag),
    });
    const root = doc.createElement('main');
    root.clientWidth = 1200;

    const convId = '724b6242-2dda-40ad-b3d8-d4f8299394c8';
    const runs: BotRunRecord[] = [
      {
        runId: 'f6270c67-0000-0000-0000-000000000001',
        conversationId: convId,
        projectId: '/ws/test',
        botId: 'backend',
        botName: '后端开发',
        agent: 'codex',
        permissionMode: 'full',
        cwd: '/ws/test',
        task: 'Task 1',
        status: 'running',
        exitCode: null,
        output: '',
        commandPreview: 'codex',
        startedAt: '2026-12-02T08:00:00.000Z',
      },
      {
        runId: 'd66db4b4-0000-0000-0000-000000000002',
        conversationId: convId,
        projectId: '/ws/test',
        botId: 'qa',
        botName: '对抗式验真专家',
        agent: 'codex',
        permissionMode: 'full',
        cwd: '/ws/test',
        task: 'Task 2',
        status: 'running',
        exitCode: null,
        output: '',
        commandPreview: 'codex',
        startedAt: '2026-12-02T08:01:00.000Z',
      },
    ];
    const cancelCalls: Array<{ runId: string; cascade: boolean }> = [];
    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities: () => ({ serverTools: {} }),
      getHostContext: () => ({ workspacePath: '/ws/test', theme: 'light', locale: 'zh' } as HostContext),
      async callServerTool({ name, arguments: args }) {
        if (name === 'bots_list') return jsonRes({ bots: [], pluginEnabled: true, buildId: 'b1', uiBuildId: 'u1' });
        if (name === 'bots_check_health') return jsonRes({ statuses: [] });
        if (name === 'bots_run_events') return jsonRes({ streams: [] });
        if (name === 'bots_run_history') {
          const trees = buildRunTrees(runs);
          return jsonRes({ projects: summarizeProjects(trees), trees, runs });
        }
        if (name === 'bots_cancel_run') {
          const runId = String(args?.runId ?? '');
          cancelCalls.push({ runId, cascade: Boolean(args?.cascade) });
          for (const r of runs) {
            if (r.runId === runId) r.status = 'cancelled';
          }
          return jsonRes({ cancelled: true, cascade: true, runId, rootRunId: runId, cancelledRunIds: [runId] });
        }
        throw new Error(`Unexpected tool ${name}`);
      },
    };

    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'live', initialLocale: 'zh' });
    try {
      await settle();
      // Both physical roots are rendered in the SAME topology graph & telemetry grid
      assert.equal(root.querySelectorAll('.flow-node-card').length, 2);
      assert.equal(root.querySelectorAll('.flow-telemetry-card').length, 2);
      assert.equal(root.findOne((e) => e.getAttribute('data-role') === 'project-tree-strip'), undefined);
      const footerText = root.querySelector('.flow-workbench-footer')?.textContent ?? '';
      assert.ok(footerText.includes('#724b6242'), 'Footer strips conv: prefix and shows short conversation ID');
      assert.equal(footerText.includes('conv:'), false);

      const cancelBtn = root.findOne((e) => e.getAttribute('data-action') === 'cancel-active-tree')!;
      assert.ok(cancelBtn);
      cancelBtn.click();
      await settle();
      assert.deepEqual(
        cancelCalls,
        [
          { runId: 'f6270c67-0000-0000-0000-000000000001', cascade: true },
          { runId: 'd66db4b4-0000-0000-0000-000000000002', cascade: true },
        ],
      );

      // Single-root conv: tree uses tree.rootRunId for pending lock AND falls back to tree.rootRunIds when liveRuns is empty
      const singleConvId = 'single-conv-lock-check';
      const singleRootId = 'aaaa1111-0000-0000-0000-000000000001';
      let resolveCancel!: (v: ReturnType<typeof jsonRes>) => void;
      const singleRuns: BotRunRecord[] = [
        {
          runId: singleRootId,
          conversationId: singleConvId,
          projectId: '/ws/single',
          botId: 'backend',
          botName: '后端开发',
          agent: 'codex',
          permissionMode: 'full',
          cwd: '/ws/single',
          task: 'Single root task',
          status: 'running',
          exitCode: null,
          output: '',
          commandPreview: 'codex',
          startedAt: '2026-12-02T09:00:00.000Z',
        },
      ];
      let singleCancelCount = 0;
      const singleBridge: McpAppBridge = {
        async connect() {},
        getHostCapabilities: () => ({ serverTools: {} }),
        getHostContext: () => ({ workspacePath: '/ws/single', theme: 'light', locale: 'zh' } as HostContext),
        async callServerTool({ name }) {
          if (name === 'bots_list') return jsonRes({ bots: [], pluginEnabled: true, buildId: 'b1', uiBuildId: 'u1' });
          if (name === 'bots_check_health') return jsonRes({ statuses: [] });
          if (name === 'bots_run_events') return jsonRes({ streams: [] });
          if (name === 'bots_run_history') {
            const trees = buildRunTrees(singleRuns);
            return jsonRes({ projects: summarizeProjects(trees), trees, runs: singleRuns });
          }
          if (name === 'bots_cancel_run') {
            singleCancelCount += 1;
            return new Promise((resolve) => {
              resolveCancel = resolve;
            });
          }
          throw new Error(`Unexpected tool ${name}`);
        },
      };
      const singleRoot = doc.createElement('main');
      singleRoot.clientWidth = 1200;
      await mountManagerApp(singleRoot as unknown as HTMLElement, singleBridge, { initialView: 'live', initialLocale: 'zh' });
      try {
        await settle();
        const singleBtn = singleRoot.findOne((e) => e.getAttribute('data-action') === 'cancel-active-tree')!;
        singleBtn.click();
        await Promise.resolve();
        // Second click while inflight must be ignored because pending lock uses conv:<id> key
        const pendingBtn = singleRoot.findOne((e) => e.getAttribute('data-action') === 'cancel-active-tree')!;
        assert.equal(pendingBtn.disabled, true);
        pendingBtn.click();
        assert.equal(singleCancelCount, 1);
        resolveCancel(jsonRes({ cancelled: true, cascade: true, runId: singleRootId, rootRunId: singleRootId, cancelledRunIds: [singleRootId] }));
        await settle();
      } finally {
        singleBridge.onteardown?.({} as never, {} as never);
      }
    } finally {
      bridge.onteardown?.({} as never, {} as never);
    }
  });

  it('supports topology wheel zoom, viewport toolbar controls, blank-canvas pan, node dragging with live edge recompute, click threshold guard, poll persistence, tree reset, and keyboard nudge', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const settle = async () => {
      for (let i = 0; i < 6; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    };

    const doc = Object.assign(new FakeDocument(), {
      createElementNS: (_ns: string, tag: string) => doc.createElement(tag),
    });
    const origCreate = doc.createElement.bind(doc);
    doc.createElement = (tag: string) => {
      const el = origCreate(tag);
      Object.defineProperty(el, 'clientWidth', {
        get: () => (el.className.split(' ').includes('flow-scroll') ? 960 : 0),
      });
      Object.defineProperty(el, 'clientHeight', {
        get: () => (el.className.split(' ').includes('flow-scroll') ? 320 : 0),
      });
      return el;
    };

    const makeTargetWithClosest = (chain: FakeElement[]) => ({
      closest(sel: string) {
        const parts = sel.split(',').map((s) => s.trim());
        return chain.find((node) =>
          parts.some((p) => (p.startsWith('.') ? node.className.split(/\s+/).includes(p.slice(1)) : false)),
        ) ?? null;
      },
    });

    const runsTreeA: BotRunRecord[] = [
      {
        runId: 'root-a',
        projectId: '/ws/topo',
        botId: 'lead',
        botName: '架构师',
        agent: 'codex',
        permissionMode: 'full',
        cwd: '/ws/topo',
        task: 'Orchestrate',
        status: 'completed',
        exitCode: 0,
        output: '',
        commandPreview: 'codex',
        startedAt: '2026-12-02T09:00:00.000Z',
        finishedAt: '2026-12-02T09:02:00.000Z',
        handoff: { status: 'done', summary: 'Done', artifacts: [], evidence: [], source: 'mcp_tool' },
      },
      {
        runId: 'child-a',
        rootRunId: 'root-a',
        parentRunId: 'root-a',
        callDepth: 1,
        projectId: '/ws/topo',
        botId: 'dev',
        botName: '后端开发',
        agent: 'codex',
        permissionMode: 'full',
        cwd: '/ws/topo',
        task: 'Implement',
        status: 'running',
        exitCode: null,
        output: '',
        commandPreview: 'codex',
        startedAt: '2026-12-02T09:00:10.000Z',
      },
    ];
    const runsTreeB: BotRunRecord[] = [
      {
        runId: 'root-b',
        projectId: '/ws/topo',
        botId: 'qa',
        botName: '测试工程师',
        agent: 'pi',
        permissionMode: 'plan',
        cwd: '/ws/topo',
        task: 'Verify',
        status: 'completed',
        exitCode: 0,
        output: '',
        commandPreview: 'pi',
        startedAt: '2026-12-02T08:00:00.000Z',
        finishedAt: '2026-12-02T08:01:00.000Z',
      },
    ];

    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities: () => ({ serverTools: {} }),
      getHostContext: () => ({ workspacePath: '/ws/topo', displayMode: 'fullscreen', locale: 'zh' } as HostContext),
      async callServerTool({ name, arguments: args }) {
        if (name === 'bots_list') return jsonRes({ bots: [], pluginEnabled: true, buildId: 'b1', uiBuildId: 'u1' });
        if (name === 'bots_check_health') return jsonRes({ statuses: [] });
        if (name === 'bots_run_events') return jsonRes({ streams: [] });
        if (name === 'bots_run_history') {
          const allRuns = [...runsTreeA, ...runsTreeB];
          const trees = buildRunTrees(allRuns);
          const rootRunId = (args as { rootRunId?: string })?.rootRunId;
          if (rootRunId === 'root-b') return jsonRes({ projects: summarizeProjects(trees), trees, runs: runsTreeB });
          if (rootRunId === 'root-a') return jsonRes({ projects: summarizeProjects(trees), trees, runs: runsTreeA });
          return jsonRes({ projects: summarizeProjects(trees), trees, runs: allRuns });
        }
        throw new Error(`Unexpected tool ${name}`);
      },
    };

    const root = origCreate('main');
    root.clientWidth = 1100;
    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'live', initialLocale: 'zh' });
    try {
      await settle();

      const scroller = root.querySelector('.flow-scroll')!;
      const canvas = root.querySelector('.flow-canvas')!;
      const svg = canvas.querySelector('.flow-edges')!;
      const readout = scroller.querySelector('.flow-zoom-readout')!;
      const zoomInBtn = scroller.querySelector('[data-action="flow-zoom-in"]')!;
      const zoomOutBtn = scroller.querySelector('[data-action="flow-zoom-out"]')!;
      const resetBtn = scroller.querySelector('[data-action="flow-zoom-reset"]')!;
      assert.equal(readout.textContent, '100%');
      assert.equal(resetBtn.disabled, true);

      // 1. Wheel zoom prevents default outer scroll and clamps within [0.35, 2.5]
      const wheelIn = scroller.dispatch('wheel', { deltaY: -120, clientX: 200, clientY: 120, target: makeTargetWithClosest([scroller]) });
      assert.equal(wheelIn.defaultPrevented, true);
      assert.match(canvas.getAttribute('style') ?? '', /transform:translate\([^)]+\) scale\(1\./);
      assert.notEqual(readout.textContent, '100%');
      assert.equal(resetBtn.disabled, false);

      for (let i = 0; i < 20; i += 1) {
        scroller.dispatch('wheel', { deltaY: -180, clientX: 200, clientY: 120, target: makeTargetWithClosest([scroller]) });
      }
      assert.equal(readout.textContent, '250%');
      assert.equal(zoomInBtn.disabled, true);

      for (let i = 0; i < 30; i += 1) {
        scroller.dispatch('wheel', { deltaY: 180, clientX: 200, clientY: 120, target: makeTargetWithClosest([scroller]) });
      }
      assert.equal(readout.textContent, '35%');
      assert.equal(zoomOutBtn.disabled, true);

      // Reset button restores 100%
      resetBtn.click();
      assert.equal(readout.textContent, '100%');
      assert.equal(resetBtn.disabled, true);

      // 2. Click node opens popover anchored beside node; header drag moves popover without panning canvas or closing on release
      const childNodeEl = canvas.findOne((el) => el.getAttribute('data-node-id') === 'child-a')!;
      const childCardEl = childNodeEl.querySelector('.flow-node-card')!;
      const rootNodeEl = canvas.findOne((el) => el.getAttribute('data-node-id') === 'root-a')!;
      childCardEl.click();
      const openedPopover = root.querySelector('.flow-node-popover')!;
      assert.ok(openedPopover, 'Clicking node card opens popover');
      assert.match(openedPopover.getAttribute('style') ?? '', /left:-?\d+px;top:-?\d+px/);

      const popoverHeader = openedPopover.querySelector('.flow-popover-header')!;
      const parsePopoverCoord = (style: string | null, key: 'left' | 'top') =>
        Number(new RegExp(`${key}:(-?[0-9.]+)px`).exec(style ?? '')?.[1] ?? 'NaN');
      const popLeftBefore = parsePopoverCoord(openedPopover.getAttribute('style'), 'left');
      const popTopBefore = parsePopoverCoord(openedPopover.getAttribute('style'), 'top');
      popoverHeader.dispatch('pointerdown', { button: 0, pointerId: 9, clientX: 200, clientY: 120, target: popoverHeader });
      doc.dispatch('pointermove', { pointerId: 9, clientX: 280, clientY: 170 });
      assert.equal(openedPopover.className.includes('is-dragging'), true);
      assert.equal(scroller.className.includes('is-panning'), false, 'Dragging popover does not pan canvas');
      assert.notEqual(parsePopoverCoord(openedPopover.getAttribute('style'), 'left'), popLeftBefore);
      assert.notEqual(parsePopoverCoord(openedPopover.getAttribute('style'), 'top'), popTopBefore);
      doc.dispatch('pointerup', { pointerId: 9, clientX: 280, clientY: 170 });
      assert.equal(openedPopover.className.includes('is-dragging'), false);
      doc.dispatch('click', { target: makeTargetWithClosest([]) });
      assert.ok(root.querySelector('.flow-node-popover'), 'Popover remains open after releasing drag outside');

      scroller.dispatch('pointerdown', { button: 0, pointerId: 10, clientX: 40, clientY: 40, target: makeTargetWithClosest([scroller]) });
      doc.dispatch('pointermove', { pointerId: 10, clientX: 42, clientY: 41 });
      assert.equal(scroller.className.includes('is-panning'), false, '< 4px move does not start panning');
      doc.dispatch('pointermove', { pointerId: 10, clientX: 100, clientY: 75 });
      assert.equal(scroller.className.includes('is-panning'), true, '>= 4px move activates panning');
      assert.match(canvas.getAttribute('style') ?? '', /transform:translate\(60px,35px\) scale\(1\)/);
      doc.dispatch('pointerup', { pointerId: 10, clientX: 100, clientY: 75 });
      assert.equal(scroller.className.includes('is-panning'), false);
      // Simulated click right after pan release is suppressed so popover stays open
      doc.dispatch('click', { target: makeTargetWithClosest([scroller]) });
      assert.ok(root.querySelector('.flow-node-popover'), 'Popover remains open after panning canvas');

      // Clicking Reset clears pan while keeping popover open if outside click is not triggered
      resetBtn.click();
      assert.equal(resetBtn.disabled, true);
      // Close popover before testing node drag non-trigger
      root.querySelector('.flow-popover-close')!.click();
      assert.equal(root.querySelector('.flow-node-popover'), null);

      // 3. Node dragging moves node and recomputes dispatch/return/sink edges (including left of parent & vertical overlap)
      const edgeDispatchBefore = svg.findOne((el) => el.getAttribute('data-edge-key') === 'root-a->child-a')!.getAttribute('d')!;
      const edgeSinkBefore = svg.findOne((el) => el.getAttribute('data-edge-key') === 'child-a->__sink__')!.getAttribute('d')!;
      const parseCoord = (style: string | null, key: 'left' | 'top') =>
        Number(new RegExp(`${key}:(-?[0-9.]+)px`).exec(style ?? '')?.[1] ?? 'NaN');
      const rootX = parseCoord(rootNodeEl.getAttribute('style'), 'left');
      const rootY = parseCoord(rootNodeEl.getAttribute('style'), 'top');
      const childXBefore = parseCoord(childNodeEl.getAttribute('style'), 'left');
      const childYBefore = parseCoord(childNodeEl.getAttribute('style'), 'top');

      // Drag child far left of parent (deltaX = -(childXBefore - rootX + 260))
      const dragDx = rootX - childXBefore - 260;
      const dragDy = 45;
      scroller.dispatch('pointerdown', {
        button: 0,
        pointerId: 11,
        clientX: 400,
        clientY: 200,
        target: makeTargetWithClosest([childCardEl, childNodeEl, canvas, scroller]),
      });
      doc.dispatch('pointermove', { pointerId: 11, clientX: 400 + dragDx, clientY: 200 + dragDy });
      assert.equal(childNodeEl.className.includes('is-dragging'), true);
      assert.equal(scroller.className.includes('is-node-dragging'), true);
      assert.equal(parseCoord(childNodeEl.getAttribute('style'), 'left'), childXBefore + dragDx);
      assert.equal(parseCoord(childNodeEl.getAttribute('style'), 'top'), childYBefore + dragDy);
      const edgeDispatchLeft = svg.findOne((el) => el.getAttribute('data-edge-key') === 'root-a->child-a')!.getAttribute('d')!;
      const edgeSinkLeft = svg.findOne((el) => el.getAttribute('data-edge-key') === 'child-a->__sink__')!.getAttribute('d')!;
      assert.notEqual(edgeDispatchLeft, edgeDispatchBefore);
      assert.notEqual(edgeSinkLeft, edgeSinkBefore);
      // Verify reversed horizontal direction starts from left side of root and arrives at right side of child
      const startXLeft = Number(/^M(-?[0-9.]+)/.exec(edgeDispatchLeft)?.[1] ?? 'NaN');
      const endXLeft = Number(/,(-?[0-9.]+) (-?[0-9.]+)$/.exec(edgeDispatchLeft)?.[1] ?? 'NaN');
      assert.ok(startXLeft > endXLeft, 'When child is dragged left of parent, dispatch edge routes right-to-left');

      // Drag child directly below parent (vertical overlap)
      const overlapDx = rootX - childXBefore;
      const overlapDy = rootY - childYBefore + 90;
      doc.dispatch('pointermove', { pointerId: 11, clientX: 400 + overlapDx, clientY: 200 + overlapDy });
      const edgeDispatchVert = svg.findOne((el) => el.getAttribute('data-edge-key') === 'root-a->child-a')!.getAttribute('d')!;
      assert.notEqual(edgeDispatchVert, edgeDispatchLeft);
      const startYVert = Number(/^M-?[0-9.]+ (-?[0-9.]+)/.exec(edgeDispatchVert)?.[1] ?? 'NaN');
      const endYVert = Number(/ (-?[0-9.]+)$/.exec(edgeDispatchVert)?.[1] ?? 'NaN');
      assert.ok(endYVert > startYVert, 'When child is vertically stacked below parent, dispatch edge connects bottom-to-top');

      doc.dispatch('pointerup', { pointerId: 11, clientX: 400 + overlapDx, clientY: 200 + overlapDy });
      assert.equal(childNodeEl.className.includes('is-dragging'), false);
      // Click immediately after drag release must NOT open popover
      childCardEl.click();
      assert.equal(root.querySelector('.flow-node-popover'), null, 'Dragging node does not trigger node click selection');

      // 4. 4s poll preserves zoom & dragged node offsets
      zoomInBtn.click();
      const zoomedLabelBeforePoll = readout.textContent;
      runsTreeA[1] = { ...runsTreeA[1], lastProgress: 'Halfway done' };
      t.mock.timers.tick(4_500);
      await settle();
      assert.equal(readout.textContent, zoomedLabelBeforePoll, '4s poll preserves zoom factor');
      assert.equal(parseCoord(childNodeEl.getAttribute('style'), 'left'), rootX, '4s poll preserves dragged node offset');

      // 5. Keyboard ArrowRight nudges focused node and announces via aria-live region
      childCardEl.dispatch('keydown', { key: 'ArrowRight' });
      assert.equal(parseCoord(childNodeEl.getAttribute('style'), 'left'), rootX + 16);
      assert.match(scroller.querySelector('.flow-live-region')?.textContent ?? '', /已向右移动/);

      // 5b. Coordinator anchor drag updates edges; dblclick resets zoom/pan while keeping node offset
      const coordAnchor = canvas.querySelector('[data-anchor="coordinator"]')!;
      const coordEdgeBefore = svg.findOne((el) => el.getAttribute('data-edge-key') === '__antigravity__->root-a')!.getAttribute('d')!;
      scroller.dispatch('pointerdown', {
        button: 0,
        pointerId: 12,
        clientX: 60,
        clientY: 160,
        target: makeTargetWithClosest([coordAnchor, canvas, scroller]),
      });
      doc.dispatch('pointermove', { pointerId: 12, clientX: 90, clientY: 200 });
      assert.equal(coordAnchor.className.includes('is-dragging'), true);
      assert.notEqual(
        svg.findOne((el) => el.getAttribute('data-edge-key') === '__antigravity__->root-a')!.getAttribute('d'),
        coordEdgeBefore,
      );
      doc.dispatch('pointercancel', { pointerId: 12 });
      assert.equal(coordAnchor.className.includes('is-dragging'), false);
      // pointercancel must not suppress an immediate node click
      childCardEl.click();
      assert.ok(root.querySelector('.flow-node-popover'));
      root.querySelector('.flow-popover-close')!.click();

      scroller.dispatch('dblclick', { target: makeTargetWithClosest([scroller]) });
      assert.equal(readout.textContent, '100%');
      assert.equal(parseCoord(childNodeEl.getAttribute('style'), 'left'), rootX + 16, 'dblclick keeps node offsets');

      // 5c. Mode toggle (capsule <-> expanded) resets zoom, pan, and node offsets
      const modeBtn = root.querySelector('[data-action="toggle-flow-node-mode"]')!;
      modeBtn.click();
      assert.equal(scroller.querySelector('[data-action="flow-zoom-reset"]')?.disabled, true);
      modeBtn.click();

      // 6. Switching trees resets zoom, pan, and node offsets
      const treeBBtn = root.querySelector('[data-root-run-id="root-b"]')!;
      treeBBtn.click();
      await settle();
      const nextScroller = root.querySelector('.flow-scroll')!;
      assert.equal(nextScroller.querySelector('.flow-zoom-readout')?.textContent, '100%');
      assert.equal(nextScroller.querySelector('[data-action="flow-zoom-reset"]')?.disabled, true);
    } finally {
      bridge.onteardown?.({} as never, {} as never);
    }
  });

  it('syncs live focus across projects when host conversation changes while respecting A1, A2, and manual focus overrides', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const settle = async () => {
      for (let i = 0; i < 24; i += 1) await Promise.resolve();
    };
    const projectA = '/Users/example/projects/Alpha';
    const projectB = '/Users/example/projects/Beta';
    const bots: BotConfig[] = [
      {
        id: 'dev-a',
        name: 'Alpha 研发',
        agent: 'codex',
        permissionMode: 'full',
        routingPrompt: 'Code',
        enabled: true,
        createdAt: '2026-12-02T09:00:00.000Z',
        updatedAt: '2026-12-02T09:00:00.000Z',
      },
      {
        id: 'dev-b',
        name: 'Beta 审查',
        agent: 'pi',
        permissionMode: 'plan',
        routingPrompt: 'Review',
        enabled: true,
        createdAt: '2026-12-02T09:00:00.000Z',
        updatedAt: '2026-12-02T09:00:00.000Z',
      },
    ];
    const runA: BotRunRecord = {
      runId: 'run-alpha-1',
      botId: 'dev-a',
      botName: 'Alpha 研发',
      agent: 'codex',
      permissionMode: 'full',
      task: 'Work in Alpha',
      cwd: projectA,
      projectId: projectA,
      conversationId: 'conv-alpha',
      status: 'completed',
      exitCode: 0,
      output: 'alpha done',
      commandPreview: 'codex exec',
      startedAt: '2026-12-02T10:00:00.000Z',
      finishedAt: '2026-12-02T10:01:00.000Z',
    };
    const runB: BotRunRecord = {
      runId: 'run-beta-1',
      botId: 'dev-b',
      botName: 'Beta 审查',
      agent: 'pi',
      permissionMode: 'plan',
      task: 'Review in Beta',
      cwd: projectB,
      projectId: projectB,
      conversationId: 'conv-beta',
      status: 'completed',
      exitCode: 0,
      output: 'beta done',
      commandPreview: 'pi -p',
      startedAt: '2026-12-02T10:02:00.000Z',
      finishedAt: '2026-12-02T10:03:00.000Z',
    };
    const runEmptyLate: BotRunRecord = {
      runId: 'run-empty-late-1',
      botId: 'dev-b',
      botName: 'Beta 审查',
      agent: 'pi',
      permissionMode: 'plan',
      task: 'Late run in empty conv',
      cwd: projectB,
      projectId: projectB,
      conversationId: 'conv-empty',
      status: 'running',
      exitCode: null,
      output: '',
      commandPreview: 'pi -p',
      startedAt: '2026-12-02T10:05:00.000Z',
    };

    const allRuns: BotRunRecord[] = [runA, runB];
    let hostConv = { conversationId: 'conv-alpha', seq: 1 };
    const resolveHostConvInfo = () => {
      const trees = buildRunTrees(allRuns);
      const matched = trees.find((tree) =>
        tree.conversationId === hostConv.conversationId ||
        tree.rootRunId === `conv:${hostConv.conversationId}`);
      return {
        conversationId: hostConv.conversationId,
        seq: hostConv.seq,
        ...(matched ? { projectId: matched.projectId, rootRunId: matched.rootRunId, hasRuns: true } : { hasRuns: false }),
      };
    };

    const matchesWatchChange = (afterSeq: number, afterId?: string) =>
      hostConv.seq !== afterSeq || (afterId !== undefined && hostConv.conversationId !== afterId);

    const pushHostChange = (conversationId: string) => {
      hostConv = { conversationId, seq: hostConv.seq + 1 };
      if (activeWatch && matchesWatchChange(activeWatch.afterSeq, activeWatch.afterId)) {
        const w = activeWatch;
        activeWatch = null;
        w.resolve(jsonRes({
          runs: [],
          changed: true,
          hostConversation: { conversationId: hostConv.conversationId, seq: hostConv.seq, hasRuns: false },
        }));
      }
    };

    let activeWatch: {
      afterSeq: number;
      afterId?: string;
      signal?: AbortSignal;
      resolve: (res: AppCallToolResult) => void;
    } | null = null;
    const watchSignals: AbortSignal[] = [];

    let rejectAfterConvId = false;
    let watchCallsWithConvId = 0;
    let watchCallsWithoutConvId = 0;
    const bridge: McpAppBridge = {
      connect: async () => {},
      getHostContext: () => ({ theme: 'light' } as HostContext),
      getHostCapabilities: () => ({ serverTools: {} } as HostCapabilities),
      callServerTool: async ({ name, arguments: args = {} }, opts) => {
        if (name === 'bots_list') {
          return jsonRes({ bots, enabledCount: 2, pluginEnabled: false, effectiveEnabledCount: 0, buildId: 'b-sync', uiBuildId: 'u-sync' });
        }
        if (name === 'bots_check_health') return jsonRes({ statuses: [] });
        if (name === 'bots_run_history') {
          const typed = args as { afterHostConversationSeq?: number; afterHostConversationId?: string; projectId?: string; rootRunId?: string };
          if (typed.afterHostConversationSeq !== undefined) {
            if (typed.afterHostConversationId !== undefined) {
              watchCallsWithConvId += 1;
              if (rejectAfterConvId) {
                throw new Error('Invalid arguments: unrecognized key "afterHostConversationId"');
              }
            } else {
              watchCallsWithoutConvId += 1;
            }
            if (matchesWatchChange(typed.afterHostConversationSeq, typed.afterHostConversationId)) {
              return jsonRes({
                runs: [],
                changed: true,
                hostConversation: { conversationId: hostConv.conversationId, seq: hostConv.seq, hasRuns: false },
              });
            }
            return new Promise<AppCallToolResult>((resolve) => {
              const signal = opts?.signal;
              if (signal) watchSignals.push(signal);
              activeWatch = { afterSeq: typed.afterHostConversationSeq!, afterId: typed.afterHostConversationId, signal, resolve };
              signal?.addEventListener('abort', () => {
                if (activeWatch?.resolve === resolve) activeWatch = null;
                const err = new Error('Aborted');
                err.name = 'AbortError';
                resolve(jsonRes({ runs: [], changed: false }));
              }, { once: true });
            });
          }
          const trees = buildRunTrees(allRuns);
          const projects = summarizeProjects(trees);
          if (typed.rootRunId) {
            const matched = trees.find((tree) => tree.rootRunId === typed.rootRunId && tree.projectId === typed.projectId);
            return jsonRes({ projects, runs: matched?.runs ?? [] });
          }
          const scope = typed.projectId ?? ALL_PROJECTS;
          return jsonRes({
            projects,
            trees: trees.filter((tree) => scope === ALL_PROJECTS || tree.projectId === scope),
            runs: [],
            hostConversation: resolveHostConvInfo(),
          });
        }
        if (name === 'bots_reload') {
          hostConv = { conversationId: 'conv-beta', seq: 1 };
          return jsonRes({
            reloaded: true,
            codeChanged: true,
            uiChanged: false,
            buildId: 'b-sync-2',
            uiBuildId: 'u-sync',
            cancelledRunsCount: 0,
            cancelledRunIds: [],
          });
        }
        if (name === 'bots_run_events') return jsonRes({ streams: [] });
        throw new Error(`Unexpected tool ${name}`);
      },
    };

    const doc = new FakeDocument();
    const root = doc.createElement('div');
    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'live', initialLocale: 'zh' });
    try {
      // 1. Initial host conversation 'conv-alpha' auto-focuses Alpha tree
      await settle();
      assert.ok(root.findOne((el) => el.getAttribute('data-run-id') === 'run-alpha-1'), 'initial conv-alpha rendered');
      assert.equal(root.querySelector('[data-live-focus="/Users/example/projects/Alpha"]')?.getAttribute('aria-pressed'), 'true');
      assert.ok(activeWatch, 'Host conversation watcher starts when hostConversation is supported');

      // 2. Host clicks 'conv-beta' on left sidebar -> watcher wakes immediately (no 4s tick!) and switches to Beta
      pushHostChange('conv-beta');
      await settle();
      assert.ok(root.findOne((el) => el.getAttribute('data-run-id') === 'run-beta-1'), 'switched to conv-beta immediately');
      assert.equal(root.querySelector('[data-live-focus="/Users/example/projects/Beta"]')?.getAttribute('aria-pressed'), 'true');
      t.mock.timers.tick(60);
      await settle();
      assert.ok(activeWatch, 'Host conversation watcher re-arms after 50ms');

      // 3. A1: Host clicks a plain conversation with NO ZeroGrok runs ('conv-empty') -> right panel keeps Beta unchanged
      pushHostChange('conv-empty');
      await settle();
      assert.ok(root.findOne((el) => el.getAttribute('data-run-id') === 'run-beta-1'), 'A1: empty conversation keeps current Beta panel');
      assert.equal(root.querySelector('[data-live-focus="/Users/example/projects/Beta"]')?.getAttribute('aria-pressed'), 'true');

      // 3b. When 'conv-empty' later gets an Agent run, next poll automatically switches into it
      allRuns.push(runEmptyLate);
      t.mock.timers.tick(4_000);
      await settle();
      assert.ok(root.findOne((el) => el.getAttribute('data-run-id') === 'run-empty-late-1'), 'switches into conv-empty once a run appears');

      // 4. Manual override: user clicks Alpha project in right panel -> 4s poll must NOT pull back to conv-empty
      root.querySelector('[data-live-focus="/Users/example/projects/Alpha"]')?.click();
      await settle();
      assert.ok(root.findOne((el) => el.getAttribute('data-run-id') === 'run-alpha-1'), 'manual project click switches to Alpha');
      t.mock.timers.tick(4_000);
      await settle();
      assert.ok(root.findOne((el) => el.getAttribute('data-run-id') === 'run-alpha-1'), '4s poll preserves manual Alpha override');

      // 5. A2: Switch to Bots tab -> watcher aborts; host switches conv-beta then conv-empty-2 (no runs) while away;
      //    must NOT auto-switch away from Bots, and returning to Live inspects ONLY latest (conv-empty-2) so Alpha stays!
      root.findOne((el) => el.getAttribute('data-tab') === 'bots')?.click();
      await settle();
      assert.equal(watchSignals.at(-1)?.aborted, true, 'Leaving live view aborts host conversation watch');

      pushHostChange('conv-beta');
      pushHostChange('conv-empty-2');
      await settle();
      assert.equal(root.querySelector('.live-view'), null, 'A2: stays on Bots tab on host conversation changes');

      // Return to Live -> latest is conv-empty-2 (hasRuns: false), so Alpha manual choice stays (does NOT jump to skipped conv-beta)
      root.findOne((el) => el.getAttribute('data-tab') === 'live')?.click();
      await settle();
      assert.ok(root.findOne((el) => el.getAttribute('data-run-id') === 'run-alpha-1'), 'returning to live respects A1+A2 on latest empty conv');
      t.mock.timers.tick(60);
      await settle();
      assert.ok(activeWatch, 'Watcher re-arms after returning to live');

      // Next host switch while on Live to 'conv-beta' jumps immediately again
      pushHostChange('conv-beta');
      await settle();
      assert.ok(root.findOne((el) => el.getAttribute('data-run-id') === 'run-beta-1'), 'subsequent host switch restores auto jump');
      t.mock.timers.tick(60);
      await settle();

      // 6. In-place reload without UI rebuild resets server conversationSeq to 1 -> must still track seq=1 and jump on seq=2
      root.findOne((el) => el.getAttribute('data-action') === 'reload')?.click();
      const currentWatch = (): { afterSeq: number } | null => activeWatch;
      for (let i = 0; i < 80 && !currentWatch(); i += 1) await Promise.resolve();
      assert.ok(currentWatch(), 'Watcher re-arms with reset seq after reload');
      assert.equal(currentWatch()?.afterSeq, 1);
      pushHostChange('conv-alpha');
      await settle();
      assert.ok(root.findOne((el) => el.getAttribute('data-run-id') === 'run-alpha-1'), 'reload resets seq so conv-alpha jumps immediately');
      t.mock.timers.tick(60);
      await settle();

      root.querySelector('[data-live-focus="/Users/example/projects/Beta"]')?.click();
      await settle();
      const betaPill = root.querySelector('[data-live-focus="tree-pill:conv:conv-beta"]');
      assert.ok(betaPill);
      betaPill.click();
      await settle();
      assert.ok(root.findOne((el) => el.getAttribute('data-run-id') === 'run-beta-1'), 'manual pill selection overrides the active host conversation');
      pushHostChange('conv-alpha');
      await settle();
      assert.ok(root.findOne((el) => el.getAttribute('data-run-id') === 'run-alpha-1'), 'new seq for the same host conversation re-focuses Live');
      t.mock.timers.tick(60);
      await settle();

      // 7. External server restart resetting seq (3 -> 1) and real same-seq collision (1 -> 1 with new conversationId) auto-switch,
      //    while same-conversation restart (seq 2 -> 1 on same conv) preserves manual project override
      const emitWatchRestart = (conversationId: string, seq: number, changed = true) => {
        hostConv = { conversationId, seq };
        const w = activeWatch as { resolve: (res: AppCallToolResult) => void } | null;
        if (w) {
          activeWatch = null;
          w.resolve(jsonRes({
            runs: [],
            changed,
            hostConversation: { conversationId: hostConv.conversationId, seq: hostConv.seq, hasRuns: false },
          }));
        }
      };
      emitWatchRestart('conv-beta', 1, true);
      await settle();
      assert.ok(root.findOne((el) => el.getAttribute('data-run-id') === 'run-beta-1'), 'seq reset after external restart switches to conv-beta');
      t.mock.timers.tick(60);
      await settle();

      // Even if watch returns changed=false, syncHostConvWatermark detects seq=1 collision and refreshes immediately
      emitWatchRestart('conv-alpha', 1, false);
      await settle();
      assert.ok(root.findOne((el) => el.getAttribute('data-run-id') === 'run-alpha-1'), 'same-seq collision switches even if legacy changed=false');
      t.mock.timers.tick(60);
      await settle();

      // Bump to seq=2 on conv-alpha, then manually override to Beta; restarting server back to seq=1 on same conv-alpha must keep Beta
      pushHostChange('conv-alpha');
      await settle();
      t.mock.timers.tick(60);
      await settle();
      root.querySelector('[data-live-focus="/Users/example/projects/Beta"]')?.click();
      await settle();
      assert.ok(root.findOne((el) => el.getAttribute('data-run-id') === 'run-empty-late-1'));
      emitWatchRestart('conv-alpha', 1, true);
      await settle();
      assert.ok(root.findOne((el) => el.getAttribute('data-run-id') === 'run-empty-late-1'), 'same-conversation seq reset preserves manual Beta override');
      t.mock.timers.tick(60);
      await settle();

      // 8. Empty conversationId on seq=1 restart clears lastSeenHostConvId & lastHandledHostConvSeq without a 50ms loop,
      //    so subsequent conv-beta at seq=2 switches immediately; legacy server rejecting afterHostConversationId falls back cleanly
      const beforeEmptyCalls = watchCallsWithConvId + watchCallsWithoutConvId;
      emitWatchRestart('', 1, true);
      await settle();
      t.mock.timers.tick(60);
      await settle();
      const wAfterEmpty = activeWatch as { afterId?: string } | null;
      assert.ok(wAfterEmpty, 'Empty conversationId restart settles into clean pending watch without looping');
      assert.equal(wAfterEmpty.afterId, undefined, 'Empty conversationId clears stale afterId so watch does not spin');
      assert.ok((watchCallsWithConvId + watchCallsWithoutConvId) - beforeEmptyCalls <= 2);

      // Same-seq ''@1 -> conv-beta@1 collision after manual project override must still reset lastHandledHostConvSeq and switch
      root.querySelector('[data-live-focus="/Users/example/projects/Alpha"]')?.click();
      await settle();
      assert.ok(root.findOne((el) => el.getAttribute('data-run-id') === 'run-alpha-1'), 'manual Alpha override advances lastHandledHostConvSeq to 1 while host is empty');
      emitWatchRestart('conv-beta', 1, false);
      await settle();
      assert.ok(root.findOne((el) => el.getAttribute('data-run-id') === 'run-beta-1'), 'empty@1 -> conv-beta@1 collision resets watermark and auto-switches');
      t.mock.timers.tick(60);
      await settle();

      // Simulate legacy server rejecting afterHostConversationId -> falls back cleanly to seq-only watch
      rejectAfterConvId = true;
      const prevWithout = watchCallsWithoutConvId;
      pushHostChange('conv-alpha');
      await settle();
      t.mock.timers.tick(60);
      await settle();
      t.mock.timers.tick(60);
      await settle();
      assert.ok(watchCallsWithoutConvId > prevWithout, 'Legacy schema error on afterHostConversationId falls back to seq-only watch');
      assert.ok(activeWatch, 'Fallback seq-only watch remains active');
    } finally {
      bridge.onteardown?.({} as never, {} as never);
      assert.equal(watchSignals.at(-1)?.aborted, true, 'Teardown aborts active watcher');
    }
  });

  it('opens Settings drawer from gear button, isolates Light/Dark theme from host changes, persists auto-update/limits, and installs update with reload', async () => {
    const doc = new FakeDocument();
    const root = doc.createElement('div');
    const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
    let currentSettings = {
      pluginEnabled: true,
      autoUpdate: false,
      maxConcurrentPerBot: 5,
      maxConcurrentGlobal: 10,
      maxConcurrentPerEngine: 6,
      maxRunsRetained: 500,
      envOverrides: {
        maxConcurrentPerBot: false,
        maxConcurrentGlobal: false,
        maxConcurrentPerEngine: false,
      },
    };
    let currentTheme = 'system';
    let currentUpdateStatus: Record<string, unknown> = {
      packageName: 'zerogrok',
      currentVersion: '0.1.0',
      updateAvailable: false,
      autoUpdate: false,
      phase: 'idle',
    };

    const bridge: McpAppBridge = {
      connect: async () => {},
      getHostCapabilities: () => ({}),
      getHostContext: () => ({ theme: 'dark', locale: 'zh' }),
      callServerTool: async ({ name, arguments: args = {} }) => {
        calls.push({ name, args });
        if (name === 'bots_list') {
          return {
            content: [],
            structuredContent: {
              bots: [],
              enabledCount: 0,
              pluginEnabled: true,
              effectiveEnabledCount: 0,
              buildId: 'b1',
              uiBuildId: 'u1',
              locale: 'zh',
              theme: currentTheme,
              pluginVersion: '0.1.0',
              pluginSettings: currentSettings,
              updateStatus: currentUpdateStatus,
            },
          };
        }
        if (name === 'bots_diagnose') {
          const runGc = Boolean(args.runGc);
          return {
            content: [],
            structuredContent: {
              runtime: { pid: 1, nodeVersion: 'v24', platform: 'darwin', uptimeSec: 1, loadedBuildId: 'b1', loadedUiBuildId: 'u1', loadedAt: '', needsReload: false, serverRestartNeeded: false },
              store: { dataDir: '/tmp', pluginEnabled: true, lock: { exists: false, stale: false } },
              summary: { botCount: 0, enabledBotCount: 0, totalRuns: 0, activeInProcessCount: 0, runningOnDiskCount: 0, deadRunningCount: 0 },
              gc: { executed: runGc, removedOutputs: runGc ? 0 : 2, removedEvents: 0, removedHookStates: 0, freedBytes: 2048, remainingBytes: 4096 },
              issues: [],
            },
          };
        }
        if (name === 'bots_update_settings') {
          if (typeof args.theme === 'string') currentTheme = args.theme;
          currentSettings = {
            ...currentSettings,
            ...(typeof args.autoUpdate === 'boolean' ? { autoUpdate: args.autoUpdate } : {}),
            ...(typeof args.maxConcurrentPerBot === 'number' ? { maxConcurrentPerBot: args.maxConcurrentPerBot } : {}),
            ...(typeof args.maxConcurrentGlobal === 'number' ? { maxConcurrentGlobal: args.maxConcurrentGlobal } : {}),
            ...(typeof args.maxConcurrentPerEngine === 'number' ? { maxConcurrentPerEngine: args.maxConcurrentPerEngine } : {}),
            ...(typeof args.maxRunsRetained === 'number' ? { maxRunsRetained: args.maxRunsRetained } : {}),
          };
          currentUpdateStatus = { ...currentUpdateStatus, autoUpdate: currentSettings.autoUpdate };
          return {
            content: [],
            structuredContent: {
              theme: currentTheme,
              locale: 'zh',
              pluginSettings: currentSettings,
              updateStatus: currentUpdateStatus,
            },
          };
        }
        if (name === 'bots_check_update') {
          currentUpdateStatus = {
            packageName: 'zerogrok',
            currentVersion: '0.1.0',
            latestVersion: '0.2.0',
            updateAvailable: true,
            autoUpdate: currentSettings.autoUpdate,
            phase: 'available',
            checkedAt: '2026-12-02T15:00:00.000Z',
          };
          return { content: [], structuredContent: currentUpdateStatus };
        }
        if (name === 'bots_install_update') {
          currentUpdateStatus = {
            packageName: 'zerogrok',
            currentVersion: '0.2.0',
            latestVersion: '0.2.0',
            updateAvailable: false,
            autoUpdate: currentSettings.autoUpdate,
            phase: 'applied',
            reloadRequired: true,
            restartRequired: false,
          };
          return { content: [], structuredContent: currentUpdateStatus };
        }
        if (name === 'bots_reload') {
          return {
            content: [],
            structuredContent: { reloaded: true, buildId: 'b2', uiBuildId: 'u1', cancelledRunsCount: 0 },
          };
        }
        if (name === 'bots_check_health') return { content: [], structuredContent: { statuses: [] } };
        if (name === 'bots_run_history') return { content: [], structuredContent: { runs: [] } };
        return { content: [], structuredContent: {} };
      },
    };

    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'bots' });
    await new Promise((r) => setTimeout(r, 15));

    // Initial host theme is dark under system mode
    assert.equal(doc.documentElement.getAttribute('data-theme-mode'), 'system');
    assert.equal(doc.documentElement.getAttribute('data-theme'), 'dark');

    // Open Settings drawer via gear button
    const gear = root.findOne((el) => el.getAttribute('data-action') === 'open-settings');
    assert.ok(gear, 'Topbar gear button exists');
    gear.click();
    await new Promise((r) => setTimeout(r, 10));

    const drawer = root.findOne((el) => el.getAttribute('data-role') === 'settings-drawer');
    assert.ok(drawer, 'Settings drawer rendered');

    // Switch to explicit Light mode -> host switching back to dark/light does NOT override explicit Light!
    root.findOne((el) => el.getAttribute('data-action') === 'set-theme' && el.getAttribute('data-theme-value') === 'light')?.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(doc.documentElement.getAttribute('data-theme-mode'), 'light');
    assert.equal(doc.documentElement.getAttribute('data-theme'), 'light');

    bridge.onhostcontextchanged?.({ theme: 'dark' });
    assert.equal(doc.documentElement.getAttribute('data-theme'), 'light', 'Explicit light resists host dark change');

    // Toggle auto-update ON
    root.findOne((el) => el.getAttribute('data-action') === 'toggle-auto-update')?.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(calls.some((c) => c.name === 'bots_update_settings' && c.args.autoUpdate === true));

    // Save updated concurrency & run retention limits
    const perBotInput = root.findOne((el) => el.getAttribute('name') === 'settings-maxConcurrentPerBot');
    const retentionInput = root.findOne((el) => el.getAttribute('name') === 'settings-maxRunsRetained');
    assert.ok(perBotInput && retentionInput);
    perBotInput.value = '3';
    perBotInput.dispatch('input');
    retentionInput.value = '80';
    retentionInput.dispatch('input');
    root.findOne((el) => el.getAttribute('data-action') === 'save-settings-limits')?.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(calls.some((c) => c.name === 'bots_update_settings' && c.args.maxConcurrentPerBot === 3 && c.args.maxRunsRetained === 80));

    // Clean cache in Settings
    root.findOne((el) => el.getAttribute('data-action') === 'clean-cache')?.click();
    await new Promise((r) => setTimeout(r, 10));
    assert.ok(calls.some((c) => c.name === 'bots_diagnose' && c.args.runGc === true));

    // Check update & install -> triggers bots_reload automatically when reloadRequired && !restartRequired
    root.findOne((el) => el.getAttribute('data-action') === 'check-update')?.click();
    await new Promise((r) => setTimeout(r, 10));
    const installBtn = root.findOne((el) => el.getAttribute('data-action') === 'install-update');
    assert.ok(installBtn, 'Install button appears when updateAvailable is true');
    installBtn.click();
    await new Promise((r) => setTimeout(r, 20));
    assert.ok(calls.some((c) => c.name === 'bots_install_update'));
    assert.ok(calls.some((c) => c.name === 'bots_reload'));
  });

  it('follows selected conversation tree when its projectId moves (both hostConversation same-seq and modern scoped fallback) without looping on evicted replay', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const settle = async () => {
      for (let i = 0; i < 24; i += 1) await Promise.resolve();
    };
    const projectTarget = '/Users/example/projects/测试';
    const projectOther = '/Users/example/projects/Other';

    // 1. Direct advanceLiveFocus check: terminal selected tree moving into a project that already has another running tree keeps the moved tree selected
    const directTrees = buildRunTrees([
      {
        runId: 'r-moved',
        botId: 'dev',
        botName: '后端开发',
        agent: 'antigravity',
        permissionMode: 'full',
        task: 'Moved task',
        cwd: projectTarget,
        projectId: projectTarget,
        conversationId: 'c-direct',
        status: 'completed',
        exitCode: 0,
        output: 'ok',
        commandPreview: 'agy',
        startedAt: '2026-12-03T01:00:00.000Z',
        finishedAt: '2026-12-03T01:01:00.000Z',
      },
      {
        runId: 'r-other-running',
        botId: 'dev',
        botName: '后端开发',
        agent: 'antigravity',
        permissionMode: 'full',
        task: 'Other running',
        cwd: projectTarget,
        projectId: projectTarget,
        conversationId: 'c-other',
        status: 'running',
        exitCode: null,
        output: '',
        commandPreview: 'agy',
        startedAt: '2026-12-03T01:02:00.000Z',
      },
    ]);
    const nextFocus = advanceLiveFocus(
      { projectScope: UNATTRIBUTED_PROJECT, activeRootRunId: 'conv:c-direct' },
      summarizeProjects(directTrees),
      directTrees,
    );
    assert.equal(nextFocus.projectScope, projectTarget);
    assert.equal(nextFocus.activeRootRunId, 'conv:c-direct');

    // 2. End-to-end mounted Live panel check (modern scoped bots_run_history)
    let includeHostConv = true;
    let allHistoryCalls = 0;
    const allRuns: BotRunRecord[] = [
      {
        runId: 'r-move-1',
        botId: 'dev',
        botName: '后端开发',
        agent: 'antigravity',
        permissionMode: 'full',
        task: 'Initial unattributed run',
        cwd: '/tmp/implicit',
        projectUnattributed: true,
        conversationId: 'conv-move',
        status: 'running',
        exitCode: null,
        output: '',
        commandPreview: 'agy',
        startedAt: '2026-12-03T01:10:00.000Z',
      },
      {
        runId: 'r-keep-other',
        botId: 'dev',
        botName: '后端开发',
        agent: 'antigravity',
        permissionMode: 'full',
        task: 'Other project tree',
        cwd: projectOther,
        projectId: projectOther,
        conversationId: 'conv-other',
        status: 'completed',
        exitCode: 0,
        output: 'done',
        commandPreview: 'agy',
        startedAt: '2026-12-03T01:05:00.000Z',
        finishedAt: '2026-12-03T01:06:00.000Z',
      },
    ];

    const bridge: McpAppBridge = {
      connect: async () => {},
      getHostContext: () => ({ theme: 'light' } as HostContext),
      getHostCapabilities: () => ({ serverTools: {} } as HostCapabilities),
      callServerTool: async ({ name, arguments: args = {} }, opts) => {
        if (name === 'bots_list') {
          return jsonRes({ bots: [], enabledCount: 0, pluginEnabled: false, effectiveEnabledCount: 0, buildId: 'b-m', uiBuildId: 'u-m' });
        }
        if (name === 'bots_check_health') return jsonRes({ statuses: [] });
        if (name === 'bots_run_events') return jsonRes({ streams: [] });
        if (name === 'bots_run_history') {
          const typed = args as { afterHostConversationSeq?: number; projectId?: string; rootRunId?: string };
          if (typed.afterHostConversationSeq !== undefined) {
            return new Promise<AppCallToolResult>((resolve) => {
              opts?.signal?.addEventListener('abort', () => resolve(jsonRes({ runs: [], changed: false })), { once: true });
            });
          }
          const trees = buildRunTrees(allRuns);
          const projects = summarizeProjects(trees);
          if (typed.rootRunId) {
            const matched = trees.find((tree) => tree.rootRunId === typed.rootRunId && tree.projectId === typed.projectId);
            return jsonRes({ projects, runs: matched?.runs ?? [] });
          }
          const scope = typed.projectId ?? ALL_PROJECTS;
          if (scope === ALL_PROJECTS) allHistoryCalls += 1;
          const matchedHost = trees.find((tree) => tree.rootRunId === 'conv:conv-move');
          return jsonRes({
            projects,
            trees: trees.filter((tree) => scope === ALL_PROJECTS || tree.projectId === scope),
            runs: [],
            ...(includeHostConv
              ? {
                  hostConversation: {
                    conversationId: 'conv-move',
                    seq: 1,
                    ...(matchedHost
                      ? { projectId: matchedHost.projectId, rootRunId: matchedHost.rootRunId, hasRuns: true }
                      : { hasRuns: false }),
                  },
                }
              : {}),
          });
        }
        throw new Error(`Unexpected tool ${name}`);
      },
    };

    const doc = new FakeDocument();
    const root = doc.createElement('div');
    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'live', initialLocale: 'zh' });
    try {
      await settle();
      assert.equal(root.querySelector(`[data-live-focus="${UNATTRIBUTED_PROJECT}"]`)?.getAttribute('aria-pressed'), 'true');
      assert.ok(root.findOne((el) => el.getAttribute('data-run-id') === 'r-move-1'));

      // 2a. Same hostConversation seq=1, but conv:conv-move's projectId updates to projectTarget -> panel follows immediately
      allRuns[0] = { ...allRuns[0], projectUnattributed: undefined, projectId: projectTarget, cwd: projectTarget };
      t.mock.timers.tick(2_000);
      await settle();
      assert.equal(root.querySelector(`[data-live-focus="${projectTarget}"]`)?.getAttribute('aria-pressed'), 'true');
      assert.ok(root.findOne((el) => el.getAttribute('data-run-id') === 'r-move-1'));

      // 2b. Without hostConversation, modern scoped mode still detects conv:conv-move moving to projectOther via single ALL_PROJECTS lookup
      includeHostConv = false;
      const callsBeforeMove = allHistoryCalls;
      allRuns[0] = {
        ...allRuns[0],
        projectId: projectOther,
        cwd: projectOther,
        status: 'completed',
        exitCode: 0,
        finishedAt: '2026-12-03T01:12:00.000Z',
      };
      t.mock.timers.tick(2_000);
      await settle();
      assert.equal(root.querySelector(`[data-live-focus="${projectOther}"]`)?.getAttribute('aria-pressed'), 'true');
      assert.equal(allHistoryCalls - callsBeforeMove, 1, 'Fetched ALL_PROJECTS once to locate moved tree');

      // 2c. Evicting terminal conv:conv-move while another project still has trees checks ALL_PROJECTS at most once (no poll loop)
      allRuns.push({
        runId: 'r-target-keep',
        botId: 'dev',
        botName: '后端开发',
        agent: 'antigravity',
        permissionMode: 'full',
        task: 'Target project tree',
        cwd: projectTarget,
        projectId: projectTarget,
        conversationId: 'conv-target',
        status: 'completed',
        exitCode: 0,
        output: 'ok',
        commandPreview: 'agy',
        startedAt: '2026-12-03T01:13:00.000Z',
        finishedAt: '2026-12-03T01:14:00.000Z',
      });
      allRuns.splice(
        allRuns.findIndex((r) => r.runId === 'r-move-1'),
        1,
      );
      allRuns.splice(
        allRuns.findIndex((r) => r.runId === 'r-keep-other'),
        1,
      );
      const callsBeforeEvict = allHistoryCalls;
      t.mock.timers.tick(4_000);
      await settle();
      assert.equal(allHistoryCalls - callsBeforeEvict, 1, 'First poll after eviction checks ALL_PROJECTS once');
      t.mock.timers.tick(4_000);
      await settle();
      assert.equal(allHistoryCalls - callsBeforeEvict, 1, 'Subsequent polls do not repeat ALL_PROJECTS check on evicted replay');
    } finally {
      bridge.onteardown?.({} as never, {} as never);
    }
  });

  it('promotes top-3 cards immediately on new messages without 3s delay and unpins on outside click', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const settle = async () => {
      for (let i = 0; i < 12; i += 1) await Promise.resolve();
    };
    const makeLiveRun = (idx: number, actIso: string, calls: number): BotRunRecord => ({
      runId: `dyn-r${idx}`,
      ...(idx > 1 ? { rootRunId: 'dyn-r1', parentRunId: 'dyn-r1', callDepth: 1 } : {}),
      botId: `bot-${idx}`,
      botName: `Agent ${idx}`,
      agent: 'codex',
      permissionMode: 'full',
      cwd: '/ws/dyn',
      projectId: '/ws/dyn',
      task: `Task ${idx}`,
      status: 'running',
      exitCode: null,
      output: '',
      commandPreview: 'codex',
      startedAt: `2026-12-03T01:00:0${idx}.000Z`,
      lastActivityAt: actIso,
      lastProgress: `step ${calls}`,
      telemetry: { throughSeq: calls, totalToolCalls: calls, tools: [] },
    });

    let step = 0;
    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities: () => ({ serverTools: {} }),
      getHostContext: () => ({ theme: 'light', locale: 'zh' }),
      async callServerTool({ name }) {
        if (name === 'bots_list') return jsonRes({ bots: [] });
        if (name === 'bots_check_health') return jsonRes({ statuses: [] });
        if (name === 'bots_run_events') {
          const ev4 = step >= 1 ? [{
            seq: 2, at: '2026-12-03T01:01:10.000Z', runId: 'dyn-r4', botId: 'bot-4', botName: 'Agent 4', kind: 'message', text: 'new msg from 4',
          }] : [];
          const ev3 = step >= 2 ? [{
            seq: 2, at: '2026-12-03T01:01:11.000Z', runId: 'dyn-r3', botId: 'bot-3', botName: 'Agent 3', kind: 'message', text: 'new msg from 3',
          }] : [];
          return jsonRes({
            rootRunId: 'dyn-r1',
            streams: [
              { runId: 'dyn-r4', events: ev4, nextSeq: ev4.length ? 2 : 0, hasMore: false },
              { runId: 'dyn-r3', events: ev3, nextSeq: ev3.length ? 2 : 0, hasMore: false },
            ],
          });
        }
        const runs: BotRunRecord[] = [
          makeLiveRun(1, '2026-12-03T01:00:10.000Z', 1),
          makeLiveRun(2, '2026-12-03T01:00:09.000Z', 1),
          makeLiveRun(3, step >= 2 ? '2026-12-03T01:01:11.000Z' : '2026-12-03T01:00:08.000Z', step >= 2 ? 2 : 1),
          makeLiveRun(4, step >= 1 ? '2026-12-03T01:01:10.000Z' : '2026-12-03T01:00:07.000Z', step >= 1 ? 2 : 1),
        ];
        const trees = buildRunTrees(runs);
        return jsonRes({ projects: summarizeProjects(trees), trees, runs });
      },
    };
    const doc = Object.assign(new FakeDocument(), {
      createElementNS: (_ns: string, tag: string) => doc.createElement(tag),
    });
    const root = doc.createElement('div');
    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'live', initialLocale: 'zh' });
    try {
      await settle();
      const getOrder = () =>
        root.findAll((el) => el.className.startsWith('flow-telemetry-card')).map((el) => el.getAttribute('data-run-id'));
      assert.deepEqual(getOrder(), ['dyn-r1', 'dyn-r2', 'dyn-r3', 'dyn-r4']);

      const findCard = (runId: string) =>
        root.findOne((el) => el.className.includes('flow-telemetry-card') && el.getAttribute('data-run-id') === runId)!;

      // Pin slot 1 (dyn-r1) by clicking its card
      findCard('dyn-r1').click();
      assert.equal(findCard('dyn-r1').getAttribute('data-spotlight-locked'), 'true');

      // New message arrives for dyn-r4: dyn-r1 stays pinned at 01, dyn-r4 immediately moves into 02 (no 3s wait)
      step = 1;
      t.mock.timers.tick(2_000);
      await settle();
      assert.deepEqual(getOrder(), ['dyn-r1', 'dyn-r4', 'dyn-r2', 'dyn-r3']);

      // Click outside cards/popover (on stream viewport) -> unpins dyn-r1 immediately
      const vp = root.querySelector('.flow-stream-viewport')!;
      doc.dispatch('click', { target: vp });
      assert.equal(findCard('dyn-r1').getAttribute('data-spotlight-locked'), 'false');

      // New message arrives for dyn-r3 -> now unpinned, dyn-r3 immediately takes slot 01!
      step = 2;
      t.mock.timers.tick(2_000);
      await settle();
      assert.deepEqual(getOrder(), ['dyn-r3', 'dyn-r1', 'dyn-r4', 'dyn-r2']);
    } finally {
      bridge.onteardown?.({} as never, {} as never);
    }
  });

  it('glides moved telemetry cards smoothly with FLIP translate3d deltas across slots and respects reduced motion', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const settle = async () => {
      for (let i = 0; i < 12; i += 1) await Promise.resolve();
    };
    const prevWin = (globalThis as { window?: unknown }).window;
    const prevRaf = (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
    const prevCaf = (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame;

    let reducedMotion = false;
    let rafSeq = 1;
    const rafQueue = new Map<number, (ts: number) => void>();
    (globalThis as { window?: unknown }).window = {
      matchMedia: (q: string) => ({ matches: q.includes('prefers-reduced-motion: reduce') && reducedMotion }),
    };
    (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = (cb: (ts: number) => void) => {
      const id = rafSeq++;
      rafQueue.set(id, cb);
      return id;
    };
    (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = (id: number) => {
      rafQueue.delete(id);
    };
    const flushNextRafFrame = () => {
      const items = [...rafQueue.entries()];
      rafQueue.clear();
      for (const [, cb] of items) cb(Date.now());
    };
    t.after(() => {
      if (prevWin === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window?: unknown }).window = prevWin;
      if (prevRaf === undefined) delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
      else (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame = prevRaf;
      if (prevCaf === undefined) delete (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame;
      else (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame = prevCaf;
    });

    const makeRun = (idx: number, actIso: string, calls: number): BotRunRecord => ({
      runId: `flip-r${idx}`,
      ...(idx > 1 ? { rootRunId: 'flip-r1', parentRunId: 'flip-r1', callDepth: 1 } : {}),
      botId: `bot-${idx}`,
      botName: `Agent ${idx}`,
      agent: 'codex',
      permissionMode: 'full',
      cwd: '/ws/flip',
      projectId: '/ws/flip',
      task: `Task ${idx}`,
      status: 'running',
      exitCode: null,
      output: '',
      commandPreview: 'codex',
      startedAt: `2026-12-03T02:00:0${idx}.000Z`,
      lastActivityAt: actIso,
      lastProgress: `step ${calls}`,
      telemetry: { throughSeq: calls, totalToolCalls: calls, tools: [] },
    });

    let step = 0;
    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities: () => ({ serverTools: {} }),
      getHostContext: () => ({ theme: 'light', locale: 'zh' }),
      async callServerTool({ name }) {
        if (name === 'bots_list') return jsonRes({ bots: [] });
        if (name === 'bots_check_health') return jsonRes({ statuses: [] });
        if (name === 'bots_run_events') {
          const ev4 = step >= 1 ? [{
            seq: 2, at: '2026-12-03T02:01:10.000Z', runId: 'flip-r4', botId: 'bot-4', botName: 'Agent 4', kind: 'message', text: 'msg 4',
          }] : [];
          const ev3 = step >= 2 ? [{
            seq: 2, at: '2026-12-03T02:01:12.000Z', runId: 'flip-r3', botId: 'bot-3', botName: 'Agent 3', kind: 'message', text: 'msg 3',
          }] : [];
          return jsonRes({
            rootRunId: 'flip-r1',
            streams: [
              { runId: 'flip-r4', events: ev4, nextSeq: ev4.length ? 2 : 0, hasMore: false },
              { runId: 'flip-r3', events: ev3, nextSeq: ev3.length ? 2 : 0, hasMore: false },
            ],
          });
        }
        const runs: BotRunRecord[] = [
          makeRun(1, '2026-12-03T02:00:10.000Z', 1),
          makeRun(2, '2026-12-03T02:00:09.000Z', 1),
          makeRun(3, step >= 2 ? '2026-12-03T02:01:12.000Z' : '2026-12-03T02:00:08.000Z', step >= 2 ? 2 : 1),
          makeRun(4, step >= 1 ? '2026-12-03T02:01:10.000Z' : '2026-12-03T02:00:07.000Z', step >= 1 ? 2 : 1),
        ];
        const trees = buildRunTrees(runs);
        return jsonRes({ projects: summarizeProjects(trees), trees, runs });
      },
    };

    const doc = Object.assign(new FakeDocument(), {
      createElementNS: (_ns: string, tag: string) => doc.createElement(tag),
    });
    const root = doc.createElement('div');
    const origCreate = doc.createElement.bind(doc);
    doc.createElement = (tag: string) => {
      const node = origCreate(tag) as FakeElement & {
        style?: { transition: string; transform: string };
        offsetHeight?: number;
        getBoundingClientRect?: () => { left: number; top: number; right: number; bottom: number; width: number; height: number };
      };
      node.style = { transition: '', transform: '' };
      node.offsetHeight = 100;
      node.getBoundingClientRect = () => {
        if (!node.className.includes('flow-telemetry-card')) {
          return { left: 0, top: 0, right: 200, bottom: 100, width: 200, height: 100 };
        }
        const grid = root.querySelector('.flow-telemetry-grid');
        const cards = grid ? grid.findAll((c) => c.className.includes('flow-telemetry-card')) : [];
        const idx = Math.max(0, cards.indexOf(node));
        // Slots 0..2 sit at y=0, 110, 220; rest slot 3 sits below .tc-rest-divider at y=350
        const top = idx >= 3 ? 350 : idx * 110;
        return { left: 10, top, right: 230, bottom: top + 100, width: 220, height: 100 };
      };
      return node;
    };

    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'live', initialLocale: 'zh' });
    try {
      await settle();
      const findCard = (runId: string) =>
        root.findOne((el) => el.className.includes('flow-telemetry-card') && el.getAttribute('data-run-id') === runId)! as FakeElement & {
          style: { transition: string; transform: string };
        };

      // 1. Trigger reorder: flip-r4 moves from rest (y=350) to slot 01 (y=0), pushing r1->110, r2->220, r3->350
      step = 1;
      t.mock.timers.tick(1_500);
      await settle();

      const c4 = findCard('flip-r4');
      const c1 = findCard('flip-r1');
      const c2 = findCard('flip-r2');
      const c3 = findCard('flip-r3');

      // Invert phase: every moved card receives exact delta translate3d and FLIP classes without conflicting keyframe animation
      assert.ok(c4.className.includes('is-flip-moving'));
      assert.ok(c4.className.includes('is-flip-promoted'));
      assert.ok(!c4.className.includes('is-spotlight-entering'));
      assert.equal(c4.style.transition, 'none');
      assert.equal(c4.style.transform, 'translate3d(0px, 350px, 0)');

      assert.ok(c1.className.includes('is-flip-moving'));
      assert.equal(c1.style.transform, 'translate3d(0px, -110px, 0)');
      assert.ok(c2.className.includes('is-flip-moving'));
      assert.equal(c2.style.transform, 'translate3d(0px, -110px, 0)');
      assert.ok(c3.className.includes('is-flip-moving'));
      assert.equal(c3.style.transform, 'translate3d(0px, -130px, 0)');

      // Play phase across double-rAF: frame 1 commits inverted state, frame 2 clears transition & transform to start CSS glide
      flushNextRafFrame();
      assert.equal(c4.style.transform, 'translate3d(0px, 350px, 0)');
      flushNextRafFrame();
      assert.equal(c4.style.transition, '');
      assert.equal(c4.style.transform, '');
      assert.equal(c1.style.transform, '');
      assert.equal(c2.style.transform, '');
      assert.equal(c3.style.transform, '');
      assert.ok(c4.className.includes('is-flip-moving'));

      // Cleanup on transitionend (or 520ms timer) removes moving/promoted classes
      c4.dispatch('transitionend', { propertyName: 'transform' });
      assert.ok(!c4.className.includes('is-flip-moving'));
      assert.ok(!c4.className.includes('is-flip-promoted'));
      t.mock.timers.tick(550);
      assert.ok(!c1.className.includes('is-flip-moving'));
      assert.ok(!c2.className.includes('is-flip-moving'));
      assert.ok(!c3.className.includes('is-flip-moving'));

      // 2. With prefers-reduced-motion: reduce, reordering skips FLIP transforms
      reducedMotion = true;
      step = 2;
      t.mock.timers.tick(1_500);
      await settle();
      const c3Reduced = findCard('flip-r3');
      assert.ok(!c3Reduced.className.includes('is-flip-moving'));
      assert.equal(c3Reduced.style.transform, '');
    } finally {
      bridge.onteardown?.({} as never, {} as never);
    }
  });

  it('keeps spotlight order stable across silent telemetry heartbeats and promotes only on visible stream events with event-time tie-breaking', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const settle = async () => {
      for (let i = 0; i < 12; i += 1) await Promise.resolve();
    };
    const makeRun = (
      idx: number,
      opts: {
        status?: BotRunRecord['status'];
        lastActivityAt: string;
        lastProgress: string;
        throughSeq: number;
        totalToolCalls: number;
        totalTokens: number;
      },
    ): BotRunRecord => ({
      runId: `conv-r${idx}`,
      ...(idx > 1 ? { rootRunId: 'conv-r1', parentRunId: 'conv-r1', callDepth: 1 } : {}),
      botId: `bot-${idx}`,
      botName: `Agent ${idx}`,
      agent: 'codex',
      permissionMode: 'full',
      cwd: '/ws/conv',
      projectId: '/ws/conv',
      task: `Task ${idx}`,
      status: opts.status ?? 'running',
      exitCode: opts.status === 'cancelled' ? 130 : null,
      output: '',
      commandPreview: 'codex',
      startedAt: `2026-12-03T03:00:0${idx}.000Z`,
      ...(opts.status === 'cancelled' ? { finishedAt: '2026-12-03T03:00:12.000Z' } : {}),
      lastActivityAt: opts.lastActivityAt,
      lastProgress: opts.lastProgress,
      telemetry: {
        throughSeq: opts.throughSeq,
        totalToolCalls: opts.totalToolCalls,
        tools: [],
        usage: { totalTokens: opts.totalTokens, inputTokens: opts.totalTokens, outputTokens: 0 },
      },
    });

    let step = 0;
    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities: () => ({ serverTools: {} }),
      getHostContext: () => ({ theme: 'light', locale: 'zh' }),
      async callServerTool({ name, arguments: args }) {
        if (name === 'bots_list') return jsonRes({ bots: [] });
        if (name === 'bots_check_health') return jsonRes({ statuses: [] });
        if (name === 'bots_run_events') {
          const cursors = ((args as { afterSeqByRun?: Record<string, number> } | undefined)?.afterSeqByRun) ?? {};
          const ev1 = step >= 4 && (cursors['conv-r1'] ?? 0) < 3
            ? [{ seq: 3, at: '2026-12-03T03:02:20.000Z', runId: 'conv-r1', botId: 'bot-1', botName: 'Agent 1', kind: 'message', text: 'r1 newer event' }]
            : [];
          const ev2 = step === 3 && (cursors['conv-r2'] ?? 0) < 2
            ? [{ seq: 2, at: '2026-12-03T03:01:10.000Z', runId: 'conv-r2', botId: 'bot-2', botName: 'Agent 2', kind: 'tool_start', toolName: 'rg', text: 'rg: foo' }]
            : step >= 4 && (cursors['conv-r2'] ?? 0) < 3
              ? [{ seq: 3, at: '2026-12-03T03:02:15.000Z', runId: 'conv-r2', botId: 'bot-2', botName: 'Agent 2', kind: 'message', text: 'r2 earlier event' }]
              : [];
          return jsonRes({
            rootRunId: 'conv-r1',
            streams: [
              { runId: 'conv-r1', events: ev1, nextSeq: step >= 4 ? 3 : 0, hasMore: false },
              { runId: 'conv-r2', events: ev2, nextSeq: step >= 4 ? 3 : step >= 3 ? 2 : 0, hasMore: false },
              { runId: 'conv-r3', events: [], nextSeq: 0, hasMore: false },
            ],
          });
        }
        const runs: BotRunRecord[] = [
          makeRun(1, {
            lastActivityAt: step === 0 ? '2026-12-03T03:00:10.000Z'
              : step === 1 ? '2026-12-03T03:00:20.000Z'
              : step === 2 ? '2026-12-03T03:00:45.000Z'
              : step === 3 ? '2026-12-03T03:00:45.000Z'
              : '2026-12-03T03:02:20.000Z',
            lastProgress: `r1 heartbeat ${step}`,
            throughSeq: 1 + step,
            totalToolCalls: 1 + step,
            totalTokens: 1_000 + step * 500,
          }),
          makeRun(2, {
            lastActivityAt: step === 0 ? '2026-12-03T03:00:09.000Z'
              : step === 1 ? '2026-12-03T03:00:35.000Z'
              : step === 2 ? '2026-12-03T03:00:40.000Z'
              : step === 3 ? '2026-12-03T03:01:10.000Z'
              : '2026-12-03T03:05:00.000Z',
            lastProgress: `r2 heartbeat ${step}`,
            throughSeq: 1 + step * 2,
            totalToolCalls: 1 + step * 2,
            totalTokens: 2_000 + step * 1_200,
          }),
          makeRun(3, {
            status: 'cancelled',
            lastActivityAt: '2026-12-03T03:00:12.000Z',
            lastProgress: 'cancelled',
            throughSeq: 1,
            totalToolCalls: 0,
            totalTokens: 500,
          }),
        ];
        const trees = buildRunTrees(runs);
        return jsonRes({ projects: summarizeProjects(trees), trees, runs });
      },
    };
    const doc = Object.assign(new FakeDocument(), {
      createElementNS: (_ns: string, tag: string) => doc.createElement(tag),
    });
    const root = doc.createElement('div');
    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'live', initialLocale: 'zh' });
    try {
      await settle();
      const getOrder = () =>
        root.findAll((el) => el.className.startsWith('flow-telemetry-card')).map((el) => el.getAttribute('data-run-id'));
      assert.deepEqual(getOrder(), ['conv-r1', 'conv-r2', 'conv-r3']);

      // Repeated silent telemetry heartbeats (advancing lastActivityAt, lastProgress, totalTokens, throughSeq, totalToolCalls)
      // without new bots_run_events must NOT swap card order.
      step = 1;
      t.mock.timers.tick(2_000);
      await settle();
      assert.deepEqual(getOrder(), ['conv-r1', 'conv-r2', 'conv-r3']);
      const r2CardStep1 = root.findOne((el) => el.className.includes('flow-telemetry-card') && el.getAttribute('data-run-id') === 'conv-r2')!;
      assert.match(r2CardStep1.textContent, /3\.2k/);

      step = 2;
      t.mock.timers.tick(2_000);
      await settle();
      assert.deepEqual(getOrder(), ['conv-r1', 'conv-r2', 'conv-r3']);

      // Visible stream event for r2 immediately promotes r2 to slot 01.
      step = 3;
      t.mock.timers.tick(2_000);
      await settle();
      assert.deepEqual(getOrder(), ['conv-r2', 'conv-r1', 'conv-r3']);

      // Both r1 and r2 emit visible events in the same poll:
      // r1 has later event `at` (03:02:20) while r2 has newer `lastActivityAt` (03:05:00) -> r1 wins slot 01.
      step = 4;
      t.mock.timers.tick(2_000);
      await settle();
      assert.deepEqual(getOrder(), ['conv-r1', 'conv-r2', 'conv-r3']);
    } finally {
      bridge.onteardown?.({} as never, {} as never);
    }
  });

  it('aligns spotlight sorting with dialogue mode visibility and avoids spurious swaps when toggling stream modes', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const settle = async () => {
      for (let i = 0; i < 12; i += 1) await Promise.resolve();
    };
    const makeRun = (idx: number, status: BotRunRecord['status'], actIso: string): BotRunRecord => ({
      runId: `dlg-r${idx}`,
      ...(idx > 1 ? { rootRunId: 'dlg-r1', parentRunId: 'dlg-r1', callDepth: 1 } : {}),
      botId: `bot-${idx}`,
      botName: `Agent ${idx}`,
      agent: 'codex',
      permissionMode: 'full',
      cwd: '/ws/dlg',
      projectId: '/ws/dlg',
      task: `Task ${idx}`,
      status,
      exitCode: status === 'cancelled' ? 130 : null,
      output: '',
      commandPreview: 'codex',
      startedAt: `2026-12-03T04:00:0${idx}.000Z`,
      ...(status === 'cancelled' ? { finishedAt: '2026-12-03T04:00:12.000Z' } : {}),
      lastActivityAt: actIso,
      lastProgress: `step`,
      telemetry: { throughSeq: 10, totalToolCalls: 2, tools: [] },
    });

    const eventsByRun: Record<string, Array<{ seq: number; at: string; runId: string; botId: string; botName: string; kind: string; text: string; toolName?: string }>> = {
      'dlg-r1': [
        { seq: 1, at: '2026-12-03T04:00:05.000Z', runId: 'dlg-r1', botId: 'bot-1', botName: 'Agent 1', kind: 'message', text: 'r1 msg' },
        { seq: 2, at: '2026-12-03T04:00:08.000Z', runId: 'dlg-r1', botId: 'bot-1', botName: 'Agent 1', kind: 'tool_start', toolName: 'rg', text: 'rg: a' },
      ],
      'dlg-r2': [
        { seq: 1, at: '2026-12-03T04:00:06.000Z', runId: 'dlg-r2', botId: 'bot-2', botName: 'Agent 2', kind: 'message', text: 'r2 msg' },
        { seq: 2, at: '2026-12-03T04:00:09.000Z', runId: 'dlg-r2', botId: 'bot-2', botName: 'Agent 2', kind: 'thinking', text: 'r2 think' },
      ],
      'dlg-r3': [
        { seq: 1, at: '2026-12-03T04:00:04.000Z', runId: 'dlg-r3', botId: 'bot-3', botName: 'Agent 3', kind: 'task', text: 'r3 task' },
        { seq: 2, at: '2026-12-03T04:00:07.000Z', runId: 'dlg-r3', botId: 'bot-3', botName: 'Agent 3', kind: 'tool_end', toolName: 'rg', text: 'rg: done' },
      ],
    };

    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities: () => ({ serverTools: {} }),
      getHostContext: () => ({ theme: 'light', locale: 'zh' }),
      async callServerTool({ name, arguments: args }) {
        if (name === 'bots_list') return jsonRes({ bots: [] });
        if (name === 'bots_check_health') return jsonRes({ statuses: [] });
        if (name === 'bots_run_events') {
          const cursors = ((args as { afterSeqByRun?: Record<string, number> } | undefined)?.afterSeqByRun) ?? {};
          return jsonRes({
            rootRunId: 'dlg-r1',
            streams: ['dlg-r1', 'dlg-r2', 'dlg-r3'].map((runId) => {
              const after = cursors[runId] ?? 0;
              const all = eventsByRun[runId];
              const delta = all.filter((ev) => ev.seq > after);
              return { runId, events: delta, nextSeq: all[all.length - 1]?.seq ?? 0, hasMore: false };
            }),
          });
        }
        const runs: BotRunRecord[] = [
          makeRun(1, 'running', '2026-12-03T04:00:10.000Z'),
          makeRun(2, 'running', '2026-12-03T04:00:11.000Z'),
          makeRun(3, 'cancelled', '2026-12-03T04:00:12.000Z'),
        ];
        const trees = buildRunTrees(runs);
        return jsonRes({ projects: summarizeProjects(trees), trees, runs });
      },
    };
    const doc = Object.assign(new FakeDocument(), {
      createElementNS: (_ns: string, tag: string) => doc.createElement(tag),
    });
    const root = doc.createElement('div');
    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'live', initialLocale: 'zh' });
    try {
      await settle();
      const getOrder = () =>
        root.findAll((el) => el.className.startsWith('flow-telemetry-card')).map((el) => el.getAttribute('data-run-id'));
      assert.deepEqual(getOrder(), ['dlg-r1', 'dlg-r2', 'dlg-r3']);

      // Switching from 'all' to 'dialogue' re-baselines signatures without a spurious swap.
      root.querySelector('[data-live-focus="stream-mode:dialogue"]')!.click();
      assert.deepEqual(getOrder(), ['dlg-r1', 'dlg-r2', 'dlg-r3']);

      // In dialogue mode, tool_start / tool_end / thinking events must NOT swap cards.
      eventsByRun['dlg-r2'].push(
        { seq: 3, at: '2026-12-03T04:01:01.000Z', runId: 'dlg-r2', botId: 'bot-2', botName: 'Agent 2', kind: 'tool_start', toolName: 'bash', text: 'bash: ls' },
        { seq: 4, at: '2026-12-03T04:01:02.000Z', runId: 'dlg-r2', botId: 'bot-2', botName: 'Agent 2', kind: 'tool_end', toolName: 'bash', text: 'bash: ok' },
        { seq: 5, at: '2026-12-03T04:01:03.000Z', runId: 'dlg-r2', botId: 'bot-2', botName: 'Agent 2', kind: 'thinking', text: 'analyzing' },
      );
      t.mock.timers.tick(2_000);
      await settle();
      assert.deepEqual(getOrder(), ['dlg-r1', 'dlg-r2', 'dlg-r3']);

      // Visible dialogue events (message, error, handoff) DO immediately promote that agent to slot 01.
      eventsByRun['dlg-r2'].push(
        { seq: 6, at: '2026-12-03T04:01:10.000Z', runId: 'dlg-r2', botId: 'bot-2', botName: 'Agent 2', kind: 'message', text: 'visible reply' },
      );
      t.mock.timers.tick(2_000);
      await settle();
      assert.deepEqual(getOrder(), ['dlg-r2', 'dlg-r1', 'dlg-r3']);

      eventsByRun['dlg-r3'].push(
        { seq: 3, at: '2026-12-03T04:01:15.000Z', runId: 'dlg-r3', botId: 'bot-3', botName: 'Agent 3', kind: 'error', text: 'fatal err' },
      );
      t.mock.timers.tick(2_000);
      await settle();
      assert.deepEqual(getOrder(), ['dlg-r3', 'dlg-r2', 'dlg-r1']);

      eventsByRun['dlg-r1'].push(
        { seq: 3, at: '2026-12-03T04:01:20.000Z', runId: 'dlg-r1', botId: 'bot-1', botName: 'Agent 1', kind: 'handoff', text: '[done] ok' },
      );
      t.mock.timers.tick(2_000);
      await settle();
      assert.deepEqual(getOrder(), ['dlg-r1', 'dlg-r3', 'dlg-r2']);

      // Hidden event emitted in dialogue mode followed by switching back to 'all' must NOT cause a spurious swap on toggle.
      eventsByRun['dlg-r2'].push(
        { seq: 7, at: '2026-12-03T04:01:25.000Z', runId: 'dlg-r2', botId: 'bot-2', botName: 'Agent 2', kind: 'tool_start', toolName: 'read_file', text: 'read_file: x' },
      );
      t.mock.timers.tick(2_000);
      await settle();
      assert.deepEqual(getOrder(), ['dlg-r1', 'dlg-r3', 'dlg-r2']);

      root.querySelector('[data-live-focus="stream-mode:all"]')!.click();
      assert.deepEqual(getOrder(), ['dlg-r1', 'dlg-r3', 'dlg-r2']);

      // Back in 'all' mode, a new tool_end event DOES promote r2 to slot 01.
      eventsByRun['dlg-r2'].push(
        { seq: 8, at: '2026-12-03T04:01:30.000Z', runId: 'dlg-r2', botId: 'bot-2', botName: 'Agent 2', kind: 'tool_end', toolName: 'read_file', text: 'read_file: done' },
      );
      t.mock.timers.tick(2_000);
      await settle();
      assert.deepEqual(getOrder(), ['dlg-r2', 'dlg-r1', 'dlg-r3']);
    } finally {
      bridge.onteardown?.({} as never, {} as never);
    }
  });

  it('syncs pluginEnabled from bots_run_history polling in live view when another conversation toggles the switch', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const settle = async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    };

    let externalPluginEnabled = true;
    const doc = new FakeDocument();
    const root = doc.createElement('div');
    const bridge: McpAppBridge = {
      connect: async () => {},
      getHostContext: () => ({}),
      getHostCapabilities: () => ({}),
      callServerTool: async (params) => {
        if (params.name === 'bots_list') {
          return jsonRes({
            bots: [],
            pluginEnabled: externalPluginEnabled,
            buildId: 'b-live-sync',
            uiBuildId: 'u-live-sync',
          });
        }
        if (params.name === 'bots_check_health') return jsonRes({ statuses: makeFakeHealth() });
        if (params.name === 'bots_run_history') {
          return jsonRes({
            runs: [],
            projects: [],
            trees: [],
            pluginEnabled: externalPluginEnabled,
          });
        }
        return jsonRes({});
      },
    };

    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'live', initialLocale: 'zh' });
    try {
      await settle();
      const toggleBtn = () => root.querySelector('[data-action="toggle-plugin"]');
      assert.equal(toggleBtn()?.getAttribute('aria-checked'), 'true');
      assert.ok(!root.textContent.includes('已停用'));

      externalPluginEnabled = false;
      t.mock.timers.tick(4_000);
      await settle();

      assert.equal(toggleBtn()?.getAttribute('aria-checked'), 'false');
      assert.match(root.textContent, /已停用/);
    } finally {
      bridge.onteardown?.({} as never, {} as never);
    }
  });

  it('syncs pluginEnabled on visibilitychange and window focus in non-live views and unbinds focus listener on teardown', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
    const settle = async () => {
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
    };

    let externalPluginEnabled = true;
    let botsListCalls = 0;
    const windowListeners = new Map<string, Set<() => void>>();
    const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
    const prevWindow = (globalThis as { window?: unknown }).window;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        addEventListener: (type: string, cb: () => void) => {
          const set = windowListeners.get(type) ?? new Set();
          set.add(cb);
          windowListeners.set(type, set);
        },
        removeEventListener: (type: string, cb: () => void) => {
          windowListeners.get(type)?.delete(cb);
        },
      },
    });

    const doc = Object.assign(new FakeDocument(), { hidden: false });
    const root = doc.createElement('div');
    const bridge: McpAppBridge = {
      connect: async () => {},
      getHostContext: () => ({}),
      getHostCapabilities: () => ({}),
      callServerTool: async (params) => {
        if (params.name === 'bots_list') {
          botsListCalls += 1;
          return jsonRes({
            bots: [],
            pluginEnabled: externalPluginEnabled,
            buildId: 'b-fg-sync',
            uiBuildId: 'u-fg-sync',
          });
        }
        if (params.name === 'bots_check_health') return jsonRes({ statuses: makeFakeHealth() });
        if (params.name === 'bots_run_history') return jsonRes({ runs: [], projects: [], trees: [] });
        return jsonRes({});
      },
    };

    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'bots', initialLocale: 'zh' });
    try {
      await settle();
      const toggleBtn = () => root.querySelector('[data-action="toggle-plugin"]');
      assert.equal(toggleBtn()?.getAttribute('aria-checked'), 'true');
      assert.equal(windowListeners.get('focus')?.size, 1);

      // 1. Another conversation disables the plugin; returning via visibilitychange syncs bots view
      externalPluginEnabled = false;
      doc.hidden = false;
      doc.dispatch('visibilitychange');
      await settle();
      assert.equal(toggleBtn()?.getAttribute('aria-checked'), 'false');
      assert.match(root.textContent, /已停用/);

      // 2. Immediate duplicate focus within 500ms throttle does not double-fetch bots_list
      const callsAfterVis = botsListCalls;
      for (const cb of windowListeners.get('focus') ?? []) cb();
      await settle();
      assert.equal(botsListCalls, callsAfterVis);

      // 3. After throttle window, another conversation re-enables; window focus restores enabled state
      externalPluginEnabled = true;
      t.mock.timers.tick(600);
      for (const cb of windowListeners.get('focus') ?? []) cb();
      await settle();
      assert.equal(toggleBtn()?.getAttribute('aria-checked'), 'true');
      assert.ok(!root.textContent.includes('已停用'));
    } finally {
      bridge.onteardown?.({} as never, {} as never);
      assert.equal(windowListeners.get('focus')?.size ?? 0, 0);
      if (hadWindow) {
        Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: prevWindow });
      } else {
        delete (globalThis as { window?: unknown }).window;
      }
    }
  });

  it('unpins and resumes auto-follow on blank canvas click, window blur, and deferred mount scroll', async (t) => {
    const settle = async () => {
      for (let i = 0; i < 12; i += 1) await Promise.resolve();
    };
    const windowListeners = new Map<string, Set<() => void>>();
    const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
    const prevWindow = (globalThis as { window?: unknown }).window;
    const hadRaf = Object.prototype.hasOwnProperty.call(globalThis, 'requestAnimationFrame');
    const prevRaf = (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
    const hadCancelRaf = Object.prototype.hasOwnProperty.call(globalThis, 'cancelAnimationFrame');
    const prevCancelRaf = (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame;

    const rafQueue: Array<{ id: number; cb: () => void }> = [];
    let nextRafId = 1;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: {
        addEventListener: (type: string, cb: () => void) => {
          const set = windowListeners.get(type) ?? new Set();
          set.add(cb);
          windowListeners.set(type, set);
        },
        removeEventListener: (type: string, cb: () => void) => {
          windowListeners.get(type)?.delete(cb);
        },
      },
    });
    Object.defineProperty(globalThis, 'requestAnimationFrame', {
      configurable: true,
      writable: true,
      value: (cb: () => void) => {
        const id = nextRafId++;
        rafQueue.push({ id, cb });
        return id;
      },
    });
    Object.defineProperty(globalThis, 'cancelAnimationFrame', {
      configurable: true,
      writable: true,
      value: (id: number) => {
        const idx = rafQueue.findIndex((item) => item.id === id);
        if (idx >= 0) rafQueue.splice(idx, 1);
      },
    });

    const runs: BotRunRecord[] = [
      {
        runId: 'run-web',
        rootRunId: 'run-web',
        slotId: 'slot-web',
        botId: 'web',
        botName: 'web端开发',
        agent: 'antigravity',
        permissionMode: 'full',
        cwd: '/tmp/ws',
        projectId: '/tmp/ws',
        task: 'UI task',
        status: 'completed',
        exitCode: 0,
        output: 'done',
        commandPreview: 'agy',
        startedAt: '2026-12-03T07:35:00.000Z',
        telemetry: { throughSeq: 2, totalToolCalls: 1, tools: [] },
      },
      {
        runId: 'run-review',
        rootRunId: 'run-web',
        parentRunId: 'run-web',
        botId: 'code-reviewer',
        botName: '代码评审专家',
        agent: 'antigravity',
        permissionMode: 'plan',
        cwd: '/tmp/ws',
        projectId: '/tmp/ws',
        task: 'Review task',
        status: 'running',
        exitCode: null,
        output: '',
        commandPreview: 'agy',
        startedAt: '2026-12-03T07:36:00.000Z',
        telemetry: { throughSeq: 1, totalToolCalls: 0, tools: [] },
      },
    ];
    const trees = buildRunTrees(runs);
    const bridge: McpAppBridge = {
      connect: async () => {},
      getHostContext: () => ({ theme: 'light', locale: 'zh' }),
      getHostCapabilities: () => ({ serverTools: {} }),
      callServerTool: async ({ name }) => {
        if (name === 'bots_list') return jsonRes({ bots: [], pluginEnabled: true });
        if (name === 'bots_check_health') return jsonRes({ statuses: [] });
        if (name === 'bots_run_events') {
          return jsonRes({
            rootRunId: 'run-web',
            streams: [
              {
                runId: 'run-web',
                events: [
                  { seq: 1, at: '2026-12-03T07:35:01.000Z', runId: 'run-web', botId: 'web', botName: 'web端开发', kind: 'task', text: 'start web' },
                  { seq: 2, at: '2026-12-03T07:35:10.000Z', runId: 'run-web', botId: 'web', botName: 'web端开发', kind: 'message', text: 'done web' },
                ],
                nextSeq: 2,
                hasMore: false,
              },
              {
                runId: 'run-review',
                events: [
                  { seq: 1, at: '2026-12-03T07:36:05.000Z', runId: 'run-review', botId: 'code-reviewer', botName: '代码评审专家', kind: 'message', text: 'reviewing latest' },
                ],
                nextSeq: 1,
                hasMore: false,
              },
            ],
          });
        }
        return jsonRes({ projects: summarizeProjects(trees), trees, runs });
      },
    };

    const doc = new FakeDocument();
    const root = doc.createElement('div');
    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'live', initialLocale: 'zh' });
    try {
      await waitFor(() => Boolean(root.querySelector('.flow-stream-viewport')), 'stream viewport mounted');
      await settle();

      const vp = root.querySelector('.flow-stream-viewport')! as FakeElement & {
        scrollHeight: number;
        clientHeight: number;
        scrollTop: number;
      };
      const autoBtn = () => root.querySelector('[data-live-focus="stream-autofollow"]');
      const findWebCard = () =>
        root.findOne((el) => el.className.includes('flow-telemetry-card') && el.getAttribute('data-run-id') === 'run-web');
      const scroller = root.querySelector('.flow-scroll')!;
      const term = root.querySelector('.flow-terminal')!;

      // 1. Detached initial mount queued rAF scroll; zero-size scroll event does not pause auto-follow
      vp.scrollHeight = 0;
      vp.clientHeight = 0;
      vp.scrollTop = 0;
      vp.dispatch('scroll');
      assert.equal(autoBtn()?.getAttribute('aria-pressed'), 'true');

      vp.scrollHeight = 1200;
      vp.clientHeight = 300;
      while (rafQueue.length > 0) rafQueue.shift()!.cb();
      assert.equal(vp.scrollTop, 1200);
      assert.equal(autoBtn()?.getAttribute('aria-pressed'), 'true');

      // 2. Pin web card, scroll up to pause auto-follow, then click blank topology canvas -> unpins + resumes auto-follow to bottom
      findWebCard()!.click();
      assert.equal(findWebCard()!.getAttribute('data-spotlight-locked'), 'true');
      assert.equal(root.querySelectorAll('.flow-terminal-row').length, 2);

      vp.scrollTop = 0;
      vp.dispatch('scroll');
      assert.equal(autoBtn()?.getAttribute('aria-pressed'), 'false');

      doc.dispatch('click', { target: scroller });
      assert.equal(findWebCard()!.getAttribute('data-spotlight-locked'), 'false');
      assert.equal(root.querySelectorAll('.flow-terminal-row').length, 3);
      assert.equal(autoBtn()?.getAttribute('aria-pressed'), 'true');
      assert.equal(vp.scrollTop, 1200);

      // 3. Clicking auto-follow button calls stopPropagation and stays paused; clicking inside .flow-stream-controls also stays paused
      let stopped = false;
      autoBtn()!.dispatch('click', { stopPropagation: () => { stopped = true; } });
      assert.equal(stopped, true);
      const streamControlsTarget = {
        closest: (sel: string) => (sel === '.flow-stream-controls' || sel === '.flow-terminal' ? term : null),
      };
      doc.dispatch('click', { target: streamControlsTarget });
      assert.equal(autoBtn()?.getAttribute('aria-pressed'), 'false');

      // Clicking inside terminal keeps paused; clicking blank canvas resumes auto-follow
      const termTarget = {
        closest: (sel: string) => (sel === '.flow-terminal' ? term : null),
      };
      doc.dispatch('click', { target: termTarget });
      assert.equal(autoBtn()?.getAttribute('aria-pressed'), 'false');
      doc.dispatch('click', { target: scroller });
      assert.equal(autoBtn()?.getAttribute('aria-pressed'), 'true');
      assert.equal(vp.scrollTop, 1200);

      // 4. Window blur (clicking external pane) unpins & resumes auto-follow, unless hot-swap popover form is open
      findWebCard()!.click();
      vp.scrollTop = 0;
      vp.dispatch('scroll');
      assert.equal(findWebCard()!.getAttribute('data-spotlight-locked'), 'true');
      assert.equal(autoBtn()?.getAttribute('aria-pressed'), 'false');
      for (const cb of windowListeners.get('blur') ?? []) cb();
      assert.equal(findWebCard()!.getAttribute('data-spotlight-locked'), 'false');
      assert.equal(autoBtn()?.getAttribute('aria-pressed'), 'true');
      assert.equal(vp.scrollTop, 1200);

      // Open topology node popover -> open hot-swap inline form -> window blur must keep it open
      const webNodeCard = root.findOne((el) => el.className.includes('flow-node-card') && el.getAttribute('data-run-id') === 'run-web')!;
      webNodeCard.click();
      const hotSwapTrigger = root.querySelector('[data-action="open-hotswap"]');
      assert.ok(hotSwapTrigger, 'hot-swap button rendered in popover');
      hotSwapTrigger!.click();
      assert.ok(root.querySelector('[data-action="hotswap-task"]'), 'hot-swap form opened');
      for (const cb of windowListeners.get('blur') ?? []) cb();
      assert.ok(root.querySelector('[data-action="hotswap-task"]'), 'hot-swap form preserved on window blur');
    } finally {
      bridge.onteardown?.({} as never, {} as never);
      assert.equal(windowListeners.get('blur')?.size ?? 0, 0);
      if (hadWindow) {
        Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: prevWindow });
      } else {
        delete (globalThis as { window?: unknown }).window;
      }
      if (hadRaf) {
        Object.defineProperty(globalThis, 'requestAnimationFrame', { configurable: true, writable: true, value: prevRaf });
      } else {
        delete (globalThis as { requestAnimationFrame?: unknown }).requestAnimationFrame;
      }
      if (hadCancelRaf) {
        Object.defineProperty(globalThis, 'cancelAnimationFrame', { configurable: true, writable: true, value: prevCancelRaf });
      } else {
        delete (globalThis as { cancelAnimationFrame?: unknown }).cancelAnimationFrame;
      }
    }
  });

  it('distinguishes abnormal terminal tool status from ok/running and renders semantic telemetry status pills in zh & en', async () => {
    const bots = [
      {
        id: 'codex-ops',
        name: 'Worker',
        agent: 'codex',
        permissionMode: 'full',
        routingPrompt: 'Worker',
        enabled: true,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ];
    const mkRun = (
      runId: string,
      status: BotRunRecord['status'],
      tool: { name: string; count: number; running: number; errors: number },
      extra: Partial<BotRunRecord> = {},
    ): BotRunRecord => ({
      runId,
      rootRunId: 'run-tel-root',
      ...(runId === 'run-tel-root' ? {} : { parentRunId: 'run-tel-root' }),
      botId: 'codex-ops',
      botName: 'Worker',
      agent: 'codex',
      permissionMode: 'full',
      cwd: '/tmp/ws-tel-status',
      projectId: '/tmp/ws-tel-status',
      task: `Task ${runId}`,
      status,
      exitCode: status === 'completed' ? 0 : null,
      output: '',
      commandPreview: 'codex exec',
      startedAt: '2026-12-01T04:00:00.000Z',
      ...(status === 'running' ? {} : { finishedAt: '2026-12-01T04:00:10.000Z' }),
      telemetry: {
        steps: { value: 2, unit: 'step' },
        tools: [tool],
        totalToolCalls: tool.count,
        throughSeq: 4,
      },
      ...extra,
    });

    const runs: BotRunRecord[] = [
      mkRun('run-tel-root', 'completed', { name: 'read_file', count: 2, running: 0, errors: 0 }),
      mkRun('run-tel-completed-stale', 'completed', { name: 'read_file', count: 2, running: 1, errors: 0 }),
      mkRun('run-tel-running', 'running', { name: 'read_file', count: 1, running: 0, errors: 0 }),
      mkRun('run-tel-cancelled', 'cancelled', { name: 'bash', count: 3, running: 1, errors: 0 }),
      mkRun('run-tel-superseded', 'cancelled', { name: 'bash', count: 1, running: 0, errors: 0 }, { supersededByRunId: 'run-tel-root' }),
      mkRun('run-tel-failed', 'failed', { name: 'bash', count: 2, running: 0, errors: 0 }),
      mkRun('run-tel-timeout', 'timeout', { name: 'bash', count: 2, running: 1, errors: 0 }),
      mkRun('run-tel-denied', 'denied', { name: 'bash', count: 1, running: 0, errors: 0 }),
      mkRun('run-tel-failed-err', 'failed', { name: 'bash', count: 2, running: 1, errors: 2 }),
    ];

    const mountWithLocale = async (locale: 'zh' | 'en') => {
      const bridge: McpAppBridge = {
        async connect() {},
        getHostCapabilities: () => ({ serverTools: {} }),
        getHostContext: () => ({ theme: 'light', locale }),
        async callServerTool({ name }) {
          if (name === 'bots_list') return jsonRes({ bots, pluginEnabled: true, buildId: 'b1', uiBuildId: 'u1' });
          if (name === 'bots_check_health') return jsonRes({ statuses: [] });
          if (name === 'bots_run_events') return jsonRes({ rootRunId: 'run-tel-root', streams: [] });
          const trees = buildRunTrees(runs);
          return jsonRes({ projects: summarizeProjects(trees), trees, runs });
        },
      };
      const doc = new FakeDocument();
      const root = doc.createElement('div');
      await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'live', initialLocale: locale });
      await waitFor(() => Boolean(root.findOne((e) => e.className.startsWith('flow-telemetry-card') && e.getAttribute('data-run-id') === 'run-tel-failed-err')), `${locale} cards mounted`);
      return { root, bridge };
    };

    const cardFor = (root: FakeElement, runId: string) =>
      root.findOne((e) => e.className.startsWith('flow-telemetry-card') && e.getAttribute('data-run-id') === runId)!;

    // zh assertions
    const zh = await mountWithLocale('zh');
    try {
      const abnormalCases: Array<[string, BotRunRecord['status'], string]> = [
        ['run-tel-cancelled', 'cancelled', '已取消'],
        ['run-tel-superseded', 'cancelled', '已取消 · 已热替换'],
        ['run-tel-failed', 'failed', '失败'],
        ['run-tel-timeout', 'timeout', '超时'],
        ['run-tel-denied', 'denied', '已拒绝'],
      ];
      for (const [runId, status, label] of abnormalCases) {
        const card = cardFor(zh.root, runId);
        const toolStatus = card.querySelector('.tc-tools-status')!;
        assert.ok(toolStatus.className.includes('is-muted'), `${runId} should use is-muted`);
        assert.ok(!toolStatus.className.includes('is-ok'), `${runId} must not use is-ok`);
        assert.ok(!toolStatus.className.includes('is-running'), `${runId} must not use is-running`);
        assert.equal(toolStatus.textContent, '工具无报错');
        assert.notEqual(toolStatus.textContent, '全部成功');
        const pill = card.querySelector('.tc-status-pill');
        assert.ok(pill, `${runId} status pill missing`);
        assert.ok(pill!.className.includes(`flow-status-${status}`), `${runId} status pill missing flow-status-${status}`);
        assert.equal(pill!.textContent, label);
        assert.equal(pill!.getAttribute('title'), label);
      }
      const cancelledDot = cardFor(zh.root, 'run-tel-cancelled').querySelector('.tc-dot');
      assert.ok(cancelledDot && cancelledDot.className.includes('flow-status-cancelled'));

      const failedErrCard = cardFor(zh.root, 'run-tel-failed-err');
      const failedErrStatus = failedErrCard.querySelector('.tc-tools-status')!;
      assert.ok(failedErrStatus.className.includes('is-error'));
      assert.ok(!failedErrStatus.className.includes('is-running'));
      assert.equal(failedErrStatus.textContent, '2 次异常');
      const failedErrPill = failedErrCard.querySelector('.tc-status-pill');
      assert.ok(failedErrPill && failedErrPill.className.includes('flow-status-failed'));
      assert.equal(failedErrPill!.getAttribute('title'), '失败');

      for (const [runId, status, label] of [
        ['run-tel-root', 'completed', '已完成'],
        ['run-tel-completed-stale', 'completed', '已完成'],
        ['run-tel-running', 'running', '运行中'],
      ] as const) {
        const card = cardFor(zh.root, runId);
        const toolStatus = card.querySelector('.tc-tools-status')!;
        assert.ok(toolStatus.className.includes('is-ok'), `${runId} should use is-ok`);
        assert.ok(!toolStatus.className.includes('is-running'), `${runId} must not use is-running`);
        assert.equal(toolStatus.textContent, '全部成功');
        const pill = card.querySelector('.tc-status-pill');
        assert.ok(pill && pill.className.includes(`flow-status-${status}`));
        assert.equal(pill!.textContent, label);
        assert.equal(pill!.getAttribute('title'), label);
      }

      // Expanded tool chips on terminal runs must never show running dot/class even with stale tool.running > 0
      cardFor(zh.root, 'run-tel-timeout').querySelector('[data-action="toggle-tools"]')!.click();
      const timeoutChip = cardFor(zh.root, 'run-tel-timeout').querySelector('.tc-tool-chip')!;
      assert.ok(timeoutChip, 'timeout expanded tool chip missing');
      assert.ok(!timeoutChip.className.includes('is-running'));
      assert.ok(!timeoutChip.className.includes('is-error'));
      assert.ok(!timeoutChip.textContent.startsWith('● '));

      cardFor(zh.root, 'run-tel-failed-err').querySelector('[data-action="toggle-tools"]')!.click();
      const failedErrChip = cardFor(zh.root, 'run-tel-failed-err').querySelector('.tc-tool-chip')!;
      assert.ok(failedErrChip, 'failed-err expanded tool chip missing');
      assert.ok(failedErrChip.className.includes('is-error'));
      assert.ok(!failedErrChip.className.includes('is-running'));
      assert.ok(!failedErrChip.textContent.startsWith('● '));

      cardFor(zh.root, 'run-tel-completed-stale').querySelector('[data-action="toggle-tools"]')!.click();
      const completedStaleChip = cardFor(zh.root, 'run-tel-completed-stale').querySelector('.tc-tool-chip')!;
      assert.ok(completedStaleChip, 'completed-stale expanded tool chip missing');
      assert.ok(!completedStaleChip.className.includes('is-running'));
      assert.ok(!completedStaleChip.textContent.startsWith('● '));
    } finally {
      zh.bridge.onteardown?.({} as never, {} as never);
    }

    // en assertions
    const en = await mountWithLocale('en');
    try {
      const cancelledStatus = cardFor(en.root, 'run-tel-cancelled').querySelector('.tc-tools-status')!;
      assert.ok(cancelledStatus.className.includes('is-muted'));
      assert.equal(cancelledStatus.textContent, 'No tool errors');

      const completedStatus = cardFor(en.root, 'run-tel-root').querySelector('.tc-tools-status')!;
      assert.ok(completedStatus.className.includes('is-ok'));
      assert.equal(completedStatus.textContent, 'All succeeded');

      const completedStaleStatus = cardFor(en.root, 'run-tel-completed-stale').querySelector('.tc-tools-status')!;
      assert.ok(completedStaleStatus.className.includes('is-ok'));
      assert.ok(!completedStaleStatus.className.includes('is-running'));
      assert.equal(completedStaleStatus.textContent, 'All succeeded');

      const enSupersededPill = cardFor(en.root, 'run-tel-superseded').querySelector('.tc-status-pill')!;
      assert.equal(enSupersededPill.getAttribute('title'), enSupersededPill.textContent);
    } finally {
      en.bridge.onteardown?.({} as never, {} as never);
    }
  });

  it('supports adding, validating, saving cross-engine extraModels and rendering multi-model bot badges', async () => {
    const doc = new FakeDocument();
    const root = doc.createElement('div');
    const savedPayloads: Array<{ tool: string; args: Record<string, unknown> }> = [];
    const currentBots: BotConfig[] = [
      {
        id: 'reviewer',
        name: '代码评审',
        agent: 'antigravity',
        model: 'gemini-4-carbon-high',
        extraModels: [{ agent: 'codex', model: 'gpt-6.1-terra', reasoningEffort: 'high' }],
        routingPrompt: 'Review code',
        permissionMode: 'plan',
        enabled: true,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ];
    const bridge: McpAppBridge = {
      connect: async () => {},
      getHostContext: () => ({ theme: 'light', locale: 'zh' }),
      getHostCapabilities: () => undefined,
      callServerTool: async ({ name, arguments: args }) => {
        if (name === 'bots_list') {
          return jsonRes({ bots: currentBots, pluginEnabled: true, locale: 'zh' });
        }
        if (name === 'bots_run_history') return jsonRes({ runs: [], projects: [], trees: [] });
        if (name === 'bots_check_health') return jsonRes({ statuses: makeFakeHealth() });
        if (name === 'bots_agent_options') {
          const ag = (args?.agent as string) || 'antigravity';
          return jsonRes({
            catalogs: [
              {
                agent: ag,
                source: 'mock',
                models: [{ id: `${ag}-m1`, label: `${ag}-m1` }],
                supportsReasoningEffort: true,
                defaultReasoningEfforts: ['medium', 'high', 'xhigh'],
                supportsSpeedMode: false,
              },
            ],
          });
        }
        if (name === 'bots_update') {
          savedPayloads.push({ tool: name, args: (args ?? {}) as Record<string, unknown> });
          return jsonRes({ bot: { ...currentBots[0], ...(args ?? {}) } });
        }
        return jsonRes({});
      },
    };

    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'bots', initialLocale: 'zh' });
    await flushMicrotasks();

    // Card renders multi-model badge and summary
    const card = root.querySelector('[data-bot-id="reviewer"]');
    assert.ok(card);
    assert.match(card!.textContent, /\+1 模型/);
    assert.match(card!.textContent, /codex\/gpt-6\.1-terra/);

    // Open edit modal -> extraModels row appears
    card!.querySelector('[data-action="edit-bot"]')!.click();
    await waitFor(() => Boolean(root.querySelector('[data-role="bot-form"]')));

    // Add a second extra model row and test duplicate rejection against row 0
    root.querySelector('[data-action="add-extra-model"]')!.click();
    await flushMicrotasks();
    const extraAgent1 = root.querySelector('[name="extraModelAgent_1"]')!;
    extraAgent1.value = 'codex';
    extraAgent1.dispatch('change');
    await flushMicrotasks();
    const extraInput1 = root.querySelector('[name="extraModel_1"]')!;
    extraInput1.value = 'gpt-6.1-terra';
    extraInput1.dispatch('input');
    const extraEffort1 = root.querySelector('[name="extraModelEffort_1"]')!;
    extraEffort1.value = 'high';
    extraEffort1.dispatch('change');

    root.querySelector('[data-role="bot-form"]')!.dispatch('submit');
    await flushMicrotasks();
    assert.match(root.querySelector('[data-role="bot-form"]')!.textContent, /存在重复的模型配置/);
    assert.equal(savedPayloads.length, 0);

    // Fix model name to distinct model, set speedMode on codex row, and submit
    root.querySelector('[name="extraModel_1"]')!.value = 'gpt-6.2-sol';
    root.querySelector('[name="extraModel_1"]')!.dispatch('input');
    const extraSpeed1 = root.querySelector('[name="extraModelSpeed_1"]')!;
    extraSpeed1.value = 'priority';
    extraSpeed1.dispatch('input');
    root.querySelector('[data-role="bot-form"]')!.dispatch('submit');
    await waitFor(() => savedPayloads.length === 1);
    const sentExtra = savedPayloads[0].args.extraModels as Array<{ agent: string; model?: string; speedMode?: string }>;
    assert.equal(sentExtra.length, 2);
    assert.equal(sentExtra[1].model, 'gpt-6.2-sol');
    assert.equal(sentExtra[1].speedMode, 'priority');

    bridge.onteardown?.({} as never, {} as never);
  });

  it('long-polls active multi-model Quick Test runId without tight-looping and settles cleanly', async () => {
    const doc = new FakeDocument();
    const root = doc.createElement('div');
    const historyCalls: Array<Record<string, unknown>> = [];
    let pollStep = 0;
    const bots: BotConfig[] = [
      {
        id: 'reviewer',
        name: '代码评审',
        agent: 'pi',
        model: 'm1',
        extraModels: [{ agent: 'codex', model: 'm2' }],
        routingPrompt: 'Review',
        permissionMode: 'plan',
        enabled: true,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ];
    const bridge: McpAppBridge = {
      connect: async () => {},
      getHostContext: () => ({ theme: 'light', locale: 'zh' }),
      getHostCapabilities: () => undefined,
      callServerTool: async ({ name, arguments: args }) => {
        if (name === 'bots_list') return jsonRes({ bots, pluginEnabled: true, locale: 'zh' });
        if (name === 'bots_check_health') return jsonRes({ statuses: makeFakeHealth() });
        if (name === 'bots_test_dispatch') {
          return jsonRes({
            multiModel: true,
            multiModelGroupId: 'grp-qt-1',
            multiModelTaskHash: 'hash-qt',
            botId: 'reviewer',
            botName: '代码评审',
            permissionMode: 'plan',
            status: 'running',
            skipMerge: false,
            runIds: ['qt-r1', 'qt-r2'],
            summary: { total: 2, running: 2, completed: 0, failed: 0, denied: 0 },
            output: 'running',
            runs: [
              { runId: 'qt-r1', botId: 'reviewer', agent: 'pi', modelProfileKey: 'pi:m1', permissionMode: 'plan', status: 'running', exitCode: null, output: '', durationMs: 0 },
              { runId: 'qt-r2', botId: 'reviewer', agent: 'codex', modelProfileKey: 'codex:m2', permissionMode: 'plan', status: 'running', exitCode: null, output: '', durationMs: 0 },
            ],
          });
        }
        if (name === 'bots_run_history') {
          const payload = (args ?? {}) as Record<string, unknown>;
          historyCalls.push(payload);
          if (payload.runId === 'qt-r1') {
            pollStep += 1;
            return jsonRes({ runs: [{ runId: 'qt-r1', status: 'completed', output: 'pi ok' }] });
          }
          if (payload.rootRunId === 'grp-qt-1') {
            return jsonRes({
              runs: [
                { runId: 'qt-r1', botId: 'reviewer', agent: 'pi', status: 'completed', exitCode: 0, output: 'pi ok', durationMs: 50 },
                { runId: 'qt-r2', botId: 'reviewer', agent: 'codex', status: 'completed', exitCode: 0, output: 'codex ok', durationMs: 80 },
              ],
            });
          }
          return jsonRes({ runs: [], projects: [], trees: [] });
        }
        return jsonRes({});
      },
    };

    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'bots', initialLocale: 'zh' });
    await flushMicrotasks();

    root.querySelector('[data-action="test-bot"]')!.click();
    await flushMicrotasks();
    const mmCheck = root.querySelector('[name="testMultiModel"]')!;
    mmCheck.checked = true;
    mmCheck.dispatch('change');
    const taskEl = root.querySelector('[name="testTask"]')!;
    taskEl.value = 'Check auth';
    taskEl.dispatch('input');
    root.querySelector('[data-role="test-form"]')!.dispatch('submit');

    await waitFor(() => root.querySelector('[data-role="test-form"]')!.textContent.includes('codex ok'));
    assert.ok(historyCalls.some((c) => c.runId === 'qt-r1' && c.waitMs === 4000));
    assert.ok(historyCalls.length <= 4, `expected <= 4 history polls, got ${historyCalls.length}`);
    assert.equal(pollStep, 1);

    bridge.onteardown?.({} as never, {} as never);
  });

  it('replaces all native selects across all views, supports searchable extra-model dropdowns with IME guard, and flips above near viewport bottom', async () => {
    // 1. Direct unit check of positionFloatingPopover geometry (below, bottom-edge flip, modal clip hide)
    const oldWinDesc = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { innerWidth: 1000, innerHeight: 700 },
    });
    try {
      const geoDoc = new FakeDocument();
      const modalBody = geoDoc.createElement('div');
      modalBody.className = 'modal-body';
      (modalBody as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () =>
        ({ top: 80, bottom: 620, left: 100, right: 900, width: 800, height: 540 } as DOMRect);

      const trigger = geoDoc.createElement('button');
      let triggerRect = { top: 200, bottom: 236, left: 140, right: 420, width: 280, height: 36 } as DOMRect;
      (trigger as unknown as { getBoundingClientRect: () => DOMRect; closest: (s: string) => unknown }).getBoundingClientRect = () => triggerRect;
      (trigger as unknown as { closest: (s: string) => unknown }).closest = (s: string) => (s.includes('.modal-body') ? modalBody : null);

      const menu = geoDoc.createElement('div');
      menu.scrollHeight = 180;

      // Case A: plenty of space below -> places strictly below trigger with 6px gap (zero occlusion)
      const sideBelow = positionFloatingPopover(trigger as unknown as HTMLElement, menu as unknown as HTMLElement);
      assert.equal(sideBelow, 'bottom');
      assert.equal(menu.getAttribute('data-placement'), 'bottom');
      assert.equal(menu.style.top, '242px'); // 236 + 6

      // Case B: near bottom of viewport -> flips above trigger with 6px gap (zero occlusion)
      triggerRect = { top: 560, bottom: 596, left: 140, right: 420, width: 280, height: 36 } as DOMRect;
      const sideAbove = positionFloatingPopover(trigger as unknown as HTMLElement, menu as unknown as HTMLElement);
      assert.equal(sideAbove, 'top');
      assert.equal(menu.getAttribute('data-placement'), 'top');
      assert.equal(menu.style.top, '374px'); // 560 - 6 - 180 -> bottom edge = 554 <= 560

      // Case B2: list shrinks during search while preferredSide='top' -> stays on 'top' without jumping below
      menu.scrollHeight = 64;
      const sideLockedTop = positionFloatingPopover(trigger as unknown as HTMLElement, menu as unknown as HTMLElement, {
        preferredSide: 'top',
      });
      assert.equal(sideLockedTop, 'top');
      assert.equal(menu.style.top, '490px'); // 560 - 6 - 64 -> bottom edge = 554 <= 560
      menu.scrollHeight = 180;

      // Case C: scrolled outside modal-body -> returns 'hidden' so caller auto-closes
      triggerRect = { top: 640, bottom: 676, left: 140, right: 420, width: 280, height: 36 } as DOMRect;
      const sideClipped = positionFloatingPopover(trigger as unknown as HTMLElement, menu as unknown as HTMLElement);
      assert.equal(sideClipped, 'hidden');

      // Case D: scrolled outside .flow-node-popover -> returns 'hidden'
      (trigger as unknown as { closest: (s: string) => unknown }).closest = (s: string) =>
        s.includes('.flow-node-popover') ? modalBody : null;
      const sideFlowClipped = positionFloatingPopover(trigger as unknown as HTMLElement, menu as unknown as HTMLElement);
      assert.equal(sideFlowClipped, 'hidden');
    } finally {
      if (oldWinDesc) Object.defineProperty(globalThis, 'window', oldWinDesc);
      else delete (globalThis as { window?: unknown }).window;
    }

    // 2. Direct CustomSelect keyboard / single-open / disabled / click-outside check
    {
      const csDoc = new FakeDocument();
      const csRoot = csDoc.createElement('div');
      const reg = createCustomSelectRegistry();
      let pickedA = 'a1';
      let pickedB = 'b1';
      const selA = createCustomSelect({
        doc: csDoc as unknown as Document,
        registry: reg,
        name: 'selA',
        value: pickedA,
        options: [
          { value: 'a1', label: 'Alpha One' },
          { value: 'a2', label: 'Alpha Two' },
          { value: 'a3', label: 'Alpha Three' },
        ],
        onChange: (v) => { pickedA = v; },
      });
      const selB = createCustomSelect({
        doc: csDoc as unknown as Document,
        registry: reg,
        name: 'selB',
        value: pickedB,
        options: [
          { value: 'b1', label: 'Beta One' },
          { value: 'b2', label: 'Beta Two' },
        ],
        onChange: (v) => { pickedB = v; },
      });
      const selDisabled = createCustomSelect({
        doc: csDoc as unknown as Document,
        registry: reg,
        name: 'selDisabled',
        value: 'x',
        disabled: true,
        options: [{ value: 'x', label: 'Disabled Opt' }],
        onChange: () => { throw new Error('must not fire'); },
      });
      csRoot.replaceChildren(
        selA as unknown as FakeElement,
        selB as unknown as FakeElement,
        selDisabled as unknown as FakeElement,
      );

      // Disabled does not open
      csRoot.querySelector('[name="selDisabled"]')!.click();
      assert.equal(csRoot.querySelectorAll('[data-role="custom-select-menu"]').length, 0);

      // ArrowDown opens selA, moves highlight, Enter commits a2
      const trigA = csRoot.querySelector('[name="selA"]')!;
      trigA.dispatch('keydown', { key: 'ArrowDown' });
      assert.equal(csRoot.querySelectorAll('[data-role="custom-select-menu"]').length, 1);
      trigA.dispatch('keydown', { key: 'ArrowDown' });
      trigA.dispatch('keydown', { key: 'Enter' });
      assert.equal(pickedA, 'a2');
      assert.equal(trigA.value, 'a2');
      assert.equal(csRoot.querySelectorAll('[data-role="custom-select-menu"]').length, 0);

      // Opening selB while selA is open closes selA (mutual exclusion)
      trigA.click();
      assert.equal(csRoot.querySelector('[data-select-name="selA"][data-role="custom-select-menu"]') !== null, true);
      csRoot.querySelector('[name="selB"]')!.click();
      assert.equal(csRoot.querySelector('[data-select-name="selA"][data-role="custom-select-menu"]'), null);
      assert.equal(csRoot.querySelector('[data-select-name="selB"][data-role="custom-select-menu"]') !== null, true);
      reg.close(false);
    }

    // 3. Full Manager App integration: zero <select>, searchable extraModelPick_0 + IME guard, Esc keeps dialog open, save & readback
    const doc = new FakeDocument();
    const root = doc.createElement('div');
    const savedCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
    let botsState: BotConfig[] = [
      {
        id: 'reviewer',
        name: '代码评审专家',
        agent: 'antigravity',
        model: 'gemini-4-carbon-high',
        extraModels: [{ agent: 'codex', model: 'gpt-6.1-terra', reasoningEffort: 'high' }],
        routingPrompt: 'Review code',
        permissionMode: 'plan',
        enabled: true,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ];
    const codexCatalog = {
      agent: 'codex',
      source: 'models_cache.json',
      supportsContextWindow: true,
      supportsReasoningEffort: true,
      supportsSpeedMode: true,
      models: [
        {
          id: 'gpt-6.1-terra',
          label: 'gpt-6.1-terra — GPT 6.1 Terra',
          provider: 'openai',
          reasoningEfforts: ['medium', 'high'],
        },
        {
          id: 'grok-4.7-fast',
          label: 'grok-4.7-fast — Grok 4.7 Fast',
          provider: 'xai',
          reasoningEfforts: ['low', 'high'],
          contextWindows: [{ value: '256k', label: '256K' }],
          speedModes: [{ value: 'priority', label: 'Priority' }],
        },
      ],
    };
    const agyCatalog = {
      agent: 'antigravity',
      source: 'agy models',
      supportsContextWindow: false,
      supportsReasoningEffort: true,
      supportsSpeedMode: false,
      models: [
        {
          id: 'gemini-4-carbon-high',
          label: 'gemini-4-carbon — Gemini 4 Carbon',
          provider: 'google',
          reasoningEfforts: ['medium', 'high'],
        },
      ],
    };

    const bridge: McpAppBridge = {
      connect: async () => {},
      getHostContext: () => ({ theme: 'light', locale: 'zh' }),
      getHostCapabilities: () => undefined,
      callServerTool: async ({ name, arguments: args }) => {
        if (name === 'bots_list') return jsonRes({ bots: botsState, pluginEnabled: true, locale: 'zh' });
        if (name === 'bots_check_health') return jsonRes({ statuses: makeFakeHealth() });
        if (name === 'bots_agent_options') {
          const agent = args?.agent;
          return jsonRes({ catalogs: [agent === 'codex' ? codexCatalog : agyCatalog] });
        }
        if (name === 'bots_run_history') {
          return jsonRes({
            runs: [
              {
                runId: 'run-1',
                rootRunId: 'run-1',
                slotId: 'slot-1',
                slotEpoch: 1,
                botId: 'reviewer',
                botName: '代码评审专家',
                agent: 'antigravity',
                permissionMode: 'plan',
                status: 'failed',
                task: 'Check',
                cwd: '/tmp/proj',
                projectId: '/tmp/proj',
                startedAt: '2026-12-04T00:00:00.000Z',
                output: 'ok',
              },
            ],
            projects: [{ projectId: '/tmp/proj', label: 'proj', activeTreeCount: 0, runningCount: 0, abnormalCount: 0, totalTreeCount: 1, lastActivityAt: '2026-12-04T00:00:00.000Z' }],
            trees: [{ rootRunId: 'run-1', projectId: '/tmp/proj', botId: 'reviewer', botName: '代码评审专家', runningCount: 0, completedCount: 1, abnormalCount: 0, cancelledCount: 0, lastActivityAt: '2026-12-04T00:00:00.000Z', botIds: ['reviewer'] }],
          });
        }
        if (name === 'bots_update') {
          const payload = (args ?? {}) as Record<string, unknown>;
          savedCalls.push({ tool: name, args: payload });
          botsState = botsState.map((b) =>
            b.id === payload.id
              ? {
                  ...b,
                  permissionMode: (payload.permissionMode as BotConfig['permissionMode']) ?? b.permissionMode,
                  extraModels: (payload.extraModels as BotConfig['extraModels']) ?? b.extraModels,
                }
              : b,
          );
          return jsonRes({ bot: botsState[0] });
        }
        return jsonRes({});
      },
    };

    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'bots', initialLocale: 'zh' });
    await flushMicrotasks();

    // Open Edit modal
    root.querySelector('[data-action="edit-bot"]')!.click();
    await waitFor(
      () => Boolean(root.querySelector('[name="extraModelPick_0"]')),
      'extra model searchable dropdown rendered',
    );
    assert.equal(root.querySelectorAll('select').length, 0, 'Edit modal must have zero native <select>');

    // Escape closes dropdown only, leaving modal dialog present
    root.querySelector('[name="permissionMode"]')!.click();
    assert.ok(root.querySelector('[data-role="custom-select-menu"][data-select-name="permissionMode"]'));
    doc.dispatch('keydown', { key: 'Escape' });
    assert.equal(root.querySelector('[data-role="custom-select-menu"]'), null);
    assert.ok(root.querySelector('[data-role="bot-form"]'), 'Escape on dropdown must keep Edit modal open');

    // Open permissionMode via real click and pick 'ask'
    root.querySelector('[name="permissionMode"]')!.click();
    const permMenu = root.querySelector('[data-role="custom-select-menu"][data-select-name="permissionMode"]')!;
    assert.ok(permMenu);
    permMenu.querySelector('[data-value="ask"]')!.click();
    assert.equal(root.querySelector('[name="permissionMode"]')!.value, 'ask');

    // Open extraModelPick_0 and test live typeahead search + IME guard
    root.querySelector('[name="extraModelPick_0"]')!.click();
    const extraMenu = root.querySelector('[data-select-name="extraModelPick_0"][data-role="custom-select-menu"]')!;
    assert.ok(extraMenu, 'Expected extraModelPick_0 menu to open');
    const extraSearch = extraMenu.querySelector('[data-role="custom-select-search"]')!;
    assert.ok(extraSearch, 'Expected search input inside extraModelPick_0');

    // Empty search feedback
    extraSearch.value = 'does-not-exist';
    extraSearch.dispatch('input');
    assert.ok(extraMenu.textContent.includes('未找到匹配的模型'));

    // Chinese IME composition protects Enter/Escape
    extraSearch.dispatch('compositionstart');
    extraSearch.value = 'grok';
    const enterDuringIme = extraSearch.dispatch('keydown', { key: 'Enter', isComposing: true });
    assert.equal(enterDuringIme.defaultPrevented, false);
    extraSearch.dispatch('compositionend');
    assert.equal(extraMenu.querySelectorAll('[role="option"]').length, 1);

    // Click matched option 'grok-4.7-fast'
    extraMenu.querySelector('[data-value="grok-4.7-fast"]')!.click();
    assert.equal(root.querySelector('[name="extraModel_0"]')!.value, 'grok-4.7-fast');

    // Submit and verify saved payload + readback on reopen
    root.querySelector('[data-role="bot-form"]')!.dispatch('submit');
    await waitFor(() => savedCalls.length === 1 && root.querySelector('[data-role="bot-form"]') === null);
    assert.equal(savedCalls[0].args.permissionMode, 'ask');
    const savedExtra = savedCalls[0].args.extraModels as Array<{ model?: string }>;
    assert.equal(savedExtra[0].model, 'grok-4.7-fast');

    // Reopen Edit modal -> readback matches saved state, then check main model-picker keyboard flow
    root.querySelector('[data-action="edit-bot"]')!.click();
    await waitFor(() => Boolean(root.querySelector('[name="permissionMode"]')));
    assert.equal(root.querySelector('[name="permissionMode"]')!.value, 'ask');
    assert.equal(root.querySelector('[name="extraModel_0"]')!.value, 'grok-4.7-fast');

    const mainTrigger = root.querySelector('[data-action="toggle-model-picker"]')!;
    mainTrigger.focus();
    mainTrigger.dispatch('keydown', { key: 'ArrowDown' });
    assert.ok(root.querySelector('[data-role="model-picker-popover"]'), 'ArrowDown on model-picker trigger must open popover');
    const mainSearch = root.querySelector('[data-role="model-search"]')!;
    mainSearch.dispatch('keydown', { key: 'Enter' });
    assert.equal(root.querySelector('[data-role="model-picker-popover"]'), null);
    assert.equal(doc.activeElement?.getAttribute('data-action'), 'toggle-model-picker', 'Selecting model must restore focus to trigger');

    // Tab inside model-picker search closes popover cleanly
    root.querySelector('[data-action="toggle-model-picker"]')!.click();
    assert.ok(root.querySelector('[data-role="model-picker-popover"]'));
    root.querySelector('[data-role="model-search"]')!.dispatch('keydown', { key: 'Tab' });
    await flushMicrotasks();
    assert.equal(root.querySelector('[data-role="model-picker-popover"]'), null);

    doc.dispatch('keydown', { key: 'Escape' });

    // Check Quick Test & Runs views also contain zero native <select>
    root.querySelector('[data-action="test-bot"]')!.click();
    await flushMicrotasks();
    assert.equal(root.querySelectorAll('select').length, 0, 'Quick Test must have zero native <select>');
    root.querySelector('[data-action="close-test"]')!.click();

    root.querySelector('[data-tab="runs"]')!.click();
    await flushMicrotasks();
    assert.equal(root.querySelectorAll('select').length, 0, 'Runs view must have zero native <select>');

    // Live view: opening hotswap-bot then closing node popover cleans up dropdownRegistry
    root.querySelector('[data-tab="live"]')!.click();
    await waitFor(() => Boolean(root.querySelector('.flow-node-card')));
    root.querySelector('.flow-node-card')!.click();
    await waitFor(() => Boolean(root.querySelector('[data-action="open-hotswap"]')));
    root.querySelector('[data-action="open-hotswap"]')!.click();
    await waitFor(() => Boolean(root.querySelector('[data-action="hotswap-bot"]')));
    root.querySelector('[data-action="hotswap-bot"]')!.click();
    assert.ok(root.querySelector('[data-role="custom-select-menu"]'));
    root.querySelector('[data-action="close-node-popover"]')!.click();
    assert.equal(root.querySelector('.flow-node-popover'), null);
    assert.equal(root.querySelector('[data-role="custom-select-menu"]'), null);
    // Ensure dropdownRegistry was cleared (subsequent document click/Escape does not get swallowed)
    root.querySelector('[data-tab="bots"]')!.click();
    assert.ok(root.querySelector('[data-bot-id="reviewer"]'));

    bridge.onteardown?.({} as never, {} as never);
  });

  it('tracks supersededByRunId in Quick Test multi-model polling and prunes incompatible extra-model params on model change', async () => {
    const doc = new FakeDocument();
    const root = doc.createElement('div');
    const savedExtraPayloads: Array<Record<string, unknown>> = [];
    const bots: BotConfig[] = [
      {
        id: 'reviewer',
        name: '代码评审',
        agent: 'pi',
        model: 'm1',
        extraModels: [{ agent: 'codex', model: 'gpt-xhigh', reasoningEffort: 'xhigh', speedMode: 'priority' }],
        routingPrompt: 'Review',
        permissionMode: 'plan',
        enabled: true,
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
      },
    ];
    const bridge: McpAppBridge = {
      connect: async () => {},
      getHostContext: () => ({ theme: 'light', locale: 'zh' }),
      getHostCapabilities: () => undefined,
      callServerTool: async ({ name, arguments: args }) => {
        if (name === 'bots_list') return jsonRes({ bots, pluginEnabled: true, locale: 'zh' });
        if (name === 'bots_check_health') return jsonRes({ statuses: makeFakeHealth() });
        if (name === 'bots_agent_options') {
          const ag = (args?.agent as string) || 'codex';
          return jsonRes({
            catalogs: [
              {
                agent: ag,
                source: 'mock',
                models:
                  ag === 'codex'
                    ? [
                        { id: 'gpt-xhigh', label: 'gpt-xhigh', reasoningEfforts: ['high', 'xhigh'], speedModes: [{ value: 'priority', label: 'Priority' }] },
                        { id: 'gpt-lite', label: 'gpt-lite', reasoningEfforts: ['low', 'medium'], speedModes: [{ value: 'standard', label: 'Standard' }] },
                      ]
                    : [{ id: 'm1', label: 'm1' }],
                supportsReasoningEffort: true,
                defaultReasoningEfforts: ['low', 'medium', 'high', 'xhigh'],
                supportsSpeedMode: ag === 'codex',
                defaultSpeedModes: ag === 'codex' ? [{ value: 'standard', label: 'Standard' }] : [],
              },
            ],
          });
        }
        if (name === 'bots_update') {
          savedExtraPayloads.push((args ?? {}) as Record<string, unknown>);
          return jsonRes({ bot: { ...bots[0], ...(args ?? {}) } });
        }
        if (name === 'bots_test_dispatch') {
          return jsonRes({
            multiModel: true,
            multiModelGroupId: 'grp-qt-sup',
            multiModelTaskHash: 'hash-qt-sup',
            botId: 'reviewer',
            botName: '代码评审',
            permissionMode: 'plan',
            status: 'running',
            skipMerge: false,
            runIds: ['qt-e1-a', 'qt-e1-b'],
            summary: { total: 2, running: 2, completed: 0, failed: 0, denied: 0 },
            output: 'running',
            runs: [
              { runId: 'qt-e1-a', botId: 'reviewer', agent: 'pi', modelProfileKey: 'pi:m1', permissionMode: 'plan', status: 'running', exitCode: null, output: '', durationMs: 0 },
              { runId: 'qt-e1-b', botId: 'reviewer', agent: 'codex', modelProfileKey: 'codex:gpt-xhigh', permissionMode: 'plan', status: 'running', exitCode: null, output: '', durationMs: 0 },
            ],
          });
        }
        if (name === 'bots_run_history') {
          const payload = (args ?? {}) as Record<string, unknown>;
          if (payload.runId === 'qt-e1-a') {
            return jsonRes({ runs: [{ runId: 'qt-e1-a', status: 'denied', error: 'blocked by guard' }] });
          }
          if (payload.rootRunId === 'grp-qt-sup') {
            return jsonRes({
              runs: [
                { runId: 'qt-e1-a', botId: 'reviewer', agent: 'pi', status: 'denied', exitCode: 1, output: '', error: 'blocked by guard', durationMs: 20 },
                { runId: 'qt-e1-b', botId: 'reviewer', agent: 'codex', status: 'failed', exitCode: 1, output: '', error: 'epoch-1 err', supersededByRunId: 'qt-e2-b', durationMs: 30 },
                { runId: 'qt-e2-b', botId: 'reviewer', agent: 'codex', status: 'denied', exitCode: 1, output: '', error: 'epoch-2 denied', durationMs: 45 },
              ],
            });
          }
          return jsonRes({ runs: [], projects: [], trees: [] });
        }
        return jsonRes({});
      },
    };

    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'bots', initialLocale: 'zh' });
    await flushMicrotasks();

    // 1. Edit modal: switching extra model from gpt-xhigh to gpt-lite prunes incompatible reasoningEffort/speedMode
    root.querySelector('[data-action="edit-bot"]')!.click();
    await waitFor(() => Boolean(root.querySelector('[name="extraModelPick_0"]')));
    const extraPick = root.querySelector('[name="extraModelPick_0"]')!;
    extraPick.value = 'gpt-lite';
    extraPick.dispatch('change');
    await flushMicrotasks();
    assert.equal(root.querySelector('[name="extraModelEffort_0"]')!.value, '');
    assert.equal(root.querySelector('[name="extraModelSpeed_0"]')!.value, '');

    root.querySelector('[data-role="bot-form"]')!.dispatch('submit');
    await waitFor(() => savedExtraPayloads.length === 1);
    const savedExtra = savedExtraPayloads[0].extraModels as Array<{ model?: string; reasoningEffort?: string; speedMode?: string }>;
    assert.equal(savedExtra[0]?.model, 'gpt-lite');
    assert.equal(savedExtra[0]?.reasoningEffort, undefined);
    assert.equal(savedExtra[0]?.speedMode, undefined);

    // 2. Quick Test follows supersededByRunId to epoch-2 and preserves aggregate 'denied'
    root.querySelector('[data-action="test-bot"]')!.click();
    await flushMicrotasks();
    const mmCheck = root.querySelector('[name="testMultiModel"]')!;
    mmCheck.checked = true;
    mmCheck.dispatch('change');
    const taskEl = root.querySelector('[name="testTask"]')!;
    taskEl.value = 'Check superseded';
    taskEl.dispatch('input');
    root.querySelector('[data-role="test-form"]')!.dispatch('submit');
    await waitFor(() => root.querySelector('[data-role="test-form"]')!.textContent.includes('epoch-2 denied'));
    assert.doesNotMatch(root.querySelector('[data-role="test-form"]')!.textContent, /epoch-1 err/);

    bridge.onteardown?.({} as never, {} as never);
  });

  it('renders first-run onboarding card, installs checked missing tools non-blockingly across views, and allows health install', async () => {
    assert.equal(AGENT_SUMMARIES.claude.cli, 'claude');

    const doc = new FakeDocument();
    const root = doc.createElement('div');
    let bots: BotConfig[] = [
      {
        id: 'claude-code',
        name: 'Claude Code',
        agent: 'claude',
        routingPrompt: 'Claude tasks',
        permissionMode: 'agent',
        enabled: true,
        createdAt: '2026-12-04T00:00:00.000Z',
        updatedAt: '2026-12-04T00:00:00.000Z',
      },
    ];
    let onboardingState = {
      firstRunPending: true,
      dismissed: false,
      completedAt: '2026-12-04T00:00:00.000Z',
      scanning: false,
      activeInstalls: 0,
      tools: [
        {
          tool: 'claude',
          label: 'Claude Code',
          cliName: 'claude',
          installed: true,
          authenticated: true,
          version: '2.1.329',
          loginHint: 'claude',
          installCommandPreview: 'curl -fsSL https://claude.ai/install.sh | bash',
          botId: 'claude-code',
          botCreated: true,
          botEnabled: true,
          installPhase: 'idle',
        },
        {
          tool: 'codex',
          label: 'Codex',
          cliName: 'codex',
          installed: false,
          authenticated: false,
          loginHint: 'codex login',
          installCommandPreview: 'npm install -g @openai/codex',
          installPhase: 'idle',
        },
        {
          tool: 'opencode',
          label: 'OpenCode',
          cliName: 'opencode',
          installed: false,
          authenticated: false,
          loginHint: 'opencode auth login',
          installCommandPreview: 'curl -fsSL https://opencode.ai/install | bash',
          installPhase: 'idle',
        },
        {
          tool: 'pi',
          label: 'Pi',
          cliName: 'pi',
          installed: true,
          authenticated: false,
          version: '1.7.0',
          loginHint: 'pi',
          installCommandPreview: 'npm install -g @earendil-works/pi-coding-agent',
          botId: 'pi',
          botCreated: true,
          botEnabled: false,
          installPhase: 'idle',
        },
        {
          tool: 'cursor',
          label: 'Cursor',
          cliName: 'cursor-agent',
          installed: false,
          authenticated: false,
          loginHint: 'cursor-agent login',
          installCommandPreview: 'curl -fsSL https://cursor.com/install | bash',
          installPhase: 'idle',
        },
      ],
    };
    const installedRequests: string[][] = [];

    const bridge: McpAppBridge = {
      connect: async () => {},
      getHostContext: () => ({}),
      getHostCapabilities: () => undefined,
      callServerTool: async ({ name, arguments: args }) => {
        if (name === 'bots_list') return jsonRes({ bots, onboarding: onboardingState });
        if (name === 'bots_check_health') return jsonRes({ statuses: makeFakeHealth() });
        if (name === 'bots_run_history') return jsonRes({ runs: [], projects: [], trees: [] });
        if (name === 'bots_onboarding_install') {
          const tools = ((args ?? {}).tools as string[]) ?? [];
          installedRequests.push(tools);
          onboardingState = {
            ...onboardingState,
            activeInstalls: tools.length,
            tools: onboardingState.tools.map((item) =>
              tools.includes(item.tool) ? { ...item, installPhase: 'installing', installLogTail: 'downloading...' } : item,
            ),
          };
          return jsonRes({ onboarding: onboardingState, acceptedTools: tools, skippedTools: [] });
        }
        if (name === 'bots_onboarding_status') return jsonRes(onboardingState);
        if (name === 'bots_onboarding_dismiss') {
          onboardingState = { ...onboardingState, dismissed: Boolean((args ?? {}).dismissed ?? true) };
          return jsonRes({ onboarding: onboardingState });
        }
        return jsonRes({});
      },
    };

    const controller = await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'bots', initialLocale: 'zh' });
    try {
      await flushMicrotasks();

      assert.ok(root.querySelector('[data-role="onboarding-card"]'), 'Onboarding card should render on first run');
      const codexCheck = root.querySelector('[data-action="onboarding-toggle-tool"][data-tool="codex"]')!;
      codexCheck.checked = true;
      codexCheck.dispatch('change');

      const installSelectedBtn = root.querySelector('[data-action="onboarding-install-selected"]')!;
      assert.equal(installSelectedBtn.disabled, false);
      installSelectedBtn.click();
      await waitFor(() => Boolean(root.querySelector('[data-role="onboarding-progress-bar"]')));
      assert.deepEqual(installedRequests[0], ['codex']);

      // Non-blocking progress bar persists when switching to Health tab
      controller.setView('health');
      await flushMicrotasks();
      assert.ok(root.querySelector('[data-role="onboarding-progress-bar"]'));

      // Health card for missing 'claude' (in makeFakeHealth) offers inline background install
      const healthClaudeBtn = root.querySelector('[data-action="health-install-tool"][data-tool="claude"]')!;
      healthClaudeBtn.click();
      await waitFor(() => installedRequests.length === 2);
      assert.deepEqual(installedRequests[1], ['claude']);

      controller.setView('bots');
      await flushMicrotasks();
      root.querySelector('[data-action="onboarding-dismiss"]')!.click();
      await waitFor(() => !root.querySelector('[data-role="onboarding-card"]'));
    } finally {
      bridge.onteardown?.({} as never, {} as never);
    }
  });

  it('renders normalized plugin version badge in topbar and omits it when version is absent', async () => {
    const doc = new FakeDocument();
    const root = doc.createElement('div');
    let snapshotPayload: Record<string, unknown> = {
      bots: [],
      enabledCount: 0,
      pluginEnabled: true,
      effectiveEnabledCount: 0,
      buildId: 'b1',
      uiBuildId: 'u1',
      locale: 'zh',
      pluginVersion: '0.1.2',
    };
    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities() { return undefined; },
      getHostContext() { return { locale: 'zh-CN' }; },
      async callServerTool({ name }) {
        if (name === 'bots_list') return { content: [], structuredContent: snapshotPayload };
        if (name === 'bots_check_health') return { content: [], structuredContent: { statuses: [] } };
        if (name === 'bots_run_history') return { content: [], structuredContent: { runs: [] } };
        return { content: [], structuredContent: {} };
      },
    };

    const controller = await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'bots', initialLocale: 'zh' });
    try {
      await flushMicrotasks();

      const versionEl = () =>
        root.querySelector('.topbar')?.querySelector('.brand-title-wrap')?.querySelector('[data-role="app-version"]') ?? null;
      assert.ok(versionEl(), 'Topbar renders app-version element when pluginVersion is provided');
      assert.equal(versionEl()?.textContent, 'v0.1.2');
      assert.ok(versionEl()?.className.split(/\s+/).includes('app-version'));

      snapshotPayload = {
        ...snapshotPayload,
        pluginVersion: '0.1.2',
        updateStatus: {
          packageName: 'zerogrok',
          currentVersion: 'v0.2.0',
          updateAvailable: false,
          autoUpdate: false,
          phase: 'idle',
        },
      };
      await controller.refreshAll();
      assert.equal(versionEl()?.textContent, 'v0.2.0', 'Avoids duplicate vv prefix and prefers updateStatus.currentVersion');

      snapshotPayload = {
        bots: [],
        enabledCount: 0,
        pluginEnabled: true,
        effectiveEnabledCount: 0,
        buildId: 'b1',
        uiBuildId: 'u1',
        locale: 'zh',
      };
      const emptyDoc = new FakeDocument();
      const emptyRoot = emptyDoc.createElement('div');
      const emptyController = await mountManagerApp(emptyRoot as unknown as HTMLElement, bridge, { initialView: 'bots', initialLocale: 'zh' });
      try {
        await flushMicrotasks();
        assert.equal(emptyRoot.querySelector('[data-role="app-version"]'), null);
        assert.equal(emptyRoot.querySelector('.topbar')?.textContent.includes('vundefined'), false);
      } finally {
        bridge.onteardown?.({} as never, {} as never);
        void emptyController;
      }
    } finally {
      bridge.onteardown?.({} as never, {} as never);
    }
  });

  it('auto hot-swaps UI on background uiBuildId change when idle, defers while modal open, and reloads even when restartRequired', async () => {
    const g = globalThis as { __ZEROGROK_HOT_SWAP__?: Record<string, unknown> };
    delete g.__ZEROGROK_HOT_SWAP__;

    const makeDom = (initialBuildId: string, onScriptAppend: (text: string) => void) => {
      const doc = new FakeDocument();
      const head = doc.createElement('head');
      const body = doc.createElement('body');
      const meta = doc.createElement('meta');
      meta.setAttribute('name', 'zerogrok-ui-build');
      meta.setAttribute('content', initialBuildId);
      const styleEl = doc.createElement('style');
      styleEl.textContent = 'body{color:v1}';
      head.appendChild(meta);
      head.appendChild(styleEl);
      const origCreate = doc.createElement.bind(doc);
      const docWithDom = Object.assign(doc, {
        head,
        body,
        querySelector(sel: string) {
          if (sel === 'meta[name="zerogrok-ui-build"]') return meta;
          if (sel === 'style') return styleEl;
          return null;
        },
        removeEventListener() {},
        createElement(tag: string) {
          return origCreate(tag);
        },
      });
      const origAppend = body.appendChild.bind(body);
      body.appendChild = (child: FakeElement | FakeTextNode) => {
        const out = origAppend(child);
        if (child instanceof FakeElement && child.tagName === 'SCRIPT') {
          onScriptAppend(child.textContent);
        }
        return out;
      };
      return { doc: docWithDom, meta, styleEl };
    };

    const newHtml = `<!doctype html><html><head><meta name="zerogrok-ui-build" content="ui-v2"><style>body{color:v2}</style></head><body><main id="app"></main><script>/* __ZEROGROK_HOT_SWAP__ */</script></body></html>`;

    let serverUiBuildId = 'ui-v1';
    let pluginVersion = '0.1.2';
    let mountedSecond: Awaited<ReturnType<typeof mountManagerApp>> | undefined;
    let swapChunksRead = 0;
    let reloadCalls = 0;
    let root!: FakeElement;
    const env = makeDom('ui-v1', () => {
      const payload = g.__ZEROGROK_HOT_SWAP__ as {
        bridge: McpAppBridge;
        view: 'bots' | 'runs' | 'health' | 'live';
        locale: 'en' | 'zh';
        banner?: { kind: 'info' | 'warn' | 'error'; text: unknown };
      };
      delete g.__ZEROGROK_HOT_SWAP__;
      void mountManagerApp(root as unknown as HTMLElement, payload.bridge, {
        initialView: payload.view,
        initialLocale: payload.locale,
        alreadyConnected: true,
        initialBanner: payload.banner as never,
      }).then((m) => {
        mountedSecond = m;
      });
    });
    root = env.doc.createElement('div');
    const bridge: McpAppBridge = {
      connect: async () => {},
      getHostContext: () => ({ locale: 'zh-CN' }),
      getHostCapabilities: () => ({}),
      callServerTool: async (params) => {
        if (params.name === 'bots_list') {
          return jsonRes({
            bots: [],
            pluginEnabled: true,
            buildId: serverUiBuildId === 'ui-v2' ? 'b2' : 'b1',
            uiBuildId: serverUiBuildId,
            pluginVersion,
          });
        }
        if (params.name === 'bots_check_health') return jsonRes({ statuses: [] });
        if (params.name === 'bots_run_history') return jsonRes({ runs: [] });
        if (params.name === 'bots_read_ui_chunk') {
          swapChunksRead += 1;
          return jsonRes({ uiBuildId: 'ui-v2', chunkIndex: 0, totalChunks: 1, chunk: newHtml });
        }
        if (params.name === 'bots_install_update') {
          return jsonRes({
            packageName: 'zerogrok',
            currentVersion: '0.1.3',
            updateAvailable: false,
            autoUpdate: true,
            phase: 'restart_required',
            reloadRequired: true,
            restartRequired: true,
          });
        }
        if (params.name === 'bots_reload') {
          reloadCalls += 1;
          return jsonRes({ reloaded: true, buildId: 'b2', uiBuildId: 'ui-v1', cancelledRunsCount: 0 });
        }
        return jsonRes({});
      },
    };

    const controller = await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'bots', initialLocale: 'zh' });
    await flushMicrotasks();

    // Open Settings modal -> background uiBuildId change defers hot-swap without interrupting modal
    root.querySelector('[data-action="open-settings"]')!.click();
    await flushMicrotasks();
    serverUiBuildId = 'ui-v2';
    pluginVersion = '0.1.3';
    await controller.refreshAll();
    assert.equal(swapChunksRead, 0, 'Does not hot-swap while settings modal is open');

    // Close settings -> deferred hot-swap resumes automatically on monotonic ui-v1 -> ui-v2 transition
    root.querySelector('[data-action="close-settings"]')!.click();
    await waitFor(() => Boolean(mountedSecond) && env.meta.getAttribute('content') === 'ui-v2', 'Auto hot-swapped UI immediately after closing deferred modal');
    assert.equal(swapChunksRead, 1);
    assert.equal(env.styleEl.textContent, 'body{color:v2}');
    assert.match(root.textContent, /自动热更新至 v0\.1\.3/);

    // TOCTOU guard: if modal opens while chunk fetch is in flight, hot-swap aborts cleanly without mutating DOM, then retries when closed
    let chunkGate: (() => void) | undefined;
    let toctouSwaps = 0;
    let toctouEnv!: ReturnType<typeof makeDom>;
    let toctouRoot!: FakeElement;
    let toctouMountedSecond: Awaited<ReturnType<typeof mountManagerApp>> | undefined;
    let toctouUiBuildId = 'ui-v1';
    toctouEnv = makeDom('ui-v1', () => {
      const payload = g.__ZEROGROK_HOT_SWAP__ as {
        bridge: McpAppBridge;
        view: 'bots' | 'runs' | 'health' | 'live';
        locale: 'en' | 'zh';
        banner?: { kind: 'info' | 'warn' | 'error'; text: unknown };
      };
      delete g.__ZEROGROK_HOT_SWAP__;
      void mountManagerApp(toctouRoot as unknown as HTMLElement, payload.bridge, {
        initialView: payload.view,
        initialLocale: payload.locale,
        alreadyConnected: true,
        initialBanner: payload.banner as never,
      }).then((m) => {
        toctouMountedSecond = m;
      });
    });
    toctouRoot = toctouEnv.doc.createElement('div');
    const toctouBridge: McpAppBridge = {
      connect: async () => {},
      getHostContext: () => ({ locale: 'zh-CN' }),
      getHostCapabilities: () => ({}),
      callServerTool: async (params) => {
        if (params.name === 'bots_list') {
          return jsonRes({ bots: [], pluginEnabled: true, buildId: 'b1', uiBuildId: toctouUiBuildId, pluginVersion: '0.1.3' });
        }
        if (params.name === 'bots_read_ui_chunk') {
          toctouSwaps += 1;
          if (toctouSwaps === 1) {
            await new Promise<void>((resolve) => { chunkGate = resolve; });
          }
          return jsonRes({ uiBuildId: 'ui-v2', chunkIndex: 0, totalChunks: 1, chunk: newHtml });
        }
        if (params.name === 'bots_check_health') return jsonRes({ statuses: [] });
        if (params.name === 'bots_run_history') return jsonRes({ runs: [] });
        return jsonRes({});
      },
    };
    const toctouController = await mountManagerApp(toctouRoot as unknown as HTMLElement, toctouBridge, { initialView: 'bots', initialLocale: 'zh' });
    await flushMicrotasks();
    toctouUiBuildId = 'ui-v2';
    await toctouController.refreshAll();
    assert.equal(toctouSwaps, 1);
    // Open settings while first chunk fetch is still pending, then let chunk resolve
    toctouRoot.querySelector('[data-action="open-settings"]')!.click();
    await flushMicrotasks();
    chunkGate!();
    await flushMicrotasks();
    assert.equal(toctouMountedSecond, undefined, 'Does not dispose or mount over open modal after async chunk resolves');
    assert.equal(toctouEnv.meta.getAttribute('content'), 'ui-v1');
    // Closing modal triggers retry and completes swap
    toctouRoot.querySelector('[data-action="close-settings"]')!.click();
    await waitFor(() => Boolean(toctouMountedSecond) && toctouEnv.meta.getAttribute('content') === 'ui-v2', 'Retries and completes hot-swap after mid-flight deferral');
    assert.equal(toctouSwaps, 2);

    // Manual install with restartRequired=true calls bots_reload immediately and keeps restartRequiredHint visible in Settings
    let restartReloaded = false;
    const bridgeInstall: McpAppBridge = {
      connect: async () => {},
      getHostContext: () => ({ locale: 'zh-CN' }),
      getHostCapabilities: () => ({}),
      callServerTool: async (params) => {
        if (params.name === 'bots_list') {
          return jsonRes({
            bots: [],
            pluginEnabled: true,
            buildId: restartReloaded ? 'b2' : 'b1',
            uiBuildId: 'ui-v1',
            pluginVersion: restartReloaded ? '0.1.3' : '0.1.2',
            updateStatus: restartReloaded
              ? {
                  packageName: 'zerogrok',
                  currentVersion: '0.1.3',
                  updateAvailable: false,
                  autoUpdate: true,
                  phase: 'restart_required',
                  reloadRequired: false,
                  restartRequired: true,
                }
              : {
                  packageName: 'zerogrok',
                  currentVersion: '0.1.2',
                  latestVersion: '0.1.3',
                  updateAvailable: true,
                  autoUpdate: true,
                  phase: 'available',
                },
          });
        }
        if (params.name === 'bots_install_update') {
          return jsonRes({
            packageName: 'zerogrok',
            currentVersion: '0.1.3',
            updateAvailable: false,
            autoUpdate: true,
            phase: 'restart_required',
            reloadRequired: true,
            restartRequired: true,
          });
        }
        if (params.name === 'bots_reload') {
          reloadCalls += 1;
          restartReloaded = true;
          return jsonRes({ reloaded: true, buildId: 'b2', uiBuildId: 'ui-v1', cancelledRunsCount: 0 });
        }
        if (params.name === 'bots_check_health') return jsonRes({ statuses: [] });
        if (params.name === 'bots_run_history') return jsonRes({ runs: [] });
        return jsonRes({});
      },
    };
    const root2 = new FakeDocument().createElement('div');
    await mountManagerApp(root2 as unknown as HTMLElement, bridgeInstall, { initialView: 'bots', initialLocale: 'zh' });
    await flushMicrotasks();
    root2.querySelector('[data-action="open-settings"]')!.click();
    await flushMicrotasks();
    root2.querySelector('[data-action="install-update"]')!.click();
    await waitFor(() => reloadCalls === 1, 'install-update calls bots_reload even when restartRequired is true');
    root2.querySelector('[data-action="open-settings"]')!.click();
    await flushMicrotasks();
    assert.match(
      root2.querySelector('[data-role="update-status-card"]')?.textContent ?? '',
      /新版界面与运行时已可热重载直接使用.*下次刷新或重启 Antigravity MCP 服务时生效/,
    );

    bridge.onteardown?.({} as never, {} as never);
    toctouBridge.onteardown?.({} as never, {} as never);
    bridgeInstall.onteardown?.({} as never, {} as never);
  });

  it('prioritizes trimmed conversationTitle in ALL_PROJECTS overview and falls back to shortTreeId · botName', async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const root = new FakeElement('main', new FakeDocument());
    const projectA = '/ws/project-alpha';
    const projectB = '/ws/project-beta';
    const makeRun = (overrides: Partial<BotRunRecord> & { runId: string; projectId: string; botName: string; startedAt: string }): BotRunRecord => ({
      botId: 'worker',
      cwd: overrides.projectId,
      agent: 'pi',
      permissionMode: 'full',
      task: 'overview task',
      status: 'completed',
      output: '',
      commandPreview: 'pi -p',
      exitCode: 0,
      lastActivityAt: overrides.startedAt,
      ...overrides,
    });
    const titledRun = makeRun({
      runId: 'run-titled-01',
      conversationId: '11223344-titled',
      projectId: projectA,
      botName: 'Web 前端专家',
      startedAt: '2026-12-01T10:03:00.000Z',
    });
    const untitledRun = makeRun({
      runId: 'run-untitled-02',
      projectId: projectA,
      botName: '后端开发',
      startedAt: '2026-12-01T10:02:00.000Z',
    });
    const blankTitleRun = makeRun({
      runId: 'run-blank-03',
      conversationId: 'abcdef123456',
      projectId: projectB,
      botName: '代码评审专家',
      startedAt: '2026-12-01T10:01:00.000Z',
    });
    const rows = [titledRun, untitledRun, blankTitleRun];
    const buildOverviewTrees = () => buildRunTrees(rows).map((tree) => {
      if (tree.rootRunId === 'conv:11223344-titled') {
        return { ...tree, conversationTitle: '  v1.4.5第2期群聊审查面板实现  ' };
      }
      if (tree.rootRunId === 'conv:abcdef123456') {
        return { ...tree, conversationTitle: '   ' };
      }
      return tree;
    });
    const bridge: McpAppBridge = {
      async connect() {},
      getHostCapabilities: () => undefined,
      getHostContext: () => ({ workspacePath: projectA }),
      async callServerTool({ name, arguments: args = {} }) {
        if (name === 'bots_list') return jsonRes({ bots: [] });
        if (name === 'bots_check_health') return jsonRes({ statuses: [] });
        if (name === 'bots_run_events') return jsonRes({ streams: [] });
        if (name !== 'bots_run_history') throw new Error(name);
        const allTrees = buildOverviewTrees();
        const scope = typeof args.projectId === 'string' ? args.projectId : ALL_PROJECTS;
        const rootRunId = typeof args.rootRunId === 'string' ? args.rootRunId : undefined;
        const filteredTrees = allTrees.filter((tree) => scope === ALL_PROJECTS || tree.projectId === scope);
        const filteredRuns = rootRunId
          ? filteredTrees.find((tree) => tree.rootRunId === rootRunId)?.runs ?? []
          : rows.filter((run) => scope === ALL_PROJECTS || run.projectId === scope);
        return jsonRes({
          projects: summarizeProjects(allTrees),
          trees: filteredTrees,
          runs: filteredRuns,
        });
      },
    };
    const settle = async () => {
      for (let i = 0; i < 8; i++) await new Promise<void>((resolve) => setImmediate(resolve));
    };

    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'live', initialLocale: 'zh' });
    try {
      await settle();
      const allPill = root.findOne((el) => el.getAttribute('data-live-focus') === ALL_PROJECTS)!;
      assert.ok(allPill);
      allPill.click();
      await settle();

      assert.equal(root.querySelectorAll('.flow-project-group').length, 2);
      const treeBtn = (rootRunId: string) =>
        root.findOne((el) => el.className.split(' ').includes('flow-project-tree') && el.getAttribute('data-root-run-id') === rootRunId)!;

      const titledBtn = treeBtn('conv:11223344-titled');
      assert.ok(titledBtn);
      assert.equal(titledBtn.className, 'btn flow-project-tree');
      assert.equal(titledBtn.getAttribute('data-live-focus'), 'tree:conv:11223344-titled');
      assert.equal(titledBtn.getAttribute('title'), 'v1.4.5第2期群聊审查面板实现');
      assert.equal(titledBtn.querySelector('strong')?.textContent, 'v1.4.5第2期群聊审查面板实现');
      assert.doesNotMatch(titledBtn.querySelector('strong')?.textContent ?? '', /#11223344|Web 前端专家/);
      assert.ok(titledBtn.querySelector('span'));
      assert.equal(titledBtn.querySelector('time')?.getAttribute('datetime'), '2026-12-01T10:03:00.000Z');

      const untitledBtn = treeBtn('run-untitled-02');
      assert.ok(untitledBtn);
      assert.equal(untitledBtn.getAttribute('data-live-focus'), 'tree:run-untitled-02');
      assert.equal(untitledBtn.getAttribute('title'), '#run-unti · 后端开发');
      assert.equal(untitledBtn.querySelector('strong')?.textContent, '#run-unti · 后端开发');

      const blankTitleBtn = treeBtn('conv:abcdef123456');
      assert.ok(blankTitleBtn);
      assert.equal(blankTitleBtn.getAttribute('data-live-focus'), 'tree:conv:abcdef123456');
      assert.equal(blankTitleBtn.getAttribute('title'), '#abcdef12 · 代码评审专家');
      assert.equal(blankTitleBtn.querySelector('strong')?.textContent, '#abcdef12 · 代码评审专家');

      titledBtn.click();
      await settle();
      assert.equal(root.findOne((el) => el.getAttribute('data-live-focus') === projectA)?.getAttribute('aria-pressed'), 'true');
      assert.ok(root.findOne((el) => el.getAttribute('data-run-id') === 'run-titled-01'));
    } finally {
      bridge.onteardown?.({} as never, {} as never);
    }
  });

  it('refreshes live host focus and syncs roster when a cached 0x0 iframe becomes visible via window resize', async () => {
    const settle = async () => {
      for (let i = 0; i < 10; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    };
    const windowListeners = new Map<string, Set<() => void>>();
    const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
    const prevWindow = (globalThis as { window?: unknown }).window;
    const mockWin = {
      innerWidth: 0,
      innerHeight: 0,
      addEventListener: (type: string, cb: () => void) => {
        const set = windowListeners.get(type) ?? new Set();
        set.add(cb);
        windowListeners.set(type, set);
      },
      removeEventListener: (type: string, cb: () => void) => {
        windowListeners.get(type)?.delete(cb);
      },
    };
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: mockWin,
    });

    const projectA = '/Users/example/projects/Alpha';
    const projectB = '/Users/example/projects/Beta';
    const runA: BotRunRecord = {
      runId: 'run-reveal-a',
      rootRunId: 'run-reveal-a',
      conversationId: 'conv-reveal-a',
      botId: 'b-a',
      botName: 'Alpha Bot',
      agent: 'pi',
      permissionMode: 'full',
      cwd: projectA,
      projectId: projectA,
      task: 'Alpha task',
      status: 'completed',
      exitCode: 0,
      output: '',
      commandPreview: 'pi',
      startedAt: '2026-12-02T10:00:00.000Z',
    };
    const runB: BotRunRecord = {
      ...runA,
      runId: 'run-reveal-b',
      rootRunId: 'run-reveal-b',
      conversationId: 'conv-reveal-b',
      botId: 'b-b',
      botName: 'Beta Bot',
      cwd: projectB,
      projectId: projectB,
      startedAt: '2026-12-02T10:01:00.000Z',
    };
    const allRuns = [runA, runB];
    let hostConv = { conversationId: 'conv-reveal-a', seq: 1 };
    let botsListCalls = 0;
    const doc = Object.assign(new FakeDocument(), { hidden: false });
    const root = doc.createElement('div');
    const bridge: McpAppBridge = {
      connect: async () => {},
      getHostContext: () => ({}),
      getHostCapabilities: () => ({}),
      callServerTool: async ({ name, arguments: args = {} }) => {
        if (name === 'bots_list') {
          botsListCalls += 1;
          return jsonRes({ bots: [], buildId: 'b-vis', uiBuildId: 'u-vis', pluginEnabled: true });
        }
        if (name === 'bots_check_health') return jsonRes({ statuses: [] });
        if (name === 'bots_run_events') return jsonRes({ streams: [] });
        if (name === 'bots_run_history') {
          const typed = args as { afterHostConversationSeq?: number; projectId?: string; rootRunId?: string };
          if (typed.afterHostConversationSeq !== undefined) {
            return new Promise(() => {
              // Keep long-poll pending so resize reveal triggers immediate refreshLive()
            });
          }
          const trees = buildRunTrees(allRuns);
          const projects = summarizeProjects(trees);
          if (typed.rootRunId) {
            return jsonRes({ projects, runs: trees.find((t) => t.rootRunId === typed.rootRunId)?.runs ?? [] });
          }
          const scope = typed.projectId ?? ALL_PROJECTS;
          const matched = trees.find((t) => t.conversationId === hostConv.conversationId);
          return jsonRes({
            projects,
            trees: trees.filter((t) => scope === ALL_PROJECTS || t.projectId === scope),
            runs: [],
            hostConversation: {
              conversationId: hostConv.conversationId,
              seq: hostConv.seq,
              ...(matched ? { projectId: matched.projectId, rootRunId: matched.rootRunId, hasRuns: true } : { hasRuns: false }),
            },
          });
        }
        return jsonRes({});
      },
    };

    await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'live', initialLocale: 'zh' });
    try {
      await settle();
      assert.ok(root.findOne((el) => el.getAttribute('data-run-id') === 'run-reveal-a'));

      // Host switches while this cached iframe was hidden at 0x0 (display: none)
      hostConv = { conversationId: 'conv-reveal-b', seq: 2 };
      const callsBeforeReveal = botsListCalls;
      await new Promise((r) => setTimeout(r, 520));
      mockWin.innerWidth = 960;
      mockWin.innerHeight = 720;
      for (const cb of windowListeners.get('resize') ?? []) cb();
      await settle();

      assert.ok(botsListCalls > callsBeforeReveal, '0x0 -> visible resize syncs roster');
      assert.ok(root.findOne((el) => el.getAttribute('data-run-id') === 'run-reveal-b'), '0x0 -> visible resize switches to active host conversation');

      // Normal resize while already visible (960x720 -> 1024x768) must NOT re-trigger syncRosterOnForeground
      const callsAfterReveal = botsListCalls;
      await new Promise((r) => setTimeout(r, 520));
      mockWin.innerWidth = 1024;
      mockWin.innerHeight = 768;
      for (const cb of windowListeners.get('resize') ?? []) cb();
      await settle();
      assert.equal(botsListCalls, callsAfterReveal, 'visible -> visible resize does not trigger redundant roster sync');

      // Hidden document suppresses 0x0 -> visible reveal sync
      mockWin.innerWidth = 0;
      mockWin.innerHeight = 0;
      for (const cb of windowListeners.get('resize') ?? []) cb();
      doc.hidden = true;
      mockWin.innerWidth = 960;
      mockWin.innerHeight = 720;
      for (const cb of windowListeners.get('resize') ?? []) cb();
      await settle();
      assert.equal(botsListCalls, callsAfterReveal, 'hidden doc suppresses resize reveal sync');
    } finally {
      bridge.onteardown?.({} as never, {} as never);
      if (hadWindow) {
        Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: prevWindow });
      } else {
        delete (globalThis as { window?: unknown }).window;
      }
    }
  });

  it('refreshes live host focus and syncs roster when a display:none iframe becomes visible via IntersectionObserver', async () => {
    const settle = async () => {
      for (let i = 0; i < 10; i += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    };
    const windowListeners = new Map<string, Set<() => void>>();
    const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, 'window');
    const prevWindow = (globalThis as { window?: unknown }).window;
    const hadIO = Object.prototype.hasOwnProperty.call(globalThis, 'IntersectionObserver');
    const prevIO = (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;

    const mockWin = {
      innerWidth: 1232,
      innerHeight: 1392,
      addEventListener: (type: string, cb: () => void) => {
        const set = windowListeners.get(type) ?? new Set();
        set.add(cb);
        windowListeners.set(type, set);
      },
      removeEventListener: (type: string, cb: () => void) => {
        windowListeners.get(type)?.delete(cb);
      },
    };
    const ioCallbacks: Array<(entries: Array<{ isIntersecting: boolean }>) => void> = [];
    let observedTarget: unknown = null;
    let disconnectedCount = 0;
    class MockIntersectionObserver {
      constructor(cb: (entries: Array<{ isIntersecting: boolean }>) => void) {
        ioCallbacks.push(cb);
      }
      observe(target: unknown) {
        observedTarget = target;
      }
      disconnect() {
        disconnectedCount += 1;
      }
    }
    const emitIntersectionBatch = (states: boolean[]) => {
      const entries = states.map((isIntersecting) => ({ isIntersecting }));
      for (const cb of ioCallbacks) cb(entries);
    };
    const emitIntersection = (isIntersecting: boolean) => emitIntersectionBatch([isIntersecting]);

    const projectA = '/Users/example/projects/Alpha';
    const projectB = '/Users/example/projects/Beta';
    const runA: BotRunRecord = {
      runId: 'run-io-a',
      rootRunId: 'run-io-a',
      conversationId: 'conv-io-a',
      botId: 'b-a',
      botName: 'Alpha Bot',
      agent: 'pi',
      permissionMode: 'full',
      cwd: projectA,
      projectId: projectA,
      task: 'Alpha task',
      status: 'completed',
      exitCode: 0,
      output: '',
      commandPreview: 'pi',
      startedAt: '2026-12-02T10:00:00.000Z',
    };
    const runB: BotRunRecord = {
      ...runA,
      runId: 'run-io-b',
      rootRunId: 'run-io-b',
      conversationId: 'conv-io-b',
      botId: 'b-b',
      botName: 'Beta Bot',
      cwd: projectB,
      projectId: projectB,
      startedAt: '2026-12-02T10:01:00.000Z',
    };
    const allRuns = [runA, runB];
    let hostConv = { conversationId: 'conv-io-a', seq: 1 };
    let botsListCalls = 0;
    const doc = Object.assign(new FakeDocument(), { hidden: false });
    const root = doc.createElement('div');
    const bridge: McpAppBridge = {
      connect: async () => {},
      getHostContext: () => ({}),
      getHostCapabilities: () => ({}),
      callServerTool: async ({ name, arguments: args = {} }) => {
        if (name === 'bots_list') {
          botsListCalls += 1;
          return jsonRes({ bots: [], buildId: 'b-io', uiBuildId: 'u-io', pluginEnabled: true });
        }
        if (name === 'bots_check_health') return jsonRes({ statuses: [] });
        if (name === 'bots_run_events') return jsonRes({ streams: [] });
        if (name === 'bots_run_history') {
          const typed = args as { afterHostConversationSeq?: number; projectId?: string; rootRunId?: string };
          if (typed.afterHostConversationSeq !== undefined) {
            return new Promise(() => {});
          }
          const trees = buildRunTrees(allRuns);
          const projects = summarizeProjects(trees);
          if (typed.rootRunId) {
            return jsonRes({ projects, runs: trees.find((t) => t.rootRunId === typed.rootRunId)?.runs ?? [] });
          }
          const scope = typed.projectId ?? ALL_PROJECTS;
          const matched = trees.find((t) => t.conversationId === hostConv.conversationId);
          return jsonRes({
            projects,
            trees: trees.filter((t) => scope === ALL_PROJECTS || t.projectId === scope),
            runs: [],
            hostConversation: {
              conversationId: hostConv.conversationId,
              seq: hostConv.seq,
              ...(matched ? { projectId: matched.projectId, rootRunId: matched.rootRunId, hasRuns: true } : { hasRuns: false }),
            },
          });
        }
        return jsonRes({});
      },
    };

    let tornDown = false;
    try {
      Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: mockWin });
      Object.defineProperty(globalThis, 'IntersectionObserver', { configurable: true, writable: true, value: MockIntersectionObserver });

      await mountManagerApp(root as unknown as HTMLElement, bridge, { initialView: 'live', initialLocale: 'zh' });
      await settle();
      assert.equal(observedTarget, doc.documentElement, 'IntersectionObserver observes documentElement');
      assert.equal(ioCallbacks.length, 1, 'IntersectionObserver callback registered');
      assert.ok(root.findOne((el) => el.getAttribute('data-run-id') === 'run-io-a'));

      // Initial visible observation on mount does not trigger redundant roster sync
      const callsAfterMount = botsListCalls;
      await new Promise((r) => setTimeout(r, 520));
      emitIntersection(true);
      await settle();
      assert.equal(botsListCalls, callsAfterMount, 'initial visible observation does not double-sync');

      // Outer container switches to display:none (innerWidth/innerHeight stay non-zero!)
      emitIntersection(false);
      hostConv = { conversationId: 'conv-io-b', seq: 2 };

      // Background window resize while still display:none must NOT falsely clear hidden state or trigger sync
      mockWin.innerWidth = 1280;
      for (const cb of windowListeners.get('resize') ?? []) cb();
      await settle();
      assert.equal(botsListCalls, callsAfterMount, 'resize while display:none does not trigger reveal');

      // Multi-entry batch ending hidden ([true, false]) must NOT trigger reveal or consume throttle window
      emitIntersectionBatch([true, false]);
      await settle();
      assert.equal(botsListCalls, callsAfterMount, 'batch ending hidden does not trigger reveal');

      // Outer container restores visibility -> IntersectionObserver reports isIntersecting: true
      emitIntersection(true);
      await settle();
      assert.ok(botsListCalls > callsAfterMount, 'display:none -> visible triggers roster sync');
      assert.ok(root.findOne((el) => el.getAttribute('data-run-id') === 'run-io-b'), 'display:none -> visible switches to active host conversation');

      // Multi-entry batch transitioning [false, true] triggers reveal once
      const callsAfterFirstReveal = botsListCalls;
      hostConv = { conversationId: 'conv-io-a', seq: 3 };
      await new Promise((r) => setTimeout(r, 520));
      emitIntersectionBatch([false, true]);
      await settle();
      assert.equal(botsListCalls, callsAfterFirstReveal + 1, 'batch [false, true] triggers reveal once');
      assert.ok(root.findOne((el) => el.getAttribute('data-run-id') === 'run-io-a'));

      // Combined 0x0 viewport + display:none: resize alone waits for IO, then IO reveals once
      const callsBeforeCombo = botsListCalls;
      hostConv = { conversationId: 'conv-io-b', seq: 4 };
      await new Promise((r) => setTimeout(r, 520));
      mockWin.innerWidth = 0;
      mockWin.innerHeight = 0;
      for (const cb of windowListeners.get('resize') ?? []) cb();
      emitIntersection(false);
      mockWin.innerWidth = 1232;
      mockWin.innerHeight = 1392;
      for (const cb of windowListeners.get('resize') ?? []) cb();
      await settle();
      assert.equal(botsListCalls, callsBeforeCombo, 'resize alone waits while display:none is still active');
      emitIntersection(true);
      await settle();
      assert.equal(botsListCalls, callsBeforeCombo + 1, 'combined 0x0 + display:none reveals once when IO becomes visible');
      assert.ok(root.findOne((el) => el.getAttribute('data-run-id') === 'run-io-b'));

      // Hidden document suppresses IntersectionObserver reveal sync
      const callsAfterCombo = botsListCalls;
      await new Promise((r) => setTimeout(r, 520));
      emitIntersection(false);
      doc.hidden = true;
      emitIntersection(true);
      await settle();
      assert.equal(botsListCalls, callsAfterCombo, 'hidden doc suppresses IntersectionObserver reveal sync');

      // Teardown disconnects observer and suppresses any late IntersectionObserver callbacks
      doc.hidden = false;
      emitIntersection(false);
      bridge.onteardown?.({} as never, {} as never);
      tornDown = true;
      assert.equal(disconnectedCount, 1, 'teardown disconnects IntersectionObserver');
      await new Promise((r) => setTimeout(r, 520));
      emitIntersection(true);
      await settle();
      assert.equal(botsListCalls, callsAfterCombo, 'late IO callback after teardown is ignored');
    } finally {
      if (!tornDown) bridge.onteardown?.({} as never, {} as never);
      if (hadIO) {
        Object.defineProperty(globalThis, 'IntersectionObserver', { configurable: true, writable: true, value: prevIO });
      } else {
        delete (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver;
      }
      if (hadWindow) {
        Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: prevWindow });
      } else {
        delete (globalThis as { window?: unknown }).window;
      }
    }
  });
});
