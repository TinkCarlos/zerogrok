import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { open, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveDataDir } from '../shared/plugin-data.ts';
import { RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ErrorCode,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
  ReadResourceResultSchema,
  ResourceSchema,
  SubscribeRequestSchema,
  ToolSchema,
  UnsubscribeRequestSchema,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import {
  assertBuildManifest, buildManifest, fingerprintUi, hashArtifact, INLINE_CARD_RESOURCE_URI, RUNTIME_ABI_VERSION, UI_RESOURCE_URI, withUiBuildId,
  type RuntimeUi,
} from './artifacts.ts';
import type { PluginUpdateStatus } from '../shared/types.ts';
import type { BotMcpServerOptions, BotRuntime } from './runtime.ts';
import { jsonToolResult } from './tool-results.ts';

export { INLINE_CARD_RESOURCE_URI, UI_RESOURCE_URI };
export { capDispatchResultForMcp, capRunsForMcpResult } from './tool-results.ts';
export type { BotMcpServerOptions };

const moduleDir = path.dirname(realpathSync(fileURLToPath(import.meta.url)));
const bundled = path.extname(fileURLToPath(import.meta.url)) === '.mjs';
const runtimePath = path.join(moduleDir, bundled ? 'runtime.mjs' : '../../dist/mcp/runtime.mjs');
const distDir = path.resolve(path.dirname(runtimePath), '..');
const pluginRoot = path.resolve(distDir, '..');
const manifestPath = path.join(distDir, 'build-manifest.json');
const defaultManager = path.join(distDir, 'ui/manager.html');
const defaultInlineCard = path.join(distDir, 'ui/inline-card.html');
const importRevisions = new Map<string, number>();
const HTML_FALLBACK = '<!doctype html><html lang="en"><title>ZeroGrok</title><p>UI bundle unavailable.</p></html>';

function readPluginVersion(): string {
  try {
    const raw = readFileSync(path.join(pluginRoot, 'plugin.json'), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
    // Fall back when running in a minimal directory without plugin.json.
  }
  return '0.0.0';
}

const RELOAD_TOOL: Tool = {
  name: 'bots_reload',
  title: 'Reload ZeroGrok',
  description: 'Validate and reload installed ZeroGrok code and UI, cancelling active runs on success.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  execution: { taskSupport: 'forbidden' },
  _meta: { ui: { visibility: ['app'] } },
};
const REQUIRED_TOOLS = [
  'list_bots', 'dispatch_bot', 'get_bot_runs', 'hot_swap_slot', 'cancel_bot_run', 'open_bot_manager', 'bots_list', 'bots_create',
  'bots_update', 'bots_delete', 'bots_check_health', 'bots_run_history', 'bots_run_events',
  'bots_test_dispatch', 'bots_set_locale', 'bots_agent_options', 'bots_set_all_enabled',
  'bots_set_plugin_enabled', 'bots_read_ui_chunk', 'bots_cancel_run', 'bots_retry_run',
  'bots_diagnose',
];
const UI_URIS = [UI_RESOURCE_URI, INLINE_CARD_RESOURCE_URI];

function uiPaths(options: BotMcpServerOptions) {
  return {
    manager: path.resolve(options.htmlPath ?? (process.env.AGENT_BOTS_UI_HTML?.trim() || process.env.AGENT_BOTS_APP_HTML?.trim() || defaultManager)),
    inlineCard: path.resolve(options.inlineHtmlPath ?? (process.env.AGENT_BOTS_INLINE_HTML?.trim() || defaultInlineCard)),
  };
}

async function readUiHtml(file: string): Promise<string> {
  const html = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await readFile(file));
  if (!/<html[\s>]/i.test(html)) throw new Error(`Invalid MCP App HTML in ${path.basename(file)}.`);
  return html;
}

async function readRuntimeBytes() {
  const file = await open(runtimePath, 'r');
  try {
    const stamp = async () => {
      const info = await file.stat({ bigint: true });
      return `${info.dev}:${info.ino}:${info.mtimeNs}:${info.ctimeNs}`;
    };
    const codeStamp = await stamp();
    const code = await file.readFile();
    if (codeStamp !== await stamp()) {
      throw new Error('ZeroGrok runtime changed while being read.');
    }
    return { codeStamp, code };
  } finally {
    await file.close();
  }
}

function stampServedUi(ui: RuntimeUi) {
  const uiBuildId = fingerprintUi(ui);
  return {
    uiBuildId,
    ui: {
      manager: withUiBuildId(ui.manager, uiBuildId),
      inlineCard: withUiBuildId(ui.inlineCard, uiBuildId),
    },
  };
}

async function readArtifacts(options: BotMcpServerOptions) {
  const { manager, inlineCard } = uiPaths(options);
  const manifest = await readFile(manifestPath, 'utf8');
  const [{ code, codeStamp }, managerHtml, inlineHtml] = await Promise.all([
    readRuntimeBytes(), readUiHtml(defaultManager), readUiHtml(defaultInlineCard),
  ]);
  const publishedUi = { manager: managerHtml, inlineCard: inlineHtml };
  const expected = buildManifest(code, publishedUi);
  assertBuildManifest(manifest, expected, publishedUi);

  const [managerOverride, inlineOverride] = await Promise.all([
    manager === defaultManager ? managerHtml : readUiHtml(manager),
    inlineCard === defaultInlineCard ? inlineHtml : readUiHtml(inlineCard),
  ]);
  const stamped = stampServedUi({ manager: managerOverride, inlineCard: inlineOverride });
  return { buildId: expected.buildId, ...stamped, codeStamp };
}

async function loadCandidate(options: BotMcpServerOptions) {
  const { codeStamp, ...artifacts } = await readArtifacts(options);
  const revision = importRevisions.get(artifacts.buildId) ?? 0;
  const url = `${pathToFileURL(runtimePath).href}?v=${artifacts.buildId}${revision ? `&retry=${revision}` : ''}`;
  const loaded = await import(url).then(
    (module) => ({ module: module as typeof import('./runtime.ts') }),
    (error: unknown) => ({ error }),
  );
  try {
    const afterImport = await readArtifacts(options);
    if (codeStamp !== afterImport.codeStamp || artifacts.buildId !== afterImport.buildId ||
        artifacts.ui.manager !== afterImport.ui.manager || artifacts.ui.inlineCard !== afterImport.ui.inlineCard) {
      throw new Error('ZeroGrok runtime artifacts changed during validation. Retry after the update finishes.');
    }
    if ('error' in loaded) throw loaded.error;
  } catch (err) {
    // Node can cache a failed evaluation or bytes from a concurrent replacement under this URL.
    importRevisions.set(artifacts.buildId, revision + 1);
    throw err;
  }
  const { module } = loaded;
  if (module.RUNTIME_ABI_VERSION !== RUNTIME_ABI_VERSION || typeof module.createBotRuntime !== 'function') {
    throw new Error(`Incompatible ZeroGrok runtime ABI (expected ${RUNTIME_ABI_VERSION}).`);
  }

  const candidate = module.createBotRuntime({ ...options, ...artifacts, deferOverviewBridgeStart: true, loadedAt: new Date().toISOString() });
  try {
    const [tools, resources] = await Promise.all([candidate.listTools(), candidate.listResources()]);
    const names = new Set(tools.tools.map((tool) => ToolSchema.parse(tool).name));
    if (names.size !== tools.tools.length || names.has(RELOAD_TOOL.name) ||
        REQUIRED_TOOLS.some((name) => !names.has(name)) || typeof candidate.callTool !== 'function' ||
        typeof candidate.dispose !== 'function') {
      throw new Error('Invalid ZeroGrok runtime tool catalog.');
    }
    for (const [index, uri] of UI_URIS.entries()) {
      const resource = ResourceSchema.parse(resources.resources.find((resource) => resource.uri === uri));
      if (resource.mimeType !== RESOURCE_MIME_TYPE) throw new Error(`Invalid resource MIME type for ${uri}.`);
      const result = ReadResourceResultSchema.parse(await candidate.readResource({ method: 'resources/read', params: { uri } }));
      const html = index === 0 ? artifacts.ui.manager : artifacts.ui.inlineCard;
      if (!result.contents.some((item) => item.uri === uri && item.mimeType === RESOURCE_MIME_TYPE && 'text' in item && item.text === html)) {
        throw new Error(`Invalid ZeroGrok runtime resource ${uri}.`);
      }
    }
    return { runtime: candidate, tools, resources, ui: artifacts.ui };
  } catch (err) {
    if (typeof candidate?.dispose === 'function') {
      await Promise.resolve().then(() => candidate.dispose({ cancelActiveRuns: false })).catch(() => {});
    }
    throw err;
  }
}

interface ShellAutoReloadState {
  pendingRestartRequired: boolean;
  pendingAutoReload: boolean;
  retryTimer?: ReturnType<typeof setTimeout>;
  triggerAutoReload?: (status?: Partial<PluginUpdateStatus>) => void;
}

function withShellRuntimeOptions(options: BotMcpServerOptions, state: ShellAutoReloadState): BotMcpServerOptions {
  return {
    ...options,
    ...(state.pendingRestartRequired ? { initialRestartRequired: true } : {}),
    onAutoUpdateApplied: (status) => {
      if (status.restartRequired) state.pendingRestartRequired = true;
      options.onAutoUpdateApplied?.(status);
      state.triggerAutoReload?.(status);
    },
  };
}

function createShell(
  initial: BotRuntime,
  initialUi: RuntimeUi,
  options: BotMcpServerOptions,
  shellState: ShellAutoReloadState = { pendingRestartRequired: Boolean(options.initialRestartRequired), pendingAutoReload: false },
) {
  const server = new McpServer({ name: 'zerogrok', version: readPluginVersion() }, {
    capabilities: {
      tools: { listChanged: true },
      resources: { listChanged: true, subscribe: true },
    },
  });
  const protocol = server.server;
  const subscriptions = new Set<string>();
  let currentRuntime = initial;
  let currentUi = initialUi;
  let switching: Promise<void> | undefined;
  let reloading: ReturnType<typeof reload> | undefined;
  let closed = false;

  async function reload() {
    try {
      if (currentRuntime.updater?.getStatus().restartRequired) {
        shellState.pendingRestartRequired = true;
      }
      const candidate = await loadCandidate(withShellRuntimeOptions(options, shellState));
      const previous = currentRuntime;
      const previousUi = currentUi;
      try {
        const [oldTools, oldResources] = await Promise.all([previous.listTools(), previous.listResources()]);
        if (closed) throw new Error('ZeroGrok server is closing.');
        const toolsChanged = JSON.stringify(oldTools) !== JSON.stringify(candidate.tools);
        const codeChanged = previous.buildId !== candidate.runtime.buildId;
        const uiChanged = previous.uiBuildId !== candidate.runtime.uiBuildId;
        const resourcesChanged = uiChanged || JSON.stringify(oldResources) !== JSON.stringify(candidate.resources);

        const barrier = Promise.withResolvers<void>();
        switching = barrier.promise;
        let cancelled;
        try {
          cancelled = await previous.dispose({ cancelActiveRuns: true });
          currentRuntime = candidate.runtime;
          currentUi = candidate.ui;
          if (closed) {
            await currentRuntime.dispose({ cancelActiveRuns: false }).catch(() => currentRuntime.router.shutdown());
          } else {
            currentRuntime.startOverviewBridge?.();
          }
        } finally {
          switching = undefined;
          barrier.resolve();
        }

        const notificationWarnings: string[] = [];
        const notify = async (method: string, send: () => Promise<void>) => {
          try {
            await send();
          } catch (err) {
            notificationWarnings.push(`${method}: ${err instanceof Error ? err.message : String(err)}`);
          }
        };
        if (toolsChanged) await notify('tools/list_changed', () => protocol.sendToolListChanged());
        if (resourcesChanged) await notify('resources/list_changed', () => protocol.sendResourceListChanged());
        for (const [uri, changed] of [
          [UI_RESOURCE_URI, previousUi.manager !== currentUi.manager],
          [INLINE_CARD_RESOURCE_URI, previousUi.inlineCard !== currentUi.inlineCard],
        ] as const) {
          if (changed && subscriptions.has(uri)) {
            await notify(`resources/updated ${uri}`, () => protocol.sendResourceUpdated({ uri }));
          }
        }

        return jsonToolResult({
          reloaded: true,
          codeChanged,
          uiChanged,
          previousBuildId: previous.buildId,
          buildId: currentRuntime.buildId,
          previousUiBuildId: previous.uiBuildId,
          uiBuildId: currentRuntime.uiBuildId,
          loadedAt: currentRuntime.loadedAt,
          ...cancelled,
          ...(notificationWarnings.length > 0 ? { notificationWarnings } : {}),
        });
      } catch (err) {
        if (currentRuntime !== candidate.runtime) await candidate.runtime.dispose({ cancelActiveRuns: false });
        throw err;
      }
    } catch (err) {
      return jsonToolResult({ reloaded: false, error: err instanceof Error ? err.message : String(err) }, true);
    }
  }

  const scheduleAutoReloadRetry = () => {
    if (closed || !shellState.pendingAutoReload || shellState.retryTimer) return;
    shellState.retryTimer = setTimeout(() => {
      shellState.retryTimer = undefined;
      if (shellState.pendingAutoReload) {
        shellState.triggerAutoReload?.();
      }
    }, 500);
    shellState.retryTimer.unref?.();
  };

  shellState.triggerAutoReload = (status) => {
    if (status?.restartRequired) {
      shellState.pendingRestartRequired = true;
    }
    shellState.pendingAutoReload = true;
    if (closed) return;
    if (reloading || switching || currentRuntime.router.getActiveRunIds().length > 0) {
      scheduleAutoReloadRetry();
      return;
    }
    shellState.pendingAutoReload = false;
    reloading ??= reload().finally(() => {
      reloading = undefined;
      if (!closed && shellState.pendingAutoReload) {
        scheduleAutoReloadRetry();
      }
    });
    void reloading.catch(() => {});
  };

  async function runtimeSnapshot() {
    if (switching) await switching;
    return currentRuntime;
  }

  protocol.setRequestHandler(ListToolsRequestSchema, async (request) => {
    const result = await (await runtimeSnapshot()).listTools(request);
    return { ...result, tools: [...result.tools, RELOAD_TOOL] };
  });
  protocol.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    if (request.params.name === RELOAD_TOOL.name) {
      if (Object.keys(request.params.arguments ?? {}).length > 0) {
        return jsonToolResult({ error: 'bots_reload takes no arguments.' }, true);
      }
      reloading ??= reload().finally(() => { reloading = undefined; });
      return reloading;
    }
    return (await runtimeSnapshot()).callTool(request, extra);
  });
  protocol.setRequestHandler(ListResourcesRequestSchema, async (request) => (await runtimeSnapshot()).listResources(request));
  protocol.setRequestHandler(ListResourceTemplatesRequestSchema, () => ({ resourceTemplates: [] }));
  protocol.setRequestHandler(ReadResourceRequestSchema, async (request) => (await runtimeSnapshot()).readResource(request));
  protocol.setRequestHandler(SubscribeRequestSchema, async ({ params: { uri } }) => {
    const { resources } = await (await runtimeSnapshot()).listResources();
    if (!resources.some((resource) => resource.uri === uri)) {
      throw new McpError(ErrorCode.InvalidParams, `Resource ${uri} not found`);
    }
    subscriptions.add(uri);
    return {};
  });
  protocol.setRequestHandler(UnsubscribeRequestSchema, ({ params: { uri } }) => {
    subscriptions.delete(uri);
    return {};
  });

  let disposePromise: Promise<unknown> | undefined;
  const disposeCurrent = () => {
    closed = true;
    shellState.pendingAutoReload = false;
    if (shellState.retryTimer) {
      clearTimeout(shellState.retryTimer);
      shellState.retryTimer = undefined;
    }
    subscriptions.clear();
    disposePromise ??= (switching ?? Promise.resolve())
      .then(
        () => currentRuntime.dispose({ cancelActiveRuns: false }),
        () => currentRuntime.dispose({ cancelActiveRuns: false }),
      )
      .catch(() => {
        currentRuntime.router.shutdown();
      });
    return disposePromise;
  };

  const onClose = protocol.onclose;
  protocol.onclose = () => {
    void disposeCurrent();
    onClose?.();
  };
  const rawServerClose = server.close.bind(server);
  server.close = async () => {
    await rawServerClose();
    await disposeCurrent();
  };

  return {
    server,
    get store() { return currentRuntime.store; },
    get registry() { return currentRuntime.registry; },
    get router() { return currentRuntime.router; },
  };
}

export type BotMcpServerBundle = ReturnType<typeof createShell>;

// The synchronous factory preserves explicit source-test dependencies and paths.
export function createBotMcpServer(options: BotMcpServerOptions = {}): BotMcpServerBundle {
  const files = uiPaths(options);
  function readInitialUi(file: string, legacyPath: string) {
    try {
      return readFileSync(existsSync(file) ? file : path.join(moduleDir, '../ui', legacyPath), 'utf8');
    } catch {
      return HTML_FALLBACK;
    }
  }
  const { ui, uiBuildId } = stampServedUi({
    manager: readInitialUi(files.manager, 'manager.html'),
    inlineCard: readInitialUi(files.inlineCard, 'inline-card.html'),
  });
  const requireRuntime = createRequire(import.meta.url);
  const { createBotRuntime } = requireRuntime(bundled ? runtimePath : './runtime.ts') as typeof import('./runtime.ts');
  const buildId = bundled ? hashArtifact(readFileSync(runtimePath)) : 'source';
  const shellState: ShellAutoReloadState = {
    pendingRestartRequired: Boolean(options.initialRestartRequired),
    pendingAutoReload: false,
  };
  return createShell(createBotRuntime({
    ...withShellRuntimeOptions(options, shellState), ui, buildId, uiBuildId, loadedAt: new Date().toISOString(),
  }), ui, options, shellState);
}

function shouldEnableOverviewBridge(options: BotMcpServerOptions): boolean {
  if (options.overviewBridge !== undefined) return Boolean(options.overviewBridge);
  if (process.env.ZEROGROK_DISABLE_OVERVIEW_BRIDGE === '1') return false;
  if (process.env.ZEROGROK_ENABLE_OVERVIEW_BRIDGE === '1') return true;
  const dataDir = resolveDataDir(options.dataDir);
  const pluginDataRoot = path.resolve(path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data'));
  const rel = path.relative(pluginDataRoot, dataDir);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

if (process.argv[1] && existsSync(process.argv[1]) &&
    realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const cliOptions: BotMcpServerOptions = {
      overviewBridge: shouldEnableOverviewBridge({}),
    };
    const shellState: ShellAutoReloadState = { pendingRestartRequired: false, pendingAutoReload: false };
    const initial = await loadCandidate(withShellRuntimeOptions(cliOptions, shellState));
    initial.runtime.startOverviewBridge?.();
    const { server } = createShell(initial.runtime, initial.ui, cliOptions, shellState);
    let shuttingDown = false;
    const handleSignal = () => {
      if (shuttingDown) return;
      shuttingDown = true;
      const forceTimer = setTimeout(() => process.exit(1), 5_000);
      forceTimer.unref();
      void server.close().finally(() => process.exit(0));
    };
    process.once('SIGINT', handleSignal);
    process.once('SIGTERM', handleSignal);
    await server.connect(new StdioServerTransport());
  } catch (err) {
    console.error('[mcp-server] Fatal startup error:', err);
    process.exitCode = 1;
  }
}
