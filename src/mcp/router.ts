import crypto from 'node:crypto';
import { existsSync, realpathSync, statSync, watch } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AdapterRegistry, BUILTIN_AGENT_ADAPTERS } from '../adapters/index.ts';
import {
  defaultCommandRunner,
  formatCommandPreview,
  isEmptyNativeResponse,
  stripAnsi,
  type CommandRunner,
} from '../adapters/interface.ts';
import {
  AGENT_TYPES,
  PERMISSION_MODES,
  applyModelProfile,
  collectPreflightWarnings,
  formatModelProfileLabel,
  matchBotModelSelectors,
  modelProfileKey,
  primaryModelProfile,
  resolveBotModelProfiles,
  type AdapterMcpBridgeSpec,
  type AgentOptionsCatalog,
  type AgentType,
  type BotConfig,
  type BotDispatchResult,
  type BotModelProfile,
  type BotRunRecord,
  type BotRunStatus,
  type CancelRunResult,
  type CoordinatorTreeEvent,
  type FailureReport,
  type HandoffEnvelope,
  type HealthStatus,
  type HotSwapSlotResult,
  type IsolationMode,
  type MergeStatus,
  type MultiModelDispatchResult,
  type MultiModelRunItem,
  type PermissionCapability,
  type PermissionMode,
  type PluginSettings,
  type RunOutputRef,
  type RunStreamEvent,
  type RunTelemetry,
  type RunTreeSummary,
  type SeatbeltProfile,
} from '../shared/types.ts';
import { RunTelemetryAccumulator, appendRunEvents, readRunEvents, summarizeToolAction } from './telemetry.ts';
import {
  CODEX_POST_HANDOFF_TELEMETRY_GRACE_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_MAX_PEER_CALL_DEPTH,
  DEFAULT_SYNC_WAIT_MS,
  DEFAULT_TIMEOUT_MS,
  MAX_ALLOWED_PEER_CALL_DEPTH,
  MAX_BRIDGE_TIMEOUT_SEC,
  MAX_HANDOFF_ARTIFACT_ITEMS,
  MAX_PEER_CONTEXT_CHARS,
  MAX_SYNC_WAIT_MS,
  MIN_SYNC_WAIT_MS,
  POST_HANDOFF_EXIT_GRACE_MS,
  RECOMMENDED_POLL_WAIT_MS,
  isValidTimeoutMs,
  truncateUtf8,
} from '../shared/validation.ts';
import { readConversationWorkspace } from '../shared/plugin-data.ts';
import { getDirectoryIdentity, normalizeWorkspacePath, resolveProjectPath } from '../shared/project-path.ts';
import { deadRunPatch, isProcessAlive, STALE_NO_PID_MS } from '../shared/run-liveness.ts';
import {
  ALL_PROJECTS,
  UNATTRIBUTED_PROJECT,
  conversationGroupId,
  groupRunsByConversationOrRoot,
  groupRunsByRoot,
  parseConversationGroupId,
  resolveGroupProject,
  resolveTreeProject,
} from '../shared/run-projects.ts';
import { ConversationRunIndex, isValidConversationId } from '../overview/conversation-runs.ts';
import { BotStore, RunAdmissionError } from '../store/bot-store.ts';
import {
  PEER_RESULT_MAX_BYTES,
  buildChildExecutionScopePrompt,
  buildFailureReport,
  buildFallbackHandoff,
  buildHandoffContractPrompt,
  buildPriorAttemptRecoveryContext,
  buildTaskContractPrompt,
  capPeerWaitPayload,
  compactRunForSummary,
  isSameBotRecoverableCategory,
  parseStructuredHandoffText,
  persistRunOutput,
  readFullRunOutput,
  readRunOutputSlice,
  recoverEmptyParentHandoff,
  stripPriorAttemptRecoveryContext,
  type RecoveryLinkedChildSummary,
} from './handoff.ts';
import {
  LocalPeerMcpBridge,
  type BridgeRunBinding,
  type PeerCallBridgeResult,
  type PeerDispatchBridgeResult,
  type PeerHotSwapBridgeResult,
  type PeerWaitBridgeResult,
  type PeerWaitItemResult,
} from './peer-bridge.ts';
import { collectCrossProviderScrubEnvKeys } from './env-scrub.ts';
import { WarmRpcPool } from './warm-pool.ts';
import {
  FileStreamTailer,
  ZerogrokdClient,
  mapDaemonTelemetryToRunTelemetry,
  normalizeDaemonHandoff,
  resolveZerogrokdBinary,
  rewriteArgsForCowSandbox,
  wrapWorkerWithFifoTee,
  type ZerogrokdCoordinatorEvent,
  type ZerogrokdRunRow,
} from './zerogrokd-client.ts';

export { isProcessAlive } from '../shared/run-liveness.ts';

export const MAX_MCP_OUTPUT_BYTES = 900 * 1024;
const LIVE_PERSIST_INTERVAL_MS = 5_000;
const DAEMON_IDLE_FALLBACK_GRACE_MS = 15_000;
const MAX_PROGRESS_CHARS = 240;
const MAX_STDERR_TAIL_CHARS = 2_048;
// 16 MiB line limit aligned with zerogrokd ByteLineScanner (eliminates 64 KiB silent drops).
const MAX_STDOUT_LINE_BUF = 16 * 1024 * 1024;
const RELOAD_CANCEL_REASON = 'Execution cancelled due to ZeroGrok runtime reload.';
const CROSS_PROCESS_POLL_MS = 500;
const EVENTS_WAIT_SLICE_MS = 25_000;
const INHERITED_PEER_ENV_KEYS = [
  'ZEROGROK_PEER_CLI',
  'ZEROGROK_NODE_BIN',
  'ZEROGROK_PARENT_RUN_ID',
  'ZEROGROK_ROOT_RUN_ID',
  'ZEROGROK_CONVERSATION_ID',
  'ZEROGROK_CALLER_BOT_ID',
  'ZEROGROK_CALL_DEPTH',
  'ZEROGROK_CALL_CHAIN',
  'ZEROGROK_BRIDGE_URL',
  'ZEROGROK_BRIDGE_TOKEN',
  'ZEROGROK_BRIDGE_TIMEOUT_SEC',
] as const;

function resolveEffectiveSeatbeltProfile(bot: BotConfig): SeatbeltProfile {
  if (bot.seatbeltProfile) return bot.seatbeltProfile;
  const raw = process.env.ZEROGROK_SEATBELT_MODE?.trim().toLowerCase();
  if (raw === 'read_only' || raw === 'readonly') return 'read_only';
  if (raw === 'workspace_write' || raw === 'workspace') return 'workspace_write';
  if (raw === 'auto') {
    return bot.permissionMode === 'chat' || bot.permissionMode === 'plan' || bot.permissionMode === 'ask'
      ? 'read_only'
      : bot.permissionMode === 'agent'
        ? 'workspace_write'
        : 'off';
  }
  return 'off';
}

function supportsMcpBridge(adapter: { mcpBridgeModes?: readonly PermissionMode[] } | undefined, bot: BotConfig): boolean {
  if (!adapter) return false;
  if (adapter.mcpBridgeModes?.includes(bot.permissionMode)) return true;
  return bot.agent === 'antigravity' && bot.useAcp === true && bot.permissionMode !== 'chat';
}

function assembleExecutionContext(
  staticSections: ReadonlyArray<string | undefined>,
  dynamicSections: ReadonlyArray<string | undefined>,
): string {
  // Place static ZeroGrok protocol sections before per-run dynamic context to maximize prompt prefix caching.
  return [...staticSections, ...dynamicSections]
    .map((s) => s?.trim())
    .filter((s): s is string => Boolean(s))
    .join('\n\n');
}

function buildWorkerEnvWithScrubbing(opts: {
  bot: BotConfig;
  peerEnv?: Record<string, string>;
  specEnv?: Record<string, string>;
  specUnsetEnv?: readonly string[];
}): { env: Record<string, string>; unsetEnv: string[] } {
  const env: Record<string, string> = {
    ZEROGROK_CHILD_RUN: '1',
    ...(opts.peerEnv ?? {}),
    ...(opts.specEnv ?? {}),
  };
  const unsetSet = new Set<string>(opts.specUnsetEnv ?? []);
  for (const key of INHERITED_PEER_ENV_KEYS) {
    if (!(key in env)) {
      unsetSet.add(key);
    }
  }
  for (const key of collectCrossProviderScrubEnvKeys({
    agent: opts.bot.agent,
    model: opts.bot.model,
    cliCommand: opts.bot.cliCommand,
    sourceEnv: process.env,
    explicitEnvKeys: Object.keys(env),
  })) {
    unsetSet.add(key);
  }
  return { env, unsetEnv: Array.from(unsetSet) };
}

export type BotRouterErrorCode =
  | 'busy'
  | 'multi_model_task_mismatch'
  | 'active_children_pending'
  | 'parent_run_inactive'
  | 'plugin_disabled'
  | 'settings_unavailable'
  | 'runtime_reloading'
  | 'bot_not_found'
  | 'bot_disabled'
  | 'adapter_not_found'
  | 'invalid_cwd'
  | 'invalid_timeout'
  | 'peer_cycle_detected'
  | 'peer_depth_exceeded'
  | 'peer_not_allowed'
  | 'context_too_large'
  | 'run_not_found'
  | 'run_still_running'
  | 'hot_swap_failed'
  | 'peer_hot_swap_forbidden'
  | 'zerogrokd_required'
  | 'invalid_request';

export class BotRouterError extends Error {
  readonly code: BotRouterErrorCode;

  constructor(code: BotRouterErrorCode, message: string) {
    super(message);
    this.name = 'BotRouterError';
    this.code = code;
  }
}

export function pluginDispatchError(settings: PluginSettings): BotRouterError | undefined {
  if (settings.settingsError) return new BotRouterError('settings_unavailable', settings.settingsError);
  if (!settings.pluginEnabled) return new BotRouterError('plugin_disabled', 'ZeroGrok plugin is disabled.');
  return undefined;
}

export interface DispatchRequest {
  botId: string;
  task: string;
  cwd?: string;
  context?: string;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  waitMs?: number;
  signal?: AbortSignal;
  parentRunId?: string;
  syncPeerCall?: boolean;
  rootRunId?: string;
  conversationId?: string;
  callerBotId?: string;
  callDepth?: number;
  callChain?: string[];
  fromRunIds?: string[];
  allowPeerCalls?: boolean;
  enableMcpBridge?: boolean;
  requireActiveBridgeParent?: boolean;
  retriedFromRunId?: string;
  isolationMode?: IsolationMode;
  slotId?: string;
  writeScopeGlobs?: string[];
  forbiddenPatterns?: string[];
  objectiveGates?: unknown[];
  requireMcpHandoff?: boolean;
  dependsOnSlots?: string[];
  supervision?: 'one_for_one' | 'rest_for_one';
  maxEpochs?: number;
  modelProfile?: BotModelProfile;
  multiModelGroupId?: string;
  multiModelTaskHash?: string;
  skipMerge?: boolean;
  preAdmittedRecord?: BotRunRecord;
  _triedFallbackBotIds?: string[];
  _fallbackCandidateIds?: string[];
  _fallbackMaxPermissionMode?: PermissionMode;
  _initialConvCancelEpoch?: number;
}

export interface DispatchResponse {
  isError: boolean;
  result: BotDispatchResult;
}

function probeAgySessionDbSig(homeDir: string, conversationId: string): string | undefined {
  if (!/^[a-zA-Z0-9._-]{4,128}$/.test(conversationId)) return undefined;
  const cliRoot = path.join(homeDir, '.gemini', 'antigravity-cli');
  const candidates = [
    path.join(cliRoot, 'conversations', `${conversationId}.db`),
    path.join(cliRoot, 'conversations', `${conversationId}.db-wal`),
    path.join(cliRoot, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl'),
  ];
  let found = false;
  const parts: string[] = [];
  for (const filePath of candidates) {
    try {
      const st = statSync(filePath);
      found = true;
      parts.push(`${st.mtimeMs}:${st.size}`);
    } catch {
      parts.push('0');
    }
  }
  return found ? parts.join('|') : undefined;
}

function clipProgressText(text: string, maxChars = MAX_PROGRESS_CHARS): string {
  const normalized = stripAnsi(text).replace(/\s+/g, ' ').trim();
  if (!normalized) return '';
  return normalized.length <= maxChars ? normalized : `${normalized.slice(0, maxChars - 3)}...`;
}

function isRecord(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function extractFirstTextSnippet(content: unknown): string {
  if (typeof content === 'string') return clipProgressText(content);
  if (!Array.isArray(content)) return '';
  for (let i = content.length - 1; i >= 0; i -= 1) {
    const item = content[i];
    if (isRecord(item) && typeof item.text === 'string' && item.text.trim()) {
      return clipProgressText(item.text);
    }
  }
  return '';
}

function extractCursorProgressArgs(source: Record<string, unknown>): unknown {
  if (isRecord(source.tool_call)) {
    const keys = Object.keys(source.tool_call);
    const callKey = keys.find((k) => k.endsWith('ToolCall') || k.endsWith('_tool_call')) ?? keys[0];
    if (callKey && isRecord(source.tool_call[callKey]) && source.tool_call[callKey].args !== undefined) {
      return source.tool_call[callKey].args;
    }
    if (source.tool_call.args !== undefined) return source.tool_call.args;
  }
  return source.args ?? source.arguments ?? source.input;
}

function formatProgressTool(prefix: 'tool' | 'tool_done', name: string, detailSource?: unknown, title?: string): string {
  const cleanName = clipProgressText(name || 'tool', 80) || 'tool';
  const rawDetail = detailSource !== undefined ? summarizeToolAction(cleanName, detailSource, title ? { title } : undefined) : undefined;
  const detail = rawDetail ? clipProgressText(rawDetail, 140) : '';
  return detail
    ? clipProgressText(`${prefix}:${cleanName}: ${detail}`, MAX_PROGRESS_CHARS)
    : `${prefix}:${cleanName}`;
}

export function summarizeStreamEvent(
  rawLine: string,
  prevProgress?: string,
): string | undefined {
  const clean = stripAnsi(rawLine).trim();
  if (!clean) return undefined;

  if (!clean.startsWith('{')) {
    return clipProgressText(clean);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(clean);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;

  const type = typeof parsed.type === 'string' ? parsed.type : '';
  if (type === 'error' || parsed.isError === true) {
    const errObj = isRecord(parsed.error) ? parsed.error : undefined;
    const msg =
      (typeof parsed.message === 'string' && parsed.message) ||
      (errObj && typeof errObj.message === 'string' && errObj.message) ||
      (typeof parsed.error === 'string' && parsed.error) ||
      extractFirstTextSnippet(isRecord(parsed.result) ? parsed.result.content : parsed.result) ||
      clean;
    const snippet = clipProgressText(msg);
    return snippet ? `error: ${snippet}` : undefined;
  }

  if (type === 'tool_execution_start' || type === 'tool_call') {
    const name =
      (typeof parsed.toolName === 'string' && parsed.toolName) ||
      (typeof parsed.name === 'string' && parsed.name) ||
      (isRecord(parsed.tool_call) ? Object.keys(parsed.tool_call)[0]?.replace(/ToolCall$/, '') : undefined) ||
      'tool';
    const detailInput = type === 'tool_call' ? extractCursorProgressArgs(parsed) : (parsed.args ?? parsed.arguments ?? parsed.input);
    return formatProgressTool('tool', name, detailInput);
  }
  if (type === 'tool_execution_end') {
    const name =
      (typeof parsed.toolName === 'string' && parsed.toolName) ||
      (typeof parsed.name === 'string' && parsed.name) ||
      'tool';
    return formatProgressTool('tool_done', name, parsed.args ?? parsed.arguments ?? parsed.input);
  }

  if ((type === 'item.started' || type === 'item.completed') && isRecord(parsed.item)) {
    const item = parsed.item;
    const itemType = typeof item.type === 'string' ? item.type : '';
    const itemName =
      (typeof item.name === 'string' && item.name) ||
      (typeof item.tool === 'string' && item.tool) ||
      itemType;
    if (itemType === 'command_execution' || itemType === 'tool_call' || itemType === 'mcp_tool_call') {
      const codexDetail = item.command ?? item.arguments ?? item.input ?? (item.changes ? { changes: item.changes } : undefined) ?? item.query ?? item.path;
      return formatProgressTool(type === 'item.started' ? 'tool' : 'tool_done', itemName || 'tool', codexDetail);
    }
    if (typeof item.text === 'string' && item.text.trim()) {
      return clipProgressText(item.text);
    }
  }

  if (parsed.event === 'step_update' && isRecord(parsed.step_update)) {
    const su = parsed.step_update;
    if (su.step_type === 'tool') {
      const toolName =
        (typeof su.tool_name === 'string' && su.tool_name.trim()) ||
        (isRecord(su.tool_info) && typeof su.tool_info.name === 'string' && su.tool_info.name.trim()) ||
        'tool';
      const prefix = su.state === 'DONE' || su.state === 'ERROR' ? 'tool_done' : 'tool';
      const toolInfo = isRecord(su.tool_info) ? su.tool_info : undefined;
      const params = toolInfo ? (toolInfo.parameters ?? toolInfo.arguments ?? toolInfo.input) : undefined;
      const title = toolInfo && typeof toolInfo.title === 'string' ? toolInfo.title : undefined;
      return formatProgressTool(prefix, toolName, params, title);
    }
  }

  if (type === 'message_update' && isRecord(parsed.assistantMessageEvent)) {
    const ame = parsed.assistantMessageEvent;
    const ameType = typeof ame.type === 'string' ? ame.type : '';
    if (ameType === 'thinking_start' || ameType === 'thinking_delta') {
      return 'thinking...';
    }
    if (ameType === 'toolcall_start' || ameType === 'toolcall_delta') {
      return 'preparing tool call...';
    }
    if ((ameType === 'text_delta' || ameType === 'text_end') && typeof ame.content === 'string') {
      return clipProgressText(ame.content) || prevProgress;
    }
    if (ameType === 'text_delta' && typeof ame.delta === 'string') {
      const d = clipProgressText(ame.delta);
      if (d && d.length >= 24) return d;
      return prevProgress ?? 'generating response...';
    }
  }

  if (type === 'message_end' && isRecord(parsed.message)) {
    const msg = parsed.message;
    if (msg.stopReason === 'error' && typeof msg.errorMessage === 'string') {
      return `error: ${clipProgressText(msg.errorMessage)}`;
    }
    const snippet = extractFirstTextSnippet(msg.content);
    if (snippet) return snippet;
  }

  if ((type === 'assistant' || type === 'result' || type === 'text') && isRecord(parsed.message)) {
    const snippet = extractFirstTextSnippet(parsed.message.content);
    if (snippet) return snippet;
  }

  if (typeof parsed.result === 'string' && parsed.result.trim()) {
    return clipProgressText(parsed.result);
  }
  if (typeof parsed.text === 'string' && parsed.text.trim()) {
    return clipProgressText(parsed.text);
  }

  if (type && !prevProgress) {
    return `event:${clipProgressText(type, 80)}`;
  }
  return undefined;
}

interface ActiveRunEntry {
  runId: string;
  botId: string;
  agent: AgentType;
  parentRunId?: string;
  rootRunId?: string;
  conversationId?: string;
  cwd: string;
  startedMs: number;
  lastActivityMs: number;
  extraChildWaitMs: number;
  childWaitHoldSinceMs?: number;
  pid?: number;
  lastProgress?: string;
  recentStderr?: string;
  flushStderr?: () => Promise<void>;
  telemetry: RunTelemetryAccumulator;
  eventWriteChain: Promise<void>;
  submittedHandoff?: HandoffEnvelope;
  finishing?: true;
  controller: AbortController;
  cancellationWarning?: string;
  cancel: (reason: 'caller' | 'shutdown' | 'reload', cascade?: boolean) => boolean;
  done: Promise<BotRunRecord>;
  slotId?: string;
  slotEpoch?: number;
  daemonRunId?: string;
  daemonStatus?: ZerogrokdRunRow['status'];
  daemonError?: string;
  isolationMode?: IsolationMode;
  mergeStatus?: MergeStatus;
  supersededByRunId?: string;
  hotSwapping?: boolean;
  daemonTelemetry?: RunTelemetry;
  daemonWaitAbort?: AbortController;
  baseContextForSwap?: string;
  diffPatchPath?: string;
  changedFiles?: string[];
  modelProfileKey?: string;
  multiModelGroupId?: string;
  multiModelTaskHash?: string;
}

function resolveMaxPeerCallDepth(): number {
  const raw = process.env.ZEROGROK_MAX_CALL_DEPTH?.trim();
  if (!raw) return DEFAULT_MAX_PEER_CALL_DEPTH;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed)) return DEFAULT_MAX_PEER_CALL_DEPTH;
  return Math.max(1, Math.min(MAX_ALLOWED_PEER_CALL_DEPTH, parsed));
}

export function resolvePeerCliPath(): string {
  const rawModuleFile = fileURLToPath(import.meta.url);
  let moduleFile = rawModuleFile;
  try {
    moduleFile = realpathSync(rawModuleFile);
  } catch {
    // Keep original path when realpath fails.
  }
  const moduleDir = path.dirname(moduleFile);
  const candidates = [
    path.resolve(moduleDir, '../cli/peer.mjs'),
    path.resolve(moduleDir, '../../dist/cli/peer.mjs'),
    path.resolve(moduleDir, '../cli/peer.ts'),
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[1];
}

export function resolveAllowedPeers(
  callerBot: BotConfig,
  allBots: readonly BotConfig[],
  excludedIds: readonly string[],
): BotConfig[] {
  if (callerBot.permissionMode === 'chat') return [];
  const excluded = new Set(excludedIds);
  const candidates = allBots.filter((b) => b.enabled && !excluded.has(b.id));
  if (callerBot.permissionMode === 'plan' || callerBot.permissionMode === 'ask') {
    if (!callerBot.allowedPeerIds || callerBot.allowedPeerIds.length === 0) return [];
    const allow = new Set(callerBot.allowedPeerIds);
    return candidates.filter((b) => allow.has(b.id));
  }
  if (callerBot.allowedPeerIds !== undefined) {
    const allow = new Set(callerBot.allowedPeerIds);
    return candidates.filter((b) => allow.has(b.id));
  }
  return candidates;
}

function formatPeerRosterLines(peers: readonly BotConfig[]): string[] {
  return [...peers]
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    .map((peer) => {
      const promptSnippet = peer.routingPrompt.replace(/\s+/g, ' ').trim().slice(0, 80);
      const extraNote = peer.extraModels?.length
        ? ` | models: ${resolveBotModelProfiles(peer).map(formatModelProfileLabel).join(', ')}`
        : '';
      return `- ${peer.id} | ${peer.name} (${peer.agent}:${peer.permissionMode})${extraNote} | ${promptSnippet}`;
    });
}

function assertValidSyncWaitMs(waitMs: number): void {
  if (!Number.isInteger(waitMs) || waitMs < MIN_SYNC_WAIT_MS || waitMs > MAX_SYNC_WAIT_MS) {
    throw new BotRouterError(
      'invalid_timeout',
      `waitMs must be an integer between ${MIN_SYNC_WAIT_MS} and ${MAX_SYNC_WAIT_MS}`,
    );
  }
}

function buildPeerDispatchBase(
  binding: BridgeRunBinding,
  peerReq: {
    botId: string;
    task: string;
    cwd?: string;
    context?: string;
    fromRunIds?: string[];
    timeoutMs?: number;
    idleTimeoutMs?: number;
    multiModel?: boolean;
    models?: string[];
  },
  opts: { waitMs: number; syncPeerCall?: boolean; signal?: AbortSignal },
): DispatchRequest {
  if (peerReq.context && peerReq.context.length > MAX_PEER_CONTEXT_CHARS) {
    throw new BotRouterError(
      'context_too_large',
      `Peer context length ${peerReq.context.length} exceeds ${MAX_PEER_CONTEXT_CHARS} chars`,
    );
  }
  if (peerReq.multiModel === false && peerReq.models !== undefined) {
    throw new BotRouterError('invalid_request', 'models cannot be provided when multiModel is false.');
  }
  return {
    botId: peerReq.botId,
    task: peerReq.task,
    cwd: peerReq.cwd?.trim() || binding.cwd,
    context: peerReq.context,
    fromRunIds: peerReq.fromRunIds,
    timeoutMs: peerReq.timeoutMs,
    idleTimeoutMs: peerReq.idleTimeoutMs,
    waitMs: opts.waitMs,
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.syncPeerCall ? { syncPeerCall: true } : {}),
    parentRunId: binding.runId,
    requireActiveBridgeParent: true,
    rootRunId: binding.rootRunId,
    ...(binding.conversationId ? { conversationId: binding.conversationId } : {}),
    callerBotId: binding.botId,
    callDepth: binding.callDepth + 1,
    callChain: binding.callChain,
  };
}

function buildMcpBridgeContext(
  peers: readonly BotConfig[],
  callerBotId: string,
  allowedToolNames: readonly string[],
): string {
  const lines = [
    '[ZeroGrok MCP Collaboration]',
    `Running as "${callerBotId}". ZeroGrok MCP ("zerogrok") tools: ${allowedToolNames.join(', ')}.`,
  ];
  if (allowedToolNames.includes('peer_call')) {
    lines.push(
      'Prefer peer_dispatch + peer_wait for parallel delegation (collect via peer_wait before submit_handoff), peer_call/peer_batch for sync calls, peer_read for logs, peer_hot_swap to recover failed children (after 1x engine retry). Up to 5 concurrent primary-model instances/bot; multiModel=true (or models=[...]) ONLY for important tasks on the exact same task. Omit timeoutMs unless a hard deadline is needed (0 = unlimited, 300s idle watchdog).',
    );
    if (peers.length > 0) {
      lines.push('Permitted peers:', ...formatPeerRosterLines(peers));
    }
  }
  return lines.join('\n');
}

function buildPeerRosterContext(
  peers: readonly BotConfig[],
  callerBotId: string,
  cwd: string,
): string {
  return [
    '[ZeroGrok Peer Bots]',
    `Running as "${callerBotId}". Shell peer CLI ("$ZEROGROK_NODE_BIN" "$ZEROGROK_PEER_CLI"):`,
    '- list | read --run-id <id> [--offset 0 --limit 4000] | wait [--run-id <id>] [--mode all|any] [--wait-ms <ms>]',
    `- call|dispatch --bot <id> --cwd ${JSON.stringify(cwd)} --task "<task>" [--from-run <id>] | batch --spec-file <path> [--cwd <dir>]`,
    '- hot-swap --run-id <failedId> [--bot <fallbackId>] [--task "<revised>"] --progress-summary "<summary>" [--inherit-sandbox true|false]',
    'On failure/timeout (after 1x engine retry), inspect failureReport and run hot-swap with --progress-summary (keeps CoW edits & child links) or re-dispatch with --from-run. Up to 5 concurrent primary-model runs/bot; --multi-model/--model ONLY on the same important task.',
    'Available peers:',
    ...formatPeerRosterLines(peers),
  ].join('\n');
}

function resolveCanonicalCwd(cwd: string): string {
  try {
    return realpathSync(cwd);
  } catch {
    return path.resolve(cwd);
  }
}

export function computeMultiModelTaskHash(
  cwd: string,
  task: string,
  context?: string,
  fromRunIds?: readonly string[],
): string {
  const canonical = resolveCanonicalCwd(cwd);
  const sortedFrom = Array.from(
    new Set((fromRunIds ?? []).map((id) => id.trim()).filter(Boolean)),
  ).sort();
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([canonical, task.trim(), (context ?? '').trim(), sortedFrom]))
    .digest('hex');
}

function resolveProfileForRun(
  bot: BotConfig,
  sourceRun: Pick<BotRunRecord, 'agent' | 'modelProfileKey' | 'telemetry'>,
): BotModelProfile {
  const configured = resolveBotModelProfiles(bot);
  if (sourceRun.modelProfileKey) {
    const exact = configured.find((p) => modelProfileKey(p) === sourceRun.modelProfileKey);
    if (exact) return exact;
  }
  const reqModel = sourceRun.telemetry?.requestedModel?.trim();
  const reqEffort = sourceRun.telemetry?.requestedReasoningEffort?.trim();
  const byMeta = configured.find(
    (p) =>
      p.agent === sourceRun.agent &&
      (p.model?.trim() || undefined) === (reqModel || undefined) &&
      (p.reasoningEffort?.trim() || undefined) === (reqEffort || undefined),
  );
  if (byMeta) return byMeta;
  return {
    agent: sourceRun.agent,
    ...(reqModel ? { model: reqModel } : {}),
    ...(reqEffort ? { reasoningEffort: reqEffort } : {}),
  };
}

function capPeerCallMultiModelPayload(result: PeerCallBridgeResult, maxBytes: number): PeerCallBridgeResult {
  const sizeOf = (v: PeerCallBridgeResult) => Buffer.byteLength(JSON.stringify(v), 'utf8');
  if (sizeOf(result) <= maxBytes || !result.runs) return result;
  let runs = result.runs.map((item) => ({
    ...item,
    ...(item.handoff
      ? {
          handoff: {
            ...item.handoff,
            summary: truncateUtf8(item.handoff.summary, 900),
            evidence: item.handoff.evidence.slice(0, 3).map((e) => truncateUtf8(e, 140)),
            artifacts: item.handoff.artifacts.slice(0, 4),
            ...(item.handoff.openIssues ? { openIssues: item.handoff.openIssues.slice(0, 2) } : {}),
          },
        }
      : {}),
    ...(item.error ? { error: truncateUtf8(item.error, 240) } : {}),
    ...(item.changedFiles ? { changedFiles: item.changedFiles.slice(0, 12) } : {}),
  }));
  let candidate: PeerCallBridgeResult = { ...result, runs };
  if (sizeOf(candidate) <= maxBytes) return candidate;

  for (const summaryCap of [400, 180, 80]) {
    runs = runs.map((item) => ({
      ...item,
      ...(item.handoff
        ? {
            handoff: {
              ...item.handoff,
              summary: truncateUtf8(item.handoff.summary, summaryCap),
              evidence: [],
              artifacts: item.handoff.artifacts.slice(0, 2),
              openIssues: undefined,
            },
          }
        : {}),
      failureReport: undefined,
      changedFiles: undefined,
    }));
    candidate = { ...candidate, runs };
    if (sizeOf(candidate) <= maxBytes) return candidate;
  }

  // Stage 2: strip artifact notes, clamp unblock/error, drop artifacts/outputRef, and shrink summaries strictly under maxBytes.
  runs = runs.map((item) => ({
    ...item,
    ...(item.handoff
      ? {
          handoff: {
            ...item.handoff,
            artifacts: item.handoff.artifacts.map(({ path: p, kind }) => ({ path: p, kind })),
          },
        }
      : {}),
  }));
  candidate = { ...candidate, runs };
  if (sizeOf(candidate) <= maxBytes) return candidate;

  runs = runs.map((item) => ({
    ...item,
    ...(item.handoff
      ? {
          handoff: {
            ...item.handoff,
            ...(item.handoff.unblock ? { unblock: truncateUtf8(item.handoff.unblock, 120) } : {}),
          },
        }
      : {}),
    ...(item.error ? { error: truncateUtf8(item.error, 120) } : {}),
  }));
  candidate = { ...candidate, runs };
  if (sizeOf(candidate) <= maxBytes) return candidate;

  runs = runs.map((item) => ({
    ...item,
    ...(item.handoff ? { handoff: { ...item.handoff, artifacts: [] } } : {}),
  }));
  candidate = { ...candidate, runs };
  if (sizeOf(candidate) <= maxBytes) return candidate;

  runs = runs.map((item) => {
    const next = { ...item };
    delete next.outputRef;
    return next;
  });
  candidate = { ...candidate, runs };
  if (sizeOf(candidate) <= maxBytes) return candidate;

  for (const [sumCap, msgCap] of [
    [40, 48],
    [20, 0],
  ] as const) {
    runs = runs.map((item) => {
      const next = { ...item };
      if (msgCap === 0) {
        delete next.error;
      } else if (next.error) {
        next.error = truncateUtf8(next.error, msgCap);
      }
      if (next.handoff) {
        next.handoff = {
          ...next.handoff,
          summary: truncateUtf8(next.handoff.summary, sumCap),
          ...(msgCap === 0 ? { unblock: undefined } : next.handoff.unblock ? { unblock: truncateUtf8(next.handoff.unblock, msgCap) } : {}),
        };
      }
      return next;
    });
    candidate = { ...candidate, runs };
    if (sizeOf(candidate) <= maxBytes) return candidate;
  }

  runs = runs.map(({ handoff: _h, error: _e, outputRef: _o, failureReport: _f, changedFiles: _c, ...minimal }) => minimal);
  return { ...candidate, runs };
}

function unregisteredHealth(agent: AgentType): HealthStatus {
  const capabilities = Object.fromEntries(
    PERMISSION_MODES.map((mode): [PermissionMode, PermissionCapability] => [
      mode,
      { supported: false, enforcement: 'Adapter not registered' },
    ]),
  ) as Record<PermissionMode, PermissionCapability>;
  return {
    agent,
    installed: false,
    authenticated: false,
    authDetail: 'Adapter not registered',
    capabilities,
  };
}

const DEFAULT_IDLE_WATCHDOG_TICK_MS = 5_000;
const DEFAULT_IDLE_SLEEP_JUMP_THRESHOLD_MS = 15_000;
const DEFAULT_IDLE_POST_WAKE_GRACE_MS = 60_000;
const COORDINATOR_WAKEUP_EVENT_TYPES = new Set([
  'DeliverableReady',
  'SlotAttemptFailed',
  'SlotHotSwapped',
  'EscalationRequired',
]);
const MAX_COORDINATOR_EVENTS_PER_ROOT = 50;
const PERMISSION_RANK: Record<PermissionMode, number> = {
  chat: 0,
  plan: 1,
  ask: 2,
  agent: 3,
  full: 4,
};
const NON_RECOVERABLE_FAILURE_KEYWORDS = [
  'cancelled',
  'canceled',
  'denied',
  'irreversible',
  'escalation',
  'stale_fencing_token',
  'exhausted maxepochs',
  'runtime_reloading',
  'scopeviolation',
  'scope_violation',
  'forbiddenpattern',
  'forbidden_pattern',
  'tokenbudgetexceeded',
  'token_budget_exceeded',
  'token budget exceeded',
  'permission check failed',
  'headless mode cannot prompt',
  'jetski: no output produced',
] as const;
const MISSING_MODEL_FAILURE_PATTERN = /use --list-models|model(?: "[^"]+")? not found|unknown model/i;

async function killProcessGroupWithEscalation(pid: number, graceMs = 400): Promise<void> {
  if (pid <= 1 || pid === process.pid || !isProcessAlive(pid)) return;
  const sendSig = (sig: NodeJS.Signals) => {
    try {
      if (process.platform !== 'win32') process.kill(-pid, sig);
      else process.kill(pid, sig);
    } catch {
      try {
        process.kill(pid, sig);
      } catch {
        // Process may have exited between check and signal.
      }
    }
  };
  sendSig('SIGTERM');
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return;
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 40);
      t.unref();
    });
  }
  if (isProcessAlive(pid)) {
    sendSig('SIGKILL');
  }
}

export class BotRouter {
  private readonly store: BotStore;
  private readonly registry: AdapterRegistry;
  private readonly runner: CommandRunner;
  private readonly postHandoffExitGraceMs: number;
  private readonly codexPostHandoffTelemetryGraceMs: number;
  private readonly idleWatchdogTickMs: number;
  private readonly idleSleepJumpThresholdMs: number;
  private readonly idlePostWakeGraceMs: number;
  private readonly daemonIdleFallbackGraceMs: number;
  private readonly now: () => number;
  private readonly optionsCache = new Map<AgentType, AgentOptionsCatalog>();
  private readonly optionsInFlight = new Map<AgentType, Promise<AgentOptionsCatalog>>();
  private readonly optionsFetchSeq = new Map<AgentType, number>();
  private readonly activeRuns = new Map<string, ActiveRunEntry>();
  private readonly bridge: LocalPeerMcpBridge;
  private readonly pendingStarts = new Set<Promise<void>>();
  private readonly zerogrokd?: ZerogrokdClient;
  private readonly zerogrokdBinaryPath?: string;
  private readonly rootEventWatchers = new Map<string, AbortController>();
  private readonly lastEventCursorByRoot = new Map<string, number>();
  private readonly rootCoordinatorEvents = new Map<string, CoordinatorTreeEvent[]>();
  private readonly rootCoordinatorWaiters = new Map<string, Set<() => void>>();
  private readonly autoRecoveringSlots = new Set<string>();
  private readonly autoRetriedSameBotSlots = new Set<string>();
  private readonly slotSwapMeta = new Map<
    string,
    { baseContext?: string; requireMcpHandoff?: boolean; skipMerge?: boolean; callChain?: string[] }
  >();
  private readonly conversationIndex?: ConversationRunIndex;
  private readonly conversationCancelEpochs = new Map<string, number>();
  private readonly warmPool = new WarmRpcPool();
  private acceptingRuns = true;
  private shutdownPromise?: Promise<void>;

  private cancelActiveDescendants(
    rootParentRunId: string,
    reason: 'caller' | 'shutdown' | 'reload',
  ): void {
    const descendantIds = new Set<string>([rootParentRunId]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const candidate of this.activeRuns.values()) {
        if (!descendantIds.has(candidate.runId) && candidate.parentRunId && descendantIds.has(candidate.parentRunId)) {
          descendantIds.add(candidate.runId);
          grew = true;
        }
      }
    }
    descendantIds.delete(rootParentRunId);
    for (const descId of descendantIds) {
      const desc = this.activeRuns.get(descId);
      if (desc && !desc.controller.signal.aborted) {
        desc.cancel(reason, true);
      }
    }
  }

  private async readRunEventItems(runId: string, limit: number): Promise<RunStreamEvent[]> {
    try {
      const res = await readRunEvents(this.store.dataDir, runId, { limit });
      return res.events;
    } catch {
      return [];
    }
  }

  private recordSlotSwapMeta(
    slotId: string,
    meta: { baseContext?: string; requireMcpHandoff?: boolean; skipMerge?: boolean; callChain?: string[] },
  ): void {
    if (!meta.baseContext && !meta.requireMcpHandoff && !meta.skipMerge && !meta.callChain?.length) return;
    if (this.slotSwapMeta.has(slotId)) {
      this.slotSwapMeta.delete(slotId);
    } else if (this.slotSwapMeta.size >= 500) {
      const oldest = this.slotSwapMeta.keys().next().value;
      if (oldest !== undefined) this.slotSwapMeta.delete(oldest);
    }
    this.slotSwapMeta.set(slotId, meta);
  }

  constructor(deps: {
    store: BotStore;
    registry: AdapterRegistry;
    runner?: CommandRunner;
    postHandoffExitGraceMs?: number;
    codexPostHandoffTelemetryGraceMs?: number;
    idleWatchdogTickMs?: number;
    idleSleepJumpThresholdMs?: number;
    idlePostWakeGraceMs?: number;
    daemonIdleFallbackGraceMs?: number;
    now?: () => number;
    zerogrokd?: ZerogrokdClient | false;
    zerogrokdBin?: string;
    conversationIndex?: ConversationRunIndex;
  }) {
    this.store = deps.store;
    this.registry = deps.registry;
    this.runner = deps.runner ?? defaultCommandRunner;
    this.conversationIndex = deps.conversationIndex;
    this.postHandoffExitGraceMs = deps.postHandoffExitGraceMs ?? POST_HANDOFF_EXIT_GRACE_MS;
    this.codexPostHandoffTelemetryGraceMs =
      deps.codexPostHandoffTelemetryGraceMs ?? CODEX_POST_HANDOFF_TELEMETRY_GRACE_MS;
    this.idleWatchdogTickMs = Math.max(10, deps.idleWatchdogTickMs ?? DEFAULT_IDLE_WATCHDOG_TICK_MS);
    this.idleSleepJumpThresholdMs = Math.max(
      10,
      deps.idleSleepJumpThresholdMs ?? DEFAULT_IDLE_SLEEP_JUMP_THRESHOLD_MS,
    );
    this.idlePostWakeGraceMs = Math.max(10, deps.idlePostWakeGraceMs ?? DEFAULT_IDLE_POST_WAKE_GRACE_MS);
    this.daemonIdleFallbackGraceMs = Math.max(0, deps.daemonIdleFallbackGraceMs ?? DAEMON_IDLE_FALLBACK_GRACE_MS);
    this.now = deps.now ?? Date.now;
    if (deps.zerogrokd instanceof ZerogrokdClient) {
      this.zerogrokd = deps.zerogrokd;
      this.zerogrokdBinaryPath = deps.zerogrokd.binaryPath;
    } else if (deps.zerogrokd !== false && deps.runner === undefined && process.env.ZEROGROKD_DISABLE !== '1') {
      const bin = resolveZerogrokdBinary(deps.zerogrokdBin);
      this.zerogrokdBinaryPath = bin;
      if (bin) {
        this.zerogrokd = new ZerogrokdClient({ binaryPath: bin, dataDir: this.store.dataDir });
      }
    }
    this.bridge = new LocalPeerMcpBridge({
      checkPeerAccess: (binding, botId) => this.validateDispatchAccess(botId, binding.botId),
      listPeers: async (binding) => {
        const disabled = pluginDispatchError(this.store.getPluginSettings());
        if (disabled) return { bots: [], reason: disabled.message, code: disabled.code };
        const allBots = await this.store.listBots();
        const changed = pluginDispatchError(this.store.getPluginSettings());
        if (changed) return { bots: [], reason: changed.message, code: changed.code };
        const callerBot = allBots.find((b) => b.id === binding.botId);
        if (!callerBot?.enabled) return { bots: [], reason: `Caller Bot "${binding.botId}" is unavailable.` };
        const chain = new Set(binding.callChain);
        const bots = resolveAllowedPeers(callerBot, allBots, []).map((b) => ({
          id: b.id,
          name: b.name,
          agent: b.agent,
          ...(b.model ? { model: b.model } : {}),
          ...(b.extraModels?.length
            ? {
                extraModels: b.extraModels.map((m) => formatModelProfileLabel(m)),
                modelCount: 1 + b.extraModels.length,
              }
            : {}),
          permissionMode: b.permissionMode,
          whenToUse: b.routingPrompt.replace(/\s+/g, ' ').trim().slice(0, 80),
          inCallChain: chain.has(b.id),
        }));
        return { bots };
      },
      callPeer: async (binding, peerReq, signal): Promise<PeerCallBridgeResult> => {
        const baseReq = buildPeerDispatchBase(binding, peerReq, { waitMs: MAX_SYNC_WAIT_MS, syncPeerCall: true, signal });
        if (peerReq.multiModel || peerReq.models !== undefined) {
          const multi = await this.dispatchBotMultiModel({
            ...baseReq,
            multiModel: peerReq.multiModel,
            models: peerReq.models,
          });
          const settledItems = await Promise.all(
            multi.result.runs.map(async (item) => {
              const r =
                item.status === 'running'
                  ? await this.waitUntilSettledFollowingEpochs(item.runId, signal)
                  : undefined;
              const rawError = r?.error ?? item.error;
              return {
                runId: r?.runId ?? item.runId,
                agent: r?.agent ?? item.agent,
                ...(item.model ? { model: item.model } : {}),
                modelProfileKey: r?.modelProfileKey ?? item.modelProfileKey,
                status: r?.status ?? item.status,
                durationMs: r?.durationMs ?? item.durationMs,
                ...((r?.handoff ?? item.handoff) ? { handoff: r?.handoff ?? item.handoff } : {}),
                ...((r?.failureReport ?? item.failureReport)
                  ? { failureReport: r?.failureReport ?? item.failureReport }
                  : {}),
                ...((r?.outputRef ?? item.outputRef) ? { outputRef: r?.outputRef ?? item.outputRef } : {}),
                ...((r?.mergeStatus ?? item.mergeStatus) ? { mergeStatus: r?.mergeStatus ?? item.mergeStatus } : {}),
                ...((r?.diffPatchPath ?? item.diffPatchPath)
                  ? { diffPatchPath: r?.diffPatchPath ?? item.diffPatchPath }
                  : {}),
                ...((r?.changedFiles ?? item.changedFiles)
                  ? { changedFiles: r?.changedFiles ?? item.changedFiles }
                  : {}),
                ...(rawError ? { error: truncateUtf8(rawError, 600) } : {}),
              };
            }),
          );
          const allDone = settledItems.every((r) => r.status === 'completed');
          const allDenied = settledItems.every((r) => r.status === 'denied');
          const allTimedOut = settledItems.every((r) => r.status === 'timeout');
          const allCancelled = settledItems.every((r) => r.status === 'cancelled');
          const overallStatus: BotRunStatus = allDone
            ? 'completed'
            : allDenied
              ? 'denied'
              : allTimedOut
                ? 'timeout'
                : allCancelled
                  ? 'cancelled'
                  : 'failed';
          const totalDurationMs = settledItems.reduce((acc, r) => Math.max(acc, r.durationMs), 0);
          return capPeerCallMultiModelPayload(
            {
              runId: settledItems[0]?.runId ?? '',
              botId: multi.result.botId,
              status: overallStatus,
              durationMs: totalDurationMs,
              multiModel: true,
              multiModelGroupId: multi.result.multiModelGroupId,
              runIds: settledItems.map((r) => r.runId),
              runs: settledItems,
            },
            PEER_RESULT_MAX_BYTES,
          );
        }

        const dispatchRes = await this.dispatchBot(baseReq);

        const finalRec =
          dispatchRes.result.status === 'running'
            ? await this.waitUntilSettledFollowingEpochs(dispatchRes.result.runId, signal)
            : undefined;

        const resolvedRunId = finalRec?.runId ?? dispatchRes.result.runId;
        const resolvedBotId = finalRec?.botId ?? dispatchRes.result.botId;
        const status = finalRec?.status ?? dispatchRes.result.status;
        const durationMs = finalRec?.durationMs ?? dispatchRes.result.durationMs;
        const handoff = finalRec?.handoff ?? dispatchRes.result.handoff;
        const failureReport = finalRec?.failureReport ?? dispatchRes.result.failureReport;
        const outputRef = finalRec?.outputRef ?? dispatchRes.result.outputRef;
        const slotId = finalRec?.slotId ?? dispatchRes.result.slotId;
        const slotEpoch = finalRec?.slotEpoch ?? dispatchRes.result.slotEpoch;
        const rawError = finalRec?.error ?? dispatchRes.result.error;
        const error = rawError ? truncateUtf8(rawError, 600) : undefined;
        return {
          runId: resolvedRunId,
          botId: resolvedBotId,
          status,
          durationMs,
          ...(resolvedRunId !== dispatchRes.result.runId ? { recoveredFromRunId: dispatchRes.result.runId } : {}),
          ...(handoff ? { handoff } : {}),
          ...(failureReport ? { failureReport } : {}),
          ...(outputRef ? { outputRef } : {}),
          ...(slotId ? { slotId } : {}),
          ...(slotEpoch !== undefined ? { slotEpoch } : {}),
          ...(error ? { error } : {}),
        };
      },
      // Non-blocking peer delegation: spawns the child run with waitMs=0 so single-request HTTP closure never aborts it.
      dispatchPeer: async (binding, peerReq): Promise<PeerDispatchBridgeResult> => {
        const baseReq = buildPeerDispatchBase(binding, peerReq, { waitMs: 0 });
        if (peerReq.multiModel || peerReq.models !== undefined) {
          const { result: multi } = await this.dispatchBotMultiModel({
            ...baseReq,
            multiModel: peerReq.multiModel,
            models: peerReq.models,
          });
          const startedAt = new Date().toISOString();
          return {
            runId: multi.runIds[0] ?? '',
            botId: multi.botId,
            agent: multi.runs[0]?.agent ?? 'antigravity',
            permissionMode: multi.permissionMode,
            status: multi.status,
            startedAt,
            multiModel: true,
            multiModelGroupId: multi.multiModelGroupId,
            runIds: multi.runIds,
            runs: multi.runs.map((r) => ({
              runId: r.runId,
              agent: r.agent,
              ...(r.model ? { model: r.model } : {}),
              modelProfileKey: r.modelProfileKey,
              status: r.status,
              startedAt,
            })),
          };
        }
        const { result } = await this.dispatchBot(baseReq);
        const active = this.activeRuns.get(result.runId);
        const stored = active ? undefined : await this.store.getRun(result.runId);
        const startedAt = active
          ? new Date(active.startedMs).toISOString()
          : stored?.startedAt ?? new Date().toISOString();
        return {
          runId: result.runId,
          botId: result.botId,
          agent: result.agent,
          permissionMode: result.permissionMode,
          status: result.status,
          startedAt,
        };
      },
      // Batch/selective wait for previously dispatched peer runs; remains available even after plugin/bot disable so in-flight trees can settle.
      waitPeers: async (binding, waitReq, signal): Promise<PeerWaitBridgeResult> => {
        const mode = waitReq.mode ?? 'all';
        const waitBudgetMs = waitReq.waitMs ?? 0;
        if (!Number.isInteger(waitBudgetMs) || waitBudgetMs < 0 || waitBudgetMs > 3_600_000) {
          throw new BotRouterError(
            'invalid_timeout',
            'waitMs must be 0 (wait until settled) or an integer between 1 and 3600000',
          );
        }

        let targetIds: string[];
        if (waitReq.runIds && waitReq.runIds.length > 0) {
          targetIds = Array.from(new Set(waitReq.runIds.map((id) => id.trim()).filter(Boolean)));
          for (const id of targetIds) {
            const run = await this.store.getRun(id);
            if (!run) {
              throw new Error(`Run "${id}" was not found`);
            }
            const targetRoot = run.rootRunId ?? run.runId;
            if (targetRoot !== binding.rootRunId && run.runId !== binding.rootRunId) {
              throw new Error(`Run "${id}" is outside the active call tree`);
            }
          }
        } else {
          const allRuns = await this.store.listRuns();
          const childRuns = allRuns
            .filter((r) => r.parentRunId === binding.runId && !r.supersededByRunId)
            .sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.runId.localeCompare(b.runId));
          targetIds = childRuns.map((r) => r.runId);
        }

        if (targetIds.length === 0) {
          return {
            settled: true,
            summary: { total: 0, running: 0, completed: 0, failed: 0, blocked: 0 },
            results: [],
          };
        }

        // A run is settled only when its persisted/reconciled status leaves 'running', has not been
        // superseded by a newer epoch, and is not mid-hot-swap.
        const isTerminal = (r: BotRunRecord) =>
          r.status !== 'running' &&
          !r.supersededByRunId &&
          !this.activeRuns.get(r.runId)?.hotSwapping;
        const collectSnapshots = async (): Promise<Array<{ requestedRunId: string; record: BotRunRecord }>> => {
          const out: Array<{ requestedRunId: string; record: BotRunRecord }> = [];
          for (const id of targetIds) {
            const latest = await this.resolveLatestEpochRun(id);
            if (!latest) {
              throw new Error(`Run "${id}" was not found`);
            }
            out.push({ requestedRunId: id, record: await this.enrichRun(latest) });
          }
          return out;
        };

        const deadline = waitBudgetMs > 0 ? Date.now() + waitBudgetMs : Number.POSITIVE_INFINITY;
        let snapshots = await collectSnapshots();
        const omittedRunIds = !waitReq.runIds || waitReq.runIds.length === 0;
        const initialRunningIds = new Set(
          snapshots.filter((s) => !isTerminal(s.record)).map((s) => s.requestedRunId),
        );

        const checkSatisfied = (snaps: readonly { requestedRunId: string; record: BotRunRecord }[]) => {
          if (mode === 'any') {
            if (omittedRunIds && initialRunningIds.size > 0) {
              return snaps.some((s) => initialRunningIds.has(s.requestedRunId) && isTerminal(s.record));
            }
            return snaps.some((s) => isTerminal(s.record));
          }
          return snaps.every((s) => isTerminal(s.record));
        };

        while (!checkSatisfied(snapshots) && !signal.aborted && Date.now() < deadline) {
          const runningSnaps = snapshots
            .map((s) => s.record)
            .filter((r) => !isTerminal(r));
          const runningIds = runningSnaps.map((r) => r.runId);
          const donePromises = runningIds
            .map((id) => this.activeRuns.get(id)?.done)
            .filter((p): p is Promise<BotRunRecord> => Boolean(p));
          const daemonSlots = this.zerogrokd
            ? runningSnaps.map((r) => r.slotId).filter((s): s is string => Boolean(s))
            : [];
          const hasCrossProcWithoutDaemon = runningSnaps.some(
            (r) => !this.activeRuns.has(r.runId) && !(this.zerogrokd && r.slotId),
          );
          const defaultSlice = hasCrossProcWithoutDaemon ? CROSS_PROCESS_POLL_MS : EVENTS_WAIT_SLICE_MS;
          const sliceMs = Number.isFinite(deadline)
            ? Math.min(defaultSlice, Math.max(1, deadline - Date.now()))
            : defaultSlice;

          const sliceAc = new AbortController();
          await new Promise<void>((resolve) => {
            let done = false;
            let t: NodeJS.Timeout | undefined;
            let onAbort: (() => void) | undefined;
            let treeWaiterSet: Set<() => void> | undefined;
            let stopRunsWatch: (() => void) | undefined;
            const onTreeMilestone = () => finishWait();
            const finishWait = () => {
              if (done) return;
              done = true;
              if (t) clearTimeout(t);
              stopRunsWatch?.();
              sliceAc.abort();
              if (treeWaiterSet) {
                treeWaiterSet.delete(onTreeMilestone);
                if (treeWaiterSet.size === 0) {
                  this.rootCoordinatorWaiters.delete(binding.rootRunId);
                }
              }
              if (onAbort && signal) signal.removeEventListener('abort', onAbort);
              resolve();
            };
            t = setTimeout(finishWait, sliceMs);
            t.unref();
            treeWaiterSet = this.rootCoordinatorWaiters.get(binding.rootRunId);
            if (!treeWaiterSet) {
              treeWaiterSet = new Set();
              this.rootCoordinatorWaiters.set(binding.rootRunId, treeWaiterSet);
            }
            treeWaiterSet.add(onTreeMilestone);
            if (hasCrossProcWithoutDaemon) {
              stopRunsWatch = this.watchStoreRuns(finishWait);
              // Close missed-event window between pre-loop collectSnapshots and fs.watch registration.
              void collectSnapshots().then((fresh) => {
                if (!done && checkSatisfied(fresh)) finishWait();
              }, () => {});
            }
            if (signal) {
              if (signal.aborted) {
                finishWait();
                return;
              }
              onAbort = finishWait;
              signal.addEventListener('abort', onAbort, { once: true });
            }
            for (const p of donePromises) {
              void p.then(finishWait, finishWait);
            }
            if (this.zerogrokd && daemonSlots.length > 0) {
              const afterEventId = this.lastEventCursorByRoot.get(binding.rootRunId) ?? 0;
              void this.zerogrokd
                .waitForEvents(
                  { afterEventId, rootRunId: binding.rootRunId, waitMs: sliceMs },
                  sliceAc.signal,
                )
                .then((res) => {
                  if (res.nextCursor > afterEventId) {
                    this.lastEventCursorByRoot.set(binding.rootRunId, res.nextCursor);
                  }
                  finishWait();
                })
                .catch(() => {});
              for (const slotId of daemonSlots) {
                void this.zerogrokd.waitSlot(slotId, sliceAc.signal).then(finishWait, () => {});
              }
            }
          });
          snapshots = await collectSnapshots();
        }

        const settled = checkSatisfied(snapshots);
        const results: PeerWaitItemResult[] = snapshots.map(({ requestedRunId, record: r }) => {
          const recovered = r.runId !== requestedRunId ? { recoveredFromRunId: requestedRunId } : {};
          if (!isTerminal(r)) {
            return {
              runId: r.runId,
              botId: r.botId,
              status: 'running',
              durationMs: r.durationMs ?? 0,
              alive: r.alive ?? true,
              ...recovered,
              ...(r.idleMs !== undefined ? { idleMs: r.idleMs } : {}),
              ...(r.lastProgress ? { lastProgress: r.lastProgress } : {}),
            };
          }
          return {
            runId: r.runId,
            botId: r.botId,
            agent: r.agent,
            ...(r.modelProfileKey ? { modelProfileKey: r.modelProfileKey } : {}),
            status: r.status,
            durationMs: r.durationMs ?? 0,
            ...recovered,
            ...(r.handoff ? { handoff: r.handoff } : {}),
            ...(r.failureReport ? { failureReport: r.failureReport } : {}),
            ...(r.outputRef ? { outputRef: r.outputRef } : {}),
            ...(r.slotId ? { slotId: r.slotId } : {}),
            ...(r.slotEpoch !== undefined ? { slotEpoch: r.slotEpoch } : {}),
            ...(r.mergeStatus ? { mergeStatus: r.mergeStatus } : {}),
            ...(r.diffPatchPath ? { diffPatchPath: r.diffPatchPath } : {}),
            ...(r.changedFiles ? { changedFiles: r.changedFiles } : {}),
            ...(r.error ? { error: truncateUtf8(r.error, 600) } : {}),
          };
        });

        let running = 0;
        let completed = 0;
        let blocked = 0;
        for (const item of results) {
          if (item.status === 'running') running += 1;
          else if (item.status === 'completed') completed += 1;
          else if (item.status === 'denied') blocked += 1;
        }
        const failed = results.length - running - completed - blocked;

        return capPeerWaitPayload(
          {
            settled,
            summary: { total: results.length, running, completed, failed, blocked },
            results,
          },
          PEER_RESULT_MAX_BYTES,
        );
      },
      readOutput: async (binding, readReq) => {
        const slice = await this.readRunOutput(readReq.runId, {
          offset: readReq.offset,
          limit: readReq.limit,
          scopeRootRunId: binding.rootRunId,
        });
        const targetId = readReq.runId.trim();
        if (targetId && targetId !== binding.runId) {
          await this.store
            .updateRun(binding.runId, {}, (current) => {
              const existing = current.peerReadRunIds ?? [];
              if (existing.includes(targetId) || existing.length >= 16) return undefined;
              return { peerReadRunIds: [...existing, targetId] };
            })
            .catch(() => undefined);
        }
        return slice;
      },
      hotSwapPeer: async (binding, swapReq, signal): Promise<PeerHotSwapBridgeResult> => {
        const callerEntry = this.activeRuns.get(binding.runId);
        if (!callerEntry || callerEntry.supersededByRunId || callerEntry.finishing) {
          throw new BotRouterError(
            'parent_run_inactive',
            `Caller run "${binding.runId}" is no longer active; cannot hot-swap peers.`,
          );
        }
        let sourceRun: BotRunRecord | undefined;
        if (swapReq.runId?.trim()) {
          sourceRun = await this.resolveLatestEpochRun(swapReq.runId.trim());
        } else if (swapReq.slotId?.trim()) {
          const all = await this.store.listRuns({ limit: 200 });
          const cleanSlot = swapReq.slotId.trim();
          const matched =
            all.find((r) => r.slotId === cleanSlot && !r.supersededByRunId) ??
            all.find((r) => r.slotId === cleanSlot);
          if (matched) {
            sourceRun = await this.resolveLatestEpochRun(matched.runId);
          }
        }
        if (!sourceRun) {
          throw new BotRouterError(
            'run_not_found',
            `Target run or slot "${swapReq.runId ?? swapReq.slotId ?? ''}" was not found.`,
          );
        }
        if (sourceRun.runId === binding.runId) {
          throw new BotRouterError('peer_hot_swap_forbidden', 'Cannot hot-swap your own run.');
        }
        const targetRoot = sourceRun.rootRunId ?? sourceRun.runId;
        if (targetRoot !== binding.rootRunId || sourceRun.parentRunId !== binding.runId) {
          throw new BotRouterError(
            'peer_hot_swap_forbidden',
            `Run "${sourceRun.runId}" is not a direct child of caller "${binding.runId}" within the active call tree.`,
          );
        }
        const resolvedSwapSlot =
          swapReq.slotId !== undefined ? swapReq.slotId.trim() : undefined;
        if (resolvedSwapSlot !== undefined && resolvedSwapSlot !== sourceRun.slotId) {
          throw new BotRouterError(
            'invalid_request',
            `slotId "${resolvedSwapSlot}" does not match run "${sourceRun.runId}" slot "${sourceRun.slotId ?? 'none'}".`,
          );
        }
        const targetBotId = swapReq.newBotId?.trim() || sourceRun.botId;
        if (binding.callChain.includes(targetBotId)) {
          throw new BotRouterError(
            'peer_cycle_detected',
            `Peer call cycle detected: "${targetBotId}" is already in active call chain (${binding.callChain.join(' -> ')}).`,
          );
        }
        const { bot: targetBot } = await this.validateDispatchAccess(targetBotId, binding.botId);
        if (PERMISSION_RANK[targetBot.permissionMode] > PERMISSION_RANK[sourceRun.permissionMode]) {
          throw new BotRouterError(
            'peer_hot_swap_forbidden',
            `Cannot escalate permission from "${sourceRun.permissionMode}" to "${targetBot.permissionMode}" via peer_hot_swap.`,
          );
        }

        const waitMs = swapReq.waitMs ?? MAX_SYNC_WAIT_MS;
        const swapRes = await this.hotSwapSlot({
          slotId: sourceRun.slotId,
          runId: sourceRun.runId,
          newBotId: targetBot.id,
          revisedTask: swapReq.revisedTask,
          progressSummary: swapReq.progressSummary,
          inheritPriorSandbox: swapReq.inheritPriorSandbox,
          reason: swapReq.reason ?? 'peer_hot_swap',
          callerCallChain: binding.callChain,
          waitMs,
          signal,
        });
        const newRun = await this.store.getRun(swapRes.newRunId).catch(() => undefined);
        return {
          slotId: swapRes.slotId,
          epoch: swapRes.epoch,
          oldRunId: swapRes.oldRunId,
          newRunId: swapRes.newRunId,
          botId: swapRes.botId,
          botName: swapRes.botName,
          status: newRun?.status ?? swapRes.status,
          ...(newRun?.durationMs !== undefined ? { durationMs: newRun.durationMs } : {}),
          ...(newRun?.handoff ? { handoff: newRun.handoff } : {}),
          ...((newRun?.failureReport ?? swapRes.failureReport)
            ? { failureReport: newRun?.failureReport ?? swapRes.failureReport }
            : {}),
          ...(newRun?.outputRef ? { outputRef: newRun.outputRef } : {}),
          ...(newRun?.error ? { error: truncateUtf8(newRun.error, 600) } : {}),
          ...(swapRes.inheritedPriorSandbox !== undefined
            ? { inheritedPriorSandbox: swapRes.inheritedPriorSandbox }
            : {}),
          ...(swapRes.inheritedChangedFiles ? { inheritedChangedFiles: swapRes.inheritedChangedFiles } : {}),
          ...(swapRes.relinkedChildRunIds ? { relinkedChildRunIds: swapRes.relinkedChildRunIds } : {}),
        };
      },
    });
  }

  private requireDispatchAccess(
    botId: string,
    callerBotId: string | undefined,
    bots: BotConfig[],
    settings: PluginSettings,
  ): BotConfig {
    const disabled = pluginDispatchError(settings);
    if (disabled) throw disabled;
    if (!this.acceptingRuns) throw new BotRouterError('runtime_reloading', 'ZeroGrok runtime is reloading.');
    const bot = bots.find((b) => b.id === botId);
    if (!bot) throw new BotRouterError('bot_not_found', `Bot "${botId}" was not found`);
    if (!bot.enabled) throw new BotRouterError('bot_disabled', `Bot "${botId}" is disabled`);
    if (callerBotId) {
      const caller = bots.find((b) => b.id === callerBotId);
      if (!caller) throw new BotRouterError('bot_not_found', `Caller Bot "${callerBotId}" was not found`);
      if (!caller.enabled) throw new BotRouterError('bot_disabled', `Caller Bot "${callerBotId}" is disabled`);
      if (!resolveAllowedPeers(caller, [bot], []).length) {
        throw new BotRouterError('peer_not_allowed', `Bot "${callerBotId}" (${caller.permissionMode}) is not allowed to call "${botId}".`);
      }
    }
    return bot;
  }

  private async validateDispatchAccess(botId: string, callerBotId?: string) {
    const disabled = pluginDispatchError(this.store.getPluginSettings());
    if (disabled) throw disabled;
    const bots = await this.store.listBots();
    const bot = this.requireDispatchAccess(botId, callerBotId, bots, this.store.getPluginSettings());
    return { bot, bots };
  }

  private isZerogrokdEligible(adapter: { agent: AgentType }, requestedIsolation?: IsolationMode): boolean {
    if (!this.zerogrokd) return false;
    return requestedIsolation !== undefined || BUILTIN_AGENT_ADAPTERS.has(adapter as never);
  }

  private resolveIsolationMode(permissionMode: PermissionMode, requested?: IsolationMode): IsolationMode {
    if (requested) return requested;
    return permissionMode === 'agent' || permissionMode === 'full' ? 'cow' : 'readonly';
  }

  private ensureRootEventWatcher(rootRunId: string): void {
    const daemon = this.zerogrokd;
    if (!daemon || !this.acceptingRuns || this.rootEventWatchers.has(rootRunId)) return;
    const watcherAc = new AbortController();
    this.rootEventWatchers.set(rootRunId, watcherAc);

    void (async () => {
      try {
        while (this.acceptingRuns && !watcherAc.signal.aborted) {
          const hasActiveInRoot = Array.from(this.activeRuns.values()).some(
            (e) => (e.rootRunId ?? e.runId) === rootRunId && e.daemonRunId !== undefined,
          );
          if (!hasActiveInRoot) break;

          const afterEventId = this.lastEventCursorByRoot.get(rootRunId) ?? 0;
          const res = await daemon
            .waitForEvents({ afterEventId, rootRunId, waitMs: EVENTS_WAIT_SLICE_MS }, watcherAc.signal)
            .catch(() => undefined);
          if (!res || watcherAc.signal.aborted) break;
          if (res.nextCursor > afterEventId) {
            this.lastEventCursorByRoot.set(rootRunId, res.nextCursor);
          }
          if (res.events.length > 0) {
            await this.applyDaemonEvents(rootRunId, res.events);
          }
        }
      } finally {
        if (this.rootEventWatchers.get(rootRunId) === watcherAc) {
          this.rootEventWatchers.delete(rootRunId);
        }
      }
    })();
  }

  private async applyDaemonEvents(
    rootRunId: string,
    events: readonly ZerogrokdCoordinatorEvent[],
  ): Promise<void> {
    const byDaemonId = new Map<string, ActiveRunEntry>();
    for (const active of this.activeRuns.values()) {
      if (active.daemonRunId) byDaemonId.set(active.daemonRunId, active);
    }
    let storedByDaemonId: Map<string, BotRunRecord> | undefined;
    const lookupStoredByDaemonId = async (daemonRunId: string): Promise<BotRunRecord | undefined> => {
      if (!storedByDaemonId) {
        const recent = await this.store.listRuns({ limit: 200 }).catch(() => []);
        storedByDaemonId = new Map();
        for (const r of recent) {
          if (r.daemonRunId) storedByDaemonId.set(r.daemonRunId, r);
        }
      }
      return storedByDaemonId.get(daemonRunId);
    };

    const failedTargets = new Set<ActiveRunEntry>();
    const autoRecoverCandidates: Array<{
      target: ActiveRunEntry;
      ev: ZerogrokdCoordinatorEvent;
      coordEvent?: CoordinatorTreeEvent;
    }> = [];
    const pendingDeliverables: Array<{ coordEvent: CoordinatorTreeEvent; target?: ActiveRunEntry }> = [];
    const pendingFailedEvents: Array<{ coordEvent: CoordinatorTreeEvent; target?: ActiveRunEntry }> = [];
    let hasNewMilestone = false;

    for (const ev of events) {
      const target =
        byDaemonId.get(ev.runId) ??
        Array.from(this.activeRuns.values()).find(
          (a) => (a.rootRunId ?? a.runId) === rootRunId && (!ev.slotId || a.slotId === ev.slotId),
        );
      const isErr =
        ev.eventType === 'ScopeViolation' ||
        ev.eventType === 'ThrashDetected' ||
        ev.eventType === 'ContractGateFailed' ||
        ev.eventType === 'SlotAttemptFailed' ||
        ev.eventType === 'EscalationRequired' ||
        ev.eventType === 'RunIntercepted';

      if (target) {
        target.lastActivityMs = Math.max(target.lastActivityMs, ev.atMs || Date.now());
        target.lastProgress = clipProgressText(`[${ev.eventType}] ${ev.summary}`);
        const text = `[${ev.eventType}] ${ev.summary}`;
        const streamEv = target.telemetry.recordExternalEvent(
          isErr ? 'error' : 'message',
          text,
          new Date(ev.atMs || Date.now()).toISOString(),
          isErr,
        );
        target.eventWriteChain = target.eventWriteChain
          .then(() => appendRunEvents(this.store.dataDir, target.runId, [streamEv]))
          .catch(() => {});
      }

      let willTryRecover = false;
      if (
        ev.eventType === 'SlotAttemptFailed' &&
        target &&
        target.daemonRunId === ev.runId &&
        !target.supersededByRunId &&
        !target.hotSwapping
      ) {
        willTryRecover = Boolean(
          target.slotId &&
            !this.autoRecoveringSlots.has(target.slotId) &&
            this.isAutoRecoverableFailure(ev),
        );
      }

      let createdCoordEvent: CoordinatorTreeEvent | undefined;
      if (COORDINATOR_WAKEUP_EVENT_TYPES.has(ev.eventType)) {
        const storedMatch = target ? undefined : await lookupStoredByDaemonId(ev.runId);
        const payloadObj =
          ev.payload && typeof ev.payload === 'object' ? (ev.payload as Record<string, unknown>) : undefined;
        const epoch = typeof payloadObj?.epoch === 'number' ? payloadObj.epoch : undefined;
        const maxEpochs = typeof payloadObj?.maxEpochs === 'number' ? payloadObj.maxEpochs : undefined;
        const handoff =
          ev.eventType === 'DeliverableReady' &&
          payloadObj?.handoff &&
          typeof payloadObj.handoff === 'object'
            ? normalizeDaemonHandoff(payloadObj.handoff as Parameters<typeof normalizeDaemonHandoff>[0])
            : undefined;
        const mappedRunId =
          (target?.daemonRunId === ev.runId ? target.runId : undefined) ??
          storedMatch?.runId ??
          target?.runId ??
          ev.runId;
        const resolvedBotName =
          (ev as { botName?: string }).botName ??
          storedMatch?.botName ??
          target?.botId ??
          ev.botId;
        let liveFailureReport = storedMatch?.failureReport;
        if (!liveFailureReport && (ev.eventType === 'SlotAttemptFailed' || ev.eventType === 'EscalationRequired') && target) {
          const recentEvs = await this.readRunEventItems(target.runId, 100);
          liveFailureReport = buildFailureReport({
            status: 'failed',
            errorText: ev.summary,
            stderr: target.recentStderr,
            telemetry: target.daemonTelemetry ?? target.telemetry.snapshot(),
            events: recentEvs,
            lastProgress: target.lastProgress,
            attemptEpoch: epoch ?? target.slotEpoch,
            maxEpochs,
          });
        }
        const coordEvent: CoordinatorTreeEvent = {
          eventId: ev.eventId,
          eventType: ev.eventType,
          runId: mappedRunId,
          daemonRunId: ev.runId,
          ...(ev.slotId ? { slotId: ev.slotId } : {}),
          botId: ev.botId,
          botName: resolvedBotName,
          summary: ev.summary,
          atMs: ev.atMs || Date.now(),
          isError: isErr,
          ...(epoch !== undefined ? { epoch } : {}),
          ...(handoff ? { handoff } : {}),
          ...(liveFailureReport ? { failureReport: liveFailureReport } : {}),
        };
        createdCoordEvent = coordEvent;
        if (ev.eventType === 'DeliverableReady') {
          pendingDeliverables.push({
            coordEvent,
            ...(target && target.daemonRunId === ev.runId ? { target } : {}),
          });
        } else if (!willTryRecover && (ev.eventType === 'SlotAttemptFailed' || ev.eventType === 'EscalationRequired') && target && target.daemonRunId === ev.runId) {
          pendingFailedEvents.push({ coordEvent, target });
        } else if (!willTryRecover && this.recordCoordinatorEvent(rootRunId, coordEvent)) {
          hasNewMilestone = true;
        }
      }

      if (
        ev.eventType === 'SlotAttemptFailed' &&
        target &&
        target.daemonRunId === ev.runId &&
        !target.supersededByRunId &&
        !target.hotSwapping
      ) {
        if (willTryRecover && target.slotId) {
          this.autoRecoveringSlots.add(target.slotId);
          target.hotSwapping = true;
          autoRecoverCandidates.push({ target, ev, coordEvent: createdCoordEvent });
        } else {
          failedTargets.add(target);
        }
      }
    }

    await this.syncDagTelemetryForRoot(rootRunId).catch(() => {});
    for (const target of failedTargets) {
      if (!target.supersededByRunId && !target.hotSwapping) {
        target.daemonWaitAbort?.abort();
      }
    }
    for (const { target, ev, coordEvent } of autoRecoverCandidates) {
      void this.tryAutoRecoverSlot(target, ev, coordEvent);
    }
    if (pendingFailedEvents.length > 0) {
      const resolvedFailedByRunId = new Map<string, BotRunRecord>();
      await Promise.all(
        pendingFailedEvents
          .map((item) => item.target)
          .filter((t): t is ActiveRunEntry => Boolean(t))
          .map(async (t) => {
            const doneRec = await Promise.race([
              t.done.catch(() => undefined),
              new Promise<undefined>((resolve) => {
                const timer = setTimeout(() => resolve(undefined), 1_500);
                timer.unref();
              }),
            ]);
            if (doneRec) resolvedFailedByRunId.set(t.runId, doneRec);
          }),
      );
      for (const { coordEvent } of pendingFailedEvents) {
        const resolved =
          resolvedFailedByRunId.get(coordEvent.runId) ??
          (await this.store.getRun(coordEvent.runId).catch(() => undefined));
        if (resolved?.failureReport) {
          coordEvent.failureReport = resolved.failureReport;
        }
        if (this.recordCoordinatorEvent(rootRunId, coordEvent)) {
          hasNewMilestone = true;
        }
      }
    }
    if (pendingDeliverables.length > 0) {
      const resolvedByRunId = new Map<string, BotRunRecord>();
      await Promise.all(
        pendingDeliverables
          .map((item) => item.target)
          .filter((t): t is ActiveRunEntry => Boolean(t))
          .map(async (t) => {
            const doneRec = await Promise.race([
              t.done.catch(() => undefined),
              new Promise<undefined>((resolve) => {
                const timer = setTimeout(() => resolve(undefined), 1_500);
                timer.unref();
              }),
            ]);
            if (doneRec) resolvedByRunId.set(t.runId, doneRec);
          }),
      );
      for (const { coordEvent } of pendingDeliverables) {
        if (!coordEvent.handoff) {
          const resolved =
            resolvedByRunId.get(coordEvent.runId) ??
            (await this.store.getRun(coordEvent.runId).catch(() => undefined));
          if (resolved?.handoff) {
            coordEvent.handoff = resolved.handoff;
          }
        }
        if (this.recordCoordinatorEvent(rootRunId, coordEvent)) {
          hasNewMilestone = true;
        }
      }
    }
    if (hasNewMilestone) {
      this.notifyCoordinatorWaiters(rootRunId);
    }
  }

  private isAutoRecoverableFailure(ev: ZerogrokdCoordinatorEvent): boolean {
    const payloadObj =
      ev.payload && typeof ev.payload === 'object' ? (ev.payload as Record<string, unknown>) : undefined;
    const epoch = typeof payloadObj?.epoch === 'number' ? payloadObj.epoch : undefined;
    const maxEpochs = typeof payloadObj?.maxEpochs === 'number' ? payloadObj.maxEpochs : undefined;
    if (epoch !== undefined && maxEpochs !== undefined && epoch >= maxEpochs) {
      return false;
    }
    const lower = ev.summary.toLowerCase();
    return !NON_RECOVERABLE_FAILURE_KEYWORDS.some((kw) => lower.includes(kw));
  }

  private selectEligibleFallbackBot(params: {
    candidateIds: readonly string[];
    triedBotIds: ReadonlySet<string>;
    sourceBot: BotConfig | undefined;
    bots: BotConfig[];
    callerBotId: string | undefined;
    settings: PluginSettings;
    requireMcpHandoff: boolean;
    callChain?: readonly string[];
  }): BotConfig | undefined {
    const { candidateIds, triedBotIds, sourceBot, bots, callerBotId, settings, requireMcpHandoff, callChain } = params;
    if (!sourceBot) return undefined;
    for (const candId of candidateIds) {
      if (triedBotIds.has(candId)) continue;
      if (callChain?.includes(candId)) continue;
      const cand = bots.find((b) => b.id === candId && b.enabled);
      if (!cand) continue;
      if (PERMISSION_RANK[cand.permissionMode] > PERMISSION_RANK[sourceBot.permissionMode]) continue;
      if (requireMcpHandoff && !supportsMcpBridge(this.registry.get(cand.agent), cand)) continue;
      try {
        this.requireDispatchAccess(candId, callerBotId, bots, settings);
      } catch {
        continue;
      }
      return cand;
    }
    return undefined;
  }

  private async waitUntilSettledFollowingEpochs(
    initialRunId: string,
    signal: AbortSignal,
  ): Promise<BotRunRecord | undefined> {
    let trackedRunId = initialRunId;
    let current = await this.waitForRun(trackedRunId, MAX_SYNC_WAIT_MS, signal);
    while (current && !signal.aborted) {
      if (current.supersededByRunId) {
        const latest = await this.resolveLatestEpochRun(current.runId);
        if (latest && latest.runId !== current.runId) {
          trackedRunId = latest.runId;
          current = await this.enrichRun(latest);
          continue;
        }
      }
      if (current.status !== 'running' && !this.activeRuns.get(current.runId)?.hotSwapping) {
        break;
      }
      current = await this.waitForRun(trackedRunId, MAX_SYNC_WAIT_MS, signal);
    }
    if (signal.aborted && (!current || current.status === 'running')) {
      this.activeRuns.get(trackedRunId)?.cancel('caller');
      current = await this.waitForRun(trackedRunId, 2_000).catch(() => current);
    }
    return current;
  }

  private recordAutoRetriedSameBotSlot(slotId: string): void {
    if (this.autoRetriedSameBotSlots.has(slotId)) {
      this.autoRetriedSameBotSlots.delete(slotId);
    } else if (this.autoRetriedSameBotSlots.size >= 500) {
      const oldest = this.autoRetriedSameBotSlots.keys().next().value;
      if (oldest !== undefined) this.autoRetriedSameBotSlots.delete(oldest);
    }
    this.autoRetriedSameBotSlots.add(slotId);
  }

  private async tryAutoRecoverSlot(
    target: ActiveRunEntry,
    ev: ZerogrokdCoordinatorEvent,
    coordEvent?: CoordinatorTreeEvent,
  ): Promise<void> {
    const slotId = target.slotId;
    const rootRunId = target.rootRunId ?? target.runId;
    const finishWithoutRecover = async () => {
      target.hotSwapping = false;
      if (!target.supersededByRunId) {
        target.daemonWaitAbort?.abort();
      }
      const doneRec = await Promise.race([
        target.done.catch(() => undefined),
        new Promise<undefined>((resolve) => {
          const t = setTimeout(() => resolve(undefined), 1_500);
          t.unref();
        }),
      ]);
      if (coordEvent) {
        if (doneRec?.failureReport) {
          coordEvent.failureReport = doneRec.failureReport;
        }
        this.recordCoordinatorEvent(rootRunId, coordEvent);
      }
      this.notifyCoordinatorWaiters(rootRunId);
    };
    if (!slotId) {
      await finishWithoutRecover();
      return;
    }
    const convId = target.conversationId?.trim();
    const cancelEpochAtStart = convId ? (this.conversationCancelEpochs.get(convId) ?? 0) : 0;
    const isCancelledMidRecover = () =>
      target.controller.signal.aborted ||
      Boolean(convId && (this.conversationCancelEpochs.get(convId) ?? 0) !== cancelEpochAtStart);
    try {
      if (!this.acceptingRuns || target.supersededByRunId || isCancelledMidRecover()) {
        if (!target.supersededByRunId) target.hotSwapping = false;
        return;
      }
      await target.flushStderr?.().catch(() => {});
      if (!target.recentStderr) {
        await new Promise((r) => setTimeout(r, 30));
        await target.flushStderr?.().catch(() => {});
      }
      const [sourceRun, bots, allRuns, recentEvs] = await Promise.all([
        this.store.getRun(target.runId),
        this.store.listBots(),
        this.store.listRuns({ limit: 200 }),
        this.readRunEventItems(target.runId, 150),
      ]);
      const sourceConvId = convId || sourceRun?.conversationId?.trim();
      const cancelledNow =
        isCancelledMidRecover() ||
        Boolean(sourceConvId && !convId && (this.conversationCancelEpochs.get(sourceConvId) ?? 0) > 0);
      if (!this.acceptingRuns || !sourceRun || sourceRun.supersededByRunId || target.supersededByRunId || cancelledNow) {
        if (!target.supersededByRunId) target.hotSwapping = false;
        return;
      }
      const slotRuns = allRuns
        .filter((r) => r.slotId === slotId)
        .sort((a, b) => (a.slotEpoch ?? 1) - (b.slotEpoch ?? 1) || a.startedAt.localeCompare(b.startedAt));
      const triedBotIds = new Set(slotRuns.map((r) => r.botId));
      triedBotIds.add(sourceRun.botId);

      const payloadObj =
        ev.payload && typeof ev.payload === 'object' ? (ev.payload as Record<string, unknown>) : undefined;
      const attemptEpoch =
        typeof payloadObj?.epoch === 'number' ? payloadObj.epoch : (sourceRun.slotEpoch ?? target.slotEpoch ?? 1);
      const maxEpochs = typeof payloadObj?.maxEpochs === 'number' ? payloadObj.maxEpochs : undefined;

      const liveFailureReport = buildFailureReport({
        status: 'failed',
        errorText: ev.summary,
        stderr: target.recentStderr,
        rawOutput: sourceRun.output,
        telemetry: target.daemonTelemetry ?? target.telemetry.snapshot(),
        events: recentEvs,
        lastProgress: target.lastProgress,
        attemptEpoch,
        maxEpochs,
      });
      if (coordEvent) {
        coordEvent.failureReport = liveFailureReport;
      }

      const sourceBot = bots.find((b) => b.id === sourceRun.botId);
      const initialEpochBot = slotRuns[0] ? bots.find((b) => b.id === slotRuns[0].botId) : undefined;
      const candidateIds = Array.from(
        new Set([...(sourceBot?.fallbackBotIds ?? []), ...(initialEpochBot?.fallbackBotIds ?? [])]),
      );

      const settings = this.store.getPluginSettings();
      const slotMeta = this.slotSwapMeta.get(slotId);
      const slotRequireMcpHandoff = Boolean(slotMeta?.requireMcpHandoff);
      const ancestorChain = slotMeta?.callChain ?? (sourceRun.callerBotId ? [sourceRun.callerBotId] : []);
      let swapReason = 'auto_recover_fallback';
      let chosenBot = this.selectEligibleFallbackBot({
        candidateIds,
        triedBotIds,
        sourceBot,
        bots,
        callerBotId: sourceRun.callerBotId,
        settings,
        requireMcpHandoff: slotRequireMcpHandoff,
        callChain: ancestorChain,
      });

      // Option B: When no explicit fallbackBotIds were configured, attempt strictly 1x silent same-bot
      // epoch+1 recovery on epoch 1 if the failure category is same-bot recoverable; never override
      // explicit fallbackBotIds when all fallbacks were rejected by permission/security guards.
      if (
        !chosenBot &&
        candidateIds.length === 0 &&
        slotRuns.length === 1 &&
        attemptEpoch === 1 &&
        !this.autoRetriedSameBotSlots.has(slotId) &&
        !MISSING_MODEL_FAILURE_PATTERN.test(ev.summary) &&
        isSameBotRecoverableCategory(liveFailureReport.category) &&
        sourceBot?.enabled
      ) {
        try {
          this.requireDispatchAccess(sourceBot.id, sourceRun.callerBotId, bots, settings);
          this.recordAutoRetriedSameBotSlot(slotId);
          chosenBot = sourceBot;
          swapReason = 'auto_recover_same_bot';
        } catch {
          // Access blocked; do not auto-retry.
        }
      }

      if (!chosenBot || isCancelledMidRecover()) {
        if (isCancelledMidRecover()) {
          if (!target.supersededByRunId) target.hotSwapping = false;
          return;
        }
        await finishWithoutRecover();
        return;
      }

      await this.hotSwapSlot({
        slotId,
        runId: target.runId,
        newBotId: chosenBot.id,
        reason: swapReason,
        priorFailureReport: liveFailureReport,
        waitMs: 0,
      });
      if (coordEvent) {
        this.recordCoordinatorEvent(rootRunId, coordEvent);
      }
      this.notifyCoordinatorWaiters(rootRunId);
    } catch {
      await finishWithoutRecover();
    } finally {
      this.autoRecoveringSlots.delete(slotId);
    }
  }

  private recordCoordinatorEvent(rootRunId: string, event: CoordinatorTreeEvent): boolean {
    let list = this.rootCoordinatorEvents.get(rootRunId);
    if (!list) {
      list = [];
      this.rootCoordinatorEvents.set(rootRunId, list);
    }
    if (list.some((existing) => existing.eventId === event.eventId)) {
      return false;
    }
    list.push(event);
    if (list.length > MAX_COORDINATOR_EVENTS_PER_ROOT) {
      list.splice(0, list.length - MAX_COORDINATOR_EVENTS_PER_ROOT);
    }
    return true;
  }

  private notifyCoordinatorWaiters(rootRunId: string): void {
    const waiters = this.rootCoordinatorWaiters.get(rootRunId);
    if (!waiters) return;
    for (const cb of Array.from(waiters)) {
      try {
        cb();
      } catch {
        // Ignore individual waiter callback failures.
      }
    }
  }

  getCoordinatorEvents(
    rootRunId: string,
    afterEventId?: number,
  ): { events: CoordinatorTreeEvent[]; lastEventId: number } {
    const list = this.rootCoordinatorEvents.get(rootRunId) ?? [];
    const cursor = afterEventId ?? 0;
    const events = cursor > 0 ? list.filter((ev) => ev.eventId > cursor) : [...list];
    const maxInList = list.length > 0 ? list[list.length - 1].eventId : 0;
    return {
      events,
      lastEventId: Math.max(cursor, maxInList),
    };
  }

  async resolveLatestEpochRun(runId: string): Promise<BotRunRecord | undefined> {
    let current = await this.store.getRun(runId);
    if (!current) return undefined;
    const visited = new Set<string>([current.runId]);
    for (let hop = 0; hop < 16; hop += 1) {
      const nextId = current.supersededByRunId ?? this.activeRuns.get(current.runId)?.supersededByRunId;
      if (!nextId || visited.has(nextId)) break;
      visited.add(nextId);
      const next = await this.store.getRun(nextId);
      if (!next) break;
      current = next;
    }
    return current;
  }

  private async syncDagTelemetryForRoot(rootRunId: string): Promise<Map<string, ZerogrokdRunRow>> {
    const out = new Map<string, ZerogrokdRunRow>();
    if (!this.zerogrokd) return out;
    const dag = await this.zerogrokd.inspectDag(rootRunId);
    for (const row of dag.runs) {
      out.set(row.runId, row);
      for (const active of this.activeRuns.values()) {
        if (active.daemonRunId !== row.runId) continue;
        if (row.pid !== undefined) active.pid = row.pid;
        if (row.mergeStatus) active.mergeStatus = row.mergeStatus;
        if (row.epoch) active.slotEpoch = row.epoch;
        if (row.telemetry) {
          active.daemonTelemetry = mapDaemonTelemetryToRunTelemetry(
            row.telemetry,
            active.agent,
            active.telemetry.snapshot(),
          );
        }
      }
    }
    return out;
  }

  async getDaemonDiagnostics(): Promise<NonNullable<import('../shared/types.ts').DiagnosticsReport['daemon']>> {
    if (!this.zerogrokd) {
      return {
        enabled: false,
        running: false,
        ...(this.zerogrokdBinaryPath ? { binaryPath: this.zerogrokdBinaryPath } : {}),
      };
    }
    const snap = this.zerogrokd.getDiagnosticsSnapshot();
    if (!snap.running) {
      return snap;
    }
    try {
      const ping = await this.zerogrokd.ping({ timeoutMs: 1_000 });
      return {
        ...snap,
        running: true,
        pid: ping.pid,
        version: ping.version,
        dbPath: ping.dbPath,
        sandboxRoot: ping.sandboxRoot,
      };
    } catch (err) {
      return {
        ...snap,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async dispatchBot(req: DispatchRequest): Promise<DispatchResponse> {
    const admission = Promise.withResolvers<void>();
    this.pendingStarts.add(admission.promise);
    const release = () => {
      this.pendingStarts.delete(admission.promise);
      admission.resolve();
    };
    return this.startDispatch(req, release).finally(release);
  }

  async dispatchBotMultiModel(
    req: DispatchRequest & { multiModel?: boolean; models?: string[] },
  ): Promise<{ isError: boolean; result: MultiModelDispatchResult }> {
    const initialRawConvId = req.conversationId?.trim();
    const initialConvCancelEpoch =
      initialRawConvId && isValidConversationId(initialRawConvId)
        ? (this.conversationCancelEpochs.get(initialRawConvId) ?? 0)
        : undefined;
    if (req.multiModel === false && req.models !== undefined) {
      throw new BotRouterError('invalid_request', 'models cannot be provided when multiModel is false.');
    }
    const callerBotId = req.callerBotId?.trim() || undefined;
    const { bot } = await this.validateDispatchAccess(req.botId, callerBotId);
    const selectedProfiles: BotModelProfile[] = (() => {
      if (req.models !== undefined) {
        try {
          return matchBotModelSelectors(bot, req.models);
        } catch (err) {
          throw new BotRouterError('invalid_request', err instanceof Error ? err.message : String(err));
        }
      }
      return resolveBotModelProfiles(bot);
    })();
    if (selectedProfiles.length < 2) {
      throw new BotRouterError(
        'invalid_request',
        `Multi-model execution requires at least 2 distinct configured models on bot "${bot.id}". Configure extraModels first, or omit multiModel for normal single-model execution.`,
      );
    }

    const parentRunId = req.parentRunId?.trim() || undefined;
    const requireActiveParent = () => {
      if (!req.requireActiveBridgeParent) return;
      const parent = parentRunId ? this.activeRuns.get(parentRunId) : undefined;
      if (!parent || parent.finishing || parent.controller.signal.aborted) {
        throw new BotRouterError('parent_run_inactive', 'The parent run is no longer able to start peer tasks.');
      }
    };
    const callDepth = req.callDepth ?? 0;
    const maxCallDepth = resolveMaxPeerCallDepth();
    if (!Number.isInteger(callDepth) || callDepth < 0 || callDepth > maxCallDepth) {
      throw new BotRouterError(
        'peer_depth_exceeded',
        `Peer call depth ${callDepth} exceeds maximum allowed depth (${maxCallDepth})`,
      );
    }
    const callChain = Array.from(new Set((req.callChain ?? []).map((id) => id.trim()).filter(Boolean)));
    if (callerBotId && !callChain.includes(callerBotId)) callChain.push(callerBotId);
    if (callChain.includes(bot.id)) {
      throw new BotRouterError('peer_cycle_detected', `Peer call cycle detected: ${[...callChain, bot.id].join(' -> ')}`);
    }
    const isPeerCall = Boolean(parentRunId || callerBotId || callDepth > 0);
    if (isPeerCall && req.context && req.context.length > MAX_PEER_CONTEXT_CHARS) {
      throw new BotRouterError(
        'context_too_large',
        `Peer context length ${req.context.length} exceeds ${MAX_PEER_CONTEXT_CHARS} chars; pass --from-run <runId> or file paths instead.`,
      );
    }

    const cwd = req.cwd?.trim() ? path.resolve(req.cwd.trim()) : process.cwd();
    try {
      const info = await stat(cwd);
      if (!info.isDirectory()) {
        throw new BotRouterError('invalid_cwd', `Working directory "${cwd}" is not a directory`);
      }
    } catch (err) {
      if (err instanceof BotRouterError) throw err;
      throw new BotRouterError('invalid_cwd', `Working directory "${cwd}" does not exist`);
    }

    const effectiveTimeoutMs = req.timeoutMs ?? bot.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!isValidTimeoutMs(effectiveTimeoutMs)) {
      throw new BotRouterError('invalid_timeout', 'timeoutMs must be 0 (unlimited) or an integer between 1000 and 3600000');
    }
    const effectiveIdleTimeoutMs = req.idleTimeoutMs ?? bot.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    if (!isValidTimeoutMs(effectiveIdleTimeoutMs)) {
      throw new BotRouterError('invalid_timeout', 'idleTimeoutMs must be 0 (disabled) or an integer between 1000 and 3600000');
    }
    const effectiveWaitMs = req.waitMs ?? DEFAULT_SYNC_WAIT_MS;
    if (!Number.isInteger(effectiveWaitMs) || effectiveWaitMs < MIN_SYNC_WAIT_MS || effectiveWaitMs > MAX_SYNC_WAIT_MS) {
      throw new BotRouterError('invalid_timeout', `waitMs must be an integer between ${MIN_SYNC_WAIT_MS} and ${MAX_SYNC_WAIT_MS}`);
    }
    if (!this.acceptingRuns) {
      throw new BotRouterError('runtime_reloading', 'ZeroGrok runtime is reloading.');
    }

    const isWritable = bot.permissionMode === 'agent' || bot.permissionMode === 'full';
    const hasContractGuardrails = Boolean(
      req.writeScopeGlobs?.length ||
        req.forbiddenPatterns?.length ||
        req.objectiveGates?.length ||
        req.dependsOnSlots?.length ||
        req.requireMcpHandoff === true,
    );
    const profileMeta = selectedProfiles.map((profile) => {
      const effectiveConfig = applyModelProfile(bot, profile);
      const adapter = this.registry.get(effectiveConfig.agent);
      if (!adapter) {
        throw new BotRouterError('adapter_not_found', `No adapter registered for agent "${effectiveConfig.agent}"`);
      }
      const useZerogrokd = this.isZerogrokdEligible(adapter, req.isolationMode);
      if (isWritable && !useZerogrokd) {
        throw new BotRouterError(
          'zerogrokd_required',
          `Writable multi-model execution for "${bot.id}" (${effectiveConfig.agent}) requires zerogrokd CoW isolation so workspaces are not auto-merged.`,
        );
      }
      if (!useZerogrokd && hasContractGuardrails) {
        throw new BotRouterError(
          'zerogrokd_required',
          'TaskContract guardrails/gates require zerogrokd daemon, which is unavailable or disabled.',
        );
      }
      const bridgeSupported = supportsMcpBridge(adapter, effectiveConfig) && req.enableMcpBridge !== false;
      if (req.requireMcpHandoff === true && !bridgeSupported) {
        throw new BotRouterError(
          'invalid_request',
          `requireMcpHandoff=true is not supported for ${effectiveConfig.agent}:${bot.permissionMode} (adapter has no MCP bridge in this mode).`,
        );
      }
      const isolationMode = useZerogrokd ? this.resolveIsolationMode(bot.permissionMode, req.isolationMode) : undefined;
      if (isWritable && isolationMode !== 'cow') {
        throw new BotRouterError(
          'invalid_request',
          `Writable multi-model execution with skipMerge=true requires isolationMode="cow" (got "${isolationMode ?? 'none'}").`,
        );
      }
      return { profile, effectiveConfig, isolationMode };
    });

    const rawConvId = req.conversationId?.trim();
    let conversationId = rawConvId && isValidConversationId(rawConvId) ? rawConvId : undefined;
    if (!conversationId && parentRunId) {
      const parentActive = this.activeRuns.get(parentRunId);
      conversationId = parentActive?.conversationId;
      if (!conversationId) {
        const parentStored = await this.store.getRun(parentRunId);
        const parentConv = parentStored?.conversationId?.trim();
        if (parentConv && isValidConversationId(parentConv)) {
          conversationId = parentConv;
        }
      }
    }

    const effectiveConvCancelEpoch =
      initialConvCancelEpoch ??
      (conversationId ? (this.conversationCancelEpochs.get(conversationId) ?? 0) : undefined);
    const isConvCancelled = () =>
      Boolean(
        conversationId &&
          effectiveConvCancelEpoch !== undefined &&
          (this.conversationCancelEpochs.get(conversationId) ?? 0) !== effectiveConvCancelEpoch,
      );
    if (isConvCancelled()) {
      throw new BotRouterError('invalid_request', 'Conversation was cancelled.');
    }

    const multiModelGroupId = crypto.randomUUID();
    const multiModelTaskHash = computeMultiModelTaskHash(cwd, req.task, req.context, req.fromRunIds);
    const rootRunId = req.rootRunId?.trim() || parentRunId || (callDepth > 0 ? crypto.randomUUID() : multiModelGroupId);
    const normalizedFromRunIds = req.fromRunIds?.length
      ? Array.from(new Set(req.fromRunIds.map((id) => id.trim()).filter(Boolean))).slice(0, 6)
      : [];
    const startedAt = new Date().toISOString();
    const initialProject = this.resolveInitialRootProject(parentRunId, conversationId, req.cwd, cwd);

    const candidateRecords: BotRunRecord[] = profileMeta.map(({ profile, effectiveConfig, isolationMode }) => {
      const runId = crypto.randomUUID();
      const profileKey = modelProfileKey(profile);
      const slotId = isolationMode ? `slot-${runId.slice(0, 12)}` : undefined;
      const acc = new RunTelemetryAccumulator({
        runId,
        botId: bot.id,
        botName: bot.name,
        agent: effectiveConfig.agent,
        requestedModel: effectiveConfig.model,
        requestedReasoningEffort: effectiveConfig.reasoningEffort,
        task: req.task,
        startedAt,
      });
      return {
        runId,
        ...(conversationId ? { conversationId } : {}),
        botId: bot.id,
        botName: bot.name,
        agent: effectiveConfig.agent,
        permissionMode: bot.permissionMode,
        cwd,
        ...initialProject,
        task: req.task,
        status: 'running',
        ownerPid: process.pid,
        exitCode: null,
        output: '',
        commandPreview: effectiveConfig.agent,
        enforcementNote: `${effectiveConfig.agent}:${bot.permissionMode}`,
        startedAt,
        lastActivityAt: startedAt,
        telemetry: acc.snapshot(),
        ...(slotId ? { slotId, slotEpoch: 1 } : {}),
        ...(isolationMode ? { isolationMode } : {}),
        ...(parentRunId ? { parentRunId } : {}),
        ...(parentRunId && req.syncPeerCall ? { syncPeerCall: true } : {}),
        rootRunId,
        ...(callerBotId ? { callerBotId } : {}),
        ...(callDepth > 0 || parentRunId ? { callDepth } : {}),
        ...(normalizedFromRunIds.length > 0 ? { fromRunIds: normalizedFromRunIds } : {}),
        ...(req.retriedFromRunId ? { retriedFromRunId: req.retriedFromRunId } : {}),
        multiModelGroupId,
        multiModelTaskHash,
        modelProfileKey: profileKey,
      };
    });

    const admission = Promise.withResolvers<void>();
    this.pendingStarts.add(admission.promise);
    const releaseAdmission = () => {
      if (!this.pendingStarts.has(admission.promise)) return;
      this.pendingStarts.delete(admission.promise);
      admission.resolve();
    };

    let skipMerge: boolean;
    let preflightWarnings: string[];
    let responses: DispatchResponse[];
    try {
      let admittedRecords: BotRunRecord[];
      try {
        admittedRecords = await this.store.appendRunsAtomic(candidateRecords, (bots, settings) => {
          this.requireDispatchAccess(bot.id, callerBotId, bots, settings);
          requireActiveParent();
        });
      } catch (err) {
        if (err instanceof RunAdmissionError) {
          throw new BotRouterError(err.code, err.message);
        }
        throw err;
      }
      if (isConvCancelled()) {
        const cancelledAt = new Date().toISOString();
        await Promise.all(
          admittedRecords.map((rec) =>
            this.store
              .updateRun(rec.runId, {
                status: 'cancelled',
                alive: false,
                finishedAt: cancelledAt,
                error: 'Conversation was cancelled.',
              })
              .catch(() => {}),
          ),
        );
        throw new BotRouterError('invalid_request', 'Conversation was cancelled.');
      }

      skipMerge = isWritable;
      const deadlineMs = Date.now() + effectiveWaitMs;
      preflightWarnings = Array.from(
        new Set(
          profileMeta.flatMap(({ profile, effectiveConfig }) =>
            collectPreflightWarnings(effectiveConfig).map((w) => `[${formatModelProfileLabel(profile)}] ${w}`),
          ),
        ),
      );

      const batchAc = new AbortController();
      const onCallerAbort = () => batchAc.abort(req.signal?.reason);
      if (req.signal) {
        if (req.signal.aborted) {
          batchAc.abort(req.signal.reason);
        } else {
          req.signal.addEventListener('abort', onCallerAbort, { once: true });
        }
      }

      let rootFailure: unknown = null;
      let hasRootFailure = false;
      let settled: PromiseSettledResult<DispatchResponse>[];
      try {
        settled = await Promise.allSettled(
          profileMeta.map(({ profile }, idx) => {
            const remainingWait = effectiveWaitMs === 0 ? 0 : Math.max(0, deadlineMs - Date.now());
            return this.dispatchBot({
              ...req,
              cwd,
              ...(conversationId ? { conversationId } : {}),
              rootRunId,
              waitMs: remainingWait,
              signal: batchAc.signal,
              modelProfile: profile,
              multiModelGroupId,
              multiModelTaskHash,
              skipMerge,
              preAdmittedRecord: admittedRecords[idx],
              _initialConvCancelEpoch: effectiveConvCancelEpoch,
            }).catch((err) => {
              if (!hasRootFailure) {
                hasRootFailure = true;
                rootFailure = err;
                batchAc.abort(err);
              }
              throw err;
            });
          }),
        );
      } finally {
        req.signal?.removeEventListener('abort', onCallerAbort);
      }

      const firstRejected = settled.find((s): s is PromiseRejectedResult => s.status === 'rejected');
      if (firstRejected) {
        const donePromises: Array<Promise<unknown>> = [];
        await Promise.all(
          settled.map(async (s, idx) => {
            const id = admittedRecords[idx].runId;
            const entry = this.activeRuns.get(id);
            if (entry) {
              donePromises.push(entry.done);
              entry.cancel('caller');
            }
            if (s.status === 'rejected') {
              await this.store
                .updateRun(id, {
                  status: 'cancelled',
                  alive: false,
                  finishedAt: new Date().toISOString(),
                  error: s.reason instanceof Error ? s.reason.message : String(s.reason),
                })
                .catch(() => {});
            }
          }),
        );
        if (donePromises.length > 0) {
          await Promise.race([
            Promise.allSettled(donePromises),
            new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 3_000);
              t.unref();
            }),
          ]);
        }
        throw hasRootFailure ? rootFailure : firstRejected.reason;
      }
      responses = settled.map((s) => (s as PromiseFulfilledResult<DispatchResponse>).value);
    } finally {
      releaseAdmission();
    }

    const items: MultiModelRunItem[] = responses.map(({ result }, idx) => {
      const profile = profileMeta[idx].profile;
      const key = result.modelProfileKey ?? modelProfileKey(profile);
      return {
        runId: result.runId,
        botId: result.botId,
        agent: result.agent,
        ...(profile.model ? { model: profile.model } : result.requestedModel ? { model: result.requestedModel } : {}),
        modelProfileKey: key,
        permissionMode: result.permissionMode,
        status: result.status,
        exitCode: result.exitCode,
        output: result.output,
        ...(result.error !== undefined ? { error: result.error } : {}),
        durationMs: result.durationMs,
        ...(result.handoff ? { handoff: result.handoff } : {}),
        ...(result.failureReport ? { failureReport: result.failureReport } : {}),
        ...(result.outputRef ? { outputRef: result.outputRef } : {}),
        ...(result.telemetry ? { telemetry: result.telemetry } : {}),
        ...(result.isolationMode ? { isolationMode: result.isolationMode } : {}),
        ...(result.mergeStatus ? { mergeStatus: result.mergeStatus } : {}),
        ...(result.diffPatchPath ? { diffPatchPath: result.diffPatchPath } : {}),
        ...(result.changedFiles ? { changedFiles: result.changedFiles } : {}),
      };
    });

    const running = items.filter((r) => r.status === 'running').length;
    const completed = items.filter((r) => r.status === 'completed').length;
    const denied = items.filter((r) => r.status === 'denied').length;
    const failed = items.length - running - completed - denied;
    const overallStatus: BotRunStatus =
      running > 0
        ? 'running'
        : completed === items.length
          ? 'completed'
          : denied === items.length
            ? 'denied'
            : items.every((r) => r.status === 'timeout')
              ? 'timeout'
              : items.every((r) => r.status === 'cancelled')
                ? 'cancelled'
                : 'failed';
    const isError = overallStatus === 'failed' || overallStatus === 'timeout' || overallStatus === 'cancelled';

    const summaryLines = [
      `[Multi-Model Dispatch] bot=${bot.id} group=${multiModelGroupId} total=${items.length} completed=${completed} running=${running} failed=${failed} denied=${denied}${skipMerge ? ' (skipMerge=true: workspace untouched, review diffs before applying)' : ''}`,
      ...items.map((item) => {
        const headline = item.handoff?.summary
          ? clipProgressText(item.handoff.summary, 280)
          : clipProgressText(item.error || item.output || item.status, 240);
        const diffNote = item.diffPatchPath ? ` | patch: ${item.diffPatchPath}` : '';
        return `- [${item.modelProfileKey}] status=${item.status} runId=${item.runId}${diffNote}: ${headline}`;
      }),
    ];

    return {
      isError,
      result: {
        multiModel: true,
        multiModelGroupId,
        multiModelTaskHash,
        botId: bot.id,
        botName: bot.name,
        permissionMode: bot.permissionMode,
        status: overallStatus,
        skipMerge,
        runIds: items.map((r) => r.runId),
        runs: items,
        summary: {
          total: items.length,
          running,
          completed,
          failed,
          denied,
        },
        output: summaryLines.join('\n'),
        ...(preflightWarnings.length > 0 ? { preflightWarnings } : {}),
      },
    };
  }

  private resolveInitialRootProject(
    parentRunId: string | undefined,
    conversationId: string | undefined,
    rawCwd: string | undefined,
    resolvedCwd: string,
  ): Pick<BotRunRecord, 'projectId' | 'projectUnattributed'> {
    if (parentRunId) return {};
    if (conversationId) {
      const ws = readConversationWorkspace(this.store.dataDir, conversationId);
      const projectId = ws ? normalizeWorkspacePath(ws) : '';
      if (projectId) return { projectId };
    }
    return rawCwd?.trim() ? { projectId: resolveProjectPath(resolvedCwd) } : { projectUnattributed: true };
  }

  private async startDispatch(req: DispatchRequest, releaseAdmission: () => void): Promise<DispatchResponse> {
    const initialRawConvId = req.conversationId?.trim();
    const initialConvCancelEpoch =
      req._initialConvCancelEpoch ??
      (initialRawConvId && isValidConversationId(initialRawConvId)
        ? (this.conversationCancelEpochs.get(initialRawConvId) ?? 0)
        : undefined);
    const callerBotId = req.callerBotId?.trim() || undefined;
    const { bot: configuredBot, bots: allBots } = await this.validateDispatchAccess(req.botId, callerBotId);
    const bot = req.modelProfile ? applyModelProfile(configuredBot, req.modelProfile) : configuredBot;
    const resolvedProfileKey = modelProfileKey(primaryModelProfile(bot));

    const adapter = this.registry.get(bot.agent);
    if (!adapter) {
      throw new BotRouterError(
        'adapter_not_found',
        `No adapter registered for agent "${bot.agent}"`,
      );
    }

    const parentRunId = req.parentRunId?.trim() || undefined;
    const requireActiveParent = () => {
      if (!req.requireActiveBridgeParent) return;
      const parent = parentRunId ? this.activeRuns.get(parentRunId) : undefined;
      if (!parent || parent.finishing || parent.controller.signal.aborted) {
        throw new BotRouterError('parent_run_inactive', 'The parent run is no longer able to start peer tasks.');
      }
    };
    const callDepth = req.callDepth ?? 0;
    const maxCallDepth = resolveMaxPeerCallDepth();
    if (!Number.isInteger(callDepth) || callDepth < 0 || callDepth > maxCallDepth) {
      throw new BotRouterError(
        'peer_depth_exceeded',
        `Peer call depth ${callDepth} exceeds maximum allowed depth (${maxCallDepth})`,
      );
    }

    const callChain = Array.from(
      new Set((req.callChain ?? []).map((id) => id.trim()).filter(Boolean)),
    );
    if (callerBotId && !callChain.includes(callerBotId)) {
      callChain.push(callerBotId);
    }
    if (callChain.includes(bot.id)) {
      throw new BotRouterError(
        'peer_cycle_detected',
        `Peer call cycle detected: ${[...callChain, bot.id].join(' -> ')}`,
      );
    }

    const isPeerCall = Boolean(parentRunId || callerBotId || callDepth > 0);
    if (isPeerCall && req.context && req.context.length > MAX_PEER_CONTEXT_CHARS) {
      throw new BotRouterError(
        'context_too_large',
        `Peer context length ${req.context.length} exceeds ${MAX_PEER_CONTEXT_CHARS} chars; pass --from-run <runId> or file paths instead.`,
      );
    }

    const cwd = req.cwd?.trim() ? path.resolve(req.cwd.trim()) : process.cwd();
    try {
      const info = await stat(cwd);
      if (!info.isDirectory()) {
        throw new BotRouterError('invalid_cwd', `Working directory "${cwd}" is not a directory`);
      }
    } catch (err) {
      if (err instanceof BotRouterError) throw err;
      throw new BotRouterError('invalid_cwd', `Working directory "${cwd}" does not exist`);
    }

    const effectiveTimeoutMs = req.timeoutMs ?? bot.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!isValidTimeoutMs(effectiveTimeoutMs)) {
      throw new BotRouterError(
        'invalid_timeout',
        'timeoutMs must be 0 (unlimited) or an integer between 1000 and 3600000',
      );
    }

    const effectiveIdleTimeoutMs = req.idleTimeoutMs ?? bot.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    if (!isValidTimeoutMs(effectiveIdleTimeoutMs)) {
      throw new BotRouterError(
        'invalid_timeout',
        'idleTimeoutMs must be 0 (disabled) or an integer between 1000 and 3600000',
      );
    }

    const effectiveWaitMs = req.waitMs ?? DEFAULT_SYNC_WAIT_MS;
    if (
      !Number.isInteger(effectiveWaitMs) ||
      effectiveWaitMs < MIN_SYNC_WAIT_MS ||
      effectiveWaitMs > MAX_SYNC_WAIT_MS
    ) {
      throw new BotRouterError(
        'invalid_timeout',
        `waitMs must be an integer between ${MIN_SYNC_WAIT_MS} and ${MAX_SYNC_WAIT_MS}`,
      );
    }

    // Keep timeout enforcement solely in BotRouter so active-child renewal and post-handoff grace apply uniformly;
    // individual adapter.execute implementations retain bot.timeoutMs support for standalone adapter unit tests.
    const effectiveBot: BotConfig = { ...bot };
    delete effectiveBot.timeoutMs;

    const runId = req.preAdmittedRecord?.runId ?? crypto.randomUUID();
    const rootRunId = req.preAdmittedRecord?.rootRunId ?? (req.rootRunId?.trim() || parentRunId || (callDepth > 0 ? runId : undefined));
    const effectiveRootId = rootRunId ?? runId;
    const rawConvId = req.conversationId?.trim();
    let conversationId = rawConvId && isValidConversationId(rawConvId) ? rawConvId : undefined;
    if (!conversationId && parentRunId) {
      const parentActive = this.activeRuns.get(parentRunId);
      conversationId = parentActive?.conversationId;
      if (!conversationId) {
        const parentStored = await this.store.getRun(parentRunId);
        const parentConv = parentStored?.conversationId?.trim();
        if (parentConv && isValidConversationId(parentConv)) {
          conversationId = parentConv;
        }
      }
    }
    const cancelEpochAtStart =
      initialConvCancelEpoch ??
      (conversationId ? (this.conversationCancelEpochs.get(conversationId) ?? 0) : 0);
    const nextChain = [...callChain, bot.id];
    const allowedPeers = resolveAllowedPeers(bot, allBots, nextChain);
    const canCallPeers =
      req.allowPeerCalls !== false &&
      callDepth < maxCallDepth &&
      (bot.permissionMode === 'agent' || bot.permissionMode === 'full'
        ? bot.allowedPeerIds === undefined || allowedPeers.length > 0
        : allowedPeers.length > 0);
    const bridgeSupported = supportsMcpBridge(adapter, effectiveBot) && req.enableMcpBridge !== false;
    const peerCliEnabled =
      !bridgeSupported &&
      canCallPeers &&
      (bot.permissionMode === 'agent' || bot.permissionMode === 'full');

    const normalizedFromRunIds = req.fromRunIds?.length
      ? Array.from(
          new Set(req.fromRunIds.map((id) => id.trim()).filter((id) => id.length > 0 && id !== runId)),
        ).slice(0, 6)
      : [];
    let effectiveContext = req.context;
    if (normalizedFromRunIds.length > 0) {
      const priorHandoffs = await this.buildFromRunsContext(normalizedFromRunIds, rootRunId ?? parentRunId);
      if (priorHandoffs) {
        effectiveContext = effectiveContext?.trim()
          ? `${effectiveContext.trim()}\n\n${priorHandoffs}`
          : priorHandoffs;
      }
    }
    let peerEnv: Record<string, string> | undefined;
    let mcpBridgeSpec: AdapterMcpBridgeSpec | undefined;
    let submitHandoff: BridgeRunBinding['onSubmitHandoff'] | undefined;

    if (!this.acceptingRuns) throw new BotRouterError('runtime_reloading', 'ZeroGrok runtime is reloading.');
    const useZerogrokd = this.isZerogrokdEligible(adapter, req.isolationMode);
    const hasContractGuardrails = Boolean(
      req.writeScopeGlobs?.length ||
        req.forbiddenPatterns?.length ||
        req.objectiveGates?.length ||
        req.dependsOnSlots?.length ||
        req.requireMcpHandoff === true,
    );
    if (!useZerogrokd && hasContractGuardrails) {
      throw new BotRouterError(
        'zerogrokd_required',
        'TaskContract guardrails/gates require zerogrokd daemon, which is unavailable or disabled.',
      );
    }
    if (req.skipMerge === true && !useZerogrokd) {
      throw new BotRouterError(
        'zerogrokd_required',
        'skipMerge=true requires zerogrokd CoW isolation, which is unavailable or disabled.',
      );
    }
    if (req.requireMcpHandoff === true && !bridgeSupported) {
      throw new BotRouterError(
        'invalid_request',
        `requireMcpHandoff=true is not supported for ${bot.agent}:${bot.permissionMode} (adapter has no MCP bridge in this mode).`,
      );
    }
    const isolationMode = useZerogrokd
      ? this.resolveIsolationMode(bot.permissionMode, req.isolationMode)
      : undefined;
    if (req.skipMerge === true && isolationMode !== 'cow') {
      throw new BotRouterError(
        'invalid_request',
        `skipMerge=true requires isolationMode="cow" (got "${isolationMode ?? 'none'}").`,
      );
    }
    const slotId = useZerogrokd
      ? (req.preAdmittedRecord?.slotId ?? req.slotId?.trim() ?? `slot-${runId.slice(0, 12)}`)
      : undefined;

    const contractPrompt = buildTaskContractPrompt({
      isolationMode,
      writeScopeGlobs: req.writeScopeGlobs,
      forbiddenPatterns: req.forbiddenPatterns,
      objectiveGates: req.objectiveGates,
      requireMcpHandoff: req.requireMcpHandoff,
    });
    const multiModelIsolationNote = req.skipMerge
      ? '[Multi-Model Isolation]\nThis run is part of a same-task multi-model comparison. Changes stay inside your isolated sandbox (not auto-merged into the workspace); summarize your changes and findings clearly in your handoff.'
      : undefined;
    const baseContextForSwap =
      [effectiveContext?.trim(), contractPrompt, multiModelIsolationNote]
        .filter((s): s is string => Boolean(s))
        .join('\n\n') || undefined;

    const childSetup = await this.prepareChildExecutionContext({
      runId,
      bot,
      rootRunId: effectiveRootId,
      conversationId,
      callDepth,
      callChain: nextChain,
      cwd,
      bridgeSupported,
      peerCliEnabled,
      canCallPeers,
      allowedPeers,
      includeTextHandoffFallback: isPeerCall || bot.permissionMode !== 'chat',
      timeoutSec:
        effectiveTimeoutMs > 0
          ? Math.min(MAX_BRIDGE_TIMEOUT_SEC, Math.max(60, Math.ceil(effectiveTimeoutMs / 1_000) + 30))
          : MAX_BRIDGE_TIMEOUT_SEC,
      uninitializedError: 'Run has not started.',
      getSubmitHandoff: () => submitHandoff,
      dynamicBlocks: [contractPrompt, multiModelIsolationNote, effectiveContext],
    });
    mcpBridgeSpec = childSetup.mcpBridgeSpec;
    peerEnv = childSetup.peerEnv;
    effectiveContext = childSetup.effectiveContext;

    let commandPreview: string = bot.agent;
    let previewEnforcementNote = `${bot.agent}:${bot.permissionMode}`;
    const startedMs = Date.now();
    const startedAt = new Date(startedMs).toISOString();
    const runTelemetry = new RunTelemetryAccumulator({
      runId,
      botId: bot.id,
      botName: bot.name,
      agent: bot.agent,
      requestedModel: bot.model,
      requestedReasoningEffort: bot.reasoningEffort,
      task: req.task,
      startedAt,
    });
    let initialRecord: BotRunRecord;

    try {
      try {
        const previewSpec = adapter.buildInvocation(effectiveBot, {
          task: req.task,
          cwd,
          context: effectiveContext,
          ...(mcpBridgeSpec ? { mcpBridge: mcpBridgeSpec } : {}),
        });
        commandPreview = formatCommandPreview(previewSpec.cmd, previewSpec.args);
        if (previewSpec.enforcementNote) {
          previewEnforcementNote = previewSpec.enforcementNote;
        }
        await previewSpec.cleanup?.();
      } catch {
        // Best-effort preview only; adapter.execute surfaces execution errors.
      }

      initialRecord = {
        runId,
        ...(conversationId ? { conversationId } : {}),
        botId: bot.id,
        botName: bot.name,
        agent: bot.agent,
        permissionMode: bot.permissionMode,
        cwd,
        ...(req.preAdmittedRecord ? {} : this.resolveInitialRootProject(parentRunId, conversationId, req.cwd, cwd)),
        task: req.task,
        status: 'running',
        ownerPid: process.pid,
        exitCode: null,
        output: '',
        commandPreview,
        enforcementNote: previewEnforcementNote,
        startedAt,
        lastActivityAt: startedAt,
        telemetry: runTelemetry.snapshot(),
        ...(slotId ? { slotId, slotEpoch: 1 } : {}),
        ...(isolationMode ? { isolationMode } : {}),
        ...(parentRunId ? { parentRunId } : {}),
        ...(parentRunId && req.syncPeerCall ? { syncPeerCall: true } : {}),
        ...(rootRunId ? { rootRunId } : {}),
        ...(callerBotId ? { callerBotId } : {}),
        ...(callDepth > 0 || parentRunId ? { callDepth } : {}),
        ...(normalizedFromRunIds.length > 0 ? { fromRunIds: normalizedFromRunIds } : {}),
        ...(req.retriedFromRunId ? { retriedFromRunId: req.retriedFromRunId } : {}),
        ...(req.multiModelGroupId ? { multiModelGroupId: req.multiModelGroupId } : {}),
        ...(req.multiModelTaskHash ? { multiModelTaskHash: req.multiModelTaskHash } : {}),
        modelProfileKey: resolvedProfileKey,
      };
      if (req.preAdmittedRecord) {
        initialRecord = await this.store
          .updateRun(runId, {
            commandPreview,
            enforcementNote: previewEnforcementNote,
            ...(slotId ? { slotId, slotEpoch: 1 } : {}),
            ...(isolationMode ? { isolationMode } : {}),
          })
          .then((updated) => updated ?? { ...req.preAdmittedRecord!, ...initialRecord })
          .catch(() => ({ ...req.preAdmittedRecord!, ...initialRecord }));
      } else {
        // The final check shares the settings and roster writers' file lock.
        initialRecord = await this.store.appendRun(initialRecord, (bots, settings) => {
          this.requireDispatchAccess(bot.id, callerBotId, bots, settings);
          requireActiveParent();
        });
      }
      // The parent can exit while the run reservation is being written.
      requireActiveParent();
    } catch (err) {
      this.bridge.unregisterRun(runId);
      if (req.preAdmittedRecord && !this.activeRuns.has(runId)) {
        await this.store
          .updateRun(runId, {
            status: 'cancelled',
            alive: false,
            finishedAt: new Date().toISOString(),
            error: err instanceof Error ? err.message : String(err),
          })
          .catch(() => {});
      }
      if (err instanceof RunAdmissionError) throw new BotRouterError(err.code, err.message);
      throw err;
    }

    const runController = new AbortController();
    let cancelReason:
      | 'timeout'
      | 'idle_timeout'
      | 'post_handoff_grace'
      | 'token_budget_exceeded'
      | 'caller'
      | 'shutdown'
      | 'reload'
      | null = null;
    let warnedTokenBudget = false;
    let cancelCascade = false;
    let detached = false;
    let finished = false;
    let terminalWriteStarted = false;
    let cancelledAfterTerminalWrite = false;
    let lastPersistedMs = startedMs;
    let livePersistTimer: NodeJS.Timeout | undefined;
    let timeoutTimer: NodeJS.Timeout | undefined;
    let idleTimer: NodeJS.Timeout | undefined;
    let handoffGraceTimer: NodeJS.Timeout | undefined;
    let codexHandoffWait: {
      terminalHandoffAtMs: number;
      turnCompletedBaseline: number;
      turnCompleted?: true;
      deadlinePhase?: 'checking' | 'deferred';
    } | undefined;

    const cancelRun = (reason: 'caller' | 'shutdown' | 'reload', cascade = false) => {
      if (terminalWriteStarted && !entry.hotSwapping) return false;
      if (terminalWriteStarted) cancelledAfterTerminalWrite = true;
      if (reason === 'reload' || !cancelReason) cancelReason = reason;
      if (cascade) cancelCascade = true;
      runController.abort();
      if (cascade) {
        this.cancelActiveDescendants(runId, reason);
      }
      return true;
    };

    const entry: ActiveRunEntry = {
      runId,
      botId: bot.id,
      agent: bot.agent,
      ...(parentRunId ? { parentRunId } : {}),
      ...(rootRunId ? { rootRunId } : {}),
      ...(conversationId ? { conversationId } : {}),
      cwd,
      startedMs,
      lastActivityMs: startedMs,
      extraChildWaitMs: 0,
      telemetry: runTelemetry,
      eventWriteChain: Promise.resolve(),
      controller: runController,
      cancel: cancelRun,
      done: Promise.resolve(initialRecord),
      ...(slotId ? { slotId, slotEpoch: 1 } : {}),
      ...(isolationMode ? { isolationMode } : {}),
      ...(baseContextForSwap ? { baseContextForSwap } : {}),
      modelProfileKey: resolvedProfileKey,
      ...(req.multiModelGroupId ? { multiModelGroupId: req.multiModelGroupId } : {}),
      ...(req.multiModelTaskHash ? { multiModelTaskHash: req.multiModelTaskHash } : {}),
    };
    if (slotId) {
      this.recordSlotSwapMeta(slotId, {
        ...(baseContextForSwap ? { baseContext: baseContextForSwap } : {}),
        ...(req.requireMcpHandoff === true ? { requireMcpHandoff: true } : {}),
        ...(req.skipMerge ? { skipMerge: true } : {}),
        ...(callChain.length > 0 ? { callChain: [...callChain] } : {}),
      });
    }

    const queueEventsPersist = (events: readonly RunStreamEvent[]) => {
      if (events.length === 0) return;
      const batch = events.map((ev) => ({ ...ev }));
      entry.eventWriteChain = entry.eventWriteChain
        .then(() => appendRunEvents(this.store.dataDir, runId, batch))
        .catch(() => {
          // Best-effort event stream append; summary & terminal output remain durable.
        });
    };
    queueEventsPersist(runTelemetry.getInitialEvents());

    const findActiveChild = async (): Promise<{ botId: string; lastProgress?: string } | undefined> => {
      for (const active of this.activeRuns.values()) {
        if (active.runId === runId) continue;
        if (active.parentRunId === runId || active.rootRunId === runId) {
          return { botId: active.botId, lastProgress: active.lastProgress };
        }
      }
      try {
        const runs = await this.store.listRuns();
        const nowMs = Date.now();
        for (const r of runs) {
          if (r.runId === runId || r.status !== 'running') continue;
          if (r.parentRunId !== runId && r.rootRunId !== runId) continue;
          if (this.activeRuns.has(r.runId)) return r;
          if (r.pid !== undefined) {
            if (isProcessAlive(r.pid)) return r;
            continue;
          }
          const startedAtMs = Date.parse(r.startedAt);
          if (Number.isFinite(startedAtMs) && nowMs - startedAtMs <= STALE_NO_PID_MS) {
            return r;
          }
        }
      } catch {
        // Ignore store read error during idle guard.
      }
      return undefined;
    };

    const armWallTimeoutTimer = (delayMs: number) => {
      if (effectiveTimeoutMs <= 0 || finished) return;
      if (timeoutTimer) clearTimeout(timeoutTimer);
      timeoutTimer = setTimeout(() => {
        void (async () => {
          if (finished) return;
          const activeChild = await findActiveChild();
          if (finished) return;
          if (activeChild) {
            entry.lastActivityMs = Date.now();
            const childDetail = activeChild.lastProgress ? ` (${activeChild.lastProgress})` : '';
            entry.lastProgress = clipProgressText(`waiting on peer bot ${activeChild.botId}${childDetail}`);
            scheduleLivePersist(true);
            armWallTimeoutTimer(Math.min(effectiveTimeoutMs, 5_000));
            return;
          }
          const now = Date.now();
          const ongoingHold =
            entry.childWaitHoldSinceMs !== undefined ? Math.max(0, now - entry.childWaitHoldSinceMs) : 0;
          const deadlineMs = startedMs + effectiveTimeoutMs + entry.extraChildWaitMs + ongoingHold;
          if (now < deadlineMs) {
            armWallTimeoutTimer(Math.max(10, deadlineMs - now));
            return;
          }
          if (!cancelReason) cancelReason = 'timeout';
          runController.abort();
        })();
      }, delayMs);
      timeoutTimer.unref();
    };
    armWallTimeoutTimer(effectiveTimeoutMs);

    // Under zerogrokd, let the Rust DualLivenessWatchdog fire first so SlotAttemptFailed -> auto-retry runs instead of a premature caller cancel.
    const jsIdleTimeoutMs =
      useZerogrokd && effectiveIdleTimeoutMs > 0
        ? effectiveIdleTimeoutMs + this.daemonIdleFallbackGraceMs
        : effectiveIdleTimeoutMs;
    const agyHomeDir = process.env.HOME?.trim() || os.homedir();
    let agyConversationId: string | undefined;
    let lastAgyDbSig: string | undefined;
    let idleAccumulatedMs = 0;
    let lastIdleTickMs = this.now();
    const refreshRealActivitySignal = (): boolean => {
      if (bot.agent !== 'antigravity' || !agyConversationId) return false;
      const sig = probeAgySessionDbSig(agyHomeDir, agyConversationId);
      if (!sig) return false;
      if (lastAgyDbSig !== undefined && lastAgyDbSig !== sig) {
        lastAgyDbSig = sig;
        entry.lastActivityMs = Date.now();
        if (!entry.lastProgress || entry.lastProgress === 'thinking...') {
          entry.lastProgress = 'thinking...';
        }
        scheduleLivePersist();
        return true;
      }
      lastAgyDbSig = sig;
      return false;
    };
    const scheduleIdleTick = () => {
      if (jsIdleTimeoutMs <= 0 || finished) return;
      if (idleTimer) clearTimeout(idleTimer);
      const remainingMs = Math.max(1, jsIdleTimeoutMs - idleAccumulatedMs);
      const tickMs = Math.min(remainingMs, this.idleWatchdogTickMs);
      const timer = setTimeout(() => {
        void (async () => {
          if (finished || idleTimer !== timer || entry.hotSwapping || entry.supersededByRunId) return;
          const currentNow = this.now();
          const elapsed = Math.max(0, currentNow - lastIdleTickMs);
          lastIdleTickMs = currentNow;
          // Exclude OS sleep / process suspension clock jumps and grant a wake-up grace window.
          if (elapsed > tickMs + this.idleSleepJumpThresholdMs) {
            entry.lastActivityMs = currentNow;
            const wakeGraceMs = Math.min(jsIdleTimeoutMs, this.idlePostWakeGraceMs);
            idleAccumulatedMs = Math.min(
              idleAccumulatedMs,
              Math.max(0, jsIdleTimeoutMs - wakeGraceMs),
            );
            if (!entry.lastProgress) entry.lastProgress = 'resumed after system sleep';
            scheduleLivePersist(true);
            scheduleIdleTick();
            return;
          }
          if (refreshRealActivitySignal()) {
            resetIdleTimer();
            return;
          }
          idleAccumulatedMs += elapsed;
          if (idleAccumulatedMs < jsIdleTimeoutMs) {
            scheduleIdleTick();
            return;
          }
          const activeChild = await findActiveChild();
          if (finished || idleTimer !== timer || entry.hotSwapping || entry.supersededByRunId) return;
          if (activeChild) {
            entry.lastActivityMs = Date.now();
            const childDetail = activeChild.lastProgress
              ? ` (${activeChild.lastProgress})`
              : '';
            entry.lastProgress = clipProgressText(
              `waiting on peer bot ${activeChild.botId}${childDetail}`,
            );
            scheduleLivePersist(true);
            resetIdleTimer();
            return;
          }
          if (useZerogrokd && entry.daemonRunId) {
            const dagMap = await this.syncDagTelemetryForRoot(effectiveRootId).catch(
              () => new Map<string, ZerogrokdRunRow>(),
            );
            if (finished || idleTimer !== timer || entry.hotSwapping || entry.supersededByRunId) return;
            const daemonRow = dagMap.get(entry.daemonRunId);
            if (
              daemonRow?.status === 'running' &&
              typeof daemonRow.lastActivityAtMs === 'number' &&
              daemonRow.lastActivityAtMs > entry.lastActivityMs &&
              Date.now() - daemonRow.lastActivityAtMs < effectiveIdleTimeoutMs
            ) {
              entry.lastActivityMs = daemonRow.lastActivityAtMs;
              if (daemonRow.lastProgress) entry.lastProgress = daemonRow.lastProgress;
              scheduleLivePersist(true);
              resetIdleTimer();
              return;
            }
          }
          if (!cancelReason) cancelReason = 'idle_timeout';
          runController.abort();
        })();
      }, tickMs);
      idleTimer = timer;
      timer.unref();
    };
    const resetIdleTimer = () => {
      if (jsIdleTimeoutMs <= 0 || finished) return;
      idleAccumulatedMs = 0;
      lastIdleTickMs = this.now();
      scheduleIdleTick();
    };
    resetIdleTimer();

    const flushLiveSnapshot = () => {
      if (finished) return;
      lastPersistedMs = Date.now();
      this.store
        .updateRun(runId, {
          ...(entry.pid !== undefined ? { pid: entry.pid } : {}),
          lastActivityAt: new Date(entry.lastActivityMs).toISOString(),
          ...(entry.lastProgress !== undefined ? { lastProgress: entry.lastProgress } : {}),
          ...(entry.recentStderr !== undefined ? { recentStderr: entry.recentStderr } : {}),
          telemetry: entry.telemetry.snapshot(),
        })
        .catch(() => {
          // Best-effort live snapshot; terminal write handles durability.
        });
    };

    const scheduleLivePersist = (force = false) => {
      if (finished) return;
      const elapsedSincePersist = Date.now() - lastPersistedMs;
      if (force || elapsedSincePersist >= LIVE_PERSIST_INTERVAL_MS) {
        if (livePersistTimer) {
          clearTimeout(livePersistTimer);
          livePersistTimer = undefined;
        }
        flushLiveSnapshot();
        return;
      }
      if (!livePersistTimer) {
        livePersistTimer = setTimeout(() => {
          livePersistTimer = undefined;
          flushLiveSnapshot();
        }, LIVE_PERSIST_INTERVAL_MS - elapsedSincePersist);
        livePersistTimer.unref();
      }
    };

    const armHandoffGraceTimer = () => {
      if (finished || runController.signal.aborted) return;
      const currentHandoff = entry.submittedHandoff;
      // Checkpoints with status="partial" may continue running/waiting on peers; only arm exit grace for terminal handoff states.
      if (!currentHandoff || currentHandoff.status === 'partial') return;
      let delayMs = this.postHandoffExitGraceMs;
      if (codexHandoffWait) {
        const remainingMs = codexHandoffWait.terminalHandoffAtMs + this.codexPostHandoffTelemetryGraceMs - Date.now();
        if (entry.telemetry.turnCompletedCount > codexHandoffWait.turnCompletedBaseline) {
          if (!codexHandoffWait.turnCompleted) {
            codexHandoffWait.turnCompleted = true;
            scheduleLivePersist(true);
          }
          const phase = codexHandoffWait.deadlinePhase;
          // Once due, only a confirmed active child can let a late event replace the deadline.
          if (phase === 'deferred' || (phase === undefined && remainingMs > 0)) codexHandoffWait = undefined;
        }
        if (codexHandoffWait) {
          // Keep the hard deadline (including its in-flight child check) across stream activity.
          if (handoffGraceTimer) return;
          if (codexHandoffWait.deadlinePhase !== 'deferred') delayMs = Math.max(0, remainingMs);
        }
      }
      if (handoffGraceTimer) clearTimeout(handoffGraceTimer);
      const timer = setTimeout(() => {
        void (async () => {
          if (finished || runController.signal.aborted || handoffGraceTimer !== timer) return;
          if (codexHandoffWait) codexHandoffWait.deadlinePhase = 'checking';
          const activeChild = await findActiveChild();
          if (finished || runController.signal.aborted || handoffGraceTimer !== timer) return;
          if (activeChild) {
            if (codexHandoffWait) codexHandoffWait.deadlinePhase = 'deferred';
            handoffGraceTimer = undefined;
            armHandoffGraceTimer();
            return;
          }
          if (this.zerogrokd && entry.daemonRunId) {
            const dagMap = await this.syncDagTelemetryForRoot(effectiveRootId).catch(() => undefined);
            if (finished || runController.signal.aborted || handoffGraceTimer !== timer) return;
            const row = dagMap?.get(entry.daemonRunId);
            const daemonBusyAfterWorkerExit =
              (row && (row.status !== 'running' || (row.pid !== undefined && !isProcessAlive(row.pid)))) ||
              (!row && entry.pid !== undefined && !isProcessAlive(entry.pid));
            if (daemonBusyAfterWorkerExit) {
              // Worker CLI has exited and zerogrokd is finishing post-exit verification or CoW merge; wait for waitSlot.
              handoffGraceTimer = undefined;
              return;
            }
          }
          if (!cancelReason) cancelReason = 'post_handoff_grace';
          runController.abort();
        })();
      }, delayMs);
      handoffGraceTimer = timer;
      timer.unref();
    };

    let pendingHandoff = Promise.resolve();
    submitHandoff = (handoff) => {
      if (finished) return Promise.reject(new Error('Run has already exited.'));
      const submittedAtMs = Date.now();
      entry.lastActivityMs = Math.max(entry.lastActivityMs, submittedAtMs);
      const codexWait = bot.agent === 'codex' && handoff.status !== 'partial'
        ? { terminalHandoffAtMs: submittedAtMs, turnCompletedBaseline: entry.telemetry.turnCompletedCount }
        : undefined;
      const submission = this.store.updateRun(runId, {
        handoff,
        lastActivityAt: new Date(entry.lastActivityMs).toISOString(),
        ...(entry.lastProgress !== undefined ? { lastProgress: entry.lastProgress } : {}),
      }, handoff.status === 'done' ? (_current, children) => {
        const active = children.filter((child) => child.status === 'running').map((child) => child.runId);
        if (active.length) {
          throw new BotRouterError(
            'active_children_pending',
            `Cannot submit status="done" while direct peer run(s) are still running (${active.join(', ')}); call peer_wait first, or submit "partial", "blocked", or "failed".`,
          );
        }
        return undefined;
      } : undefined).then((saved) => {
        if (saved?.status !== 'running') throw new Error('Run is no longer active.');
        entry.submittedHandoff = handoff;
        codexHandoffWait = codexWait;
        if (handoffGraceTimer) clearTimeout(handoffGraceTimer);
        handoffGraceTimer = undefined;
        queueEventsPersist([entry.telemetry.recordHandoff(handoff)]);
        resetIdleTimer();
        armHandoffGraceTimer();
      });
      // The store queues submissions in order; finalization must see the last committed one.
      pendingHandoff = submission.catch(() => {});
      return submission;
    };

    const onCallerAbort = () => {
      if (!detached) {
        cancelRun('caller', true);
      }
    };
    if (req.signal?.aborted) {
      onCallerAbort();
    } else {
      req.signal?.addEventListener('abort', onCallerAbort, { once: true });
    }

    const executionCwd = initialRecord.canonicalCwd ?? cwd;
    let stdoutBuf = '';
    let discardOversizedLine = false;
    const consumeStdoutChunk = (chunk: string, origOnStdout?: (chunk: string) => void) => {
      if (chunk.length > 0) {
        entry.lastActivityMs = Date.now();
        resetIdleTimer();
        let remaining = chunk;
        if (discardOversizedLine) {
          const nlIdx = remaining.indexOf('\n');
          if (nlIdx === -1) {
            remaining = '';
          } else {
            remaining = remaining.slice(nlIdx + 1);
            discardOversizedLine = false;
          }
        }
        if (remaining.length > 0) {
          const combined = stdoutBuf + remaining;
          const lines = combined.split('\n');
          const tail = lines.pop() ?? '';
          const emittedEvents: RunStreamEvent[] = [];
          const lineIso = new Date().toISOString();
          for (const line of lines) {
            if (bot.agent === 'antigravity' && !agyConversationId && line.trimStart().startsWith('{')) {
              try {
                const parsedLine = JSON.parse(line) as {
                  conversation_id?: unknown;
                  step_update?: { conversation_id?: unknown };
                  init?: { conversation_id?: unknown; session_id?: unknown };
                };
                const cand =
                  (typeof parsedLine.conversation_id === 'string' && parsedLine.conversation_id) ||
                  (typeof parsedLine.step_update?.conversation_id === 'string' &&
                    parsedLine.step_update.conversation_id) ||
                  (typeof parsedLine.init?.conversation_id === 'string' &&
                    parsedLine.init.conversation_id) ||
                  (typeof parsedLine.init?.session_id === 'string' && parsedLine.init.session_id) ||
                  undefined;
                if (cand && /^[a-zA-Z0-9._-]{4,128}$/.test(cand)) {
                  agyConversationId = cand;
                  lastAgyDbSig = probeAgySessionDbSig(agyHomeDir, cand);
                }
              } catch {
                // Ignore malformed partial JSON lines.
              }
            }
            const summary = summarizeStreamEvent(line, entry.lastProgress);
            if (summary) entry.lastProgress = summary;
            const evs = entry.telemetry.ingestLine(line, lineIso);
            if (evs.length > 0) emittedEvents.push(...evs);
          }
          const curTotalTokens = entry.telemetry.snapshot().usage?.totalTokens ?? 0;
          if (
            !warnedTokenBudget &&
            bot.tokenWarningThreshold !== undefined &&
            bot.tokenWarningThreshold > 0 &&
            curTotalTokens >= bot.tokenWarningThreshold
          ) {
            warnedTokenBudget = true;
            emittedEvents.push(
              entry.telemetry.recordExternalEvent(
                'message',
                `Token usage (${curTotalTokens}) reached warning threshold (${bot.tokenWarningThreshold}).`,
                lineIso,
              ),
            );
          }
          if (
            !useZerogrokd &&
            bot.maxTotalTokens !== undefined &&
            bot.maxTotalTokens > 0 &&
            curTotalTokens > bot.maxTotalTokens &&
            !cancelReason
          ) {
            cancelReason = 'token_budget_exceeded';
            emittedEvents.push(
              entry.telemetry.recordExternalEvent(
                'error',
                `Token budget exceeded (${curTotalTokens} > ${bot.maxTotalTokens}); aborting run.`,
                lineIso,
                true,
              ),
            );
            runController.abort();
          }
          queueEventsPersist(emittedEvents);
          if (tail.length > MAX_STDOUT_LINE_BUF) {
            stdoutBuf = '';
            discardOversizedLine = true;
          } else {
            stdoutBuf = tail;
            const trimmedTail = tail.trim();
            if (
              lines.length === 0 &&
              trimmedTail.length >= 4 &&
              !trimmedTail.startsWith('{')
            ) {
              const partialSummary = summarizeStreamEvent(tail, entry.lastProgress);
              if (partialSummary) entry.lastProgress = partialSummary;
            }
          }
        }
        armHandoffGraceTimer();
        scheduleLivePersist();
      }
      origOnStdout?.(chunk);
    };

    const consumeStderrChunk = (chunk: string, origOnStderr?: (chunk: string) => void) => {
      if (chunk.length > 0) {
        entry.lastActivityMs = Date.now();
        resetIdleTimer();
        armHandoffGraceTimer();
        const cleanErr = stripAnsi(chunk);
        if (cleanErr.trim()) {
          entry.recentStderr = ((entry.recentStderr ?? '') + cleanErr).slice(-MAX_STDERR_TAIL_CHARS);
        }
        scheduleLivePersist();
      }
      origOnStderr?.(chunk);
    };

    const runRunner: CommandRunner = async (spec) => {
      if (getDirectoryIdentity(executionCwd) !== initialRecord.cwdIdentity) {
        throw new Error(`Working directory "${executionCwd}" changed since admission; command not started.`);
      }
      const origOnSpawn = spec.onSpawn;
      const origOnStdout = spec.onStdout;
      const origOnStderr = spec.onStderr;
      const { env: mergedEnv, unsetEnv } = buildWorkerEnvWithScrubbing({
        bot: effectiveBot,
        peerEnv,
        specEnv: spec.env,
        specUnsetEnv: spec.unsetEnv,
      });

      if (useZerogrokd && this.zerogrokd && slotId && isolationMode) {
        return this.executeSpecViaZerogrokd({
          daemon: this.zerogrokd,
          entry,
          slotId,
          effectiveRootId,
          parentRunId,
          bot,
          executionCwd,
          isolationMode,
          effectiveIdleTimeoutMs,
          req,
          spec: { ...spec, env: mergedEnv, ...(unsetEnv.length > 0 ? { unsetEnv } : {}) },
          onStdoutChunk: (chunk) => consumeStdoutChunk(chunk, origOnStdout),
          onStderrChunk: (chunk) => consumeStderrChunk(chunk, origOnStderr),
          onPidResolved: (pid) => {
            entry.pid = pid;
            entry.lastActivityMs = Date.now();
            resetIdleTimer();
            scheduleLivePersist(true);
            origOnSpawn?.(pid);
          },
          getCancelReason: () => cancelReason,
          getCancelCascade: () => cancelCascade,
        });
      }

      if (
        !useZerogrokd &&
        !mcpBridgeSpec &&
        this.runner === defaultCommandRunner &&
        WarmRpcPool.isEligible(effectiveBot, {
          hasMcpBridge: Boolean(mcpBridgeSpec),
          useZerogrokd,
        })
      ) {
        const pooledRes = await this.warmPool
          .executeTurn(effectiveBot, {
            task: req.task,
            cwd: executionCwd,
            context: effectiveContext,
            signal: spec.signal,
            onSpawn: (pid) => {
              entry.pid = pid;
              entry.lastActivityMs = Date.now();
              resetIdleTimer();
              scheduleLivePersist(true);
              origOnSpawn?.(pid);
            },
            onStdout: (chunk) => consumeStdoutChunk(chunk, origOnStdout),
            onStderr: (chunk) => consumeStderrChunk(chunk, origOnStderr),
          })
          .catch(() => null);
        if (pooledRes) return pooledRes;
      }

      return this.runner({
        ...spec,
        cwd: executionCwd,
        env: mergedEnv,
        ...(unsetEnv.length > 0 ? { unsetEnv } : {}),
        onSpawn: (pid) => {
          entry.pid = pid;
          entry.lastActivityMs = Date.now();
          resetIdleTimer();
          scheduleLivePersist(true);
          origOnSpawn?.(pid);
        },
        onStdout: (chunk) => consumeStdoutChunk(chunk, origOnStdout),
        onStderr: (chunk) => consumeStderrChunk(chunk, origOnStderr),
      });
    };

    const done: Promise<BotRunRecord> = (async () => {
      let status: Exclude<BotRunStatus, 'running'>;
      let exitCode: number | null = null;
      let rawOutput = '';
      let errorText: string | undefined;
      let emptyNativeResponse = false;
      let enforcementNote = previewEnforcementNote;

      let hadUncollectedDirectChildren = false;
      try {
        const execResult = await adapter.execute(
          effectiveBot,
          {
            task: req.task,
            cwd: executionCwd,
            context: effectiveContext,
            ...(mcpBridgeSpec ? { mcpBridge: mcpBridgeSpec } : {}),
            signal: runController.signal,
          },
          runRunner,
        );
        status = execResult.status;
        exitCode = execResult.exitCode;
        rawOutput = execResult.output;
        emptyNativeResponse = execResult.emptyNativeResponse ?? isEmptyNativeResponse(execResult.stderr || rawOutput);
        if (execResult.commandPreview) commandPreview = execResult.commandPreview;
        if (execResult.enforcementNote) enforcementNote = execResult.enforcementNote;
        if (execResult.stderr && status !== 'completed') {
          errorText = execResult.stderr;
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (cancelReason === 'timeout' || cancelReason === 'idle_timeout') {
          status = 'timeout';
        } else if (cancelReason === 'caller' || cancelReason === 'shutdown') {
          status = 'cancelled';
        } else {
          status = 'failed';
        }
        errorText = message;
        rawOutput = message;
        emptyNativeResponse = isEmptyNativeResponse(message);
      } finally {
        finished = true;
        entry.finishing = true;
        if (timeoutTimer) clearTimeout(timeoutTimer);
        if (idleTimer) clearTimeout(idleTimer);
        if (handoffGraceTimer) clearTimeout(handoffGraceTimer);
        if (livePersistTimer) clearTimeout(livePersistTimer);
        req.signal?.removeEventListener('abort', onCallerAbort);
        this.bridge.unregisterRun(runId);

        // Terminate any uncollected direct child runs when the parent run exits or aborts to prevent orphan processes.
        const orphanChildren = Array.from(this.activeRuns.values()).filter(
          (child) => child.parentRunId === runId,
        );
        hadUncollectedDirectChildren = orphanChildren.length > 0;
        for (const child of orphanChildren) {
          child.cancel('caller');
        }
        if (orphanChildren.length > 0) {
          await Promise.allSettled(orphanChildren.map((child) => child.done));
        }
        await pendingHandoff;
      }

      const acceptedMcpHandoff = entry.submittedHandoff;
      const isExplicitCancel =
        cancelReason === 'reload' || cancelReason === 'shutdown' || cancelReason === 'caller';
      const canLockMcpCompletion =
        acceptedMcpHandoff?.source === 'mcp_tool' &&
        (acceptedMcpHandoff.status === 'done' ||
          (acceptedMcpHandoff.status === 'partial' && !hadUncollectedDirectChildren));

      if (
        canLockMcpCompletion &&
        !isExplicitCancel &&
        cancelReason !== 'token_budget_exceeded' &&
        status !== 'denied' &&
        (cancelReason === 'timeout' ||
          cancelReason === 'idle_timeout' ||
          cancelReason === 'post_handoff_grace' ||
          status === 'timeout' ||
          status === 'cancelled')
      ) {
        // Lock completed outcome when MCP submit_handoff already succeeded before teardown timeout/grace.
        status = 'completed';
        errorText = undefined;
      } else if (
        acceptedMcpHandoff?.source === 'mcp_tool' &&
        acceptedMcpHandoff.status === 'done' &&
        !isExplicitCancel &&
        bot.permissionMode === 'plan' &&
        exitCode === 0 &&
        status === 'denied'
      ) {
        status = 'completed';
        errorText = undefined;
      } else if (
        acceptedMcpHandoff?.source === 'mcp_tool' &&
        acceptedMcpHandoff.status === 'failed' &&
        !isExplicitCancel &&
        status !== 'denied'
      ) {
        status = 'failed';
        errorText = acceptedMcpHandoff.unblock ?? acceptedMcpHandoff.summary;
      } else if (
        acceptedMcpHandoff?.source === 'mcp_tool' &&
        acceptedMcpHandoff.status === 'blocked' &&
        !isExplicitCancel &&
        status !== 'denied' &&
        (cancelReason === 'post_handoff_grace' ||
          cancelReason === 'timeout' ||
          cancelReason === 'idle_timeout' ||
          status === 'timeout' ||
          status === 'cancelled')
      ) {
        status = 'completed';
        errorText = undefined;
      } else if (cancelReason === 'token_budget_exceeded') {
        status = 'failed';
        const used = entry.telemetry.snapshot().usage?.totalTokens ?? 0;
        errorText = `Token budget exceeded (${used} > ${bot.maxTotalTokens})`;
      } else if (cancelReason === 'idle_timeout') {
        status = 'timeout';
        const tailNote = entry.recentStderr?.trim()
          ? `: ${clipProgressText(entry.recentStderr, 300)}`
          : '';
        errorText = `Execution stalled with no stdout/stderr activity for ${effectiveIdleTimeoutMs}ms${tailNote}`;
      } else if (cancelReason === 'timeout' || status === 'timeout') {
        status = 'timeout';
        const tailNote = entry.recentStderr?.trim()
          ? `: ${clipProgressText(entry.recentStderr, 300)}`
          : '';
        errorText =
          effectiveTimeoutMs > 0
            ? `Execution timed out after ${effectiveTimeoutMs}ms${tailNote}`
            : `Execution timed out${tailNote}`;
      } else if (
        (cancelReason === 'caller' || cancelReason === 'shutdown') &&
        status !== 'cancelled'
      ) {
        status = 'cancelled';
        errorText =
          errorText ??
          (cancelReason === 'shutdown'
            ? 'Execution cancelled due to server shutdown'
            : 'Execution cancelled by caller');
      }

      if (cancelReason === 'reload') {
        status = 'cancelled';
        errorText = RELOAD_CANCEL_REASON;
      } else if (!cancelReason && entry.daemonStatus === 'denied') {
        status = 'denied';
        errorText = errorText ?? entry.daemonError ?? 'zerogrokd slot attempt denied';
      } else if (!cancelReason && entry.daemonStatus === 'failed' && status === 'completed') {
        status = 'failed';
        errorText = entry.daemonError ?? 'zerogrokd slot attempt failed';
      }

      if (status !== 'completed' && errorText) {
        if (!rawOutput.trim()) {
          rawOutput = entry.lastProgress?.trim()
            ? `[Last progress] ${entry.lastProgress.trim()}\n\n[${status}] ${errorText}`
            : errorText;
        } else if (!rawOutput.includes(errorText)) {
          rawOutput = `${rawOutput.trimEnd()}\n\n[${status}] ${errorText}`;
        }
      }

      const output = truncateUtf8(rawOutput, MAX_MCP_OUTPUT_BYTES);
      let outputRef: RunOutputRef | undefined;
      try {
        outputRef = await persistRunOutput(this.store.dataDir, runId, rawOutput);
      } catch {
        // Best-effort full output spillover; never fail run persistence.
      }
      terminalWriteStarted = true;
      if (cancelReason === 'reload') {
        status = 'cancelled';
        errorText = RELOAD_CANCEL_REASON;
      }
      const suppliedHandoff = acceptedMcpHandoff ?? parseStructuredHandoffText(rawOutput);
      let handoff = suppliedHandoff ?? buildFallbackHandoff(rawOutput, status, errorText);
      if (
        entry.diffPatchPath &&
        handoff.artifacts.length < MAX_HANDOFF_ARTIFACT_ITEMS &&
        !handoff.artifacts.some((a) => a.path === entry.diffPatchPath)
      ) {
        handoff = {
          ...handoff,
          artifacts: [
            ...handoff.artifacts,
            {
              path: entry.diffPatchPath,
              kind: 'diff',
              note: 'Isolated sandbox diff (not merged into workspace)',
            },
          ],
        };
      }
      const canRecoverFromChildren = status === 'failed' && !cancelReason && emptyNativeResponse && !suppliedHandoff;

      if (stdoutBuf.trim()) {
        queueEventsPersist(entry.telemetry.ingestLine(stdoutBuf));
        stdoutBuf = '';
      }
      const persistSuperseded = async (): Promise<BotRunRecord> => {
        // Epoch was bypassed and replaced by a hot-swap; preserve its cancelled + supersededByRunId record.
        await entry.eventWriteChain;
        const supersededTelemetry = entry.daemonTelemetry ?? entry.telemetry.snapshot();
        const supersededNow = Date.now();
        const supersededPatch: Partial<BotRunRecord> = {
          status: 'cancelled',
          alive: false,
          supersededByRunId: entry.supersededByRunId,
          finishedAt: new Date(supersededNow).toISOString(),
          durationMs: Math.max(0, supersededNow - startedMs),
          lastActivityAt: new Date(entry.lastActivityMs).toISOString(),
          telemetry: supersededTelemetry,
          ...(entry.daemonRunId ? { daemonRunId: entry.daemonRunId } : {}),
          ...(entry.slotId ? { slotId: entry.slotId } : {}),
          ...(entry.slotEpoch ? { slotEpoch: entry.slotEpoch } : {}),
          ...(entry.isolationMode ? { isolationMode: entry.isolationMode } : {}),
        };
        const updatedSuperseded = await this.store.updateRun(runId, supersededPatch).catch(() => undefined);
        this.activeRuns.delete(runId);
        return updatedSuperseded ?? { ...initialRecord, ...supersededPatch };
      };

      if (entry.supersededByRunId) {
        return persistSuperseded();
      }
      if (!acceptedMcpHandoff && suppliedHandoff) {
        queueEventsPersist([entry.telemetry.recordHandoff(suppliedHandoff)]);
      }
      queueEventsPersist(entry.telemetry.finalize(status, rawOutput, errorText));
      await entry.eventWriteChain;
      if (entry.supersededByRunId) {
        return persistSuperseded();
      }
      const localTelemetry = entry.telemetry.snapshot();
      const finalTelemetry = entry.daemonTelemetry
        ? {
            ...localTelemetry,
            ...entry.daemonTelemetry,
            tools: entry.daemonTelemetry.tools.length > 0 ? entry.daemonTelemetry.tools : localTelemetry.tools,
            totalToolCalls: Math.max(entry.daemonTelemetry.totalToolCalls, localTelemetry.totalToolCalls),
            throughSeq: Math.max(entry.daemonTelemetry.throughSeq, localTelemetry.throughSeq),
          }
        : localTelemetry;

      const recentEvents =
        status !== 'completed'
          ? await this.readRunEventItems(runId, 200)
          : [];
      const failureReport =
        status !== 'completed'
          ? buildFailureReport({
              status,
              errorText,
              rawOutput,
              stderr: entry.recentStderr,
              telemetry: finalTelemetry,
              events: recentEvents,
              lastProgress: entry.lastProgress,
              attemptEpoch: entry.slotEpoch,
              maxEpochs: req.maxEpochs ?? 4,
            })
          : undefined;

      const nowMs = Date.now();
      const durationMs = Math.max(0, nowMs - startedMs);
      const finishedAt = new Date(nowMs).toISOString();
      const lastActivityAt = new Date(entry.lastActivityMs).toISOString();
      const idleMs = Math.max(0, nowMs - entry.lastActivityMs);

      const patch = {
        status,
        exitCode,
        output,
        handoff,
        ...(failureReport ? { failureReport } : {}),
        ...(outputRef ? { outputRef } : {}),
        ...(errorText !== undefined ? { error: errorText } : {}),
        commandPreview,
        enforcementNote,
        finishedAt,
        durationMs,
        ...(entry.pid !== undefined ? { pid: entry.pid } : {}),
        alive: false,
        lastActivityAt,
        idleMs,
        ...(entry.lastProgress !== undefined ? { lastProgress: entry.lastProgress } : {}),
        ...(entry.recentStderr !== undefined ? { recentStderr: entry.recentStderr } : {}),
        telemetry: finalTelemetry,
        ...(entry.slotId ? { slotId: entry.slotId } : {}),
        ...(entry.slotEpoch ? { slotEpoch: entry.slotEpoch } : {}),
        ...(entry.daemonRunId ? { daemonRunId: entry.daemonRunId } : {}),
        ...(entry.isolationMode ? { isolationMode: entry.isolationMode } : {}),
        ...(entry.mergeStatus ? { mergeStatus: entry.mergeStatus } : {}),
        ...(entry.diffPatchPath ? { diffPatchPath: entry.diffPatchPath } : {}),
        ...(entry.changedFiles?.length ? { changedFiles: entry.changedFiles } : {}),
      };
      const fallbackCandidateIds = Array.from(
        new Set([...(bot.fallbackBotIds ?? []), ...(req._fallbackCandidateIds ?? [])]),
      );
      const triedFallbacks = new Set(req._triedFallbackBotIds ?? [bot.id]);
      triedFallbacks.add(bot.id);
      const isExplicitlyCancelled = () =>
        cancelReason === 'caller' ||
        cancelReason === 'shutdown' ||
        cancelReason === 'reload' ||
        cancelledAfterTerminalWrite ||
        Boolean(conversationId && (this.conversationCancelEpochs.get(conversationId) ?? 0) !== cancelEpochAtStart);
      const isAttachedCallerAborted = () => !detached && Boolean(req.signal?.aborted);
      const mayAutoFallback = Boolean(
        !entry.slotId &&
          !entry.daemonRunId &&
          (status === 'failed' || status === 'timeout') &&
          !isExplicitlyCancelled() &&
          !isAttachedCallerAborted() &&
          !req.multiModelGroupId &&
          this.acceptingRuns &&
          fallbackCandidateIds.some((id) => !triedFallbacks.has(id)) &&
          failureReport &&
          failureReport.category !== 'cancelled' &&
          failureReport.category !== 'scope_violation' &&
          failureReport.category !== 'forbidden_pattern' &&
          failureReport.category !== 'permission_denied' &&
          (!req.requireActiveBridgeParent || !parentRunId || this.activeRuns.has(parentRunId)),
      );
      if (mayAutoFallback) {
        // Hold hotSwapping across terminal persistence so peer_wait/waitForRun won't settle prematurely.
        entry.hotSwapping = true;
      }

      const terminal = { ...initialRecord, ...patch };
      let updated: BotRunRecord | undefined;
      let supersededByRunId: string | undefined;
      try {
        try {
          updated = await this.store.updateRun(runId, patch, canRecoverFromChildren ? (current, children) => {
            if (current.handoff) return undefined;
            const recovered = recoverEmptyParentHandoff(children);
            if (recovered) return { status: 'completed', error: undefined, handoff: recovered, output: recovered.summary };
          } : undefined);
        } catch (err) {
          console.error(`[bot-router] Failed to persist terminal run ${runId}:`, err);
        }
        if (!updated && cancelReason === 'reload') {
          try {
            updated = await this.store.appendRun(terminal);
          } catch (err) {
            entry.cancellationWarning = `Run ${runId} was cancelled, but its history could not be saved.`;
            console.error(`[bot-router] Failed to restore cancelled run ${runId}:`, err);
          }
        }

        // Non-daemon fallbackBotIds auto-recovery (mirrors zerogrokd tryAutoRecoverSlot security guards).
        const candidateFinal = updated ?? terminal;
        if (
          mayAutoFallback &&
          (candidateFinal.status === 'failed' || candidateFinal.status === 'timeout') &&
          this.acceptingRuns &&
          !isExplicitlyCancelled() &&
          !isAttachedCallerAborted() &&
          (!req.requireActiveBridgeParent || !parentRunId || this.activeRuns.has(parentRunId))
        ) {
          const maxPermMode = req._fallbackMaxPermissionMode ?? bot.permissionMode;
          const permCapBot = maxPermMode === bot.permissionMode ? bot : { ...bot, permissionMode: maxPermMode };
          const allBotsNow = await this.store.listBots().catch(() => [] as BotConfig[]);
          const fallbackBot =
            this.acceptingRuns && !isExplicitlyCancelled() && !isAttachedCallerAborted()
              ? this.selectEligibleFallbackBot({
                  candidateIds: fallbackCandidateIds,
                  triedBotIds: triedFallbacks,
                  sourceBot: permCapBot,
                  bots: allBotsNow,
                  callerBotId,
                  settings: this.store.getPluginSettings(),
                  requireMcpHandoff: Boolean(req.requireMcpHandoff),
                  callChain,
                })
              : undefined;
          if (fallbackBot && this.acceptingRuns && !isExplicitlyCancelled() && !isAttachedCallerAborted()) {
            try {
              const baseCtx = stripPriorAttemptRecoveryContext(req.context);
              const recoveryCtx = buildPriorAttemptRecoveryContext({
                sourceRunId: runId,
                sourceBotId: bot.id,
                sourceEpoch: triedFallbacks.size,
                isolationMode: 'shared',
                report: failureReport,
              });
              const mergedCtx = baseCtx ? `${baseCtx}\n\n${recoveryCtx}` : recoveryCtx;
              const fallbackRes = await this.dispatchBot({
                ...req,
                botId: fallbackBot.id,
                rootRunId: effectiveRootId,
                context: mergedCtx,
                waitMs: 0,
                signal: undefined,
                modelProfile: undefined,
                retriedFromRunId: undefined,
                preAdmittedRecord: undefined,
                _triedFallbackBotIds: [...triedFallbacks, fallbackBot.id],
                _fallbackCandidateIds: fallbackCandidateIds,
                _fallbackMaxPermissionMode: maxPermMode,
              });
              if (!this.acceptingRuns || isExplicitlyCancelled() || isAttachedCallerAborted()) {
                const spawnedId = fallbackRes.result.runId;
                const spawnedEntry = this.activeRuns.get(spawnedId);
                if (spawnedEntry) {
                  spawnedEntry.cancel(
                    cancelReason === 'reload' ? 'reload' : !this.acceptingRuns ? 'shutdown' : 'caller',
                    true,
                  );
                  await Promise.race([
                    spawnedEntry.done.catch(() => {}),
                    new Promise<void>((resolve) => {
                      const t = setTimeout(resolve, 3_000);
                      t.unref();
                    }),
                  ]);
                } else {
                  await this.cancelRun({ runId: spawnedId, cascade: true }).catch(() => {});
                }
              } else {
                supersededByRunId = fallbackRes.result.runId;
                entry.supersededByRunId = supersededByRunId;
                await this.store
                  .updateRun(runId, { supersededByRunId })
                  .catch(() => {});
              }
            } catch {
              // Fall through and settle with the original failure if fallback admission fails.
            }
          }
        }
      } finally {
        entry.hotSwapping = false;
        this.activeRuns.delete(runId);
      }

      const finalRec = updated ?? terminal;
      if (mayAutoFallback) {
        this.notifyCoordinatorWaiters(effectiveRootId);
      }
      if (parentRunId) {
        const parentEntry = this.activeRuns.get(parentRunId);
        if (parentEntry && parentEntry.childWaitHoldSinceMs !== undefined) {
          const stillHasActiveSibling = Array.from(this.activeRuns.values()).some(
            (a) => a.parentRunId === parentRunId,
          );
          if (!stillHasActiveSibling) {
            parentEntry.extraChildWaitMs += Math.max(0, Date.now() - parentEntry.childWaitHoldSinceMs);
            parentEntry.childWaitHoldSinceMs = undefined;
          }
        }
      }
      return supersededByRunId ? { ...finalRec, supersededByRunId } : finalRec;
    })();

    entry.done = done;
    this.activeRuns.set(runId, entry);
    if (
      conversationId &&
      (this.conversationCancelEpochs.get(conversationId) ?? 0) !== cancelEpochAtStart
    ) {
      entry.cancel('caller');
    }
    if (parentRunId) {
      const parentEntry = this.activeRuns.get(parentRunId);
      if (parentEntry && parentEntry.childWaitHoldSinceMs === undefined) {
        parentEntry.childWaitHoldSinceMs = Date.now();
      }
    }
    releaseAdmission();

    const preflightWarnings = collectPreflightWarnings(bot);

    const toTerminalResponse = (finalRecord: BotRunRecord, recoveredFromRunId?: string): DispatchResponse => {
      req.signal?.removeEventListener('abort', onCallerAbort);
      const isError =
        finalRecord.status === 'failed' ||
        finalRecord.status === 'timeout' ||
        finalRecord.status === 'cancelled';
      return {
        isError,
        result: {
          runId: finalRecord.runId,
          botId: finalRecord.botId,
          agent: finalRecord.agent,
          permissionMode: finalRecord.permissionMode,
          executedBy: 'external_cli',
          status: finalRecord.status,
          exitCode: finalRecord.exitCode,
          output: finalRecord.output,
          ...(finalRecord.error !== undefined ? { error: finalRecord.error } : {}),
          durationMs: finalRecord.durationMs ?? Math.max(0, Date.now() - startedMs),
          enforcementNote: finalRecord.enforcementNote ?? previewEnforcementNote,
          ...(finalRecord.pid !== undefined ? { pid: finalRecord.pid } : {}),
          ...(finalRecord.alive !== undefined ? { alive: finalRecord.alive } : {}),
          ...(finalRecord.lastActivityAt !== undefined
            ? { lastActivityAt: finalRecord.lastActivityAt }
            : {}),
          ...(finalRecord.idleMs !== undefined ? { idleMs: finalRecord.idleMs } : {}),
          ...(finalRecord.lastProgress !== undefined ? { lastProgress: finalRecord.lastProgress } : {}),
          ...(finalRecord.recentStderr !== undefined ? { recentStderr: finalRecord.recentStderr } : {}),
          ...(finalRecord.parentRunId !== undefined ? { parentRunId: finalRecord.parentRunId } : {}),
          ...(finalRecord.rootRunId !== undefined ? { rootRunId: finalRecord.rootRunId } : {}),
          ...(finalRecord.callerBotId !== undefined ? { callerBotId: finalRecord.callerBotId } : {}),
          ...(finalRecord.callDepth !== undefined ? { callDepth: finalRecord.callDepth } : {}),
          ...(finalRecord.handoff !== undefined ? { handoff: finalRecord.handoff } : {}),
          ...(finalRecord.failureReport !== undefined ? { failureReport: finalRecord.failureReport } : {}),
          ...(finalRecord.outputRef !== undefined ? { outputRef: finalRecord.outputRef } : {}),
          ...(finalRecord.telemetry !== undefined ? { telemetry: finalRecord.telemetry } : {}),
          ...(recoveredFromRunId ? { recoveredFromRunId } : {}),
          ...(finalRecord.slotId !== undefined ? { slotId: finalRecord.slotId } : {}),
          ...(finalRecord.slotEpoch !== undefined ? { slotEpoch: finalRecord.slotEpoch } : {}),
          ...(finalRecord.daemonRunId !== undefined ? { daemonRunId: finalRecord.daemonRunId } : {}),
          ...(finalRecord.isolationMode !== undefined ? { isolationMode: finalRecord.isolationMode } : {}),
          ...(finalRecord.mergeStatus !== undefined ? { mergeStatus: finalRecord.mergeStatus } : {}),
          ...(finalRecord.supersededByRunId !== undefined ? { supersededByRunId: finalRecord.supersededByRunId } : {}),
          ...(finalRecord.multiModelGroupId !== undefined ? { multiModelGroupId: finalRecord.multiModelGroupId } : {}),
          ...(finalRecord.multiModelTaskHash !== undefined ? { multiModelTaskHash: finalRecord.multiModelTaskHash } : {}),
          ...(finalRecord.modelProfileKey !== undefined ? { modelProfileKey: finalRecord.modelProfileKey } : {}),
          ...(finalRecord.telemetry?.requestedModel !== undefined
            ? { requestedModel: finalRecord.telemetry.requestedModel }
            : {}),
          ...(finalRecord.diffPatchPath !== undefined ? { diffPatchPath: finalRecord.diffPatchPath } : {}),
          ...(finalRecord.changedFiles !== undefined ? { changedFiles: finalRecord.changedFiles } : {}),
          ...(preflightWarnings.length > 0 ? { preflightWarnings } : {}),
        },
      };
    };

    const makeRunningResponse = (runningRecord?: BotRunRecord, recoveredFromRunId?: string): DispatchResponse => {
      // Detach before returning so MCP request cancellation cannot kill the background CLI.
      detached = true;
      req.signal?.removeEventListener('abort', onCallerAbort);
      const targetRunId = runningRecord?.runId ?? runId;
      const targetBotId = runningRecord?.botId ?? bot.id;
      const targetAgent = runningRecord?.agent ?? bot.agent;
      const targetPerm = runningRecord?.permissionMode ?? bot.permissionMode;
      const targetPid = runningRecord ? runningRecord.pid : entry.pid;
      const targetLastActMs = runningRecord?.lastActivityAt
        ? (Date.parse(runningRecord.lastActivityAt) || entry.lastActivityMs)
        : entry.lastActivityMs;
      const targetLastProgress = runningRecord ? runningRecord.lastProgress : entry.lastProgress;
      const targetRecentStderr = runningRecord ? runningRecord.recentStderr : entry.recentStderr;
      const targetSlotId = runningRecord?.slotId ?? entry.slotId;
      const targetSlotEpoch = runningRecord?.slotEpoch ?? entry.slotEpoch;
      const targetDaemonRunId = runningRecord?.daemonRunId ?? entry.daemonRunId;
      const targetIsolation = runningRecord?.isolationMode ?? entry.isolationMode;
      const targetTelemetry = runningRecord?.telemetry ?? entry.daemonTelemetry ?? entry.telemetry.snapshot();
      const nowMs = Date.now();
      const elapsedMs = Math.max(0, runningRecord?.durationMs ?? (nowMs - startedMs));
      const idleMs = Math.max(0, runningRecord?.idleMs ?? (nowMs - targetLastActMs));
      const lastActivityAt = new Date(targetLastActMs).toISOString();
      const alive = targetPid !== undefined ? isProcessAlive(targetPid) : (runningRecord?.alive ?? true);
      const timeoutLabel = effectiveTimeoutMs === 0 ? 'unlimited' : `${effectiveTimeoutMs}ms timeout`;
      const progressNote = targetLastProgress ? ` | progress: ${targetLastProgress}` : '';
      const stderrNote = targetRecentStderr?.trim()
        ? ` | recentStderr: ${clipProgressText(targetRecentStderr, 200)}`
        : '';
      return {
        isError: false,
        result: {
          runId: targetRunId,
          botId: targetBotId,
          agent: targetAgent,
          permissionMode: targetPerm,
          executedBy: 'external_cli',
          status: 'running',
          exitCode: null,
          output: `Task is running in the background (${elapsedMs}ms elapsed / ${timeoutLabel}, pid: ${targetPid ?? 'pending'}, alive: ${alive}, idleMs: ${idleMs}${progressNote}${stderrNote}). Call get_bot_runs({ runId: "${targetRunId}", waitMs: ${Math.min(MAX_SYNC_WAIT_MS, RECOMMENDED_POLL_WAIT_MS)} }) to poll liveness/progress or wait for completion without re-dispatching.`,
          durationMs: elapsedMs,
          enforcementNote: runningRecord?.enforcementNote ?? previewEnforcementNote,
          ...(targetPid !== undefined ? { pid: targetPid } : {}),
          alive,
          lastActivityAt,
          idleMs,
          ...(targetLastProgress !== undefined ? { lastProgress: targetLastProgress } : {}),
          ...(targetRecentStderr !== undefined ? { recentStderr: targetRecentStderr } : {}),
          telemetry: targetTelemetry,
          ...(recoveredFromRunId ? { recoveredFromRunId } : {}),
          ...(targetSlotId !== undefined ? { slotId: targetSlotId } : {}),
          ...(targetSlotEpoch !== undefined ? { slotEpoch: targetSlotEpoch } : {}),
          ...(targetDaemonRunId !== undefined ? { daemonRunId: targetDaemonRunId } : {}),
          ...(targetIsolation !== undefined ? { isolationMode: targetIsolation } : {}),
          ...(parentRunId ? { parentRunId } : {}),
          ...(rootRunId ? { rootRunId } : {}),
          ...(callerBotId ? { callerBotId } : {}),
          ...(callDepth > 0 || parentRunId ? { callDepth } : {}),
          ...(req.multiModelGroupId ? { multiModelGroupId: req.multiModelGroupId } : {}),
          ...(req.multiModelTaskHash ? { multiModelTaskHash: req.multiModelTaskHash } : {}),
          modelProfileKey: resolvedProfileKey,
          ...(bot.model ? { requestedModel: bot.model } : {}),
          ...(preflightWarnings.length > 0 ? { preflightWarnings } : {}),
        },
      };
    };

    if (effectiveWaitMs === 0) {
      if (cancelReason !== null) {
        return toTerminalResponse(await done);
      }
      return makeRunningResponse();
    }

    const waitDeadline = startedMs + effectiveWaitMs;
    let waitTimer: NodeJS.Timeout | undefined;
    try {
      const winner = await Promise.race([
        done.then((record) => ({ kind: 'done' as const, record })),
        new Promise<{ kind: 'wait_elapsed' }>((resolve) => {
          waitTimer = setTimeout(() => resolve({ kind: 'wait_elapsed' }), effectiveWaitMs);
          waitTimer.unref();
        }),
      ]);

      if (winner.kind === 'wait_elapsed') {
        if (entry.supersededByRunId) {
          const latest = await this.resolveLatestEpochRun(runId);
          if (latest && latest.runId !== runId) {
            const enriched = await this.enrichRun(latest);
            if (enriched.status !== 'running' && !this.activeRuns.get(enriched.runId)?.hotSwapping) {
              return toTerminalResponse(enriched, runId);
            }
            return makeRunningResponse(enriched, runId);
          }
        }
        return makeRunningResponse();
      }

      let finalRecord = winner.record;
      let hops = 0;
      while (finalRecord.supersededByRunId && hops < 16) {
        hops += 1;
        const latest = await this.resolveLatestEpochRun(finalRecord.runId);
        if (!latest || latest.runId === finalRecord.runId) break;
        const remaining = Math.max(0, waitDeadline - Date.now());
        const latestHotSwapping = Boolean(this.activeRuns.get(latest.runId)?.hotSwapping);
        if ((latest.status === 'running' || latestHotSwapping) && remaining > 0 && !req.signal?.aborted) {
          const waited = await this.waitForRun(latest.runId, remaining, req.signal).catch(() => undefined);
          finalRecord = waited ?? (await this.enrichRun(latest));
          if (finalRecord.supersededByRunId) continue;
          if (finalRecord.status === 'running') {
            return makeRunningResponse(finalRecord, runId);
          }
          break;
        }
        finalRecord = await this.enrichRun(latest);
        if (finalRecord.status === 'running') {
          return makeRunningResponse(finalRecord, runId);
        }
      }

      return toTerminalResponse(finalRecord, finalRecord.runId !== runId ? runId : undefined);
    } finally {
      if (waitTimer) clearTimeout(waitTimer);
    }
  }

  async enrichRun(run: BotRunRecord, reconcile = true): Promise<BotRunRecord> {
    const entry = this.activeRuns.get(run.runId);
    if (run.status !== 'running' && !entry?.hotSwapping) return run;
    if (entry) {
      const nowMs = Date.now();
      const maskAsRunning = Boolean(entry.hotSwapping && !entry.supersededByRunId);
      return {
        ...run,
        ...(maskAsRunning ? { status: 'running' as const } : {}),
        ...(entry.pid !== undefined ? { pid: entry.pid } : {}),
        alive: maskAsRunning ? true : (entry.pid !== undefined ? isProcessAlive(entry.pid) : true),
        lastActivityAt: new Date(entry.lastActivityMs).toISOString(),
        idleMs: Math.max(0, nowMs - entry.lastActivityMs),
        durationMs: Math.max(0, nowMs - entry.startedMs),
        ...(entry.lastProgress !== undefined ? { lastProgress: entry.lastProgress } : {}),
        ...(entry.recentStderr !== undefined ? { recentStderr: entry.recentStderr } : {}),
        ...(entry.slotId !== undefined ? { slotId: entry.slotId } : {}),
        ...(entry.slotEpoch !== undefined ? { slotEpoch: entry.slotEpoch } : {}),
        ...(entry.daemonRunId !== undefined ? { daemonRunId: entry.daemonRunId } : {}),
        ...(entry.isolationMode !== undefined ? { isolationMode: entry.isolationMode } : {}),
        ...(entry.mergeStatus !== undefined ? { mergeStatus: entry.mergeStatus } : {}),
        ...(entry.supersededByRunId !== undefined ? { supersededByRunId: entry.supersededByRunId } : {}),
        telemetry: entry.daemonTelemetry ?? entry.telemetry.snapshot(),
      };
    }

    const nowMs = Date.now();
    const refMs = Date.parse(run.lastActivityAt ?? run.startedAt);
    const idleMs = Number.isFinite(refMs) ? Math.max(0, nowMs - refMs) : 0;

    if (isProcessAlive(run.pid)) return { ...run, alive: true, idleMs };

    // The owning router can still be writing the terminal result after its CLI exits.
    if (run.ownerPid !== process.pid && isProcessAlive(run.ownerPid)) {
      return { ...run, alive: run.pid === undefined, idleMs };
    }
    const startMs = Date.parse(run.startedAt);
    const ageMs = Number.isFinite(startMs) ? Math.max(0, nowMs - startMs) : idleMs;
    if (run.pid === undefined && (run.ownerPid === undefined || run.ownerPid === process.pid) && ageMs <= STALE_NO_PID_MS) {
      return { ...run, alive: true, idleMs, lastProgress: run.lastProgress ?? 'Starting in another process...' };
    }

    const patch = deadRunPatch(run, nowMs, reconcile);
    if (!reconcile) return { ...run, ...patch };
    return await this.store.updateRun(run.runId, patch).catch(() => undefined) ?? { ...run, ...patch };
  }

  async enrichRuns(runs: BotRunRecord[]): Promise<BotRunRecord[]> {
    return Promise.all(runs.map((run) => this.enrichRun(run)));
  }

  async getChildRuns(rootOrParentRunId: string): Promise<BotRunRecord[]> {
    const runs = await this.store.listRuns();
    const tree = groupRunsByRoot(runs).get(rootOrParentRunId);
    const descendants = (tree ?? runs).filter((run) => run.runId !== rootOrParentRunId &&
      (tree !== undefined || run.parentRunId === rootOrParentRunId));
    if (descendants.length === 0) return [];
    const enriched = await this.enrichRuns(descendants);
    enriched.sort((a, b) => {
      const ta = Date.parse(a.startedAt);
      const tb = Date.parse(b.startedAt);
      if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return ta - tb;
      return a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0;
    });
    return enriched;
  }

  summarizeRunTree(rootRun: BotRunRecord, childRuns: readonly BotRunRecord[]): RunTreeSummary {
    const all = [rootRun, ...childRuns];
    const summary: RunTreeSummary = {
      rootRunId: rootRun.rootRunId ?? rootRun.runId,
      total: all.length,
      running: 0,
      completed: 0,
      failed: 0,
      denied: 0,
      timeout: 0,
      cancelled: 0,
      activeBots: [],
    };
    const activeBotSet = new Set<string>();
    for (const r of all) {
      summary[r.status] += 1;
      if (r.status === 'running' && r.alive !== false) {
        activeBotSet.add(r.botId);
      }
    }
    summary.activeBots = Array.from(activeBotSet);
    return summary;
  }

  async waitForRun(
    runId: string,
    waitMs = 0,
    signal?: AbortSignal,
  ): Promise<BotRunRecord | undefined> {
    assertValidSyncWaitMs(waitMs);

    const entry = this.activeRuns.get(runId);
    if (entry) {
      if (waitMs > 0 && !signal?.aborted) {
        let timer: NodeJS.Timeout | undefined;
        let onAbort: (() => void) | undefined;
        try {
          const winner = await Promise.race([
            entry.done.then((record) => ({ kind: 'done' as const, record })),
            new Promise<{ kind: 'wait_done' }>((resolve) => {
              timer = setTimeout(() => resolve({ kind: 'wait_done' }), waitMs);
              timer.unref();
              if (signal) {
                onAbort = () => resolve({ kind: 'wait_done' });
                signal.addEventListener('abort', onAbort, { once: true });
              }
            }),
          ]);
          if (winner.kind === 'done') {
            return winner.record;
          }
        } finally {
          if (timer) clearTimeout(timer);
          if (onAbort && signal) signal.removeEventListener('abort', onAbort);
        }
      }
      const stored = await this.store.getRun(runId);
      return stored ? await this.enrichRun(stored) : undefined;
    }

    const deadline = Date.now() + waitMs;
    while (true) {
      const stored = await this.store.getRun(runId);
      if (!stored) return undefined;
      const enriched = await this.enrichRun(stored);
      if (
        waitMs <= 0 ||
        signal?.aborted ||
        enriched.status !== 'running' ||
        Date.now() >= deadline
      ) {
        return enriched;
      }
      const remaining = deadline - Date.now();
      if (this.zerogrokd && stored.slotId) {
        const waitAc = new AbortController();
        let t: NodeJS.Timeout | undefined;
        let onAbort: (() => void) | undefined;
        try {
          await Promise.race([
            this.zerogrokd.waitSlot(stored.slotId, waitAc.signal).catch(() => undefined),
            new Promise<void>((resolve) => {
              t = setTimeout(resolve, remaining);
              t.unref();
              if (signal) {
                onAbort = () => resolve();
                signal.addEventListener('abort', onAbort, { once: true });
              }
            }),
          ]);
        } finally {
          waitAc.abort();
          if (t) clearTimeout(t);
          if (onAbort && signal) signal.removeEventListener('abort', onAbort);
        }
        const latest = await this.store.getRun(runId);
        const latestEnriched = latest ? await this.enrichRun(latest) : enriched;
        if (latestEnriched.status !== 'running' || signal?.aborted || Date.now() >= deadline) {
          return latestEnriched;
        }
      }

      const stepRemaining = deadline - Date.now();
      if (stepRemaining <= 0) {
        const latest = await this.store.getRun(runId);
        return latest ? await this.enrichRun(latest) : enriched;
      }
      const step = Math.min(CROSS_PROCESS_POLL_MS, Math.max(1, stepRemaining));
      await new Promise<void>((resolve) => {
        let done = false;
        let t: NodeJS.Timeout | undefined;
        let onAbort: (() => void) | undefined;
        let stopRunsWatch: (() => void) | undefined;
        const finish = () => {
          if (done) return;
          done = true;
          if (t) clearTimeout(t);
          stopRunsWatch?.();
          if (onAbort && signal) signal.removeEventListener('abort', onAbort);
          resolve();
        };
        t = setTimeout(finish, step);
        t.unref();
        if (signal) {
          if (signal.aborted) {
            finish();
            return;
          }
          onAbort = finish;
          signal.addEventListener('abort', onAbort, { once: true });
        }
        stopRunsWatch = this.watchStoreRuns(finish);
        // Close missed-event window between pre-loop store.getRun and fs.watch registration.
        void this.store.getRun(runId).then((fresh) => {
          if (!done && (!fresh || fresh.status !== 'running')) finish();
        }, () => {});
      });
    }
  }

  private watchStoreRuns(onChange: () => void): () => void {
    try {
      const watcher = watch(this.store.dataDir, (_eventType, filename) => {
        if (!filename || String(filename) === 'runs.json') {
          onChange();
        }
      });
      watcher.on('error', () => {});
      watcher.unref();
      return () => {
        try {
          watcher.close();
        } catch {
          // ignore close errors
        }
      };
    } catch {
      return () => {};
    }
  }

  private async prepareChildExecutionContext(params: {
    runId: string;
    bot: BotConfig;
    rootRunId: string;
    conversationId?: string;
    callDepth: number;
    callChain: string[];
    cwd: string;
    bridgeSupported: boolean;
    peerCliEnabled: boolean;
    canCallPeers: boolean;
    allowedPeers: readonly BotConfig[];
    includeTextHandoffFallback: boolean;
    timeoutSec: number;
    uninitializedError: string;
    getSubmitHandoff: () => ((handoff: HandoffEnvelope) => Promise<void>) | undefined;
    dynamicBlocks: ReadonlyArray<string | undefined>;
  }): Promise<{
    effectiveContext: string;
    mcpBridgeSpec?: AdapterMcpBridgeSpec;
    peerEnv?: Record<string, string>;
  }> {
    const childScopePrompt = buildChildExecutionScopePrompt();
    const makeBinding = (): BridgeRunBinding => ({
      runId: params.runId,
      botId: params.bot.id,
      rootRunId: params.rootRunId,
      ...(params.conversationId ? { conversationId: params.conversationId } : {}),
      callDepth: params.callDepth,
      callChain: params.callChain,
      cwd: params.cwd,
      canCallPeers: params.canCallPeers,
      ...(params.bot.allowedPeerIds !== undefined ? { allowedPeerIds: params.bot.allowedPeerIds } : {}),
      onSubmitHandoff: async (handoff) => {
        const submit = params.getSubmitHandoff();
        if (!submit) throw new Error(params.uninitializedError);
        await submit(handoff);
      },
    });

    if (params.bridgeSupported) {
      const mcpBridgeSpec = await this.bridge.registerRun(makeBinding(), params.timeoutSec);
      const effectiveContext = assembleExecutionContext(
        [
          childScopePrompt,
          buildHandoffContractPrompt('mcp', params.canCallPeers),
          buildMcpBridgeContext(params.allowedPeers, params.bot.id, mcpBridgeSpec.allowedToolNames),
        ],
        params.dynamicBlocks,
      );
      return { effectiveContext, mcpBridgeSpec };
    }
    if (params.peerCliEnabled) {
      const cliBridgeSpec = await this.bridge.registerRun(makeBinding(), params.timeoutSec);
      const peerEnv: Record<string, string> = {
        AGENT_BOTS_DATA_DIR: this.store.dataDir,
        ZEROGROK_PEER_CLI: resolvePeerCliPath(),
        ZEROGROK_NODE_BIN: process.execPath,
        ZEROGROK_PARENT_RUN_ID: params.runId,
        ZEROGROK_ROOT_RUN_ID: params.rootRunId,
        ...(params.conversationId ? { ZEROGROK_CONVERSATION_ID: params.conversationId } : {}),
        ZEROGROK_CALLER_BOT_ID: params.bot.id,
        ZEROGROK_CALL_DEPTH: String(params.callDepth),
        ZEROGROK_CALL_CHAIN: params.callChain.join(','),
        ZEROGROK_BRIDGE_URL: cliBridgeSpec.url.replace(/\/mcp$/, '/cli-tool'),
        ZEROGROK_BRIDGE_TOKEN: cliBridgeSpec.token,
        ZEROGROK_BRIDGE_TIMEOUT_SEC: String(params.timeoutSec),
      };
      const effectiveContext = assembleExecutionContext(
        [
          childScopePrompt,
          buildHandoffContractPrompt('text', params.allowedPeers.length > 0),
          params.allowedPeers.length > 0
            ? buildPeerRosterContext(params.allowedPeers, params.bot.id, params.cwd)
            : undefined,
        ],
        params.dynamicBlocks,
      );
      return { effectiveContext, peerEnv };
    }
    const effectiveContext = assembleExecutionContext(
      [
        childScopePrompt,
        params.includeTextHandoffFallback ? buildHandoffContractPrompt('text', false) : undefined,
      ],
      params.dynamicBlocks,
    );
    return { effectiveContext };
  }

  async waitForRunTree(
    runId: string,
    waitMs = 0,
    options?: { afterEventId?: number; signal?: AbortSignal },
  ): Promise<{ run: BotRunRecord | undefined; recentEvents: CoordinatorTreeEvent[]; lastEventId: number }> {
    assertValidSyncWaitMs(waitMs);

    const active = this.activeRuns.get(runId);
    const storedInitial = active ? undefined : await this.store.getRun(runId);
    const rootRunId = active?.rootRunId ?? storedInitial?.rootRunId ?? runId;

    const loadCurrentRun = async (): Promise<BotRunRecord | undefined> => {
      const stored = await this.store.getRun(runId);
      return stored ? await this.enrichRun(stored) : undefined;
    };

    if (options?.afterEventId !== undefined) {
      const immediate = this.getCoordinatorEvents(rootRunId, options.afterEventId);
      if (immediate.events.length > 0) {
        return {
          run: await loadCurrentRun(),
          recentEvents: immediate.events,
          lastEventId: immediate.lastEventId,
        };
      }
    }

    const baselineEventId = options?.afterEventId ?? this.getCoordinatorEvents(rootRunId).lastEventId;
    const isActiveOrRunning = Boolean(active) || storedInitial?.status === 'running';

    if (waitMs > 0 && isActiveOrRunning && !options?.signal?.aborted) {
      const raceAc = new AbortController();
      let onCallerAbort: (() => void) | undefined;
      let waiterSet: Set<() => void> | undefined;
      let onMilestone: (() => void) | undefined;
      try {
        const milestonePromise = new Promise<void>((resolve) => {
          onMilestone = () => {
            if (this.getCoordinatorEvents(rootRunId, baselineEventId).events.length > 0) {
              resolve();
            }
          };
          waiterSet = this.rootCoordinatorWaiters.get(rootRunId);
          if (!waiterSet) {
            waiterSet = new Set();
            this.rootCoordinatorWaiters.set(rootRunId, waiterSet);
          }
          waiterSet.add(onMilestone);
          if (this.getCoordinatorEvents(rootRunId, baselineEventId).events.length > 0) {
            resolve();
          }
        });
        const callerAbortPromise = new Promise<void>((resolve) => {
          if (!options?.signal) return;
          onCallerAbort = () => resolve();
          options.signal.addEventListener('abort', onCallerAbort, { once: true });
        });
        await Promise.race([
          this.waitForRun(runId, waitMs, raceAc.signal).then(() => undefined),
          milestonePromise,
          callerAbortPromise,
        ]);
      } finally {
        raceAc.abort();
        if (waiterSet && onMilestone) {
          waiterSet.delete(onMilestone);
          if (waiterSet.size === 0) {
            this.rootCoordinatorWaiters.delete(rootRunId);
          }
        }
        if (onCallerAbort && options?.signal) {
          options.signal.removeEventListener('abort', onCallerAbort);
        }
      }
    }

    const run = await loadCurrentRun();
    const collected =
      options?.afterEventId !== undefined
        ? this.getCoordinatorEvents(rootRunId, options.afterEventId)
        : this.getCoordinatorEvents(rootRunId);
    return {
      run,
      recentEvents: collected.events,
      lastEventId: collected.lastEventId,
    };
  }

  private async cancelAllRunsAndCloseBridge(reason: 'reload' | 'shutdown'): Promise<{
    cancelledRunIds: string[];
    cancellationWarnings: string[];
  }> {
    this.acceptingRuns = false;
    await Promise.all(this.pendingStarts);
    const entries = Array.from(this.activeRuns.values());
    const cancelledRunIds = entries.filter((entry) => entry.cancel(reason)).map((entry) => entry.runId);
    try {
      await Promise.all(entries.map((entry) => entry.done));
    } finally {
      for (const ac of this.rootEventWatchers.values()) {
        ac.abort();
      }
      this.rootEventWatchers.clear();
      for (const rootId of Array.from(this.rootCoordinatorWaiters.keys())) {
        this.notifyCoordinatorWaiters(rootId);
      }
      this.rootCoordinatorWaiters.clear();
      this.rootCoordinatorEvents.clear();
      this.autoRecoveringSlots.clear();
      this.autoRetriedSameBotSlots.clear();
      this.slotSwapMeta.clear();
      this.warmPool.disposeAll();
      await this.bridge.close();
      await this.zerogrokd?.shutdown().catch(() => {});
    }
    const cancellationWarnings = entries.flatMap((entry) =>
      entry.cancellationWarning ? [entry.cancellationWarning] : [],
    );
    return { cancelledRunIds, cancellationWarnings };
  }

  async cancelActiveRunsForReload() {
    const { cancelledRunIds, cancellationWarnings } = await this.cancelAllRunsAndCloseBridge('reload');
    return {
      cancelledRunsCount: cancelledRunIds.length,
      cancelledRunIds,
      ...(cancellationWarnings.length > 0 ? { cancellationWarnings } : {}),
    };
  }

  shutdown(): void {
    this.acceptingRuns = false;
    for (const entry of Array.from(this.activeRuns.values())) {
      entry.cancel('shutdown');
    }
    for (const ac of this.rootEventWatchers.values()) {
      ac.abort();
    }
    this.rootEventWatchers.clear();
    for (const rootId of Array.from(this.rootCoordinatorWaiters.keys())) {
      this.notifyCoordinatorWaiters(rootId);
    }
    this.rootCoordinatorWaiters.clear();
    this.rootCoordinatorEvents.clear();
    this.autoRecoveringSlots.clear();
    this.slotSwapMeta.clear();
    this.warmPool.disposeAll();
    void this.bridge.close();
    void this.zerogrokd?.shutdown().catch(() => {});
  }

  shutdownAsync(): Promise<void> {
    this.shutdownPromise ??= this.cancelAllRunsAndCloseBridge('shutdown').then(() => undefined);
    return this.shutdownPromise;
  }

  async hydrateFullRun(run: BotRunRecord): Promise<BotRunRecord> {
    if (!run.outputRef) return run;
    const diskText = await readFullRunOutput(this.store.dataDir, run.runId);
    if (diskText === undefined) return run;
    return { ...run, output: diskText };
  }

  async readRunOutput(
    runId: string,
    opts: { offset?: number; limit?: number; scopeRootRunId?: string } = {},
  ): Promise<{
    runId: string;
    offset: number;
    nextOffset: number | null;
    totalChars: number;
    totalBytes: number;
    text: string;
  }> {
    const run = await this.store.getRun(runId);
    if (opts.scopeRootRunId) {
      if (!run) {
        throw new Error(`Run "${runId}" was not found`);
      }
      const targetRoot = run.rootRunId ?? run.runId;
      if (targetRoot !== opts.scopeRootRunId && run.runId !== opts.scopeRootRunId) {
        throw new Error(`Run "${runId}" is outside the active call tree`);
      }
    }
    return readRunOutputSlice(this.store.dataDir, runId, opts.offset, opts.limit, run?.output);
  }

  async buildFromRunsContext(
    fromRunIds: readonly string[],
    scopeRootRunId?: string,
  ): Promise<string> {
    const unique = Array.from(new Set(fromRunIds.map((id) => id.trim()).filter(Boolean))).slice(0, 6);
    if (unique.length === 0) return '';
    const blocks: string[] = ['[Prior Run Handoffs]'];
    for (const id of unique) {
      const run = await this.resolveLatestEpochRun(id);
      if (!run) {
        throw new Error(`Referenced run "${id}" was not found`);
      }
      if (scopeRootRunId) {
        const targetRoot = run.rootRunId ?? run.runId;
        if (targetRoot !== scopeRootRunId && run.runId !== scopeRootRunId) {
          throw new Error(`Referenced run "${id}" is outside the active call tree`);
        }
      }
      const compacted = compactRunForSummary(run);
      const summary = run.handoff?.summary ?? compacted.output;
      const lines = [`- runId=${run.runId} bot=${run.botId} status=${run.status}: ${summary}`];
      if (run.handoff?.artifacts.length) {
        lines.push(
          `  artifacts: ${run.handoff.artifacts.map((a) => `${a.kind}:${a.path}`).join(', ')}`,
        );
      }
      if (run.handoff?.evidence.length) {
        lines.push(`  evidence: ${run.handoff.evidence.join(' | ')}`);
      }
      if (run.failureReport) {
        const fr = run.failureReport;
        lines.push(
          `  failureReport: [${fr.category}] steps=${fr.stepsCompleted} tools=${fr.toolCallsTotal}${fr.touchedFiles.length ? ` touchedFiles=${fr.touchedFiles.join(', ')}` : ''} action=${fr.recommendedAction} | ${fr.reason}`,
        );
      }
      blocks.push(lines.join('\n'));
    }
    return truncateUtf8(blocks.join('\n'), 4_000);
  }

  async checkHealth(agent?: AgentType): Promise<HealthStatus[]> {
    const targets: readonly AgentType[] = agent ? [agent] : AGENT_TYPES;
    return Promise.all(
      targets.map(async (target) => {
        const adapter = this.registry.get(target);
        if (!adapter) return unregisteredHealth(target);
        try {
          const health = await adapter.checkHealth(this.runner);
          return {
            ...health,
            authDetail: truncateUtf8(health.authDetail, 4096),
          };
        } catch (err) {
          const fallback = unregisteredHealth(target);
          return {
            ...fallback,
            authDetail: truncateUtf8(err instanceof Error ? err.message : String(err), 4096),
          };
        }
      }),
    );
  }

  private nextOptionsFetchSeq(agent: AgentType): number {
    const seq = (this.optionsFetchSeq.get(agent) ?? 0) + 1;
    this.optionsFetchSeq.set(agent, seq);
    return seq;
  }

  private async persistOptionsCatalogIfLatest(
    agent: AgentType,
    seq: number,
    catalog: AgentOptionsCatalog,
  ): Promise<void> {
    if (this.optionsFetchSeq.get(agent) !== seq) return;
    this.optionsCache.set(agent, catalog);
    await this.store.saveAgentOptionsCatalog(agent, catalog).catch((err) => {
      console.error('[bot-router] Failed to persist agent options cache:', err);
    });
  }

  private buildUnavailableOptionsCatalog(agent: AgentType, error: string): AgentOptionsCatalog {
    return {
      agent,
      source: 'unavailable',
      models: [],
      supportsContextWindow: false,
      supportsReasoningEffort: false,
      supportsSpeedMode: false,
      error,
    };
  }

  private async probeAgentOptions(
    target: AgentType,
    previous?: AgentOptionsCatalog,
  ): Promise<AgentOptionsCatalog> {
    const seq = this.nextOptionsFetchSeq(target);
    const adapter = this.registry.get(target);
    if (!adapter || !adapter.discoverOptions) {
      const errMsg = adapter ? 'Option discovery unsupported by adapter' : 'Adapter not registered';
      return previous ? { ...previous, error: errMsg } : this.buildUnavailableOptionsCatalog(target, errMsg);
    }

    try {
      const catalog = await adapter.discoverOptions(this.runner);
      if (!catalog.error && catalog.models.length > 0) {
        await this.persistOptionsCatalogIfLatest(target, seq, catalog);
        return catalog;
      }
      if (previous) {
        if (this.optionsFetchSeq.get(target) === seq) {
          this.optionsCache.set(target, previous);
        }
        return { ...previous, error: catalog.error || 'Refresh returned no models' };
      }
      return catalog;
    } catch (err) {
      const rawErr = err instanceof Error ? err.message || err.name : String(err);
      const errMsg = truncateUtf8(rawErr || 'Unknown error', 4096);
      if (previous) {
        if (this.optionsFetchSeq.get(target) === seq) {
          this.optionsCache.set(target, previous);
        }
        return { ...previous, error: errMsg };
      }
      return {
        agent: target,
        source: 'error',
        models: [],
        supportsContextWindow: false,
        supportsReasoningEffort: false,
        supportsSpeedMode: false,
        error: errMsg,
      };
    }
  }

  private async getCachedOrProbeAgentOptions(target: AgentType): Promise<AgentOptionsCatalog> {
    const memCached = this.optionsCache.get(target);
    if (memCached) return memCached;

    const inFlight = this.optionsInFlight.get(target);
    if (inFlight) return inFlight;

    const loader = (async (): Promise<AgentOptionsCatalog> => {
      const latestMem = this.optionsCache.get(target);
      if (latestMem) return latestMem;

      const seqBeforeDisk = this.optionsFetchSeq.get(target) ?? 0;
      const diskCached = await this.store.getAgentOptionsCatalog(target);
      if (diskCached) {
        const afterDisk = this.optionsCache.get(target);
        if (afterDisk && (this.optionsFetchSeq.get(target) ?? 0) !== seqBeforeDisk) {
          return afterDisk;
        }
        if (!afterDisk) this.optionsCache.set(target, diskCached);
        return diskCached;
      }
      return this.probeAgentOptions(target);
    })().finally(() => {
      if (this.optionsInFlight.get(target) === loader) {
        this.optionsInFlight.delete(target);
      }
    });

    this.optionsInFlight.set(target, loader);
    return loader;
  }

  async getAgentOptions(agent?: AgentType, refresh = false): Promise<AgentOptionsCatalog[]> {
    const targets: readonly AgentType[] = agent ? [agent] : AGENT_TYPES;
    return Promise.all(
      targets.map(async (target) => {
        if (!refresh) {
          return this.getCachedOrProbeAgentOptions(target);
        }
        const previous = this.optionsCache.get(target) ?? (await this.store.getAgentOptionsCatalog(target));
        return this.probeAgentOptions(target, previous);
      }),
    );
  }

  async enrichRunsWithConversationId(runs: readonly BotRunRecord[]): Promise<BotRunRecord[]> {
    if (!this.conversationIndex || runs.length === 0) return [...runs];
    const resolvedMap = await this.conversationIndex.resolveConversationMap(runs);
    if (resolvedMap.size === 0) return [...runs];
    const physicalGroups = groupRunsByRoot(runs);
    const rootByRun = new Map<string, string>();
    for (const [rootId, nodes] of physicalGroups) {
      for (const n of nodes) rootByRun.set(n.runId, rootId);
    }
    return runs.map((run) => {
      if (run.conversationId?.trim()) return run;
      const rootId = rootByRun.get(run.runId) ?? run.rootRunId ?? run.runId;
      const convId = resolvedMap.get(rootId);
      return convId ? { ...run, conversationId: convId } : run;
    });
  }

  async queryRunEvents(req: {
    rootRunId: string;
    projectId?: string;
    runId?: string;
    afterSeqByRun?: Record<string, number>;
    limit?: number;
  }): Promise<{
    rootRunId: string;
    streams: Array<{
      runId: string;
      events: RunStreamEvent[];
      nextSeq: number;
      earliestSeq: number;
      hasMore: boolean;
    }>;
  }> {
    const stored = await this.enrichRunsWithConversationId(await this.store.listRuns());
    const convGroups = groupRunsByConversationOrRoot(stored);
    const isConvGroup = Boolean(parseConversationGroupId(req.rootRunId));
    const treeRuns = (isConvGroup ? convGroups : groupRunsByRoot(stored)).get(req.rootRunId) ?? [];
    if (treeRuns.length === 0) {
      return { rootRunId: req.rootRunId, streams: [] };
    }
    const rawProject = req.projectId?.trim();
    if (rawProject && rawProject !== ALL_PROJECTS) {
      const expectedProj = rawProject === UNATTRIBUTED_PROJECT ? UNATTRIBUTED_PROJECT : normalizeWorkspacePath(rawProject);
      const resolveConvProj = (convId: string) => {
        const ws = readConversationWorkspace(this.store.dataDir, convId);
        return ws ? normalizeWorkspacePath(ws) : undefined;
      };
      const convId = isConvGroup
        ? parseConversationGroupId(req.rootRunId)
        : treeRuns.find((r) => r.runId === req.rootRunId)?.conversationId?.trim()
          || treeRuns.find((r) => r.conversationId?.trim())?.conversationId?.trim();
      const convKey = convId ? conversationGroupId(convId) : undefined;
      const convNodes = convKey ? convGroups.get(convKey) : undefined;
      const resolvedProj = convKey && convNodes
        ? resolveGroupProject(convKey, convNodes, resolveProjectPath, resolveConvProj)
        : resolveTreeProject(req.rootRunId, treeRuns, resolveProjectPath);
      if (resolvedProj !== expectedProj) {
        return { rootRunId: req.rootRunId, streams: [] };
      }
    }

    const targets = req.runId
      ? treeRuns.filter((r) => r.runId === req.runId)
      : treeRuns;
    const perRunLimit = Math.max(1, Math.min(300, req.limit ?? 120));
    const maxWireBytes = 256 * 1024;
    let remainingBytes = maxWireBytes;
    const streams: Array<{
      runId: string;
      events: RunStreamEvent[];
      nextSeq: number;
      earliestSeq: number;
      hasMore: boolean;
    }> = [];

    for (const run of targets) {
      const afterSeq = req.afterSeqByRun?.[run.runId] ?? 0;
      const active = this.activeRuns.get(run.runId);
      const rawSlice = active
        ? active.telemetry.getEvents(afterSeq, perRunLimit)
        : await readRunEvents(this.store.dataDir, run.runId, { afterSeq, limit: perRunLimit });

      const keptEvents: RunStreamEvent[] = [];
      let hasMore = rawSlice.hasMore;
      for (const ev of rawSlice.events) {
        const bytes = Buffer.byteLength(JSON.stringify(ev), 'utf8') + 2;
        if (bytes > remainingBytes && keptEvents.length > 0) {
          hasMore = true;
          break;
        }
        remainingBytes = Math.max(0, remainingBytes - bytes);
        keptEvents.push(ev);
      }

      const nextSeq = keptEvents.length > 0
        ? keptEvents[keptEvents.length - 1].seq
        : rawSlice.nextSeq;
      streams.push({
        runId: run.runId,
        events: keptEvents,
        nextSeq,
        earliestSeq: rawSlice.earliestSeq,
        hasMore,
      });
    }

    return { rootRunId: req.rootRunId, streams };
  }

  getActiveRunIds(): string[] {
    return Array.from(this.activeRuns.keys());
  }

  async cancelRun(req: { runId: string; cascade?: boolean }): Promise<CancelRunResult> {
    const cascade = Boolean(req.cascade);
    const targetEntry = this.activeRuns.get(req.runId);
    const stored = await this.store.getRun(req.runId);
    if (!targetEntry && !stored) {
      throw new BotRouterError('run_not_found', `Run "${req.runId}" not found.`);
    }

    const rootRunId = targetEntry?.rootRunId ?? targetEntry?.runId ?? stored?.rootRunId ?? req.runId;
    const inProcessTargets = cascade
      ? Array.from(this.activeRuns.values()).filter(
          (entry) => (entry.rootRunId ?? entry.runId) === rootRunId,
        )
      : targetEntry
        ? [targetEntry]
        : [];

    const cancelledRunIds = new Set<string>();
    const warnings: string[] = [];
    for (const entry of inProcessTargets) {
      if (entry.cancel('caller', cascade)) {
        cancelledRunIds.add(entry.runId);
      }
    }

    if (inProcessTargets.length > 0) {
      let waitTimer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          Promise.allSettled(inProcessTargets.map((entry) => entry.done)),
          new Promise<void>((resolve) => {
            waitTimer = setTimeout(resolve, 3_000);
            waitTimer.unref();
          }),
        ]);
      } finally {
        if (waitTimer) clearTimeout(waitTimer);
      }
      for (const entry of inProcessTargets) {
        if (entry.cancellationWarning) warnings.push(entry.cancellationWarning);
      }
    }

    const diskCandidates = cascade
      ? (await this.store.listRuns()).filter(
          (run) => (run.rootRunId ?? run.runId) === rootRunId && run.status === 'running',
        )
      : stored && stored.status === 'running'
        ? [stored]
        : [];

    await Promise.all(
      diskCandidates.map(async (run) => {
        if (this.activeRuns.has(run.runId) && cancelledRunIds.has(run.runId)) {
          return;
        }
        if (this.zerogrokd && run.daemonRunId) {
          await this.zerogrokd.cancelRun(run.daemonRunId, cascade, 'user_cancel').catch(() => {});
        }
        const wasAlive = run.pid !== undefined && run.pid > 1 && run.pid !== process.pid && isProcessAlive(run.pid);
        if (wasAlive && run.pid !== undefined) {
          await killProcessGroupWithEscalation(run.pid);
        }
        const latest = await this.store.getRun(run.runId);
        if (latest && latest.status === 'running') {
          await this.store.updateRun(run.runId, {
            status: 'cancelled',
            alive: false,
            finishedAt: new Date().toISOString(),
            error: wasAlive
              ? 'Execution cancelled by user'
              : 'Execution cancelled (process no longer running)',
          });
          cancelledRunIds.add(run.runId);
        }
      }),
    );

    if (cancelledRunIds.size === 0 && stored && stored.status !== 'running') {
      return {
        cancelled: false,
        alreadyTerminal: true,
        cascade,
        runId: req.runId,
        rootRunId,
        cancelledRunIds: [],
      };
    }

    return {
      cancelled: cancelledRunIds.size > 0,
      cascade,
      runId: req.runId,
      rootRunId,
      cancelledRunIds: Array.from(cancelledRunIds),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  async cancelConversationRuns(conversationId: string): Promise<CancelRunResult> {
    const convId = conversationId.trim();
    if (!isValidConversationId(convId)) {
      return {
        cancelled: false,
        alreadyTerminal: true,
        cascade: true,
        runId: '',
        rootRunId: '',
        cancelledRunIds: [],
      };
    }

    const nextEpoch = (this.conversationCancelEpochs.get(convId) ?? 0) + 1;
    if (!this.conversationCancelEpochs.has(convId) && this.conversationCancelEpochs.size >= 500) {
      const oldest = this.conversationCancelEpochs.keys().next().value;
      if (oldest !== undefined) this.conversationCancelEpochs.delete(oldest);
    }
    this.conversationCancelEpochs.set(convId, nextEpoch);

    // T+0ms synchronous in-process cancel before store/transcript I/O.
    const matchedRootIds = new Set<string>();
    const immediatelyCancelledIds = new Set<string>();
    for (const entry of this.activeRuns.values()) {
      if (entry.conversationId?.trim() === convId) {
        matchedRootIds.add(entry.rootRunId ?? entry.runId);
      }
    }
    for (const entry of this.activeRuns.values()) {
      const rootId = entry.rootRunId ?? entry.runId;
      if (entry.conversationId?.trim() === convId || matchedRootIds.has(rootId)) {
        if (entry.cancel('caller', true)) {
          immediatelyCancelledIds.add(entry.runId);
        }
      }
    }

    const stored = await this.enrichRunsWithConversationId(await this.store.listRuns());
    const groups = groupRunsByRoot(stored);
    const targetAnchors = new Map<string, string>();

    for (const [rootId, nodes] of groups) {
      const belongs =
        matchedRootIds.has(rootId) ||
        nodes.some((n) => n.conversationId?.trim() === convId);
      if (!belongs) continue;
      const runningNode = nodes.find((n) => n.status === 'running' || this.activeRuns.has(n.runId));
      if (!runningNode) continue;
      const anchorRunId = nodes.find((n) => n.runId === rootId)?.runId ?? runningNode.runId;
      targetAnchors.set(rootId, anchorRunId);
    }
    for (const rootId of matchedRootIds) {
      if (targetAnchors.has(rootId)) continue;
      const activeMatch = Array.from(this.activeRuns.values()).find(
        (entry) => (entry.rootRunId ?? entry.runId) === rootId,
      );
      if (activeMatch) {
        targetAnchors.set(rootId, activeMatch.runId);
      }
    }

    const cancelledRunIds = new Set<string>(immediatelyCancelledIds);
    const warnings: string[] = [];
    await Promise.all(
      Array.from(targetAnchors.values()).map(async (anchorRunId) => {
        try {
          const res = await this.cancelRun({ runId: anchorRunId, cascade: true });
          for (const id of res.cancelledRunIds) cancelledRunIds.add(id);
          if (res.warnings) warnings.push(...res.warnings);
        } catch (err) {
          warnings.push(err instanceof Error ? err.message : String(err));
        }
      }),
    );

    const groupId = conversationGroupId(convId);
    return {
      cancelled: cancelledRunIds.size > 0,
      ...(cancelledRunIds.size === 0 ? { alreadyTerminal: true } : {}),
      cascade: true,
      runId: groupId,
      rootRunId: groupId,
      cancelledRunIds: Array.from(cancelledRunIds),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  async cancelAllActiveRuns(req: { projectId?: string } = {}): Promise<CancelRunResult> {
    const rawScope = req.projectId?.trim();
    const scope =
      !rawScope || rawScope === ALL_PROJECTS
        ? ALL_PROJECTS
        : rawScope === UNATTRIBUTED_PROJECT
          ? UNATTRIBUTED_PROJECT
          : normalizeWorkspacePath(rawScope);
    const stored = await this.enrichRunsWithConversationId(await this.store.listRuns());
    const groups = groupRunsByRoot(stored);
    const displayGroups = groupRunsByConversationOrRoot(stored);
    const projectPaths = new Map<string, string>();
    const resolveCachedProjectPath = (cwd: string) => {
      const cached = projectPaths.get(cwd) ?? resolveProjectPath(cwd);
      projectPaths.set(cwd, cached);
      return cached;
    };
    const convProjects = new Map<string, string | undefined>();
    const resolveCachedConvProject = (convId: string) => {
      if (convProjects.has(convId)) return convProjects.get(convId);
      const ws = readConversationWorkspace(this.store.dataDir, convId);
      const proj = ws ? normalizeWorkspacePath(ws) : undefined;
      convProjects.set(convId, proj);
      return proj;
    };
    const groupProjectByPhysicalRoot = new Map<string, string>();
    const groupProjectByConversation = new Map<string, string>();
    for (const [groupKey, nodes] of displayGroups) {
      const groupProj = resolveGroupProject(groupKey, nodes, resolveCachedProjectPath, resolveCachedConvProject);
      const convId = parseConversationGroupId(groupKey);
      if (convId) groupProjectByConversation.set(convId, groupProj);
      for (const subRootId of groupRunsByRoot(nodes).keys()) {
        groupProjectByPhysicalRoot.set(subRootId, groupProj);
      }
    }

    const targetAnchors = new Map<string, string>();
    for (const [rootId, nodes] of groups) {
      const runningNode = nodes.find((r) => r.status === 'running' || this.activeRuns.has(r.runId));
      if (!runningNode) continue;
      if (scope !== ALL_PROJECTS) {
        const treeProject = groupProjectByPhysicalRoot.get(rootId) ?? resolveTreeProject(rootId, nodes, resolveCachedProjectPath);
        if (treeProject !== scope) continue;
      }
      const anchorRunId = nodes.find((r) => r.runId === rootId)?.runId ?? runningNode.runId;
      targetAnchors.set(rootId, anchorRunId);
    }
    for (const entry of this.activeRuns.values()) {
      const rootId = entry.rootRunId ?? entry.runId;
      if (targetAnchors.has(rootId)) continue;
      if (scope !== ALL_PROJECTS) {
        const nodes = groups.get(rootId);
        const convId = entry.conversationId?.trim();
        const convProject = convId
          ? groupProjectByConversation.get(convId) ?? resolveCachedConvProject(convId)
          : undefined;
        const treeProject = groupProjectByPhysicalRoot.get(rootId)
          ?? (convProject && convProject !== UNATTRIBUTED_PROJECT ? convProject : undefined)
          ?? (nodes ? resolveTreeProject(rootId, nodes, resolveCachedProjectPath) : resolveCachedProjectPath(entry.cwd));
        if (treeProject !== scope) continue;
      }
      targetAnchors.set(rootId, entry.runId);
    }

    const cancelledRunIds = new Set<string>();
    const warnings: string[] = [];
    for (const anchorRunId of targetAnchors.values()) {
      try {
        const res = await this.cancelRun({ runId: anchorRunId, cascade: true });
        for (const id of res.cancelledRunIds) cancelledRunIds.add(id);
        if (res.warnings) warnings.push(...res.warnings);
      } catch (err) {
        warnings.push(err instanceof Error ? err.message : String(err));
      }
    }

    return {
      cancelled: cancelledRunIds.size > 0,
      ...(cancelledRunIds.size === 0 ? { alreadyTerminal: true } : {}),
      cascade: true,
      all: true,
      ...(scope !== ALL_PROJECTS ? { projectId: scope } : {}),
      runId: '__all__',
      rootRunId: '__all__',
      cancelledRunIds: Array.from(cancelledRunIds),
      ...(warnings.length > 0 ? { warnings } : {}),
    };
  }

  async retryRun(req: {
    runId: string;
    botIdOverride?: string;
    cwdOverride?: string;
    waitMs?: number;
    signal?: AbortSignal;
  }): Promise<DispatchResponse & { retriedFromRunId: string }> {
    const original = await this.store.getRun(req.runId);
    if (!original) {
      throw new BotRouterError('run_not_found', `Run "${req.runId}" not found.`);
    }
    if (original.status === 'running' && !this.activeRuns.has(original.runId)) {
      const enriched = await this.enrichRun(original);
      if (enriched.status === 'running') {
        throw new BotRouterError('run_still_running', `Run "${req.runId}" is still running; cancel it before retrying.`);
      }
    } else if (original.status === 'running') {
      throw new BotRouterError('run_still_running', `Run "${req.runId}" is still running; cancel it before retrying.`);
    }

    const sourceRun = original.conversationId
      ? original
      : (await this.enrichRunsWithConversationId([original]))[0] ?? original;
    const botId = req.botIdOverride?.trim() || sourceRun.botId;
    const isSameBot = botId === sourceRun.botId;
    const cwd =
      req.cwdOverride?.trim() ||
      (sourceRun.projectUnattributed ? undefined : sourceRun.cwd || undefined);
    const botForRetry = isSameBot ? await this.store.getBot(botId) : undefined;
    const retryProfile = botForRetry ? resolveProfileForRun(botForRetry, sourceRun) : undefined;
    const retryWritable = botForRetry
      ? botForRetry.permissionMode === 'agent' || botForRetry.permissionMode === 'full'
      : sourceRun.permissionMode === 'agent' || sourceRun.permissionMode === 'full';
    const sameCanonicalCwd =
      !cwd ||
      resolveCanonicalCwd(cwd) === (sourceRun.canonicalCwd ?? resolveCanonicalCwd(sourceRun.cwd || process.cwd()));
    const dispatched = await this.dispatchBot({
      botId,
      task: sourceRun.task,
      cwd,
      ...(sourceRun.conversationId ? { conversationId: sourceRun.conversationId } : {}),
      waitMs: req.waitMs ?? 0,
      signal: req.signal,
      retriedFromRunId: sourceRun.runId,
      ...(isSameBot &&
      sourceRun.isolationMode &&
      sourceRun.permissionMode === (botForRetry?.permissionMode ?? sourceRun.permissionMode)
        ? { isolationMode: sourceRun.isolationMode }
        : {}),
      ...(retryProfile ? { modelProfile: retryProfile } : {}),
      ...(sourceRun.multiModelGroupId && isSameBot
        ? {
            ...(sameCanonicalCwd
              ? {
                  multiModelGroupId: sourceRun.multiModelGroupId,
                  ...(sourceRun.multiModelTaskHash ? { multiModelTaskHash: sourceRun.multiModelTaskHash } : {}),
                }
              : {}),
            ...(retryWritable ? { skipMerge: true } : {}),
          }
        : {}),
    });
    return {
      ...dispatched,
      retriedFromRunId: sourceRun.runId,
    };
  }

  private async executeSpecViaZerogrokd(opts: {
    daemon: ZerogrokdClient;
    entry: ActiveRunEntry;
    slotId: string;
    effectiveRootId: string;
    parentRunId?: string;
    bot: BotConfig;
    executionCwd: string;
    isolationMode: IsolationMode;
    effectiveIdleTimeoutMs: number;
    req: DispatchRequest;
    spec: {
      cmd: string;
      args: string[];
      cwd: string;
      env?: Record<string, string>;
      unsetEnv?: readonly string[];
      stdin?: string;
      signal?: AbortSignal;
    };
    onStdoutChunk: (chunk: string) => void;
    onStderrChunk: (chunk: string) => void;
    onPidResolved: (pid: number) => void;
    getCancelReason: () => string | null;
    getCancelCascade: () => boolean;
  }) {
    const {
      daemon,
      entry,
      slotId,
      effectiveRootId,
      parentRunId,
      bot,
      executionCwd,
      isolationMode,
      effectiveIdleTimeoutMs,
      req,
      spec,
    } = opts;

    await daemon.ensureStarted();
    if (spec.signal?.aborted) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: 'Execution cancelled before daemon slot start',
        timedOut: false,
      };
    }

    let resolvedCmd = spec.cmd;
    if (bot.agent === 'codex') {
      const resolved = await daemon.resolveCodex(spec.cmd).catch(() => undefined);
      if (resolved?.resolvedNativeBinary && existsSync(resolved.resolvedNativeBinary)) {
        resolvedCmd = resolved.resolvedNativeBinary;
      }
    }

    const streamDir = path.join(os.tmpdir(), 'zg-streams', entry.runId);
    await mkdir(streamDir, { recursive: true });
    const outFile = path.join(streamDir, 'stdout.log');
    const errFile = path.join(streamDir, 'stderr.log');

    const outTailer = new FileStreamTailer(outFile, opts.onStdoutChunk);
    const errTailer = new FileStreamTailer(errFile, opts.onStderrChunk);
    outTailer.start();
    errTailer.start();
    entry.flushStderr = () => errTailer.flush();

    let parentDaemonRunId: string | undefined;
    let parentSlotId: string | undefined;
    if (parentRunId) {
      const activeParent = this.activeRuns.get(parentRunId);
      if (activeParent?.daemonRunId) {
        parentDaemonRunId = activeParent.daemonRunId;
        parentSlotId = activeParent.slotId;
      } else {
        const storedParent = await this.store.getRun(parentRunId).catch(() => undefined);
        if (storedParent?.daemonRunId) {
          parentDaemonRunId = storedParent.daemonRunId;
          parentSlotId = storedParent.slotId;
        }
      }
    }

    const effectiveArgs =
      isolationMode === 'cow'
        ? rewriteArgsForCowSandbox(bot.agent, spec.args, executionCwd)
        : spec.args;
    const wrapped = wrapWorkerWithFifoTee(resolvedCmd, effectiveArgs, outFile, errFile);

    const waitAc = new AbortController();
    entry.daemonWaitAbort = waitAc;
    let daemonRunId: string | undefined;
    let timedOut = false;

    const onAbort = () => {
      const reason = opts.getCancelReason() ?? 'caller';
      const cascadeCancel = opts.getCancelCascade();
      if (!entry.supersededByRunId && daemonRunId) {
        void daemon.cancelRun(daemonRunId, cascadeCancel, reason).catch(() => {});
      }
      waitAc.abort();
    };
    if (spec.signal?.aborted) {
      onAbort();
    } else {
      spec.signal?.addEventListener('abort', onAbort, { once: true });
    }

    try {
      const adapter = this.registry.get(bot.agent);
      const rawResumeSpec =
        bot.sessionPersistence === true && adapter?.buildResumeInvocation
          ? adapter.buildResumeInvocation(bot, {
              task: req.task,
              cwd: executionCwd,
              context: '{mailbox_json}',
              sessionId: '{session_id}',
            })
          : undefined;
      const wrappedResume = rawResumeSpec
        ? wrapWorkerWithFifoTee(
            rawResumeSpec.cmd,
            isolationMode === 'cow'
              ? rewriteArgsForCowSandbox(bot.agent, rawResumeSpec.args, executionCwd)
              : rawResumeSpec.args,
            outFile,
            errFile,
          )
        : undefined;

      const created = await daemon.createAndRunSlot({
        slotId,
        rootRunId: effectiveRootId,
        ...(parentDaemonRunId ? { parentRunId: parentDaemonRunId } : {}),
        ...(parentSlotId ? { parentSlotId } : {}),
        botId: bot.id,
        botName: bot.name,
        agent: bot.agent,
        permissionMode: bot.permissionMode,
        cwd: executionCwd,
        isolation: isolationMode,
        syncPeerCall: Boolean(req.syncPeerCall),
        contract: {
          contractVersion: 1,
          goalSpec: req.task,
          writeScopeGlobs: req.writeScopeGlobs ?? [],
          forbiddenPatterns: req.forbiddenPatterns ?? [],
          sideEffectClass: isolationMode === 'readonly' ? 'ReadOnly' : 'Idempotent',
          objectiveGates: req.objectiveGates ?? [],
          requiredOutputFields: [],
          requireMcpHandoff: req.requireMcpHandoff ?? false,
          ...(bot.maxTotalTokens !== undefined ? { maxTotalTokens: bot.maxTotalTokens } : {}),
          ...(bot.tokenWarningThreshold !== undefined
            ? { tokenWarningThreshold: bot.tokenWarningThreshold }
            : {}),
        },
        dependsOnSlots: req.dependsOnSlots ?? [],
        supervision: req.supervision ?? 'one_for_one',
        maxEpochs: req.maxEpochs ?? 4,
        transportTimeoutMs: effectiveIdleTimeoutMs > 0 ? effectiveIdleTimeoutMs : 0,
        semanticTimeoutMs: effectiveIdleTimeoutMs > 0 ? Math.max(effectiveIdleTimeoutMs, 180_000) : 0,
        ...(req.skipMerge ? { skipMerge: true } : {}),
        seatbeltProfile: resolveEffectiveSeatbeltProfile(bot),
        worker: {
          cmd: wrapped.cmd,
          args: wrapped.args,
          env: spec.env ?? {},
          ...(spec.unsetEnv && spec.unsetEnv.length > 0 ? { unsetEnv: [...spec.unsetEnv] } : {}),
          ...(spec.stdin !== undefined ? { stdinPrompt: spec.stdin } : {}),
          ...(rawResumeSpec && wrappedResume
            ? {
                resumeCmd: wrappedResume.cmd,
                resumeArgs: wrappedResume.args,
                ...(rawResumeSpec.stdin !== undefined ? { resumeStdinPrompt: rawResumeSpec.stdin } : {}),
              }
            : {}),
        },
      });

      daemonRunId = created.runId;
      entry.slotId = created.slotId;
      entry.daemonRunId = daemonRunId;
      entry.slotEpoch = created.fencing.epoch;
      entry.isolationMode = isolationMode;
      this.ensureRootEventWatcher(effectiveRootId);

      void this.store
        .updateRun(entry.runId, {
          slotId: created.slotId,
          slotEpoch: created.fencing.epoch,
          daemonRunId,
          isolationMode,
        })
        .catch(() => {});

      if (spec.signal?.aborted) {
        const reason = opts.getCancelReason() ?? 'caller';
        const cascadeCancel = opts.getCancelCascade();
        if (!entry.supersededByRunId) {
          await daemon.cancelRun(daemonRunId, cascadeCancel, reason).catch(() => {});
        }
        waitAc.abort();
      }

      const resolution = await daemon.waitSlot(created.slotId, waitAc.signal).catch(() => undefined);
      const dagMap = await this.syncDagTelemetryForRoot(effectiveRootId).catch(() => new Map<string, ZerogrokdRunRow>());
      const daemonRow = dagMap.get(daemonRunId);
      if (daemonRow?.pid !== undefined) {
        opts.onPidResolved(daemonRow.pid);
      }

      const stdout = await outTailer.stopAndReadAll(MAX_STDOUT_LINE_BUF);
      let stderr = await errTailer.stopAndReadAll(4 * 1024 * 1024);

      if (!entry.supersededByRunId) {
        entry.daemonStatus = daemonRow?.status;
        entry.daemonError = daemonRow?.error;
        const resolvedMergeStatus = daemonRow?.mergeStatus ?? resolution?.mergeOutcome?.status;
        if (resolvedMergeStatus) {
          entry.mergeStatus = resolvedMergeStatus;
        }
        const writeSet = resolution?.mergeOutcome?.writeSet;
        if (writeSet) {
          const changed = Array.from(
            new Set([...(writeSet.added ?? []), ...(writeSet.modified ?? []), ...(writeSet.deleted ?? [])]),
          );
          if (changed.length > 0) entry.changedFiles = changed;
        }
        if (resolution?.mergeOutcome?.conflictPatchPath) {
          entry.diffPatchPath = resolution.mergeOutcome.conflictPatchPath;
        }
        if (daemonRow?.status === 'timeout') {
          timedOut = true;
        }
        if (
          daemonRow?.error &&
          ['failed', 'denied', 'timeout', 'cancelled'].includes(daemonRow.status) &&
          !stderr.includes(daemonRow.error)
        ) {
          stderr = stderr ? `${stderr.trimEnd()}\n${daemonRow.error}` : daemonRow.error;
        }
      }

      const reason = opts.getCancelReason();
      if (reason === 'timeout' || reason === 'idle_timeout') {
        timedOut = true;
      }

      const exitCode = entry.supersededByRunId
        ? null
        : (daemonRow?.exitCode ?? (daemonRow?.status === 'completed' ? 0 : daemonRow ? 1 : null));

      return {
        exitCode,
        stdout,
        stderr,
        timedOut,
      };
    } finally {
      spec.signal?.removeEventListener('abort', onAbort);
      await outTailer.stopAndReadAll(1024).catch(() => {});
      await errTailer.stopAndReadAll(1024).catch(() => {});
      await rm(streamDir, { recursive: true, force: true }).catch(() => {});
    }
  }

  /**
   * Bypasses upstream parent and atomically hot-swaps a TaskSlot to epoch + 1 inside zerogrokd.
   */
  async hotSwapSlot(req: {
    slotId?: string;
    runId?: string;
    newBotId?: string;
    revisedTask?: string;
    progressSummary?: string;
    inheritPriorSandbox?: boolean;
    reason?: string;
    priorFailureReport?: FailureReport;
    callerCallChain?: readonly string[];
    waitMs?: number;
    signal?: AbortSignal;
  }): Promise<HotSwapSlotResult> {
    if (!this.zerogrokd) {
      throw new BotRouterError('hot_swap_failed', 'zerogrokd daemon is not enabled in this runtime.');
    }
    const disabled = pluginDispatchError(this.store.getPluginSettings());
    if (disabled) throw disabled;
    if (!this.acceptingRuns) {
      throw new BotRouterError('runtime_reloading', 'ZeroGrok runtime is reloading.');
    }

    const waitMs = req.waitMs ?? 0;
    assertValidSyncWaitMs(waitMs);

    let sourceRun: BotRunRecord | undefined;
    if (req.runId?.trim()) {
      sourceRun = await this.resolveLatestEpochRun(req.runId.trim());
    } else if (req.slotId?.trim()) {
      const allRuns = await this.store.listRuns({ limit: 200 });
      const cleanSlot = req.slotId.trim();
      sourceRun =
        allRuns.find((r) => r.slotId === cleanSlot && !r.supersededByRunId) ??
        allRuns.find((r) => r.slotId === cleanSlot);
    }
    if (!sourceRun) {
      throw new BotRouterError('run_not_found', `Target run or slot "${req.runId ?? req.slotId ?? ''}" not found.`);
    }
    const swapConvId = sourceRun.conversationId?.trim();
    const cancelEpochAtStart = swapConvId ? (this.conversationCancelEpochs.get(swapConvId) ?? 0) : 0;
    const requestedSlotId = req.slotId !== undefined ? req.slotId.trim() : undefined;
    if (requestedSlotId !== undefined && requestedSlotId !== sourceRun.slotId) {
      throw new BotRouterError(
        'invalid_request',
        `slotId "${requestedSlotId}" does not match run "${sourceRun.runId}" slot "${sourceRun.slotId ?? 'none'}".`,
      );
    }
    const slotId = requestedSlotId || sourceRun.slotId;
    if (!slotId) {
      throw new BotRouterError('hot_swap_failed', `Run "${sourceRun.runId}" is not bound to a zerogrokd TaskSlot.`);
    }

    const targetBotId = req.newBotId?.trim() || sourceRun.botId;
    const bots = await this.store.listBots();
    const configuredTargetBot = this.requireDispatchAccess(targetBotId, sourceRun.callerBotId, bots, this.store.getPluginSettings());
    const resolvedSwapProfile =
      targetBotId === sourceRun.botId ? resolveProfileForRun(configuredTargetBot, sourceRun) : undefined;
    const targetBot = resolvedSwapProfile ? applyModelProfile(configuredTargetBot, resolvedSwapProfile) : configuredTargetBot;
    const swapProfileKey = modelProfileKey(primaryModelProfile(targetBot));
    const targetAdapter = this.registry.get(targetBot.agent);
    if (!targetAdapter) {
      throw new BotRouterError('adapter_not_found', `No adapter registered for agent "${targetBot.agent}"`);
    }

    const newRunId = crypto.randomUUID();
    const rootRunId = sourceRun.rootRunId ?? sourceRun.runId;
    const executionCwd = sourceRun.canonicalCwd ?? (sourceRun.cwd || process.cwd());
    const isolationMode: IsolationMode =
      sourceRun.isolationMode ?? this.resolveIsolationMode(targetBot.permissionMode);
    const revisedTask = req.revisedTask?.trim() || sourceRun.task;

    const oldEntry = this.activeRuns.get(sourceRun.runId);
    const slotMeta = this.slotSwapMeta.get(slotId);
    const callDepth = sourceRun.callDepth ?? 0;
    const ancestorChain = Array.from(
      new Set(
        (req.callerCallChain?.length
          ? req.callerCallChain
          : slotMeta?.callChain?.length
            ? slotMeta.callChain
            : sourceRun.callerBotId
              ? [sourceRun.callerBotId]
              : []
        )
          .map((id) => id.trim())
          .filter(Boolean),
      ),
    );
    if (ancestorChain.includes(targetBot.id)) {
      throw new BotRouterError(
        'peer_cycle_detected',
        `Peer call cycle detected during hot-swap: ${[...ancestorChain, targetBot.id].join(' -> ')}`,
      );
    }
    const callChain = [...ancestorChain, targetBot.id];
    const allowedPeers = resolveAllowedPeers(targetBot, bots, callChain);
    const canCallPeers =
      callDepth < resolveMaxPeerCallDepth() &&
      (targetBot.permissionMode === 'agent' || targetBot.permissionMode === 'full'
        ? targetBot.allowedPeerIds === undefined || allowedPeers.length > 0
        : allowedPeers.length > 0);
    const bridgeSupported = supportsMcpBridge(targetAdapter, targetBot);
    if (slotMeta?.requireMcpHandoff && !bridgeSupported) {
      throw new BotRouterError(
        'invalid_request',
        `requireMcpHandoff=true on slot "${slotId}" is not supported for ${targetBot.agent}:${targetBot.permissionMode} (adapter has no MCP bridge in this mode).`,
      );
    }
    const peerCliEnabled =
      !bridgeSupported &&
      canCallPeers &&
      (targetBot.permissionMode === 'agent' || targetBot.permissionMode === 'full');
    const isSwapPeerCall = Boolean(sourceRun.parentRunId || sourceRun.callerBotId || callDepth > 0);

    const cleanBaseContext = stripPriorAttemptRecoveryContext(oldEntry?.baseContextForSwap ?? slotMeta?.baseContext);
    const inheritMultiModelGroup =
      targetBot.id === sourceRun.botId && revisedTask.trim() === sourceRun.task.trim();
    const swapSkipMerge =
      isolationMode === 'cow' &&
      Boolean(
        slotMeta?.skipMerge ??
          (inheritMultiModelGroup &&
            sourceRun.multiModelGroupId &&
            (targetBot.permissionMode === 'agent' || targetBot.permissionMode === 'full')),
      );
    if (cleanBaseContext || slotMeta?.requireMcpHandoff || swapSkipMerge || ancestorChain.length > 0) {
      this.recordSlotSwapMeta(slotId, {
        ...(cleanBaseContext ? { baseContext: cleanBaseContext } : {}),
        ...(slotMeta?.requireMcpHandoff ? { requireMcpHandoff: true } : {}),
        ...(swapSkipMerge ? { skipMerge: true } : {}),
        ...(ancestorChain.length > 0 ? { callChain: ancestorChain } : {}),
      });
    }
    let priorFailureReport = req.priorFailureReport ?? sourceRun.failureReport;
    if (!priorFailureReport && (sourceRun.status !== 'completed' || oldEntry?.hotSwapping)) {
      const priorEvents = await this.readRunEventItems(sourceRun.runId, 200);
      const priorStatus: Exclude<BotRunStatus, 'running' | 'completed'> =
        sourceRun.status === 'running' || sourceRun.status === 'completed' ? 'failed' : sourceRun.status;
      priorFailureReport = buildFailureReport({
        status: priorStatus,
        errorText: sourceRun.error ?? oldEntry?.recentStderr,
        rawOutput: sourceRun.output,
        stderr: oldEntry?.recentStderr ?? sourceRun.recentStderr,
        telemetry: oldEntry?.daemonTelemetry ?? oldEntry?.telemetry.snapshot() ?? sourceRun.telemetry,
        events: priorEvents,
        lastProgress: oldEntry?.lastProgress ?? sourceRun.lastProgress,
        attemptEpoch: sourceRun.slotEpoch ?? oldEntry?.slotEpoch,
      });
    }
    const directChildren = await this.store
      .listRuns({ limit: 200 })
      .then((all) => all.filter((r) => r.parentRunId === sourceRun.runId))
      .catch(() => [] as BotRunRecord[]);
    const linkedChildren: RecoveryLinkedChildSummary[] = directChildren.map((child) => ({
      runId: child.runId,
      ...(child.slotId ? { slotId: child.slotId } : {}),
      botId: child.botId,
      ...(child.botName ? { botName: child.botName } : {}),
      status: child.status,
      ...(child.handoff?.summary
        ? { summary: child.handoff.summary }
        : child.lastProgress
          ? { summary: child.lastProgress }
          : child.error
            ? { summary: child.error }
            : {}),
    }));

    const effectiveInheritSandbox =
      req.inheritPriorSandbox ??
      (isolationMode === 'cow' &&
        priorFailureReport?.category !== 'scope_violation' &&
        priorFailureReport?.category !== 'forbidden_pattern');

    let daemonChangedFiles: string[] | undefined;
    if (effectiveInheritSandbox) {
      const evRes = await this.zerogrokd
        .waitForEvents({ afterEventId: 0, rootRunId, waitMs: 0 })
        .catch(() => undefined);
      const failEv = evRes?.events
        .slice()
        .reverse()
        .find(
          (ev) =>
            ev.eventType === 'SlotAttemptFailed' &&
            (ev.runId === sourceRun.daemonRunId || ev.slotId === slotId),
        );
      const payload = failEv?.payload;
      if (isRecord(payload) && Array.isArray(payload.changedFiles)) {
        const files = payload.changedFiles.filter((f): f is string => typeof f === 'string');
        if (files.length > 0) daemonChangedFiles = files;
      }
    }

    const shouldBuildRecovery = Boolean(
      priorFailureReport ||
        req.progressSummary?.trim() ||
        linkedChildren.length > 0 ||
        daemonChangedFiles?.length,
    );
    const recoveryContext = shouldBuildRecovery
      ? buildPriorAttemptRecoveryContext({
          sourceRunId: sourceRun.runId,
          sourceBotId: sourceRun.botId,
          sourceEpoch: sourceRun.slotEpoch,
          isolationMode: sourceRun.isolationMode ?? isolationMode,
          ...(priorFailureReport ? { report: priorFailureReport } : {}),
          ...(req.progressSummary?.trim() ? { progressSummary: req.progressSummary.trim() } : {}),
          inheritedSandbox: effectiveInheritSandbox,
          ...(daemonChangedFiles?.length
            ? { inheritedChangedFiles: daemonChangedFiles }
            : priorFailureReport?.touchedFiles.length
              ? { inheritedChangedFiles: priorFailureReport.touchedFiles }
              : {}),
          ...(linkedChildren.length > 0 ? { linkedChildren } : {}),
        })
      : undefined;

    let submitHandoff: ((handoff: HandoffEnvelope) => Promise<void>) | undefined;
    const { effectiveContext, mcpBridgeSpec, peerEnv } = await this.prepareChildExecutionContext({
      runId: newRunId,
      bot: targetBot,
      rootRunId,
      conversationId: sourceRun.conversationId,
      callDepth,
      callChain,
      cwd: executionCwd,
      bridgeSupported,
      peerCliEnabled,
      canCallPeers,
      allowedPeers,
      includeTextHandoffFallback: isSwapPeerCall || targetBot.permissionMode !== 'chat',
      timeoutSec: MAX_BRIDGE_TIMEOUT_SEC,
      uninitializedError: 'Hot-swapped run has not initialized.',
      getSubmitHandoff: () => submitHandoff,
      dynamicBlocks: [cleanBaseContext, recoveryContext],
    });

    const effectiveBot: BotConfig = { ...targetBot };
    delete effectiveBot.timeoutMs;
    let priorNativeSessionId: string | undefined;
    if (
      targetBot.id === sourceRun.botId &&
      targetBot.sessionPersistence === true &&
      Boolean(targetAdapter.buildResumeInvocation) &&
      sourceRun.daemonRunId &&
      priorFailureReport?.category !== 'scope_violation' &&
      priorFailureReport?.category !== 'forbidden_pattern' &&
      priorFailureReport?.category !== 'auth_error'
    ) {
      const dag = await this.zerogrokd.inspectDag(rootRunId).catch(() => undefined);
      priorNativeSessionId = dag?.runs.find((r) => r.runId === sourceRun.daemonRunId)?.nativeSessionId?.trim();
    }
    const inv = priorNativeSessionId
      ? targetAdapter.buildResumeInvocation!(effectiveBot, {
          task: revisedTask,
          cwd: executionCwd,
          context: effectiveContext,
          sessionId: priorNativeSessionId,
          ...(mcpBridgeSpec ? { mcpBridge: mcpBridgeSpec } : {}),
        })
      : targetAdapter.buildInvocation(effectiveBot, {
          task: revisedTask,
          cwd: executionCwd,
          context: effectiveContext,
          ...(mcpBridgeSpec ? { mcpBridge: mcpBridgeSpec } : {}),
        });

    const streamDir = path.join(os.tmpdir(), 'zg-streams', newRunId);
    await mkdir(streamDir, { recursive: true });
    const outFile = path.join(streamDir, 'stdout.log');
    const errFile = path.join(streamDir, 'stderr.log');

    let resolvedCmd = inv.cmd;
    if (targetBot.agent === 'codex') {
      const resolved = await this.zerogrokd.resolveCodex(inv.cmd).catch(() => undefined);
      if (resolved?.resolvedNativeBinary && existsSync(resolved.resolvedNativeBinary)) {
        resolvedCmd = resolved.resolvedNativeBinary;
      }
    }
    const rewrittenArgs =
      isolationMode === 'cow' ? rewriteArgsForCowSandbox(targetBot.agent, inv.args, executionCwd) : inv.args;
    const wrapped = wrapWorkerWithFifoTee(resolvedCmd, rewrittenArgs, outFile, errFile);

    const startedMs = Date.now();
    const startedAt = new Date(startedMs).toISOString();
    const runTelemetry = new RunTelemetryAccumulator({
      runId: newRunId,
      botId: targetBot.id,
      botName: targetBot.name,
      agent: targetBot.agent,
      requestedModel: targetBot.model,
      requestedReasoningEffort: targetBot.reasoningEffort,
      task: revisedTask,
      startedAt,
    });
    const commandPreview = formatCommandPreview(inv.cmd, inv.args);
    const newRecord: BotRunRecord = {
      runId: newRunId,
      botId: targetBot.id,
      botName: targetBot.name,
      agent: targetBot.agent,
      permissionMode: targetBot.permissionMode,
      cwd: sourceRun.cwd || executionCwd,
      ...(sourceRun.projectUnattributed
        ? { projectUnattributed: true as const }
        : sourceRun.projectId
          ? { projectId: sourceRun.projectId }
          : {}),
      task: revisedTask,
      status: 'running',
      ownerPid: process.pid,
      exitCode: null,
      output: '',
      commandPreview,
      enforcementNote: inv.enforcementNote,
      startedAt,
      lastActivityAt: startedAt,
      telemetry: runTelemetry.snapshot(),
      slotId,
      slotEpoch: (sourceRun.slotEpoch ?? 1) + 1,
      isolationMode,
      ...(sourceRun.parentRunId ? { parentRunId: sourceRun.parentRunId } : {}),
      rootRunId,
      fromRunIds: [sourceRun.runId],
      ...(sourceRun.conversationId ? { conversationId: sourceRun.conversationId } : {}),
      ...(sourceRun.callerBotId ? { callerBotId: sourceRun.callerBotId } : {}),
      ...(sourceRun.callDepth !== undefined ? { callDepth: sourceRun.callDepth } : {}),
      ...(inheritMultiModelGroup && sourceRun.multiModelGroupId
        ? { multiModelGroupId: sourceRun.multiModelGroupId }
        : {}),
      ...(inheritMultiModelGroup && sourceRun.multiModelTaskHash
        ? { multiModelTaskHash: sourceRun.multiModelTaskHash }
        : {}),
      modelProfileKey: swapProfileKey,
    };

    if (oldEntry) {
      oldEntry.hotSwapping = true;
    }
    try {
      await this.store.checkRunAdmission(newRecord);
    } catch (err) {
      if (oldEntry) {
        oldEntry.hotSwapping = false;
      }
      this.bridge.unregisterRun(newRunId);
      await inv.cleanup?.().catch(() => {});
      await rm(streamDir, { recursive: true, force: true }).catch(() => {});
      if (err instanceof RunAdmissionError) {
        throw new BotRouterError(err.code, err.message);
      }
      throw err;
    }

    let swapResp: {
      newRunId: string;
      fencing: { epoch: number };
      oldRunId?: string;
      inheritedPriorSandbox?: boolean;
      inheritedChangedFiles?: string[];
      relinkedChildRunIds?: string[];
    };
    try {
      if (
        req.signal?.aborted ||
        oldEntry?.controller.signal.aborted ||
        (swapConvId && (this.conversationCancelEpochs.get(swapConvId) ?? 0) !== cancelEpochAtStart)
      ) {
        throw new Error('Hot-swap aborted because the run or conversation was cancelled.');
      }
      const swapWorkerEnv = buildWorkerEnvWithScrubbing({
        bot: effectiveBot,
        peerEnv,
        specEnv: inv.env,
        specUnsetEnv: inv.unsetEnv,
      });
      const swapRawResumeSpec =
        targetBot.sessionPersistence === true && targetAdapter.buildResumeInvocation
          ? targetAdapter.buildResumeInvocation(effectiveBot, {
              task: revisedTask,
              cwd: executionCwd,
              context: '{mailbox_json}',
              sessionId: '{session_id}',
              ...(mcpBridgeSpec ? { mcpBridge: mcpBridgeSpec } : {}),
            })
          : undefined;
      const swapWrappedResume = swapRawResumeSpec
        ? wrapWorkerWithFifoTee(
            swapRawResumeSpec.cmd,
            isolationMode === 'cow'
              ? rewriteArgsForCowSandbox(targetBot.agent, swapRawResumeSpec.args, executionCwd)
              : swapRawResumeSpec.args,
            outFile,
            errFile,
          )
        : undefined;
      swapResp = await this.zerogrokd.hotSwapSlot({
        slotId,
        newBotId: targetBot.id,
        newBotName: targetBot.name,
        newAgent: targetBot.agent,
        newPermissionMode: targetBot.permissionMode,
        revisedTask,
        inheritPriorSandbox: effectiveInheritSandbox,
        seatbeltProfile: resolveEffectiveSeatbeltProfile(targetBot),
        reason: req.reason?.trim() || 'coordinator_hot_swap',
        worker: {
          cmd: wrapped.cmd,
          args: wrapped.args,
          env: swapWorkerEnv.env,
          ...(swapWorkerEnv.unsetEnv.length > 0 ? { unsetEnv: swapWorkerEnv.unsetEnv } : {}),
          ...(inv.stdin !== undefined ? { stdinPrompt: inv.stdin } : {}),
          ...(swapRawResumeSpec && swapWrappedResume
            ? {
                resumeCmd: swapWrappedResume.cmd,
                resumeArgs: swapWrappedResume.args,
                ...(swapRawResumeSpec.stdin !== undefined ? { resumeStdinPrompt: swapRawResumeSpec.stdin } : {}),
              }
            : {}),
        },
      });
    } catch (err) {
      if (oldEntry) {
        oldEntry.hotSwapping = false;
      }
      this.bridge.unregisterRun(newRunId);
      await inv.cleanup?.().catch(() => {});
      await rm(streamDir, { recursive: true, force: true }).catch(() => {});
      throw new BotRouterError('hot_swap_failed', err instanceof Error ? err.message : String(err));
    }

    newRecord.slotEpoch = swapResp.fencing.epoch;
    newRecord.daemonRunId = swapResp.newRunId;

    const runController = new AbortController();
    let stdoutBuf = '';
    let submittedHandoff: HandoffEnvelope | undefined;
    let swapCancelReason: string | undefined;
    let swapTerminalStarted = false;
    const newEntry: ActiveRunEntry = {
      runId: newRunId,
      botId: targetBot.id,
      agent: targetBot.agent,
      ...(sourceRun.parentRunId ? { parentRunId: sourceRun.parentRunId } : {}),
      rootRunId,
      ...(sourceRun.conversationId ? { conversationId: sourceRun.conversationId } : {}),
      cwd: executionCwd,
      startedMs,
      lastActivityMs: startedMs,
      extraChildWaitMs: 0,
      telemetry: runTelemetry,
      eventWriteChain: Promise.resolve(),
      controller: runController,
      cancel: (reason, cascade = false) => {
        if (swapTerminalStarted) return false;
        swapCancelReason = reason;
        if (!newEntry.supersededByRunId && newEntry.daemonRunId) {
          void this.zerogrokd?.cancelRun(newEntry.daemonRunId, Boolean(cascade), reason).catch(() => {});
        }
        runController.abort();
        if (cascade) {
          this.cancelActiveDescendants(newRunId, reason);
        }
        return true;
      },
      done: Promise.resolve(newRecord),
      slotId,
      slotEpoch: swapResp.fencing.epoch,
      daemonRunId: swapResp.newRunId,
      isolationMode,
      ...(cleanBaseContext ? { baseContextForSwap: cleanBaseContext } : {}),
    };

    const queueEvents = (events: readonly RunStreamEvent[]) => {
      if (events.length === 0) return;
      const batch = events.map((ev) => ({ ...ev }));
      newEntry.eventWriteChain = newEntry.eventWriteChain
        .then(() => appendRunEvents(this.store.dataDir, newRunId, batch))
        .catch(() => {});
    };
    queueEvents(runTelemetry.getInitialEvents());
    queueEvents([
      runTelemetry.recordExternalEvent(
        'message',
        `[SlotHotSwapped] slot=${slotId} epoch=${swapResp.fencing.epoch} (${sourceRun.botId} -> ${targetBot.id})`,
        startedAt,
      ),
    ]);

    submitHandoff = async (handoff) => {
      if (swapTerminalStarted) throw new Error('Run has already exited.');
      newEntry.lastActivityMs = Date.now();
      const saved = await this.store.updateRun(
        newRunId,
        {
          handoff,
          lastActivityAt: new Date(newEntry.lastActivityMs).toISOString(),
        },
        handoff.status === 'done'
          ? (_current, children) => {
              const active = children.filter((child) => child.status === 'running').map((child) => child.runId);
              if (active.length) {
                throw new BotRouterError(
                  'active_children_pending',
                  `Cannot submit status="done" while direct peer run(s) are still running (${active.join(', ')}); call peer_wait first, or submit "partial", "blocked", or "failed".`,
                );
              }
              return undefined;
            }
          : undefined,
      );
      if (saved?.status !== 'running') throw new Error('Run is no longer active.');
      submittedHandoff = handoff;
      newEntry.submittedHandoff = handoff;
      queueEvents([runTelemetry.recordHandoff(handoff)]);
    };

    const outTailer = new FileStreamTailer(outFile, (chunk) => {
      newEntry.lastActivityMs = Date.now();
      const combined = stdoutBuf + chunk;
      const lines = combined.split('\n');
      stdoutBuf = lines.pop() ?? '';
      const evs: RunStreamEvent[] = [];
      const lineIso = new Date().toISOString();
      for (const line of lines) {
        const summary = summarizeStreamEvent(line, newEntry.lastProgress);
        if (summary) newEntry.lastProgress = summary;
        evs.push(...runTelemetry.ingestLine(line, lineIso));
      }
      queueEvents(evs);
    });
    const errTailer = new FileStreamTailer(errFile, (chunk) => {
      newEntry.lastActivityMs = Date.now();
      const cleanErr = stripAnsi(chunk);
      if (cleanErr.trim()) {
        newEntry.recentStderr = ((newEntry.recentStderr ?? '') + cleanErr).slice(-MAX_STDERR_TAIL_CHARS);
      }
    });
    outTailer.start();
    errTailer.start();
    newEntry.flushStderr = () => errTailer.flush();

    const daemon = this.zerogrokd;
    const waitAc = new AbortController();
    newEntry.daemonWaitAbort = waitAc;
    let admissionRejected = false;
    const onSwapAbort = () => waitAc.abort();
    runController.signal.addEventListener('abort', onSwapAbort, { once: true });

    const donePromise = (async (): Promise<BotRunRecord> => {
      try {
        const resolution = await daemon.waitSlot(slotId, waitAc.signal).catch(() => undefined);
        if (admissionRejected) {
          return newRecord;
        }
        const rawStdout = await outTailer.stopAndReadAll(MAX_STDOUT_LINE_BUF);
        const rawStderr = await errTailer.stopAndReadAll(4 * 1024 * 1024);
        if (stdoutBuf.trim()) {
          queueEvents(runTelemetry.ingestLine(stdoutBuf));
          stdoutBuf = '';
        }

        const dagMap = await this.syncDagTelemetryForRoot(rootRunId).catch(() => new Map<string, ZerogrokdRunRow>());
        const daemonRow = dagMap.get(swapResp.newRunId);
        if (newEntry.supersededByRunId) {
          await newEntry.eventWriteChain;
          const nowMs = Date.now();
          const patch: Partial<BotRunRecord> = {
            status: 'cancelled',
            alive: false,
            supersededByRunId: newEntry.supersededByRunId,
            finishedAt: new Date(nowMs).toISOString(),
            durationMs: Math.max(0, nowMs - startedMs),
            telemetry: newEntry.daemonTelemetry ?? runTelemetry.snapshot(),
          };
          return (await this.store.updateRun(newRunId, patch).catch(() => undefined)) ?? { ...newRecord, ...patch };
        }

        let effectiveStderr = rawStderr;
        if (
          daemonRow?.error &&
          ['failed', 'denied', 'timeout', 'cancelled'].includes(daemonRow.status) &&
          !effectiveStderr.includes(daemonRow.error)
        ) {
          effectiveStderr = effectiveStderr
            ? `${effectiveStderr.trimEnd()}\n${daemonRow.error}`
            : daemonRow.error;
        }

        // Reuse targetAdapter's native output parser on captured stdout/stderr for consistent classification.
        const parsed = await targetAdapter.execute(
          effectiveBot,
          {
            task: revisedTask,
            cwd: executionCwd,
            context: effectiveContext,
            ...(mcpBridgeSpec ? { mcpBridge: mcpBridgeSpec } : {}),
            signal: runController.signal,
          },
          async () => ({
            exitCode: daemonRow?.exitCode ?? (daemonRow?.status === 'completed' ? 0 : 1),
            stdout: rawStdout,
            stderr: effectiveStderr,
            timedOut: daemonRow?.status === 'timeout',
          }),
        );

        let finalStatus: Exclude<BotRunStatus, 'running'> = parsed.status;
        let errorText = parsed.status !== 'completed' ? (parsed.stderr || effectiveStderr || daemonRow?.error) : undefined;
        if (daemonRow?.error && finalStatus !== 'completed' && errorText && !errorText.includes(daemonRow.error)) {
          errorText = `${errorText.trimEnd()}\n${daemonRow.error}`;
        }
        const isExplicitSwapCancel =
          swapCancelReason === 'caller' || swapCancelReason === 'reload' || swapCancelReason === 'shutdown';
        if (isExplicitSwapCancel) {
          finalStatus = 'cancelled';
          errorText = daemonRow?.error ?? (swapCancelReason === 'reload' ? RELOAD_CANCEL_REASON : 'Execution cancelled');
        } else if (daemonRow?.status === 'denied') {
          finalStatus = 'denied';
          errorText = errorText ?? daemonRow.error ?? 'zerogrokd slot attempt denied';
        } else if (daemonRow?.status === 'failed' && finalStatus === 'completed') {
          finalStatus = 'failed';
          errorText = daemonRow.error ?? 'zerogrokd slot attempt failed';
        } else if (
          (daemonRow?.status === 'cancelled' || swapCancelReason !== undefined || runController.signal.aborted) &&
          !submittedHandoff
        ) {
          finalStatus = 'cancelled';
          errorText = daemonRow?.error ?? 'Execution cancelled';
        }
        if (
          !isExplicitSwapCancel &&
          submittedHandoff?.source === 'mcp_tool' &&
          submittedHandoff.status === 'done' &&
          finalStatus === 'cancelled'
        ) {
          finalStatus = 'completed';
          errorText = undefined;
        }
        swapTerminalStarted = true;

        const rawOutput = parsed.output || daemonRow?.outputPreview || effectiveStderr || errorText || '';
        const output = truncateUtf8(rawOutput, MAX_MCP_OUTPUT_BYTES);
        const outputRef = await persistRunOutput(this.store.dataDir, newRunId, rawOutput).catch(() => undefined);
        const handoff =
          submittedHandoff ??
          parseStructuredHandoffText(rawOutput) ??
          normalizeDaemonHandoff(daemonRow?.handoff ?? resolution?.handoff) ??
          buildFallbackHandoff(rawOutput, finalStatus, errorText);

        queueEvents(runTelemetry.finalize(finalStatus, rawOutput, errorText));
        await newEntry.eventWriteChain;

        const localTel = runTelemetry.snapshot();
        const finalTelemetry = newEntry.daemonTelemetry
          ? {
              ...localTel,
              ...newEntry.daemonTelemetry,
              tools: newEntry.daemonTelemetry.tools.length > 0 ? newEntry.daemonTelemetry.tools : localTel.tools,
              totalToolCalls: Math.max(newEntry.daemonTelemetry.totalToolCalls, localTel.totalToolCalls),
              throughSeq: Math.max(newEntry.daemonTelemetry.throughSeq, localTel.throughSeq),
            }
          : localTel;

        const recentEvents =
          finalStatus !== 'completed'
            ? await this.readRunEventItems(newRunId, 200)
            : [];
        const failureReport =
          finalStatus !== 'completed'
            ? buildFailureReport({
                status: finalStatus,
                errorText,
                rawOutput,
                stderr: effectiveStderr || newEntry.recentStderr,
                telemetry: finalTelemetry,
                events: recentEvents,
                lastProgress: newEntry.lastProgress,
                attemptEpoch: swapResp.fencing.epoch,
              })
            : undefined;

        const nowMs = Date.now();
        const mergeStatus = daemonRow?.mergeStatus ?? resolution?.mergeOutcome?.status;
        const writeSet = resolution?.mergeOutcome?.writeSet;
        const swapChangedFiles = writeSet
          ? Array.from(new Set([...(writeSet.added ?? []), ...(writeSet.modified ?? []), ...(writeSet.deleted ?? [])]))
          : undefined;
        const swapDiffPatchPath = resolution?.mergeOutcome?.conflictPatchPath;
        const finalHandoff =
          swapDiffPatchPath &&
          handoff.artifacts.length < MAX_HANDOFF_ARTIFACT_ITEMS &&
          !handoff.artifacts.some((a) => a.path === swapDiffPatchPath)
            ? {
                ...handoff,
                artifacts: [
                  ...handoff.artifacts,
                  {
                    path: swapDiffPatchPath,
                    kind: 'diff' as const,
                    note: 'Isolated sandbox diff (not merged into workspace)',
                  },
                ],
              }
            : handoff;
        const patch: Partial<BotRunRecord> = {
          status: finalStatus,
          exitCode: daemonRow?.exitCode ?? parsed.exitCode,
          output,
          handoff: finalHandoff,
          ...(failureReport ? { failureReport } : {}),
          ...(outputRef ? { outputRef } : {}),
          ...(errorText ? { error: errorText } : {}),
          finishedAt: new Date(nowMs).toISOString(),
          durationMs: Math.max(0, nowMs - startedMs),
          ...(daemonRow?.pid !== undefined ? { pid: daemonRow.pid } : {}),
          alive: false,
          lastActivityAt: new Date(newEntry.lastActivityMs).toISOString(),
          idleMs: Math.max(0, nowMs - newEntry.lastActivityMs),
          ...(newEntry.lastProgress ? { lastProgress: newEntry.lastProgress } : {}),
          ...(newEntry.recentStderr ? { recentStderr: newEntry.recentStderr } : {}),
          ...(mergeStatus ? { mergeStatus } : {}),
          ...(swapDiffPatchPath ? { diffPatchPath: swapDiffPatchPath } : {}),
          ...(swapChangedFiles?.length ? { changedFiles: swapChangedFiles } : {}),
          telemetry: finalTelemetry,
        };
        const updated = await this.store.updateRun(newRunId, patch).catch(() => undefined);
        return updated ?? { ...newRecord, ...patch };
      } finally {
        runController.signal.removeEventListener('abort', onSwapAbort);
        this.bridge.unregisterRun(newRunId);
        this.activeRuns.delete(newRunId);
        await inv.cleanup?.().catch(() => {});
        await outTailer.stopAndReadAll(1024).catch(() => {});
        await errTailer.stopAndReadAll(1024).catch(() => {});
        await rm(streamDir, { recursive: true, force: true }).catch(() => {});
      }
    })();

    // Persist and register the replacement epoch BEFORE aborting/superseding the old epoch so waitForRun
    // and ensureRootEventWatcher never observe a gap with zero active runs in the tree.
    newEntry.done = donePromise;
    try {
      await this.store.appendRun(newRecord);
    } catch (err) {
      admissionRejected = true;
      if (oldEntry) {
        oldEntry.hotSwapping = false;
      }
      runController.abort();
      this.bridge.unregisterRun(newRunId);
      await this.zerogrokd.cancelRun(swapResp.newRunId, false, 'admission_rejected').catch(() => {});
      await donePromise.catch(() => {});
      if (err instanceof RunAdmissionError) {
        throw new BotRouterError(err.code, err.message);
      }
      throw err;
    }
    this.activeRuns.set(newRunId, newEntry);
    if (swapConvId && (this.conversationCancelEpochs.get(swapConvId) ?? 0) !== cancelEpochAtStart) {
      newEntry.cancel('caller', true);
    }
    this.ensureRootEventWatcher(rootRunId);

    const relinkedChildRunIds: string[] = [];
    for (const child of directChildren) {
      await this.store.updateRun(child.runId, { parentRunId: newRunId }).catch(() => {});
      const activeChild = this.activeRuns.get(child.runId);
      if (activeChild) {
        activeChild.parentRunId = newRunId;
      }
      relinkedChildRunIds.push(child.runId);
    }

    if (oldEntry) {
      oldEntry.supersededByRunId = newRunId;
      oldEntry.hotSwapping = false;
      oldEntry.daemonWaitAbort?.abort();
    }
    await this.store
      .updateRun(sourceRun.runId, {
        supersededByRunId: newRunId,
        ...(sourceRun.status === 'running'
          ? {
              status: 'cancelled',
              alive: false,
              finishedAt: new Date().toISOString(),
              error: `Superseded by hot-swap to ${newRunId} (epoch ${swapResp.fencing.epoch})`,
            }
          : {}),
      })
      .catch(() => {});

    let resultStatus: BotRunStatus = 'running';
    let resultFailureReport: FailureReport | undefined;
    if (waitMs > 0 && !req.signal?.aborted) {
      const waited = await this.waitForRun(newRunId, waitMs, req.signal).catch(() => undefined);
      if (waited) {
        resultStatus = waited.status;
        resultFailureReport = waited.failureReport;
      }
    }

    const inheritedFiles =
      swapResp.inheritedChangedFiles?.length ? swapResp.inheritedChangedFiles : daemonChangedFiles;

    return {
      slotId,
      epoch: swapResp.fencing.epoch,
      oldRunId: sourceRun.runId,
      newRunId,
      daemonRunId: swapResp.newRunId,
      botId: targetBot.id,
      botName: targetBot.name,
      status: resultStatus,
      isolationMode,
      ...(swapResp.inheritedPriorSandbox !== undefined
        ? { inheritedPriorSandbox: swapResp.inheritedPriorSandbox }
        : {}),
      ...(inheritedFiles?.length ? { inheritedChangedFiles: inheritedFiles } : {}),
      ...(relinkedChildRunIds.length > 0 ? { relinkedChildRunIds } : {}),
      ...(resultFailureReport ? { failureReport: resultFailureReport } : {}),
    };
  }
}
