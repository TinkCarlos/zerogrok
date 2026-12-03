export const AGENT_TYPES = ['pi', 'codex', 'cursor', 'opencode', 'antigravity'] as const;
export type AgentType = (typeof AGENT_TYPES)[number];

export const UI_LOCALES = ['en', 'zh'] as const;
export type UiLocale = (typeof UI_LOCALES)[number];

export const UI_THEMES = ['system', 'light', 'dark'] as const;
export type UiTheme = (typeof UI_THEMES)[number];

export interface UiPrefs {
  locale?: UiLocale;
  theme?: UiTheme;
}

export const DEFAULT_MAX_CONCURRENT_PER_BOT = 5;
export const DEFAULT_MAX_CONCURRENT_GLOBAL = 10;
export const DEFAULT_MAX_CONCURRENT_PER_ENGINE = 6;
export const DEFAULT_MAX_RUNS_RETAINED = 500;

export const MAX_CONCURRENT_PER_BOT_LIMIT = 5;
export const MAX_CONCURRENT_GLOBAL_LIMIT = 50;
export const MAX_CONCURRENT_ENGINE_LIMIT = 30;
export const MIN_RUNS_RETAINED = 20;
export const MAX_RUNS_RETAINED = 5000;

export const PERMISSION_MODES = ['chat', 'plan', 'ask', 'agent', 'full'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export const BOT_RUN_STATUSES = [
  'running',
  'completed',
  'failed',
  'denied',
  'timeout',
  'cancelled',
] as const;
export type BotRunStatus = (typeof BOT_RUN_STATUSES)[number];

export const ISOLATION_MODES = ['cow', 'shared', 'readonly'] as const;
export type IsolationMode = (typeof ISOLATION_MODES)[number];

export const MERGE_STATUSES = ['pending', 'queued', 'merged', 'conflict', 'gate_failed', 'skipped'] as const;
export type MergeStatus = (typeof MERGE_STATUSES)[number];

export const HANDOFF_STATUSES = ['done', 'partial', 'blocked', 'failed'] as const;
export type HandoffStatus = (typeof HANDOFF_STATUSES)[number];

export const HANDOFF_ARTIFACT_KINDS = ['file', 'screenshot', 'report', 'diff', 'other'] as const;
export type HandoffArtifactKind = (typeof HANDOFF_ARTIFACT_KINDS)[number];

export interface HandoffArtifact {
  path: string;
  kind: HandoffArtifactKind;
  note?: string;
}

export interface HandoffEnvelope {
  status: HandoffStatus;
  summary: string;
  artifacts: HandoffArtifact[];
  evidence: string[];
  openIssues?: string[];
  unblock?: string;
  source: 'mcp_tool' | 'structured_text' | 'fallback_excerpt';
}

export interface RunOutputRef {
  runId: string;
  path: string;
  bytes: number;
  truncated: boolean;
}

export interface RunTokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  totalTokens: number;
}

export interface RunStepCount {
  value: number;
  unit: 'turn' | 'step' | 'call';
  partial?: boolean;
}

export interface RunToolUsage {
  name: string;
  count: number;
  running: number;
  errors: number;
}

export const RUN_STREAM_EVENT_KINDS = [
  'task',
  'thinking',
  'tool_start',
  'tool_end',
  'message',
  'handoff',
  'error',
] as const;
export type RunStreamEventKind = (typeof RUN_STREAM_EVENT_KINDS)[number];

export interface RunStreamEvent {
  seq: number;
  at: string;
  runId: string;
  botId: string;
  botName: string;
  kind: RunStreamEventKind;
  text: string;
  step?: number;
  toolName?: string;
  callId?: string;
  isError?: boolean;
  messageId?: string;
  deltaTokens?: number;
}

export interface RunTelemetry {
  requestedModel?: string;
  reportedModel?: string;
  requestedReasoningEffort?: string;
  reportedReasoningEffort?: string;
  usage?: RunTokenUsage;
  steps?: RunStepCount;
  tools: RunToolUsage[];
  totalToolCalls: number;
  throughSeq: number;
}

export interface AdapterMcpBridgeSpec {
  serverName: 'zerogrok';
  url: string;
  tokenEnvVar: 'ZEROGROK_BRIDGE_TOKEN';
  token: string;
  allowedToolNames: readonly string[];
  timeoutSec: number;
}

export interface PluginSettings {
  version: 1;
  pluginEnabled: boolean;
  autoUpdate?: boolean;
  maxConcurrentPerBot?: number;
  maxConcurrentGlobal?: number;
  maxConcurrentPerEngine?: number;
  maxRunsRetained?: number;
  settingsError?: string;
}

export interface PluginSettingsUpdateInput {
  autoUpdate?: boolean;
  maxConcurrentPerBot?: number;
  maxConcurrentGlobal?: number;
  maxConcurrentPerEngine?: number;
  maxRunsRetained?: number;
}

export interface ResolvedPluginSettings {
  pluginEnabled: boolean;
  autoUpdate: boolean;
  maxConcurrentPerBot: number;
  maxConcurrentGlobal: number;
  maxConcurrentPerEngine: number;
  maxRunsRetained: number;
  envOverrides: {
    maxConcurrentPerBot: boolean;
    maxConcurrentGlobal: boolean;
    maxConcurrentPerEngine: boolean;
  };
  settingsError?: string;
}

export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'up_to_date'
  | 'available'
  | 'downloading'
  | 'staged'
  | 'applying'
  | 'applied'
  | 'restart_required'
  | 'error';

export interface PluginUpdateStatus {
  packageName: string;
  currentVersion: string;
  latestVersion?: string;
  updateAvailable: boolean;
  autoUpdate: boolean;
  phase: UpdatePhase;
  checkedAt?: string;
  activeRunsBlocking?: number;
  restartRequired?: boolean;
  reloadRequired?: boolean;
  error?: string;
  message?: string;
}

export interface BotConfig {
  id: string;
  name: string;
  agent: AgentType;
  model?: string;
  contextWindow?: string;
  reasoningEffort?: string;
  speedMode?: string;
  routingPrompt: string;
  systemPrompt?: string;
  permissionMode: PermissionMode;
  allowedPeerIds?: string[];
  fallbackBotIds?: string[];
  enabled: boolean;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  extraArgs?: string[];
  createdAt: string;
  updatedAt: string;
}

export interface BotCreateInput {
  id?: string;
  name: string;
  agent: AgentType;
  model?: string;
  contextWindow?: string;
  reasoningEffort?: string;
  speedMode?: string;
  routingPrompt: string;
  systemPrompt?: string;
  permissionMode: PermissionMode;
  allowedPeerIds?: string[];
  fallbackBotIds?: string[];
  enabled?: boolean;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  extraArgs?: string[];
}

export interface BotUpdateInput {
  id: string;
  name?: string;
  agent?: AgentType;
  model?: string | null;
  contextWindow?: string | null;
  reasoningEffort?: string | null;
  speedMode?: string | null;
  routingPrompt?: string;
  systemPrompt?: string | null;
  permissionMode?: PermissionMode;
  allowedPeerIds?: string[] | null;
  fallbackBotIds?: string[] | null;
  enabled?: boolean;
  timeoutMs?: number | null;
  idleTimeoutMs?: number | null;
  extraArgs?: string[] | null;
}

export interface AgentOptionChoice {
  value: string;
  label: string;
  description?: string;
}

export interface CursorParamMeta {
  baseModelId: string;
  contextParamId?: string;
  effortParamId?: string;
  hasFastParam?: boolean;
  hasThinkingParam?: boolean;
}

export interface AgentModelOption {
  id: string;
  label: string;
  provider?: string;
  contextWindow?: string;
  contextWindows?: AgentOptionChoice[];
  defaultContextWindow?: string;
  reasoningEfforts?: string[];
  defaultReasoningEffort?: string;
  speedModes?: AgentOptionChoice[];
  variantModelIds?: Record<string, string>;
  cursorParamMeta?: CursorParamMeta;
}

export interface AgentOptionsCatalog {
  agent: AgentType;
  source: string;
  models: AgentModelOption[];
  defaultModel?: string;
  supportsContextWindow?: boolean;
  defaultContextWindows?: AgentOptionChoice[];
  contextNote?: string;
  supportsReasoningEffort: boolean;
  defaultReasoningEfforts?: string[];
  reasoningNote?: string;
  supportsSpeedMode: boolean;
  defaultSpeedModes?: AgentOptionChoice[];
  speedNote?: string;
  error?: string;
}

export interface BotRunRecord {
  runId: string;
  conversationId?: string;
  botId: string;
  botName: string;
  agent: AgentType;
  permissionMode: PermissionMode;
  cwd: string;
  canonicalCwd?: string;
  cwdIdentity?: string;
  projectId?: string;
  projectUnattributed?: true;
  task: string;
  status: BotRunStatus;
  exitCode: number | null;
  output: string;
  error?: string;
  commandPreview: string;
  enforcementNote?: string;
  startedAt: string;
  finishedAt?: string;
  durationMs?: number;
  pid?: number;
  ownerPid?: number;
  alive?: boolean;
  lastActivityAt?: string;
  idleMs?: number;
  lastProgress?: string;
  recentStderr?: string;
  parentRunId?: string;
  /** The caller blocks until this peer run finishes. */
  syncPeerCall?: true;
  rootRunId?: string;
  callerBotId?: string;
  callDepth?: number;
  fromRunIds?: string[];
  peerReadRunIds?: string[];
  handoff?: HandoffEnvelope;
  outputRef?: RunOutputRef;
  telemetry?: RunTelemetry;
  retriedFromRunId?: string;
  slotId?: string;
  slotEpoch?: number;
  daemonRunId?: string;
  isolationMode?: IsolationMode;
  mergeStatus?: MergeStatus;
  supersededByRunId?: string;
}

export interface CancelRunResult {
  cancelled: boolean;
  alreadyTerminal?: boolean;
  cascade: boolean;
  all?: boolean;
  projectId?: string;
  runId: string;
  rootRunId: string;
  cancelledRunIds: string[];
  warnings?: string[];
}

export interface DiagnosticsIssue {
  severity: 'warn' | 'error';
  code: string;
  message: string;
}

export interface DiagnosticsReport {
  runtime: {
    pid: number;
    nodeVersion: string;
    platform: string;
    uptimeSec: number;
    loadedBuildId: string;
    loadedUiBuildId: string;
    loadedAt: string;
    diskBuildId?: string;
    diskUiBuildId?: string;
    needsReload: boolean;
    serverRestartNeeded: boolean;
  };
  store: {
    dataDir: string;
    pluginEnabled: boolean;
    settingsError?: string;
    lock: { exists: boolean; ageMs?: number; stale: boolean };
  };
  summary: {
    botCount: number;
    enabledBotCount: number;
    totalRuns: number;
    activeInProcessCount: number;
    runningOnDiskCount: number;
    deadRunningCount: number;
  };
  gc: {
    executed: boolean;
    removedOutputs: number;
    removedEvents: number;
    removedHookStates: number;
    freedBytes: number;
    remainingBytes: number;
  };
  daemon?: {
    enabled: boolean;
    running: boolean;
    binaryPath?: string;
    pid?: number;
    version?: string;
    socketPath?: string;
    dbPath?: string;
    sandboxRoot?: string;
    error?: string;
  };
  issues: DiagnosticsIssue[];
}

export interface RunTreeSummary {
  rootRunId: string;
  total: number;
  running: number;
  completed: number;
  failed: number;
  denied: number;
  timeout: number;
  cancelled: number;
  activeBots: string[];
}

export interface PermissionCapability {
  supported: boolean;
  enforcement: string;
}

export interface HealthStatus {
  agent: AgentType;
  installed: boolean;
  binaryPath?: string;
  version?: string;
  authenticated: boolean;
  authDetail: string;
  capabilities: Record<PermissionMode, PermissionCapability>;
}

export interface BotDispatchResult {
  runId: string;
  botId: string;
  agent: AgentType;
  permissionMode: PermissionMode;
  executedBy: 'external_cli';
  status: BotRunStatus;
  exitCode: number | null;
  output: string;
  error?: string;
  durationMs: number;
  enforcementNote: string;
  pid?: number;
  alive?: boolean;
  lastActivityAt?: string;
  idleMs?: number;
  lastProgress?: string;
  recentStderr?: string;
  parentRunId?: string;
  rootRunId?: string;
  callerBotId?: string;
  callDepth?: number;
  childRunsCount?: number;
  handoff?: HandoffEnvelope;
  outputRef?: RunOutputRef;
  telemetry?: RunTelemetry;
  preflightWarnings?: string[];
  slotId?: string;
  slotEpoch?: number;
  daemonRunId?: string;
  isolationMode?: IsolationMode;
  mergeStatus?: MergeStatus;
  supersededByRunId?: string;
}

export interface HotSwapSlotResult {
  slotId: string;
  epoch: number;
  oldRunId: string;
  newRunId: string;
  daemonRunId: string;
  botId: string;
  botName: string;
  status: BotRunStatus;
  isolationMode?: IsolationMode;
}

export interface AdapterFeatureMatrix {
  agent: AgentType;
  mcpBridgeModes: readonly PermissionMode[];
  peerCliFallbackModes: readonly PermissionMode[];
  supportsContextWindow: boolean;
  supportsReasoningEffort: boolean;
  supportsSpeedMode: boolean;
  strictChatZeroTools: boolean;
}

export const ADAPTER_CAPABILITY_MATRIX: Record<AgentType, AdapterFeatureMatrix> = {
  pi: {
    agent: 'pi',
    mcpBridgeModes: ['plan', 'ask', 'agent', 'full'],
    peerCliFallbackModes: ['agent', 'full'],
    supportsContextWindow: false,
    supportsReasoningEffort: true,
    supportsSpeedMode: false,
    strictChatZeroTools: true,
  },
  codex: {
    agent: 'codex',
    mcpBridgeModes: ['plan', 'ask', 'agent', 'full'],
    peerCliFallbackModes: ['agent', 'full'],
    supportsContextWindow: true,
    supportsReasoningEffort: true,
    supportsSpeedMode: true,
    strictChatZeroTools: false,
  },
  cursor: {
    agent: 'cursor',
    mcpBridgeModes: ['agent', 'full'],
    peerCliFallbackModes: ['agent', 'full'],
    supportsContextWindow: true,
    supportsReasoningEffort: true,
    supportsSpeedMode: true,
    strictChatZeroTools: false,
  },
  opencode: {
    agent: 'opencode',
    mcpBridgeModes: ['plan', 'ask', 'agent', 'full'],
    peerCliFallbackModes: ['agent', 'full'],
    supportsContextWindow: false,
    supportsReasoningEffort: true,
    supportsSpeedMode: false,
    strictChatZeroTools: true,
  },
  antigravity: {
    agent: 'antigravity',
    mcpBridgeModes: [],
    peerCliFallbackModes: ['agent', 'full'],
    supportsContextWindow: false,
    supportsReasoningEffort: true,
    supportsSpeedMode: false,
    strictChatZeroTools: false,
  },
};

/**
 * Collects static configuration degradation warnings against ADAPTER_CAPABILITY_MATRIX;
 * exempts pi's Cursor-backed models (`cursor/*` or bare Cursor slugs) where PI_CURSOR_CONTEXT is honored.
 */
export function collectPreflightWarnings(
  bot: Pick<
    BotConfig,
    'agent' | 'model' | 'permissionMode' | 'contextWindow' | 'reasoningEffort' | 'speedMode' | 'allowedPeerIds'
  >,
): string[] {
  const matrix = ADAPTER_CAPABILITY_MATRIX[bot.agent];
  if (!matrix) return [];
  const warnings: string[] = [];
  const modelTrimmed = bot.model?.trim() ?? '';
  const piCursorSupportsContext =
    bot.agent === 'pi' &&
    Boolean(modelTrimmed) &&
    (modelTrimmed.startsWith('cursor/') || !modelTrimmed.includes('/'));
  if (bot.contextWindow?.trim() && !matrix.supportsContextWindow && !piCursorSupportsContext) {
    warnings.push(
      `contextWindow="${bot.contextWindow.trim()}" is not natively supported by ${bot.agent} CLI and will be ignored.`,
    );
  }
  if (bot.speedMode?.trim() && !matrix.supportsSpeedMode) {
    warnings.push(
      `speedMode="${bot.speedMode.trim()}" is not supported by ${bot.agent} CLI and will be ignored.`,
    );
  }
  if (bot.permissionMode === 'chat' && !matrix.strictChatZeroTools) {
    warnings.push(
      `${bot.agent}:chat enforces Q&A constraints via read-only sandbox + prompt preamble rather than a strict zero-tool flag.`,
    );
  }
  if (
    bot.allowedPeerIds &&
    bot.allowedPeerIds.length > 0 &&
    !matrix.mcpBridgeModes.includes(bot.permissionMode) &&
    !matrix.peerCliFallbackModes.includes(bot.permissionMode)
  ) {
    warnings.push(
      `allowedPeerIds has no active peer channel under ${bot.agent}:${bot.permissionMode}; use agent/full mode (or a bridge-capable adapter) to allow peer delegation.`,
    );
  }
  return warnings;
}

export interface CoordinatorTreeEvent {
  eventId: number;
  eventType: string;
  runId: string;
  daemonRunId?: string;
  slotId?: string;
  botId: string;
  botName: string;
  summary: string;
  atMs: number;
  isError: boolean;
  epoch?: number;
  handoff?: HandoffEnvelope;
}
