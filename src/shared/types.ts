export const AGENT_TYPES = ['pi', 'codex', 'cursor', 'opencode', 'antigravity', 'claude', 'acp'] as const;
export type AgentType = (typeof AGENT_TYPES)[number];

export const ONBOARDING_TOOLS = ['claude', 'codex', 'opencode', 'pi', 'cursor'] as const;
export type OnboardingToolId = (typeof ONBOARDING_TOOLS)[number];

export type OnboardingInstallPhase = 'idle' | 'queued' | 'installing' | 'verifying' | 'installed' | 'failed';

export interface OnboardingToolState {
  tool: OnboardingToolId;
  label: string;
  cliName: string;
  installed: boolean;
  authenticated: boolean;
  binaryPath?: string;
  version?: string;
  authDetail?: string;
  loginHint: string;
  installCommandPreview: string;
  botId?: string;
  botCreated?: boolean;
  botEnabled?: boolean;
  installPhase: OnboardingInstallPhase;
  installLogTail?: string;
  installError?: string;
  startedAt?: string;
  finishedAt?: string;
}

export interface OnboardingStatus {
  firstRunPending: boolean;
  dismissed: boolean;
  completedAt?: string;
  scanning: boolean;
  lastScannedAt?: string;
  activeInstalls: number;
  tools: OnboardingToolState[];
}

export const SEATBELT_PROFILES = ['off', 'read_only', 'workspace_write'] as const;
export type SeatbeltProfile = (typeof SEATBELT_PROFILES)[number];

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
export const MAX_EXTRA_MODELS_PER_BOT = MAX_CONCURRENT_PER_BOT_LIMIT - 1;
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

export const FAILURE_CATEGORIES = [
  'semantic_stall',
  'transport_timeout',
  'wall_timeout',
  'thrash_detected',
  'scope_violation',
  'forbidden_pattern',
  'contract_gate_failed',
  'quota_or_rate_limit',
  'auth_error',
  'permission_denied',
  'cancelled',
  'worker_crash',
  'unknown',
] as const;
export type FailureCategory = (typeof FAILURE_CATEGORIES)[number];

export const FAILURE_RECOMMENDED_ACTIONS = [
  'hot_swap_same_bot',
  'hot_swap_fallback_bot',
  'revise_task_or_scope',
  'escalate_to_user',
] as const;
export type FailureRecommendedAction = (typeof FAILURE_RECOMMENDED_ACTIONS)[number];

export interface FailureReport {
  category: FailureCategory;
  reason: string;
  recoverable: boolean;
  attemptEpoch?: number;
  maxEpochs?: number;
  stepsCompleted: number;
  toolCallsTotal: number;
  toolSummary?: string;
  touchedFiles: string[];
  recentActions: string[];
  tailExcerpt?: string;
  recommendedAction: FailureRecommendedAction;
}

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
  thinkingTokens?: number;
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
  onboardingCompletedAt?: string;
  onboardingDismissed?: boolean;
  settingsError?: string;
}

export interface PluginSettingsUpdateInput {
  autoUpdate?: boolean;
  maxConcurrentPerBot?: number;
  maxConcurrentGlobal?: number;
  maxConcurrentPerEngine?: number;
  maxRunsRetained?: number;
  onboardingCompletedAt?: string;
  onboardingDismissed?: boolean;
}

export interface ResolvedPluginSettings {
  pluginEnabled: boolean;
  autoUpdate: boolean;
  maxConcurrentPerBot: number;
  maxConcurrentGlobal: number;
  maxConcurrentPerEngine: number;
  maxRunsRetained: number;
  onboardingCompletedAt?: string;
  onboardingDismissed?: boolean;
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

export interface BotModelProfile {
  agent: AgentType;
  model?: string;
  contextWindow?: string;
  reasoningEffort?: string;
  speedMode?: string;
}

export interface BotConfig {
  id: string;
  name: string;
  agent: AgentType;
  model?: string;
  contextWindow?: string;
  reasoningEffort?: string;
  speedMode?: string;
  extraModels?: BotModelProfile[];
  routingPrompt: string;
  systemPrompt?: string;
  permissionMode: PermissionMode;
  allowedPeerIds?: string[];
  fallbackBotIds?: string[];
  enabled: boolean;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  extraArgs?: string[];
  cliCommand?: string;
  useAcp?: boolean;
  maxTotalTokens?: number;
  tokenWarningThreshold?: number;
  sessionPersistence?: boolean;
  warmPool?: boolean;
  seatbeltProfile?: SeatbeltProfile;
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
  extraModels?: BotModelProfile[];
  routingPrompt: string;
  systemPrompt?: string;
  permissionMode: PermissionMode;
  allowedPeerIds?: string[];
  fallbackBotIds?: string[];
  enabled?: boolean;
  timeoutMs?: number;
  idleTimeoutMs?: number;
  extraArgs?: string[];
  cliCommand?: string;
  useAcp?: boolean;
  maxTotalTokens?: number;
  tokenWarningThreshold?: number;
  sessionPersistence?: boolean;
  warmPool?: boolean;
  seatbeltProfile?: SeatbeltProfile;
}

export interface BotUpdateInput {
  id: string;
  name?: string;
  agent?: AgentType;
  model?: string | null;
  contextWindow?: string | null;
  reasoningEffort?: string | null;
  speedMode?: string | null;
  extraModels?: BotModelProfile[] | null;
  routingPrompt?: string;
  systemPrompt?: string | null;
  permissionMode?: PermissionMode;
  allowedPeerIds?: string[] | null;
  fallbackBotIds?: string[] | null;
  enabled?: boolean;
  timeoutMs?: number | null;
  idleTimeoutMs?: number | null;
  extraArgs?: string[] | null;
  cliCommand?: string | null;
  useAcp?: boolean | null;
  maxTotalTokens?: number | null;
  tokenWarningThreshold?: number | null;
  sessionPersistence?: boolean | null;
  warmPool?: boolean | null;
  seatbeltProfile?: SeatbeltProfile | null;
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
  failureReport?: FailureReport;
  outputRef?: RunOutputRef;
  telemetry?: RunTelemetry;
  retriedFromRunId?: string;
  slotId?: string;
  slotEpoch?: number;
  daemonRunId?: string;
  isolationMode?: IsolationMode;
  mergeStatus?: MergeStatus;
  supersededByRunId?: string;
  multiModelGroupId?: string;
  multiModelTaskHash?: string;
  modelProfileKey?: string;
  diffPatchPath?: string;
  changedFiles?: string[];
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
  conversationTitles?: {
    envAvailable: boolean;
    enabled: boolean;
    cachedCount: number;
    lastFetchOk: boolean | null;
    lastError?: string;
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
  failureReport?: FailureReport;
  outputRef?: RunOutputRef;
  telemetry?: RunTelemetry;
  preflightWarnings?: string[];
  recoveredFromRunId?: string;
  slotId?: string;
  slotEpoch?: number;
  daemonRunId?: string;
  isolationMode?: IsolationMode;
  mergeStatus?: MergeStatus;
  supersededByRunId?: string;
  multiModelGroupId?: string;
  multiModelTaskHash?: string;
  modelProfileKey?: string;
  requestedModel?: string;
  diffPatchPath?: string;
  changedFiles?: string[];
}

export interface MultiModelRunItem {
  runId: string;
  botId: string;
  agent: AgentType;
  model?: string;
  modelProfileKey: string;
  permissionMode: PermissionMode;
  status: BotRunStatus;
  exitCode: number | null;
  output: string;
  error?: string;
  durationMs: number;
  handoff?: HandoffEnvelope;
  failureReport?: FailureReport;
  outputRef?: RunOutputRef;
  telemetry?: RunTelemetry;
  isolationMode?: IsolationMode;
  mergeStatus?: MergeStatus;
  diffPatchPath?: string;
  changedFiles?: string[];
}

export interface MultiModelDispatchResult {
  multiModel: true;
  multiModelGroupId: string;
  multiModelTaskHash: string;
  botId: string;
  botName: string;
  permissionMode: PermissionMode;
  status: BotRunStatus;
  skipMerge: boolean;
  runIds: string[];
  runs: MultiModelRunItem[];
  summary: {
    total: number;
    running: number;
    completed: number;
    failed: number;
    denied: number;
  };
  output: string;
  preflightWarnings?: string[];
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
  failureReport?: FailureReport;
  inheritedPriorSandbox?: boolean;
  inheritedChangedFiles?: string[];
  relinkedChildRunIds?: string[];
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
  claude: {
    agent: 'claude',
    mcpBridgeModes: ['plan', 'ask', 'agent', 'full'],
    peerCliFallbackModes: ['agent', 'full'],
    supportsContextWindow: false,
    supportsReasoningEffort: true,
    supportsSpeedMode: false,
    strictChatZeroTools: true,
  },
  acp: {
    agent: 'acp',
    mcpBridgeModes: ['plan', 'ask', 'agent', 'full'],
    peerCliFallbackModes: ['agent', 'full'],
    supportsContextWindow: false,
    supportsReasoningEffort: true,
    supportsSpeedMode: false,
    strictChatZeroTools: true,
  },
};

/**
 * Collects static configuration degradation warnings against ADAPTER_CAPABILITY_MATRIX;
 * exempts pi's Cursor-backed models (`cursor/*` or bare Cursor slugs) where PI_CURSOR_CONTEXT is honored.
 */
export function collectPreflightWarnings(
  bot: Pick<
    BotConfig,
    'agent' | 'model' | 'permissionMode' | 'contextWindow' | 'reasoningEffort' | 'speedMode' | 'allowedPeerIds' | 'useAcp'
  >,
): string[] {
  const baseMatrix = ADAPTER_CAPABILITY_MATRIX[bot.agent];
  if (!baseMatrix) return [];
  const matrix =
    bot.agent === 'antigravity' && bot.useAcp === true
      ? { ...baseMatrix, mcpBridgeModes: ['plan', 'ask', 'agent', 'full'] as const }
      : baseMatrix;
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

export function normalizeModelProfile(profile: BotModelProfile): BotModelProfile {
  const model = profile.model?.trim() || undefined;
  const contextWindow = profile.contextWindow?.trim() || undefined;
  const reasoningEffort = profile.reasoningEffort?.trim() || undefined;
  const speedMode = profile.speedMode?.trim() || undefined;
  return {
    agent: profile.agent,
    ...(model ? { model } : {}),
    ...(contextWindow ? { contextWindow } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(speedMode ? { speedMode } : {}),
  };
}

export function modelProfileKey(profile: Pick<BotModelProfile, 'agent' | 'model' | 'contextWindow' | 'reasoningEffort' | 'speedMode'>): string {
  const model = profile.model?.trim() || 'default';
  const extras: string[] = [];
  if (profile.contextWindow?.trim()) extras.push(`ctx=${profile.contextWindow.trim()}`);
  if (profile.reasoningEffort?.trim()) extras.push(`effort=${profile.reasoningEffort.trim()}`);
  if (profile.speedMode?.trim()) extras.push(`speed=${profile.speedMode.trim()}`);
  return extras.length > 0 ? `${profile.agent}:${model}[${extras.join(',')}]` : `${profile.agent}:${model}`;
}

export function primaryModelProfile(
  bot: Pick<BotConfig, 'agent' | 'model' | 'contextWindow' | 'reasoningEffort' | 'speedMode'>,
): BotModelProfile {
  return normalizeModelProfile({
    agent: bot.agent,
    model: bot.model,
    contextWindow: bot.contextWindow,
    reasoningEffort: bot.reasoningEffort,
    speedMode: bot.speedMode,
  });
}

export function resolveBotModelProfiles(
  bot: Pick<BotConfig, 'agent' | 'model' | 'contextWindow' | 'reasoningEffort' | 'speedMode' | 'extraModels'>,
): BotModelProfile[] {
  const primary = primaryModelProfile(bot);
  const seen = new Set<string>([modelProfileKey(primary)]);
  const profiles: BotModelProfile[] = [primary];
  for (const raw of bot.extraModels ?? []) {
    const normalized = normalizeModelProfile(raw);
    const key = modelProfileKey(normalized);
    if (!seen.has(key)) {
      seen.add(key);
      profiles.push(normalized);
    }
  }
  return profiles;
}

export function applyModelProfile(bot: BotConfig, profile: BotModelProfile): BotConfig {
  const normalized = normalizeModelProfile(profile);
  const next: BotConfig = {
    ...bot,
    agent: normalized.agent,
  };
  if (normalized.model) next.model = normalized.model;
  else delete next.model;
  if (normalized.contextWindow) next.contextWindow = normalized.contextWindow;
  else delete next.contextWindow;
  if (normalized.reasoningEffort) next.reasoningEffort = normalized.reasoningEffort;
  else delete next.reasoningEffort;
  if (normalized.speedMode) next.speedMode = normalized.speedMode;
  else delete next.speedMode;
  return next;
}

export function formatModelProfileLabel(profile: BotModelProfile): string {
  const model = profile.model?.trim();
  const base = model ? `${profile.agent}/${model}` : `${profile.agent}/default`;
  const opts = [profile.reasoningEffort?.trim(), profile.contextWindow?.trim(), profile.speedMode?.trim()]
    .filter((v): v is string => Boolean(v));
  return opts.length > 0 ? `${base} (${opts.join(', ')})` : base;
}

export function matchBotModelSelectors(bot: BotConfig, selectors: readonly string[]): BotModelProfile[] {
  const profiles = resolveBotModelProfiles(bot);
  const matched: BotModelProfile[] = [];
  const seenKeys = new Set<string>();
  const availableLabels = profiles.map((p) => modelProfileKey(p)).join(', ');

  for (const rawSelector of selectors) {
    const sel = rawSelector.trim();
    if (!sel) continue;
    // Phase 1: exact match on canonical key or display label before falling back to fuzzy shorthands.
    const exactHits = profiles.filter(
      (p) => modelProfileKey(p) === sel || formatModelProfileLabel(p) === sel,
    );
    const hits =
      exactHits.length > 0
        ? exactHits
        : profiles.filter((p) => {
            const model = p.model?.trim() ?? '';
            const slash = model ? `${p.agent}/${model}` : `${p.agent}/default`;
            const colon = model ? `${p.agent}:${model}` : `${p.agent}:default`;
            if (slash === sel || colon === sel) return true;
            if (model && model === sel) return true;
            return !model && p.agent === sel;
          });
    if (hits.length === 0) {
      throw new Error(
        `Model "${sel}" is not configured on bot "${bot.id}". Configured models: ${availableLabels}`,
      );
    }
    if (hits.length > 1) {
      throw new Error(
        `Model selector "${sel}" is ambiguous on bot "${bot.id}" (${hits.map((h) => modelProfileKey(h)).join(', ')}); specify the exact profile key.`,
      );
    }
    const chosen = hits[0];
    const key = modelProfileKey(chosen);
    if (seenKeys.has(key)) {
      throw new Error(`Duplicate model "${sel}" in models list for bot "${bot.id}".`);
    }
    seenKeys.add(key);
    matched.push(chosen);
  }
  return matched;
}

export function collectBotPreflightWarnings(
  bot: Pick<
    BotConfig,
    'agent' | 'model' | 'permissionMode' | 'contextWindow' | 'reasoningEffort' | 'speedMode' | 'allowedPeerIds' | 'extraModels'
  >,
): string[] {
  const profiles = resolveBotModelProfiles(bot);
  if (profiles.length <= 1) return collectPreflightWarnings(bot);
  const warnings: string[] = [];
  for (const [idx, profile] of profiles.entries()) {
    const label = idx === 0 ? `primary:${formatModelProfileLabel(profile)}` : `extra#${idx}:${formatModelProfileLabel(profile)}`;
    for (const w of collectPreflightWarnings({
      agent: profile.agent,
      model: profile.model,
      permissionMode: bot.permissionMode,
      contextWindow: profile.contextWindow,
      reasoningEffort: profile.reasoningEffort,
      speedMode: profile.speedMode,
      allowedPeerIds: bot.allowedPeerIds,
    })) {
      warnings.push(`[${label}] ${w}`);
    }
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
  failureReport?: FailureReport;
}
