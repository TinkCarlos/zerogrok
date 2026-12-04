import { existsSync, mkdirSync, watch, type FSWatcher } from 'node:fs';
import { readFile, stat, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RESOURCE_MIME_TYPE,
  registerAppResource,
  registerAppTool,
} from '@modelcontextprotocol/ext-apps/server';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { getMethodLiteral } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import type {
  CallToolRequest, CallToolResult, ListToolsRequest, ListToolsResult,
  ListResourcesRequest, ListResourcesResult, ReadResourceRequest, ReadResourceResult,
  ServerResult,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { AdapterRegistry, createDefaultAdapterRegistry } from '../adapters/index.ts';
import type { CommandRunner } from '../adapters/interface.ts';
import {
  AGENT_TYPES,
  ISOLATION_MODES,
  MAX_CONCURRENT_ENGINE_LIMIT,
  MAX_CONCURRENT_GLOBAL_LIMIT,
  MAX_CONCURRENT_PER_BOT_LIMIT,
  MAX_RUNS_RETAINED,
  MIN_RUNS_RETAINED,
  ONBOARDING_TOOLS,
  PERMISSION_MODES,
  UI_LOCALES,
  UI_THEMES,
  type BotRunRecord,
  type DiagnosticsIssue,
  type DiagnosticsReport,
  type PluginUpdateStatus,
} from '../shared/types.ts';
import {
  CONVERSATION_CANCEL_SIGNAL_PREFIX,
  readConversationTitle,
  readConversationTitleIndex,
  readConversationWorkspace,
  resolveEffectivePluginSettings,
} from '../shared/plugin-data.ts';
import { isProcessAlive, STALE_NO_PID_MS } from '../shared/run-liveness.ts';
import {
  DEFAULT_SUMMARY_INLINE_BYTES,
  DEFAULT_SYNC_WAIT_MS,
  ExtraModelsSchema,
  MAX_SYNC_WAIT_MS,
  MIN_SYNC_WAIT_MS,
  ObjectiveGateSchema,
  TimeoutSchema,
  truncateUtf8,
} from '../shared/validation.ts';
import { resolveProjectPath } from '../shared/project-path.ts';
import {
  ALL_PROJECTS,
  UNATTRIBUTED_PROJECT,
  compareRunTime,
  groupRunsByConversationOrRoot,
  groupRunsByRoot,
  parseConversationGroupId,
  resolveGroupProject,
  summarizeProjects,
  summarizeProjectTree,
} from '../shared/run-projects.ts';
import { ConversationRunIndex } from '../overview/conversation-runs.ts';
import { BotStore } from '../store/bot-store.ts';
import { compactRunForSummary } from './handoff.ts';
import {
  ConversationTitleResolver,
  type ConversationTitleResolverLike,
} from './conversation-titles.ts';
import { BotRouter, BotRouterError } from './router.ts';
import {
  INLINE_CARD_RESOURCE_URI, RUNTIME_ABI_VERSION, UI_RESOURCE_URI, type RuntimeUi,
} from './artifacts.ts';
import { OverviewCdpBridge, type HostConversationSnapshot, type OverviewBridgeOptions } from '../overview/cdp-bridge.ts';
import { capDispatchResultForMcp, capMultiModelDispatchResultForMcp, capRunsForMcpResult, jsonToolResult } from './tool-results.ts';
import { ToolOnboardingManager, type OnboardingInstallRunner } from './onboarding.ts';
import { PluginUpdater, type PluginUpdaterOptions } from './updater.ts';

export { RUNTIME_ABI_VERSION };

export interface BotMcpServerOptions {
  dataDir?: string;
  store?: BotStore;
  registry?: AdapterRegistry;
  runner?: CommandRunner;
  htmlPath?: string;
  inlineHtmlPath?: string;
  overviewBridge?: boolean | Partial<OverviewBridgeOptions>;
  antigravityAppDataDir?: string;
  conversationIndex?: ConversationRunIndex | false;
  conversationTitleResolver?: ConversationTitleResolverLike | false;
  updater?: PluginUpdater;
  updaterOptions?: Partial<PluginUpdaterOptions>;
  enableAutoUpdateScheduler?: boolean;
  initialRestartRequired?: boolean;
  onAutoUpdateApplied?: (status: PluginUpdateStatus) => void | Promise<void>;
  enableOnboarding?: boolean;
  onboardingInstaller?: OnboardingInstallRunner;
  getHostConversation?: () => HostConversationSnapshot | undefined;
  waitForHostConversationChange?: (
    afterSeq: number,
    waitMs: number,
    signal?: AbortSignal,
  ) => Promise<HostConversationSnapshot | undefined>;
}

export interface RuntimeOptions extends BotMcpServerOptions {
  ui: RuntimeUi;
  buildId: string;
  uiBuildId: string;
  loadedAt: string;
}

type RuntimeRequestExtra = Parameters<Parameters<McpServer['server']['setRequestHandler']>[1]>[1];

function errorToolResult(err: unknown) {
  const message = truncateUtf8(err instanceof Error ? err.message : String(err), 16_384);
  const code = err instanceof BotRouterError ||
    (err instanceof Error && 'code' in err && err.code === 'settings_unavailable') ? err.code : undefined;
  return {
    isError: true,
    content: [{ type: 'text' as const, text: message }],
    ...(code
      ? {
          structuredContent: {
            code,
            error: message,
            ...(code === 'busy' || code === 'multi_model_task_mismatch' ? { status: 'failed' } : {}),
          },
        }
      : {}),
  };
}

function isRealPluginDataDir(dataDir: string): boolean {
  const pluginDataRoot = path.resolve(path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data'));
  const rel = path.relative(pluginDataRoot, path.resolve(dataDir));
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function shouldAutoEnableOverviewBridge(options: RuntimeOptions, dataDir: string): boolean {
  if (options.overviewBridge === false) return false;
  if (options.overviewBridge) return true;
  if (process.env.ZEROGROK_DISABLE_OVERVIEW_BRIDGE === '1') return false;
  if (process.env.ZEROGROK_ENABLE_OVERVIEW_BRIDGE === '1') return true;
  if (options.store || options.runner || options.registry) return false;
  return isRealPluginDataDir(dataDir);
}

export function shouldAutoEnableConversationTitles(
  options: Pick<BotMcpServerOptions, 'conversationTitleResolver' | 'store' | 'runner' | 'registry'>,
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (options.conversationTitleResolver === false) return false;
  if (options.conversationTitleResolver) return true;
  if (env.ZEROGROK_DISABLE_CONVERSATION_TITLES === '1') return false;
  if (env.ZEROGROK_ENABLE_CONVERSATION_TITLES === '1') return true;
  if (options.store || options.runner || options.registry) return false;
  return isRealPluginDataDir(dataDir);
}

export function shouldAutoEnableOnboarding(
  options: Pick<BotMcpServerOptions, 'enableOnboarding' | 'store' | 'runner' | 'registry'>,
  dataDir: string,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (options.enableOnboarding === false) return false;
  if (options.enableOnboarding === true) return true;
  if (env.ZEROGROK_DISABLE_ONBOARDING === '1') return false;
  if (env.ZEROGROK_ENABLE_ONBOARDING === '1') return true;
  if (options.store || options.runner || options.registry) return false;
  return isRealPluginDataDir(dataDir);
}

function resolveConversationIndex(options: RuntimeOptions, dataDir: string): ConversationRunIndex | undefined {
  if (options.conversationIndex === false) return undefined;
  if (options.conversationIndex) return options.conversationIndex;
  if (options.antigravityAppDataDir) {
    return new ConversationRunIndex({ appDataDir: options.antigravityAppDataDir });
  }
  if (options.store || options.runner || options.registry) return undefined;
  if (!isRealPluginDataDir(dataDir)) return undefined;
  return new ConversationRunIndex();
}

export function createBotRuntime(options: RuntimeOptions) {
  const store = options.store ?? new BotStore({ dataDir: options.dataDir });
  const registry = options.registry ?? createDefaultAdapterRegistry();
  const conversationIndex = resolveConversationIndex(options, store.dataDir);
  const conversationTitlesExplicitlyDisabled =
    options.conversationTitleResolver === false ||
    process.env.ZEROGROK_DISABLE_CONVERSATION_TITLES === '1';
  const conversationTitlesEnabled = shouldAutoEnableConversationTitles(options, store.dataDir);
  const conversationTitleResolver: ConversationTitleResolverLike =
    options.conversationTitleResolver && typeof options.conversationTitleResolver === 'object'
      ? options.conversationTitleResolver
      : new ConversationTitleResolver({ enabled: conversationTitlesEnabled });
  const router = new BotRouter({ store, registry, runner: options.runner, conversationIndex });
  const server = new McpServer({
    name: 'zerogrok',
    version: '0.1.4',
  });

  // Keep the SDK's tool validation and MCP App metadata while letting stdio own the connection.
  const handlers = new Map<string, (request: never, extra: RuntimeRequestExtra) => ServerResult | Promise<ServerResult>>();
  server.server.setRequestHandler = (schema, handler) => {
    handlers.set(getMethodLiteral(schema), handler);
  };
  function handle<Result extends ServerResult>(request: { method: string }, extra?: RuntimeRequestExtra): Promise<Result> {
    return Promise.resolve(handlers.get(request.method)!(request as never, extra!)) as Promise<Result>;
  }
  const { buildId, uiBuildId, loadedAt } = options;
  const runtimeModuleDir = path.dirname(fileURLToPath(import.meta.url));
  const runtimeBundled = path.extname(fileURLToPath(import.meta.url)) === '.mjs';
  const runtimeDistDir = path.resolve(runtimeModuleDir, runtimeBundled ? '..' : '../../dist');
  const pluginRoot = path.resolve(runtimeDistDir, '..');
  const updater = options.updater ?? new PluginUpdater({
    pluginRoot,
    getActiveRunCount: () => router.getActiveRunIds().length,
    getAutoUpdateEnabled: () => Boolean(store.getPluginSettings().autoUpdate),
    initialRestartRequired: options.initialRestartRequired,
    onAutoUpdateApplied: options.onAutoUpdateApplied,
    ...options.updaterOptions,
  });
  if (options.enableAutoUpdateScheduler ?? runtimeBundled) {
    updater.startScheduler();
  }
  const onboardingEnabled = shouldAutoEnableOnboarding(options, store.dataDir);
  const onboarding = new ToolOnboardingManager({
    store,
    registry,
    runner: options.runner,
    installer: options.onboardingInstaller,
  });
  if (onboardingEnabled) {
    void onboarding.runAutoDetectIfNeeded().catch(() => {});
  }
  const overviewBridge = shouldAutoEnableOverviewBridge(options, store.dataDir)
    ? new OverviewCdpBridge({
        dataDir: store.dataDir,
        version: buildId,
        onConversationStop: async (conversationId) => {
          await router.cancelConversationRuns(conversationId);
          overviewBridge?.notifyChange();
        },
        ...(typeof options.overviewBridge === 'object' ? options.overviewBridge : {}),
      })
    : undefined;
  overviewBridge?.start();

  const runtimeStartedMs = Date.now();
  const hookStateDir = path.join(store.dataDir, '.hook-state');
  let cancelSignalWatcher: FSWatcher | undefined;
  const inFlightSignalFiles = new Set<string>();
  const consumeCancelSignalFile = async (fileName: string) => {
    if (
      !fileName.startsWith(CONVERSATION_CANCEL_SIGNAL_PREFIX) ||
      !fileName.endsWith('.json') ||
      inFlightSignalFiles.has(fileName)
    ) {
      return;
    }
    inFlightSignalFiles.add(fileName);
    const fullPath = path.join(hookStateDir, fileName);
    let convId = '';
    let requestedAtMs = 0;
    try {
      const raw = await readFile(fullPath, 'utf8');
      await unlink(fullPath).catch(() => {});
      const parsed = JSON.parse(raw) as { conversationId?: unknown; requestedAtMs?: unknown };
      convId = typeof parsed?.conversationId === 'string' ? parsed.conversationId.trim() : '';
      requestedAtMs = typeof parsed?.requestedAtMs === 'number' ? parsed.requestedAtMs : 0;
    } catch {
      // Ignore transient ENOENT / partial writes or malformed cancel signals.
    } finally {
      inFlightSignalFiles.delete(fileName);
    }
    const nowMs = Date.now();
    if (
      convId &&
      requestedAtMs >= runtimeStartedMs - 2_000 &&
      nowMs - requestedAtMs <= 30_000
    ) {
      await router.cancelConversationRuns(convId);
      overviewBridge?.notifyChange();
    }
  };
  const ensureCancelSignalWatcher = () => {
    if (cancelSignalWatcher || !existsSync(store.dataDir)) return;
    try {
      mkdirSync(hookStateDir, { recursive: true });
      cancelSignalWatcher = watch(hookStateDir, (_event, filename) => {
        if (typeof filename === 'string' && filename.startsWith(CONVERSATION_CANCEL_SIGNAL_PREFIX)) {
          void consumeCancelSignalFile(filename);
        }
      });
      cancelSignalWatcher.on('error', () => {});
      cancelSignalWatcher.unref?.();
    } catch {
      cancelSignalWatcher = undefined;
    }
  };
  ensureCancelSignalWatcher();
  const hasHostConversationSource = Boolean(options.getHostConversation || overviewBridge);
  const readHostConversation = (): HostConversationSnapshot | undefined =>
    options.getHostConversation ? options.getHostConversation() : overviewBridge?.getHostConversation();
  const waitHostConversation = (
    afterSeq: number,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<HostConversationSnapshot | undefined> => {
    if (options.waitForHostConversationChange) {
      return options.waitForHostConversationChange(afterSeq, waitMs, signal);
    }
    if (overviewBridge) {
      return overviewBridge.waitForConversationChange(afterSeq, waitMs, signal);
    }
    return Promise.resolve(readHostConversation());
  };
  const managerPayload = async () => {
    const [bots, prefs] = await Promise.all([store.listBots(), store.getUiPrefs()]);
    if (onboardingEnabled) {
      onboarding.syncBots(bots);
    }
    const rawSettings = store.getPluginSettings();
    const { pluginEnabled, settingsError } = rawSettings;
    const pluginSettings = resolveEffectivePluginSettings(rawSettings);
    const updateStatus = updater.getStatus();
    const enabledCount = bots.filter((bot) => bot.enabled).length;
    return {
      bots,
      enabledCount,
      pluginEnabled,
      ...(settingsError ? { settingsError } : {}),
      effectiveEnabledCount: pluginEnabled ? enabledCount : 0,
      buildId,
      uiBuildId,
      loadedAt,
      ...(prefs.locale ? { locale: prefs.locale } : {}),
      theme: prefs.theme ?? 'system',
      pluginVersion: updateStatus.currentVersion,
      pluginSettings,
      updateStatus,
      ...(onboardingEnabled ? { onboarding: onboarding.getStatus() } : {}),
    };
  };

  // Model-visible tools
  server.registerTool(
    'list_bots',
    {
      title: 'List ZeroGrok Bots',
      description:
        'List configured external agent bots (id, name, agent, permissionMode, routingPrompt, enabled) for task routing.',
      inputSchema: {
        includeDisabled: z.boolean().optional(),
      },
    },
    async ({ includeDisabled }) => {
      const allBots = await store.listBots();
      const { pluginEnabled, settingsError } = store.getPluginSettings();
      const filtered = includeDisabled === false ? allBots.filter((b) => pluginEnabled && b.enabled) : allBots;
      const bots = filtered.map((b) => ({
        id: b.id,
        name: b.name,
        agent: b.agent,
        ...(b.model ? { model: b.model } : {}),
        ...(b.extraModels?.length ? { extraModels: b.extraModels, modelCount: 1 + b.extraModels.length } : {}),
        permissionMode: b.permissionMode,
        ...(b.allowedPeerIds !== undefined ? { allowedPeerIds: b.allowedPeerIds } : {}),
        ...(b.fallbackBotIds?.length ? { fallbackBotIds: b.fallbackBotIds } : {}),
        routingPrompt: b.routingPrompt,
        enabled: b.enabled,
        effectiveEnabled: pluginEnabled && b.enabled,
      }));
      return jsonToolResult({ bots, pluginEnabled, ...(settingsError ? { settingsError } : {}) });
    },
  );

  registerAppTool(
    server,
    'dispatch_bot',
    {
      title: 'Dispatch Task to Agent Bot',
      description:
        'Delegate a task to a configured external agent bot (pi, codex, cursor, opencode, antigravity, acp) via zerogrokd TaskSlot + APFS CoW sandbox so the target CLI executes safely and returns a concise HandoffEnvelope summary (plus structured failureReport when non-completed). Normal tasks MUST run single-model (default primary profile). ONLY for important tasks (e.g. high-stakes code review/audit), set multiModel=true (or models=[...]) to fan out multiple configured models of the same bot concurrently on the EXACT SAME task (writable modes skip auto-merge and export isolated .patch files); running different models of the same bot on different tasks is strictly forbidden (multi_model_task_mismatch). For complex or splittable independent subtasks with the primary model, multiple concurrent instances of the same bot may be dispatched in parallel (hard cap: max 5 active instances per bot; default isolationMode="cow" allows sharing the same cwd safely, whereas explicit "shared" requires disjoint subdirectory cwds). Permitted bots receive the ZeroGrok MCP bridge (submit_handoff, peer_list, peer_call, peer_batch, peer_dispatch, peer_wait, peer_read, peer_hot_swap; enforced by allowedPeerIds) or $ZEROGROK_PEER_CLI fallback. timeoutMs defaults to 0 (unlimited wall-clock time); idleTimeoutMs (default 300000ms, 0 disables) guards against silent stalls. Recoverable epoch-1 failures perform at most 1 silent auto-retry with prior progress; subsequent failures settle with failureReport so the coordinator can inspect progress and hot_swap_slot.',
      inputSchema: {
        botId: z.string().min(1),
        task: z.string().min(1),
        cwd: z.string().optional(),
        conversationId: z.string().trim().min(1).max(128).optional(),
        context: z.string().optional(),
        timeoutMs: TimeoutSchema.optional(),
        idleTimeoutMs: TimeoutSchema.optional(),
        waitMs: z.number().int().min(MIN_SYNC_WAIT_MS).max(MAX_SYNC_WAIT_MS).optional(),
        isolationMode: z.enum(ISOLATION_MODES).optional(),
        writeScopeGlobs: z.array(z.string().min(1)).max(32).optional(),
        forbiddenPatterns: z.array(z.string().min(1)).max(32).optional(),
        objectiveGates: z.array(ObjectiveGateSchema).max(16).optional(),
        supervision: z.enum(['one_for_one', 'rest_for_one']).optional(),
        dependsOnSlots: z.array(z.string().min(1)).max(16).optional(),
        requireMcpHandoff: z.boolean().optional(),
        multiModel: z.boolean().optional(),
        models: z.array(z.string().trim().min(1)).min(2).max(MAX_CONCURRENT_PER_BOT_LIMIT).optional(),
      },
      _meta: {
        ui: {
          resourceUri: INLINE_CARD_RESOURCE_URI,
        },
      },
    },
    async (
      {
        botId,
        task,
        cwd,
        conversationId,
        context,
        timeoutMs,
        idleTimeoutMs,
        waitMs,
        isolationMode,
        writeScopeGlobs,
        forbiddenPatterns,
        objectiveGates,
        supervision,
        dependsOnSlots,
        requireMcpHandoff,
        multiModel,
        models,
      },
      extra,
    ) => {
      try {
        ensureCancelSignalWatcher();
        if (multiModel === true || models !== undefined) {
          if (multiModel === false) {
            throw new BotRouterError('invalid_request', 'models cannot be provided when multiModel is false.');
          }
          const { isError, result } = await router.dispatchBotMultiModel({
            botId,
            task,
            cwd,
            conversationId,
            context,
            timeoutMs,
            idleTimeoutMs,
            waitMs,
            isolationMode,
            writeScopeGlobs,
            forbiddenPatterns,
            objectiveGates,
            supervision,
            dependsOnSlots,
            requireMcpHandoff,
            multiModel,
            models,
            signal: extra.signal,
          });
          const capped = capMultiModelDispatchResultForMcp(result, isError);
          overviewBridge?.notifyChange();
          return jsonToolResult(capped as unknown as Record<string, unknown>, isError, true);
        }
        const { isError, result } = await router.dispatchBot({
          botId,
          task,
          cwd,
          conversationId,
          context,
          timeoutMs,
          idleTimeoutMs,
          waitMs,
          isolationMode,
          writeScopeGlobs,
          forbiddenPatterns,
          objectiveGates,
          supervision,
          dependsOnSlots,
          requireMcpHandoff,
          signal: extra.signal,
        });
        let compactResult = result;
        if (
          result.status !== 'running' &&
          result.handoff &&
          (Buffer.byteLength(result.output, 'utf8') > DEFAULT_SUMMARY_INLINE_BYTES ||
            result.handoff.source !== 'fallback_excerpt')
        ) {
          const frNote = result.failureReport
            ? `\nFailureReport: [${result.failureReport.category}] steps=${result.failureReport.stepsCompleted} tools=${result.failureReport.toolCallsTotal} recommended=${result.failureReport.recommendedAction}${result.failureReport.touchedFiles.length ? ` files=${result.failureReport.touchedFiles.join(', ')}` : ''}`
            : '';
          const ptr = result.outputRef
            ? `\n(Full output: ${result.outputRef.bytes} bytes; call get_bot_runs({ runId: "${result.runId}", includeFullOutput: true }))`
            : '';
          compactResult = {
            ...result,
            output: `[${result.handoff.status}] ${result.handoff.summary}${frNote}${ptr}`,
          };
        }
        const capped = capDispatchResultForMcp(compactResult, isError);
        overviewBridge?.notifyChange();
        return jsonToolResult(capped as unknown as Record<string, unknown>, isError, true);
      } catch (err) {
        overviewBridge?.notifyChange();
        return errorToolResult(err);
      }
    },
  );

  const runQuerySchema = {
    botId: z.string().optional(),
    runId: z.string().min(1).optional(),
    projectId: z.string().trim().min(1).optional(),
    rootRunId: z.string().trim().min(1).optional(),
    limit: z.number().int().min(1).max(200).optional(),
    waitMs: z.number().int().min(MIN_SYNC_WAIT_MS).max(MAX_SYNC_WAIT_MS).optional(),
    afterEventId: z.number().int().nonnegative().optional(),
    includeChildren: z.boolean().optional(),
    includeFullOutput: z.boolean().optional(),
  };

  const queryRunsPayload = async (
    args: z.infer<z.ZodObject<typeof runQuerySchema>>,
    signal?: AbortSignal,
    includeHostConversation = false,
  ) => {
    const useTreeWait = Boolean(args.runId && args.includeChildren !== false);
    const treeWait = useTreeWait && args.runId && args.waitMs
      ? await router.waitForRunTree(args.runId, args.waitMs, {
          afterEventId: args.afterEventId,
          signal,
        })
      : undefined;
    const waited = treeWait
      ? treeWait.run
      : args.runId && args.waitMs
        ? await router.waitForRun(args.runId, args.waitMs, signal)
        : undefined;
    const stored = await router.enrichRunsWithConversationId(await store.listRuns());
    if (waited) {
      const [enrichedWaited] = await router.enrichRunsWithConversationId([waited]);
      const index = stored.findIndex((run) => run.runId === waited.runId);
      if (index === -1) stored.unshift(enrichedWaited);
      else if (stored[index].status === 'running') stored[index] = enrichedWaited;
    }
    const scope = args.projectId ?? ALL_PROJECTS;
    const matchesProject = (projectId: string) => scope === ALL_PROJECTS || scope === projectId;
    const byRun = new Map<string, { groupKey: string; physicalRootRunId: string; projectId: string }>();
    const paths = new Map<string, string>();
    const resolveCached = (cwd: string) => {
      const resolved = paths.get(cwd) ?? resolveProjectPath(cwd);
      paths.set(cwd, resolved);
      return resolved;
    };
    const convProjects = new Map<string, string | undefined>();
    const resolveConvProject = (convId: string) => {
      if (convProjects.has(convId)) return convProjects.get(convId);
      const ws = readConversationWorkspace(store.dataDir, convId);
      const proj = ws ? resolveCached(ws) : undefined;
      convProjects.set(convId, proj);
      return proj;
    };
    const physicalByRun = new Map<string, string>();
    for (const [physicalRootId, pNodes] of groupRunsByRoot(stored)) {
      for (const run of pNodes) physicalByRun.set(run.runId, physicalRootId);
    }
    for (const [groupKey, nodes] of groupRunsByConversationOrRoot(stored)) {
      const projectId = resolveGroupProject(groupKey, nodes, resolveCached, resolveConvProject);
      for (const run of nodes) {
        byRun.set(run.runId, {
          groupKey,
          physicalRootRunId: physicalByRun.get(run.runId) ?? run.rootRunId ?? run.runId,
          projectId,
        });
      }
    }
    const matches = (run: BotRunRecord) => matchesProject(byRun.get(run.runId)!.projectId) &&
      (!args.runId || run.runId === args.runId) && (!args.botId || run.botId === args.botId);
    const exact = args.runId ? stored.find(matches) : undefined;
    const childrenOf = (run: BotRunRecord) => run.runId !== exact?.runId &&
      Boolean(exact && args.includeChildren !== false &&
        (byRun.get(run.runId)!.physicalRootRunId === exact.runId || run.parentRunId === exact.runId));
    const isConvRootQuery = Boolean(args.rootRunId && parseConversationGroupId(args.rootRunId));
    const selected = args.rootRunId
      ? stored.filter((run) => {
        const info = byRun.get(run.runId)!;
        const targetId = isConvRootQuery ? info.groupKey : info.physicalRootRunId;
        return targetId === args.rootRunId && matchesProject(info.projectId);
      })
      : stored.filter(matches).slice(0, args.limit);
    const reconcileIds = new Set(selected.map((run) => run.runId));
    const runs = await Promise.all(stored.map((run) =>
      router.enrichRun(run, reconcileIds.has(run.runId) || (!args.rootRunId && childrenOf(run)))));
    const displayGroups = groupRunsByConversationOrRoot(runs);
    const physicalGroups = groupRunsByRoot(runs);
    const groupEntries = [...displayGroups].map(([groupKey, nodes]) => {
      const projectId = byRun.get(nodes[0].runId)!.projectId;
      const convId = parseConversationGroupId(groupKey)
        ?? nodes.find((node) => node.conversationId?.trim())?.conversationId?.trim();
      let lastActivityAt = nodes[0].startedAt;
      for (const node of nodes) {
        for (const at of [node.startedAt, node.lastActivityAt, node.finishedAt]) {
          if (at && compareRunTime(at, lastActivityAt) > 0) lastActivityAt = at;
        }
      }
      return { groupKey, nodes, projectId, convId, lastActivityAt };
    });
    let resolvedTitles: Map<string, string> | undefined;
    if (!args.runId && !args.rootRunId && !conversationTitlesExplicitlyDisabled) {
      const recentConvIds: string[] = [];
      const seenConvIds = new Set<string>();
      const candidates = groupEntries
        .filter((entry) => matchesProject(entry.projectId) && entry.convId)
        .sort((a, b) => compareRunTime(b.lastActivityAt, a.lastActivityAt));
      for (const entry of candidates) {
        if (!entry.convId || seenConvIds.has(entry.convId)) continue;
        seenConvIds.add(entry.convId);
        recentConvIds.push(entry.convId);
        if (recentConvIds.length >= 24) break;
      }
      if (recentConvIds.length > 0) {
        let titleIndex: Record<string, string> | undefined;
        try {
          resolvedTitles = await conversationTitleResolver.resolveTitles(recentConvIds, {
            hookTitleFallback: (convId) => {
              const liveTitle = overviewBridge?.getConversationTitle(convId);
              if (liveTitle) return liveTitle;
              titleIndex ??= readConversationTitleIndex(store.dataDir);
              return readConversationTitle(store.dataDir, convId, titleIndex);
            },
          });
        } catch {
          // Degrade silently if a resolver fails unexpectedly.
        }
      }
    }
    const trees = groupEntries.map(({ groupKey, nodes, projectId, convId }) =>
      summarizeProjectTree(
        groupKey,
        nodes,
        projectId,
        convId ? resolvedTitles?.get(convId) : undefined,
      ));
    const projects = summarizeProjects(trees);
    const projectRun = (run: BotRunRecord): Promise<BotRunRecord> | BotRunRecord => {
      const { projectId } = byRun.get(run.runId)!;
      const attributed = projectId === UNATTRIBUTED_PROJECT
        ? { ...run, projectId: undefined, projectUnattributed: true as const }
        : { ...run, projectId };
      return args.includeFullOutput ? router.hydrateFullRun(attributed) : compactRunForSummary(attributed);
    };

    if (args.rootRunId) {
      if (isConvRootQuery) {
        const tree = trees.find((item) => item.rootRunId === args.rootRunId && matchesProject(item.projectId));
        const nodes = tree ? displayGroups.get(tree.rootRunId)! : [];
        return { projects, runs: capRunsForMcpResult(await Promise.all(nodes.map(projectRun)), undefined, true) };
      }
      const pNodes = (physicalGroups.get(args.rootRunId) ?? [])
        .filter((node) => matchesProject(byRun.get(node.runId)!.projectId));
      return { projects, runs: capRunsForMcpResult(await Promise.all(pNodes.map(projectRun)), undefined, true) };
    }

    const matched = runs.filter((run) => reconcileIds.has(run.runId));
    const buildEventMeta = () => {
      if (!args.runId || args.includeChildren === false) return {};
      const effectiveRootRunId = matched[0]
        ? (byRun.get(matched[0].runId)?.physicalRootRunId ?? matched[0].rootRunId ?? matched[0].runId)
        : (waited?.rootRunId ?? args.runId);
      const evSlice = treeWait
        ? { events: treeWait.recentEvents, lastEventId: treeWait.lastEventId }
        : router.getCoordinatorEvents(effectiveRootRunId, args.afterEventId);
      if (evSlice.events.length > 0) {
        return { recentEvents: evSlice.events, lastEventId: evSlice.lastEventId };
      }
      if (args.afterEventId !== undefined) {
        return { recentEvents: [], lastEventId: evSlice.lastEventId };
      }
      return {};
    };
    const eventMeta = buildEventMeta();

    if (args.runId && matched[0] && args.includeChildren !== false) {
      const children = runs.filter(childrenOf)
        .sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.runId.localeCompare(b.runId));
      if (children.length > 0) {
        const treeSummary = router.summarizeRunTree(matched[0], children);
        const projected = await Promise.all([matched[0], ...children].map(projectRun));
        const [root, ...childRuns] = capRunsForMcpResult(projected, 890 * 1024);
        return { projects, runs: [root], childRuns, treeSummary, ...eventMeta };
      }
    }
    const projected = await Promise.all(matched.map(projectRun));
    let hostConversation: {
      conversationId: string;
      seq: number;
      projectId?: string;
      rootRunId?: string;
      hasRuns: boolean;
    } | undefined;
    if (includeHostConversation && !args.runId && !args.rootRunId && hasHostConversationSource) {
      const snapshot = readHostConversation();
      if (snapshot) {
        const rootHint = snapshot.rootRunId;
        const matchedTree = (snapshot.conversationId
          ? trees.find((tree) =>
              tree.conversationId === snapshot.conversationId ||
              tree.rootRunId === `conv:${snapshot.conversationId}`)
          : undefined) ??
          (rootHint
            ? trees.find((tree) =>
                tree.rootRunId === rootHint ||
                Boolean(tree.rootRunIds?.includes(rootHint)))
            : undefined);
        hostConversation = {
          conversationId: snapshot.conversationId,
          seq: snapshot.seq,
          ...(matchedTree
            ? { projectId: matchedTree.projectId, rootRunId: matchedTree.rootRunId, hasRuns: true }
            : { hasRuns: false }),
        };
      } else {
        hostConversation = { conversationId: '', seq: 0, hasRuns: false };
      }
    }
    return {
      projects,
      ...(!args.runId ? { trees: trees.filter((tree) => matchesProject(tree.projectId))
        .sort((a, b) => b.lastActivityAt.localeCompare(a.lastActivityAt)) } : {}),
      runs: capRunsForMcpResult(projected),
      ...(hostConversation ? { hostConversation } : {}),
      ...eventMeta,
    };
  };

  server.registerTool(
    'get_bot_runs',
    {
      title: 'Get Bot Execution Runs',
      description:
        'Retrieve execution run records for ZeroGrok bots with live process liveness (pid/alive), idleMs, lastProgress, recentStderr, compact handoff summaries, structured failureReport diagnostics on non-completed runs, and peer-to-peer childRuns + treeSummary when querying a runId. Pass includeFullOutput=true to hydrate full disk output when needed.',
      inputSchema: runQuerySchema,
    },
    async (args, extra) => {
      try {
        const payload = await queryRunsPayload(args, extra.signal);
        return jsonToolResult(payload, false, true);
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    'hot_swap_slot',
    {
      title: 'Bypass Hot-Swap TaskSlot',
      description:
        'Bypass upstream parent and atomically hot-swap a zerogrokd TaskSlot (identified by slotId and/or runId) to epoch+1, carrying over failed-attempt progress summary, CoW sandbox edits, and downstream child run links.',
      inputSchema: {
        slotId: z.string().trim().min(1).optional(),
        runId: z.string().trim().min(1).optional(),
        newBotId: z.string().trim().min(1).optional(),
        revisedTask: z.string().trim().min(1).optional(),
        progressSummary: z
          .string()
          .trim()
          .min(1)
          .max(3_000)
          .optional()
          .describe('Concise summary of prior attempt progress and next steps for the replacement bot.'),
        inheritPriorSandbox: z
          .boolean()
          .optional()
          .describe('Carry over uncommitted CoW sandbox edits from the failed epoch (defaults true unless scope/forbidden violation).'),
        reason: z.string().max(400).optional(),
        waitMs: z.number().int().min(MIN_SYNC_WAIT_MS).max(MAX_SYNC_WAIT_MS).optional(),
      },
    },
    async ({ slotId, runId, newBotId, revisedTask, progressSummary, inheritPriorSandbox, reason, waitMs }, extra) => {
      try {
        if (!slotId && !runId) {
          return errorToolResult(new BotRouterError('hot_swap_failed', 'Either slotId or runId is required.'));
        }
        const result = await router.hotSwapSlot({
          slotId,
          runId,
          newBotId,
          revisedTask,
          progressSummary,
          inheritPriorSandbox,
          reason,
          waitMs,
          signal: extra.signal,
        });
        overviewBridge?.notifyChange();
        return jsonToolResult(result as unknown as Record<string, unknown>, false, true);
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  const cancelInputSchema = {
    runId: z.string().min(1).optional(),
    cascade: z.boolean().optional(),
    all: z.boolean().optional(),
    projectId: z.string().trim().min(1).optional(),
  };

  const executeCancelTool = async ({
    runId,
    cascade,
    all,
    projectId,
  }: {
    runId?: string;
    cascade?: boolean;
    all?: boolean;
    projectId?: string;
  }) => {
    if (all) {
      const result = await router.cancelAllActiveRuns({ projectId });
      overviewBridge?.notifyChange();
      return result;
    }
    if (!runId) {
      throw new BotRouterError('invalid_request', 'Either runId or all=true is required.');
    }
    const result = await router.cancelRun({ runId, cascade });
    overviewBridge?.notifyChange();
    return result;
  };

  server.registerTool(
    'cancel_bot_run',
    {
      title: 'Cancel Bot Run',
      description:
        'Cancel a running bot execution (or its entire rootRunId call tree when cascade=true), or cancel all active runs (all=true, optional projectId) and reap their descendant process trees.',
      inputSchema: cancelInputSchema,
    },
    async (args) => {
      try {
        const result = await executeCancelTool(args);
        return jsonToolResult(result as unknown as Record<string, unknown>, false, true);
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  registerAppTool(
    server,
    'open_bot_manager',
    {
      title: 'Open ZeroGrok Manager',
      description:
        'Open the visual ZeroGrok manager UI to create, edit, enable/disable, check CLI health, test, or delete external agent bots.',
      inputSchema: {
        view: z.enum(['bots', 'runs', 'health', 'live']).optional(),
      },
      _meta: {
        ui: {
          resourceUri: UI_RESOURCE_URI,
        },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'global', title: 'ZeroGrok' },
            { type: 'aux_pane', title: 'ZeroGrok' },
          ],
        },
      },
    },
    async (args) => {
      const payload = await managerPayload();
      return jsonToolResult({ ...payload, view: args?.view ?? 'bots', botsCount: payload.bots.length });
    },
  );

  // App-only tools (callable from MCP App UI only)
  const appOnlyMeta = { ui: { visibility: ['app'] } };

  server.registerTool(
    'bots_list',
    {
      title: 'List Full Bot Configs',
      description: 'List all configured bots with full configuration fields.',
      inputSchema: {},
      _meta: appOnlyMeta,
    },
    async () => jsonToolResult(await managerPayload()),
  );

  server.registerTool(
    'bots_set_all_enabled',
    {
      title: 'Set All Bots Enabled',
      description: 'Enable or disable all configured bots in one update.',
      inputSchema: { enabled: z.boolean() },
      _meta: appOnlyMeta,
    },
    async ({ enabled }) => jsonToolResult(await store.setAllBotsEnabled(enabled)),
  );

  server.registerTool(
    'bots_set_plugin_enabled',
    {
      title: 'Set ZeroGrok Enabled',
      description:
        'Control admission of new ZeroGrok dispatches, optionally cancelling active runs when disabling.',
      inputSchema: {
        enabled: z.boolean(),
        cancelActiveRuns: z.boolean().optional(),
      },
      _meta: appOnlyMeta,
    },
    async ({ enabled, cancelActiveRuns }) => {
      try {
        const settings = await store.setPluginEnabled(enabled);
        overviewBridge?.notifyChange();
        if (!settings.pluginEnabled && cancelActiveRuns) {
          const cancelled = await router.cancelAllActiveRuns();
          return jsonToolResult({
            pluginEnabled: settings.pluginEnabled,
            cancelledRunIds: cancelled.cancelledRunIds,
            cancelledCount: cancelled.cancelledRunIds.length,
            ...(cancelled.warnings?.length ? { warnings: cancelled.warnings } : {}),
          });
        }
        return jsonToolResult({ pluginEnabled: settings.pluginEnabled });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    'bots_set_locale',
    {
      title: 'Set UI Locale',
      description: 'Persist the preferred language (en or zh) for the ZeroGrok Manager UI.',
      inputSchema: {
        locale: z.enum(UI_LOCALES),
      },
      _meta: appOnlyMeta,
    },
    async ({ locale }) => {
      try {
        const saved = await store.setLocale(locale);
        return jsonToolResult({ locale: saved });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    'bots_update_settings',
    {
      title: 'Update ZeroGrok Settings',
      description: 'Persist UI preferences (theme, locale) and plugin settings (autoUpdate, concurrency limits, run history retention).',
      inputSchema: {
        theme: z.enum(UI_THEMES).optional(),
        locale: z.enum(UI_LOCALES).optional(),
        autoUpdate: z.boolean().optional(),
        maxConcurrentPerBot: z.number().int().min(1).max(MAX_CONCURRENT_PER_BOT_LIMIT).optional(),
        maxConcurrentGlobal: z.number().int().min(1).max(MAX_CONCURRENT_GLOBAL_LIMIT).optional(),
        maxConcurrentPerEngine: z.number().int().min(1).max(MAX_CONCURRENT_ENGINE_LIMIT).optional(),
        maxRunsRetained: z.number().int().min(MIN_RUNS_RETAINED).max(MAX_RUNS_RETAINED).optional(),
      },
      _meta: appOnlyMeta,
    },
    async (args) => {
      try {
        const prevSettings = store.getPluginSettings();
        if (args.locale !== undefined) await store.setLocale(args.locale);
        if (args.theme !== undefined) await store.setTheme(args.theme);

        const settingsPatch = {
          ...(args.autoUpdate !== undefined ? { autoUpdate: args.autoUpdate } : {}),
          ...(args.maxConcurrentPerBot !== undefined ? { maxConcurrentPerBot: args.maxConcurrentPerBot } : {}),
          ...(args.maxConcurrentGlobal !== undefined ? { maxConcurrentGlobal: args.maxConcurrentGlobal } : {}),
          ...(args.maxConcurrentPerEngine !== undefined ? { maxConcurrentPerEngine: args.maxConcurrentPerEngine } : {}),
          ...(args.maxRunsRetained !== undefined ? { maxRunsRetained: args.maxRunsRetained } : {}),
        };
        const rawSettings = Object.keys(settingsPatch).length > 0
          ? await store.updatePluginSettings(settingsPatch)
          : prevSettings;

        if (args.autoUpdate === true && prevSettings.autoUpdate !== true) {
          void updater.triggerAutoUpdateIfEnabled();
        }

        const prefs = await store.getUiPrefs();
        return jsonToolResult({
          theme: prefs.theme ?? 'system',
          ...(prefs.locale ? { locale: prefs.locale } : {}),
          pluginSettings: resolveEffectivePluginSettings(rawSettings),
          updateStatus: updater.getStatus(),
        });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    'bots_check_update',
    {
      title: 'Check ZeroGrok Update',
      description: 'Check npm registry for a newer ZeroGrok release and optionally download/install it.',
      inputSchema: {
        installIfAvailable: z.boolean().optional(),
      },
      _meta: appOnlyMeta,
    },
    async ({ installIfAvailable }) => {
      try {
        const checked = await updater.checkForUpdate();
        if (installIfAvailable && checked.updateAvailable) {
          const installed = await updater.downloadAndInstallUpdate({ forceWhileBusy: false });
          return jsonToolResult(installed as unknown as Record<string, unknown>);
        }
        return jsonToolResult(checked as unknown as Record<string, unknown>);
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    'bots_install_update',
    {
      title: 'Install ZeroGrok Update',
      description: 'Download, verify, and apply a pending ZeroGrok npm update.',
      inputSchema: {
        forceWhileBusy: z.boolean().optional(),
      },
      _meta: appOnlyMeta,
    },
    async ({ forceWhileBusy }) => {
      try {
        const status = await updater.downloadAndInstallUpdate({ forceWhileBusy });
        return jsonToolResult(status as unknown as Record<string, unknown>);
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    'bots_onboarding_status',
    {
      title: 'Get First-Run Tool Onboarding Status',
      description: 'Inspect detected external CLIs, auto-wired bots, and background installation progress.',
      inputSchema: {},
      _meta: appOnlyMeta,
    },
    async () => jsonToolResult(onboarding.getStatus() as unknown as Record<string, unknown>),
  );

  server.registerTool(
    'bots_onboarding_detect',
    {
      title: 'Detect and Auto-Wire External Tools',
      description: 'Probe local CLIs (claude, codex, opencode, pi, cursor) and auto-wire installed tools without overwriting existing bots.',
      inputSchema: {
        autoWire: z.boolean().optional(),
        undismiss: z.boolean().optional(),
      },
      _meta: appOnlyMeta,
    },
    async ({ autoWire, undismiss }) => {
      try {
        const status = await onboarding.detectAndAutoWire({
          autoWire: autoWire ?? true,
          markFirstRunCompleted: true,
          undismiss: undismiss ?? false,
        });
        const bots = await store.listBots();
        return jsonToolResult({ onboarding: status, bots } as unknown as Record<string, unknown>);
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    'bots_onboarding_install',
    {
      title: 'Install Selected External Tools in Background',
      description: 'Queue background CLI installation for selected tools without blocking plugin usage.',
      inputSchema: {
        tools: z.array(z.enum(ONBOARDING_TOOLS)).min(1).max(ONBOARDING_TOOLS.length),
      },
      _meta: appOnlyMeta,
    },
    async ({ tools }) => {
      try {
        const res = onboarding.startInstall(tools);
        return jsonToolResult(res as unknown as Record<string, unknown>);
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    'bots_onboarding_dismiss',
    {
      title: 'Dismiss or Reopen Tool Onboarding',
      description: 'Persist dismissal state for the first-run tool setup card.',
      inputSchema: {
        dismissed: z.boolean().optional(),
      },
      _meta: appOnlyMeta,
    },
    async ({ dismissed }) => {
      try {
        const status = await onboarding.setDismissed(dismissed ?? true);
        return jsonToolResult({ onboarding: status } as unknown as Record<string, unknown>);
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    'bots_create',
    {
      title: 'Create Bot',
      description: 'Create a new external agent bot configuration.',
      inputSchema: {
        id: z.string().optional(),
        name: z.string().min(1),
        agent: z.enum(AGENT_TYPES),
        model: z.string().optional(),
        contextWindow: z.string().optional(),
        reasoningEffort: z.string().optional(),
        speedMode: z.string().optional(),
        extraModels: ExtraModelsSchema.optional(),
        routingPrompt: z.string().min(1),
        systemPrompt: z.string().optional(),
        permissionMode: z.enum(PERMISSION_MODES),
        allowedPeerIds: z.array(z.string()).optional(),
        fallbackBotIds: z.array(z.string()).optional(),
        enabled: z.boolean().optional(),
        timeoutMs: TimeoutSchema.optional(),
        idleTimeoutMs: TimeoutSchema.optional(),
        extraArgs: z.array(z.string()).optional(),
        cliCommand: z.string().optional(),
        useAcp: z.boolean().optional(),
        maxTotalTokens: z.number().int().positive().optional(),
        tokenWarningThreshold: z.number().int().positive().optional(),
        sessionPersistence: z.boolean().optional(),
        warmPool: z.boolean().optional(),
        seatbeltProfile: z.enum(['off', 'read_only', 'workspace_write']).optional(),
      },
      _meta: appOnlyMeta,
    },
    async (input) => {
      try {
        const bot = await store.createBot(input);
        return jsonToolResult({ bot });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    'bots_update',
    {
      title: 'Update Bot',
      description: 'Update an existing bot configuration.',
      inputSchema: {
        id: z.string().min(1),
        name: z.string().min(1).optional(),
        agent: z.enum(AGENT_TYPES).optional(),
        model: z.union([z.string(), z.null()]).optional(),
        contextWindow: z.union([z.string(), z.null()]).optional(),
        reasoningEffort: z.union([z.string(), z.null()]).optional(),
        speedMode: z.union([z.string(), z.null()]).optional(),
        extraModels: z.union([ExtraModelsSchema, z.null()]).optional(),
        routingPrompt: z.string().min(1).optional(),
        systemPrompt: z.union([z.string(), z.null()]).optional(),
        permissionMode: z.enum(PERMISSION_MODES).optional(),
        allowedPeerIds: z.union([z.array(z.string()), z.null()]).optional(),
        fallbackBotIds: z.union([z.array(z.string()), z.null()]).optional(),
        enabled: z.boolean().optional(),
        timeoutMs: z.union([TimeoutSchema, z.null()]).optional(),
        idleTimeoutMs: z.union([TimeoutSchema, z.null()]).optional(),
        extraArgs: z.union([z.array(z.string()), z.null()]).optional(),
        cliCommand: z.union([z.string(), z.null()]).optional(),
        useAcp: z.union([z.boolean(), z.null()]).optional(),
        maxTotalTokens: z.union([z.number().int().positive(), z.null()]).optional(),
        tokenWarningThreshold: z.union([z.number().int().positive(), z.null()]).optional(),
        sessionPersistence: z.union([z.boolean(), z.null()]).optional(),
        warmPool: z.union([z.boolean(), z.null()]).optional(),
        seatbeltProfile: z.union([z.enum(['off', 'read_only', 'workspace_write']), z.null()]).optional(),
      },
      _meta: appOnlyMeta,
    },
    async (input) => {
      try {
        const bot = await store.updateBot(input);
        return jsonToolResult({ bot });
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    'bots_delete',
    {
      title: 'Delete Bot',
      description: 'Delete a bot configuration by ID.',
      inputSchema: {
        id: z.string().min(1),
      },
      _meta: appOnlyMeta,
    },
    async ({ id }) => {
      const deleted = await store.deleteBot(id);
      if (!deleted) {
        return jsonToolResult({ error: `Bot "${id}" not found.`, deleted: false, id }, true);
      }
      return jsonToolResult({ deleted: true, id });
    },
  );

  server.registerTool(
    'bots_check_health',
    {
      title: 'Check Agent CLI Health',
      description: 'Check CLI installation, version, auth status, and permission mode capabilities.',
      inputSchema: {
        agent: z.enum(AGENT_TYPES).optional(),
      },
      _meta: appOnlyMeta,
    },
    async ({ agent }) => {
      const statuses = await router.checkHealth(agent);
      return jsonToolResult({ statuses });
    },
  );

  server.registerTool(
    'bots_run_history',
    {
      title: 'Bot Run History',
      description: 'Fetch execution history with project summaries. Filter by projectId or fetch every node of a rootRunId. A runId can be polled with waitMs.',
      inputSchema: {
        ...runQuerySchema,
        afterHostConversationSeq: z.number().int().nonnegative().optional(),
      },
      _meta: appOnlyMeta,
    },
    async (args, extra) => {
      try {
        if (args.afterHostConversationSeq !== undefined) {
          const waitMs = Math.min(args.waitMs ?? 15_000, 25_000);
          const snapshot = await waitHostConversation(args.afterHostConversationSeq, waitMs, extra.signal);
          const changed = Boolean(snapshot && snapshot.seq > args.afterHostConversationSeq);
          const { pluginEnabled, settingsError } = store.getPluginSettings();
          return jsonToolResult({
            runs: [],
            changed,
            pluginEnabled,
            ...(settingsError ? { settingsError } : {}),
            ...(snapshot
              ? {
                  hostConversation: {
                    conversationId: snapshot.conversationId,
                    seq: snapshot.seq,
                    hasRuns: false,
                  },
                }
              : {}),
          }, false, true);
        }
        const payload = await queryRunsPayload(args, extra.signal, true);
        const { pluginEnabled, settingsError } = store.getPluginSettings();
        return jsonToolResult({
          ...payload,
          pluginEnabled,
          ...(settingsError ? { settingsError } : {}),
        }, false, true);
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    'bots_run_events',
    {
      title: 'Bot Run Stream Events',
      description: 'Incrementally fetch per-run dialogue, thinking, tool call, and handoff stream events for a rootRunId tree.',
      inputSchema: {
        projectId: z.string().trim().min(1).optional(),
        rootRunId: z.string().trim().min(1),
        runId: z.string().min(1).optional(),
        afterSeqByRun: z.record(z.string(), z.number().int().min(0)).optional(),
        limit: z.number().int().min(1).max(300).optional(),
      },
      _meta: appOnlyMeta,
    },
    async (args) => {
      try {
        const payload = await router.queryRunEvents(args);
        return jsonToolResult(payload, false, true);
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    'bots_test_dispatch',
    {
      title: 'Test Dispatch Bot',
      description: 'Run a test dispatch against a configured bot from the manager UI.',
      inputSchema: {
        botId: z.string().min(1),
        task: z.string().min(1),
        cwd: z.string().optional(),
        context: z.string().optional(),
        timeoutMs: TimeoutSchema.optional(),
        idleTimeoutMs: TimeoutSchema.optional(),
        waitMs: z.number().int().min(MIN_SYNC_WAIT_MS).max(MAX_SYNC_WAIT_MS).optional(),
        multiModel: z.boolean().optional(),
        models: z.array(z.string().trim().min(1)).min(2).max(MAX_CONCURRENT_PER_BOT_LIMIT).optional(),
      },
      _meta: appOnlyMeta,
    },
    async ({ botId, task, cwd, context, timeoutMs, idleTimeoutMs, waitMs, multiModel, models }, extra) => {
      try {
        if (multiModel === true || models !== undefined) {
          if (multiModel === false) {
            throw new BotRouterError('invalid_request', 'models cannot be provided when multiModel is false.');
          }
          const { isError, result } = await router.dispatchBotMultiModel({
            botId,
            task,
            cwd,
            context,
            timeoutMs,
            idleTimeoutMs,
            waitMs: waitMs ?? DEFAULT_SYNC_WAIT_MS,
            multiModel,
            models,
            signal: extra.signal,
          });
          const capped = capMultiModelDispatchResultForMcp(result, isError);
          return jsonToolResult(capped as unknown as Record<string, unknown>, isError, true);
        }
        const { isError, result } = await router.dispatchBot({
          botId,
          task,
          cwd,
          context,
          timeoutMs,
          idleTimeoutMs,
          waitMs: waitMs ?? DEFAULT_SYNC_WAIT_MS,
          signal: extra.signal,
        });
        const capped = capDispatchResultForMcp(result, isError);
        return jsonToolResult(capped as unknown as Record<string, unknown>, isError, true);
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  server.registerTool(
    'bots_agent_options',
    {
      title: 'Discover Agent Models & Options',
      description:
        'Probe local external CLI or cache to list full model IDs, supported thinking/reasoning efforts, and speed modes.',
      inputSchema: {
        agent: z.enum(AGENT_TYPES).optional(),
        refresh: z.boolean().optional(),
      },
      _meta: appOnlyMeta,
    },
    async ({ agent, refresh }) => {
      const catalogs = await router.getAgentOptions(agent, Boolean(refresh));
      return jsonToolResult({ catalogs }, false, true);
    },
  );

  const UI_CHUNK_CHARS = 200_000;
  server.registerTool(
    'bots_read_ui_chunk',
    {
      title: 'Read Active Manager UI Chunk',
      description: 'Read a bounded chunk of the active ZeroGrok manager HTML bundle for in-place UI hot reload.',
      inputSchema: {
        chunkIndex: z.number().int().min(0).optional(),
      },
      _meta: appOnlyMeta,
    },
    async ({ chunkIndex }) => {
      const html = options.ui.manager;
      const totalChunks = Math.max(1, Math.ceil(html.length / UI_CHUNK_CHARS));
      const index = chunkIndex ?? 0;
      if (index >= totalChunks) {
        return errorToolResult(new Error(`Invalid UI chunkIndex ${index}; totalChunks is ${totalChunks}.`));
      }
      return jsonToolResult({
        uiBuildId,
        chunkIndex: index,
        totalChunks,
        chunk: html.slice(index * UI_CHUNK_CHARS, (index + 1) * UI_CHUNK_CHARS),
      });
    },
  );

  registerAppTool(
    server,
    'bots_cancel_run',
    {
      title: 'Cancel Bot Run',
      description:
        'Cancel a single running bot execution, an entire rootRunId call tree, or all active runs.',
      inputSchema: cancelInputSchema,
      _meta: appOnlyMeta,
    },
    async (args) => {
      try {
        const result = await executeCancelTool(args);
        return jsonToolResult(result as unknown as Record<string, unknown>);
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  registerAppTool(
    server,
    'bots_retry_run',
    {
      title: 'Retry Bot Run',
      description: 'Retry a finished/failed bot run preserving task and cwd, with optional botIdOverride.',
      inputSchema: {
        runId: z.string().min(1),
        botIdOverride: z.string().min(1).optional(),
        cwdOverride: z.string().min(1).optional(),
        waitMs: z.number().int().min(MIN_SYNC_WAIT_MS).max(MAX_SYNC_WAIT_MS).optional(),
      },
      _meta: appOnlyMeta,
    },
    async ({ runId, botIdOverride, cwdOverride, waitMs }, extra) => {
      try {
        const { isError, result, retriedFromRunId } = await router.retryRun({
          runId,
          botIdOverride,
          cwdOverride,
          waitMs: waitMs ?? 0,
          signal: extra.signal,
        });
        const capped = capDispatchResultForMcp(result, isError);
        return jsonToolResult(
          { ...(capped as unknown as Record<string, unknown>), retriedFromRunId },
          isError,
          true,
        );
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  registerAppTool(
    server,
    'bots_diagnose',
    {
      title: 'Diagnose ZeroGrok Runtime & Storage',
      description: 'Inspect runtime/disk manifest drift, lock state, active/zombie runs, and optionally GC orphan auxiliary files.',
      inputSchema: {
        runGc: z.boolean().optional(),
      },
      _meta: appOnlyMeta,
    },
    async ({ runGc }) => {
      try {
        const settings = store.getPluginSettings();
        const [bots, runs, lock, gcReport, daemon] = await Promise.all([
          store.listBots(),
          store.listRuns(),
          store.getLockStatus(),
          store.gcAuxiliaryFiles({ dryRun: !runGc }),
          router.getDaemonDiagnostics(),
        ]);

        let diskBuildId: string | undefined;
        let diskUiBuildId: string | undefined;
        try {
          const manifestRaw = await readFile(path.join(runtimeDistDir, 'build-manifest.json'), 'utf8');
          const parsed = JSON.parse(manifestRaw) as { buildId?: unknown; uiBuildId?: unknown };
          if (typeof parsed.buildId === 'string') diskBuildId = parsed.buildId;
          if (typeof parsed.uiBuildId === 'string') diskUiBuildId = parsed.uiBuildId;
        } catch {
          // Manifest may not exist during unbuilt unit tests.
        }

        const procStartedAtMs = Date.now() - process.uptime() * 1000;
        let serverRestartNeeded = false;
        try {
          const serverStat = await stat(path.join(runtimeDistDir, 'mcp', 'server.mjs'));
          serverRestartNeeded = runtimeBundled && serverStat.mtimeMs > procStartedAtMs + 1000;
        } catch {
          // Ignore missing server.mjs during unbuilt unit tests.
        }

        const needsReload = Boolean(
          (diskBuildId && diskBuildId !== buildId) ||
          (diskUiBuildId && diskUiBuildId !== uiBuildId),
        );

        const activeIds = new Set(router.getActiveRunIds());
        const nowMs = Date.now();
        let runningOnDiskCount = 0;
        let deadRunningCount = 0;
        for (const run of runs) {
          if (run.status !== 'running') continue;
          runningOnDiskCount += 1;
          if (activeIds.has(run.runId)) continue;
          const alive = isProcessAlive(run.pid ?? run.ownerPid) ||
            (run.pid === undefined && run.ownerPid === undefined && nowMs - Date.parse(run.startedAt) <= STALE_NO_PID_MS);
          if (!alive) deadRunningCount += 1;
        }

        const issues: DiagnosticsIssue[] = [];
        if (serverRestartNeeded) {
          issues.push({
            severity: 'warn',
            code: 'server_restart_needed',
            message: 'MCP server.mjs on disk is newer than the running process; restart the session to reload the shell.',
          });
        }
        if (needsReload) {
          issues.push({
            severity: 'warn',
            code: 'runtime_reload_needed',
            message: 'Installed runtime/UI artifacts differ from the loaded buildId; click Reload to apply.',
          });
        }
        if (settings.settingsError) {
          issues.push({
            severity: 'error',
            code: 'settings_error',
            message: settings.settingsError,
          });
        } else if (!settings.pluginEnabled) {
          issues.push({
            severity: 'warn',
            code: 'plugin_disabled',
            message: 'ZeroGrok plugin is currently disabled.',
          });
        }
        if (lock.stale) {
          issues.push({
            severity: 'warn',
            code: 'stale_store_lock',
            message: `Store lock file has been held for ${Math.round((lock.ageMs ?? 0) / 1000)}s.`,
          });
        }
        if (deadRunningCount > 0) {
          issues.push({
            severity: 'warn',
            code: 'dead_running_records',
            message: `Found ${deadRunningCount} stale running record(s) whose process is no longer alive.`,
          });
        }
        const reclaimableCount = gcReport.removedOutputs + gcReport.removedEvents + gcReport.removedHookStates;
        if (!runGc && reclaimableCount > 0) {
          issues.push({
            severity: 'warn',
            code: 'reclaimable_disk_files',
            message: `${reclaimableCount} orphan auxiliary file(s) (${gcReport.freedBytes} bytes) can be cleaned.`,
          });
        }
        if (daemon.error) {
          issues.push({
            severity: 'warn',
            code: 'zerogrokd_error',
            message: `zerogrokd daemon reported an error: ${daemon.error}`,
          });
        }

        const report: DiagnosticsReport = {
          runtime: {
            pid: process.pid,
            nodeVersion: process.version,
            platform: process.platform,
            uptimeSec: Math.round(process.uptime()),
            loadedBuildId: buildId,
            loadedUiBuildId: uiBuildId,
            loadedAt,
            ...(diskBuildId ? { diskBuildId } : {}),
            ...(diskUiBuildId ? { diskUiBuildId } : {}),
            needsReload,
            serverRestartNeeded,
          },
          store: {
            dataDir: store.dataDir,
            pluginEnabled: settings.pluginEnabled,
            ...(settings.settingsError ? { settingsError: settings.settingsError } : {}),
            lock,
          },
          summary: {
            botCount: bots.length,
            enabledBotCount: bots.filter((b) => b.enabled).length,
            totalRuns: runs.length,
            activeInProcessCount: activeIds.size,
            runningOnDiskCount,
            deadRunningCount,
          },
          gc: {
            executed: Boolean(runGc),
            ...gcReport,
          },
          daemon,
          conversationTitles: conversationTitleResolver.getDiagnostics?.() ?? {
            envAvailable: false,
            enabled: conversationTitlesEnabled,
            cachedCount: 0,
            lastFetchOk: null,
          },
          issues,
        };
        return jsonToolResult(report as unknown as Record<string, unknown>);
      } catch (err) {
        return errorToolResult(err);
      }
    },
  );

  // MCP App HTML resources
  const readHtmlResource = async (uri: URL, html: string) => ({
    contents: [{
      uri: uri.toString(),
      mimeType: RESOURCE_MIME_TYPE,
      text: html,
      _meta: { ui: { prefersBorder: false } },
    }],
  });

  registerAppResource(
    server,
    'ZeroGrok Manager',
    UI_RESOURCE_URI,
    {
      title: 'ZeroGrok Manager',
      description: 'Visual management interface for external coding agent bots.',
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    (uri) => readHtmlResource(uri, options.ui.manager),
  );

  registerAppResource(
    server,
    'ZeroGrok Inline Bot Card',
    INLINE_CARD_RESOURCE_URI,
    {
      title: 'ZeroGrok Inline Bot Card',
      description: 'Compact inline conversation card displaying bot avatars and active running bots.',
      mimeType: RESOURCE_MIME_TYPE,
      _meta: {
        ui: {
          prefersBorder: false,
        },
      },
    },
    (uri) => readHtmlResource(uri, options.ui.inlineCard),
  );

  return {
    store,
    registry,
    router,
    updater,
    buildId,
    uiBuildId,
    loadedAt,
    listTools: (request: ListToolsRequest = { method: 'tools/list' }) => handle<ListToolsResult>(request),
    callTool: (request: CallToolRequest, extra: RuntimeRequestExtra) => handle<CallToolResult>(request, extra),
    listResources: (request: ListResourcesRequest = { method: 'resources/list' }) => handle<ListResourcesResult>(request),
    readResource: (request: ReadResourceRequest) => handle<ReadResourceResult>(request),
    async dispose({ cancelActiveRuns }: { cancelActiveRuns: boolean }) {
      onboarding.dispose();
      try {
        cancelSignalWatcher?.close();
      } catch {}
      cancelSignalWatcher = undefined;
      await updater.stopScheduler().catch(() => {});
      await overviewBridge?.dispose().catch(() => {});
      if (cancelActiveRuns) return router.cancelActiveRunsForReload();
      await router.shutdownAsync();
      return { cancelledRunsCount: 0, cancelledRunIds: [] as string[] };
    },
  };
}

export type BotRuntime = ReturnType<typeof createBotRuntime>;
