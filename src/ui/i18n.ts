import type {
  AgentType,
  BotRunStatus,
  MergeStatus,
  OnboardingInstallPhase,
  PermissionMode,
  UiLocale,
  UpdatePhase,
} from '../shared/types.ts';

export type ExtraArgsErrorCode =
  | 'empty'
  | 'trailing_backslash'
  | 'unterminated_quote'
  | 'too_many';

export interface AgentSummaryInfo {
  label: string;
  cli: string;
  summary: string;
  modes: Record<PermissionMode, string>;
}

export interface UiMessages {
  documentTitle: string;
  appTitle: string;
  enabledSummary: (enabled: number, total: number) => string;
  pluginPausedSummary: (enabled: number, total: number) => string;
  pluginSwitchLabel: string;
  pluginStatusUpdatedBanner: (enabled: boolean) => string;
  pluginDisabledBanner: string;
  pluginDisabledAndCancelledBanner: (cancelledCount: number) => string;
  confirmDisableTitle: (runningCount: number) => string;
  confirmDisableAndCancelButton: (runningCount: number) => string;
  confirmDisableKeepRunsButton: string;
  settingsErrorBanner: (detail: string) => string;
  dispatchBlockedPluginHint: string;
  dispatchBlockedSettingsHint: string;
  allBotsLabel: string;
  botSwitchAriaLabel: (name: string) => string;
  bulkBotsUpdatedBanner: (enabled: boolean, changedCount: number, enabledCount: number, total: number) => string;
  bulkBotsFailedBanner: (detail: string) => string;
  reloadButton: string;
  reloadingButton: string;
  reloadSuccessBanner: (buildId: string, cancelledRunsCount: number, warnings?: readonly string[]) => string;
  reloadFailedBanner: (detail: string) => string;
  legacyMcpStatusBanner: string;
  uiBuildMismatchBanner: (serverUiBuildId: string) => string;
  uiAutoUpdatedBanner: (version?: string) => string;
  langSwitchAriaLabel: string;
  langLabelEn: string;
  langLabelZh: string;
  tabs: {
    live: string;
    bots: string;
    health: string;
    runs: string;
  };
  newBotButton: string;
  refreshButton: string;
  refreshingButton: string;
  refreshSuccessBanner: (time: string) => string;
  dismissAriaLabel: string;
  loadingLabel: string;
  standaloneBanner: string;
  standaloneErrorBanner: (detail: string) => string;
  toolFailedBanner: string;
  toolCancelledBanner: (reason?: string) => string;
  botStatusUpdatedBanner: (name: string, enabled: boolean) => string;
  botDeletedBanner: (id: string) => string;
  botCreatedBanner: (name: string, id: string) => string;
  botUpdatedBanner: (name: string) => string;
  saveLocaleFailedBanner: (detail: string) => string;
  noBotsEmpty: string;
  botEnabledBadge: string;
  botPausedBadge: string;
  botMetaModel: (model: string) => string;
  botMetaContext: (ctx: string) => string;
  botMetaEffort: (effort: string) => string;
  botMetaSpeed: (speed: string) => string;
  botMetaTimeout: (timeoutMs: number) => string;
  botMetaArgs: (count: number) => string;
  disableButton: string;
  enableButton: string;
  testButton: string;
  editButton: string;
  deleteButton: string;
  confirmDeleteButton: string;
  cancelButton: string;
  formCreateTitle: string;
  formEditTitle: (id: string) => string;
  formNameLabel: string;
  formNamePlaceholder: string;
  formIdImmutableLabel: string;
  formIdOptionalLabel: string;
  formIdPlaceholder: string;
  formAgentLabel: string;
  formPermissionLabel: string;
  formModeHintPrefix: (mode: PermissionMode) => string;
  formModelLabel: string;
  formModelPlaceholder: string;
  formModelRefreshButton: string;
  formModelRefreshing: string;
  formModelSelectDefault: string;
  formModelSelectCustom: string;
  formModelSearchPlaceholder: string;
  formModelSearchEmpty: string;
  formModelPickerAriaLabel: string;
  formModelDiscoveredCount: (count: number, source: string) => string;
  formModelDiscoveryError: (detail: string) => string;
  formModelRefreshError: (detail: string, count: number) => string;
  formModelDiscoveryEmpty: string;
  formContextLabel: string;
  formContextDefaultOption: (def?: string) => string;
  formContextUnsupportedOption: string;
  formContextUnsupportedHint: string;
  formReasoningLabel: string;
  formReasoningDefaultOption: (def?: string) => string;
  formReasoningUnsupportedOption: string;
  formReasoningUnsupportedHint: string;
  formSpeedLabel: string;
  formSpeedDefaultOption: string;
  formSpeedUnsupportedOption: string;
  formSpeedUnsupportedHint: string;
  agentOptionHint: (agent: AgentType, kind: 'context' | 'reasoning' | 'speed', supported: boolean) => string;
  effortOptionLabel: (effort: string) => string;
  speedOptionLabel: (value: string, rawLabel: string) => string;
  formTimeoutLabel: string;
  formIdleTimeoutLabel: string;
  formIdleTimeoutPlaceholder: string;
  formAllowedPeersLabel: string;
  formAllowedPeersPlaceholder: string;
  formAllowedPeersHint: (availableIds: string[]) => string;
  formPreflightWarnTitle: string;
  errIdleTimeoutRange: (min: number, max: number) => string;
  errAllowedPeersInvalid: (badId: string) => string;
  errAllowedPeersSelf: string;
  formExtraArgsLabel: string;
  formExtraArgsPlaceholder: string;
  formCliCommandLabel: string;
  formCliCommandPlaceholder: string;
  formMaxTotalTokensLabel: string;
  formMaxTotalTokensPlaceholder: string;
  thinkingQuotaWarning: (effort: string, model?: string) => string | undefined;
  formExtraModelsLabel: string;
  formExtraModelsHint: (maxExtra: number) => string;
  formAddExtraModelButton: string;
  formRemoveExtraModelAria: (index: number) => string;
  formExtraModelAgentLabel: string;
  formExtraModelIdLabel: string;
  formExtraModelEffortLabel: string;
  formExtraModelContextLabel: string;
  formExtraModelSpeedLabel: string;
  errDuplicateExtraModel: (label: string) => string;
  botMultiModelBadge: (extraCount: number) => string;
  botMetaExtraModels: (labels: string[]) => string;
  testMultiModelLabel: string;
  liveSkipMergeBadge: string;
  liveDiffPatchLabel: string;
  liveChangedFilesLabel: (count: number) => string;
  formRoutingLabel: string;
  formRoutingPlaceholder: string;
  formSystemPromptLabel: string;
  formSystemPromptPlaceholder: string;
  formEnabledLabel: string;
  formSavingButton: string;
  formCreateSubmitButton: string;
  formEditSubmitButton: string;
  errNameRequired: string;
  errNameTooLong: string;
  errBotIdInvalid: string;
  errRoutingRequired: string;
  errRoutingTooLong: string;
  errTimeoutRange: (minMs: number, maxMs: number) => string;
  errMaxTotalTokensInvalid: string;
  errNotConnected: string;
  extraArgsErrors: Record<ExtraArgsErrorCode, (maxArgs: number) => string>;
  testTitle: string;
  closeButton: string;
  testTargetBotLabel: string;
  testTaskLabel: string;
  testTaskPlaceholder: string;
  testCwdLabel: string;
  testCwdPlaceholder: string;
  testRunningButton: string;
  testRunButton: string;
  testErrSelectBot: string;
  testErrTaskRequired: string;
  testExitBadge: (exitCode: number | null) => string;
  noOutputText: string;
  healthTitle: string;
  healthRefreshButton: string;
  healthRefreshingButton: string;
  healthLastChecked: (time: string) => string;
  healthRefreshedBanner: (installed: number, total: number, time: string) => string;
  healthEmptyConnected: string;
  healthEmptyDisconnected: string;
  healthInstalledBadge: string;
  healthMissingBadge: string;
  healthAuthOkBadge: string;
  healthAuthUnverifiedBadge: string;
  healthVersionLine: (version?: string) => string;
  healthBinaryLine: (binaryPath?: string) => string;
  healthAuthLine: (detail: string) => string;
  healthUnsupportedText: string;
  healthDetectSetupButton: string;
  healthInstallButton: string;
  healthRetryInstallButton: string;
  onboarding: {
    cardTitle: string;
    cardSubtitle: string;
    scanningSubtitle: string;
    rescanButton: string;
    rescanningButton: string;
    dismissButton: string;
    selectAllMissing: string;
    installSelectedButton: (count: number) => string;
    installingShortButton: string;
    retryButton: string;
    installButton: string;
    autoWiredEnabledBadge: string;
    autoWiredPausedBadge: string;
    installedBadge: string;
    missingBadge: string;
    loginNeededHint: (loginHint: string) => string;
    installQueuedBanner: (count: number) => string;
    installNothingBanner: string;
    progressBarText: (toolsText: string, remaining: number) => string;
    phaseLabels: Record<OnboardingInstallPhase, string>;
  };
  live: {
    botCount: string;
    autoRefresh: string;
    projectScope: string;
    allProjects: string;
    unattributed: string;
    activeProject: string;
    abnormalBadge: (count: number) => string;
    otherProjects: (running: number, abnormal: number) => string;
    otherProjectsIdle: string;
    abnormal: string;
    treeStripLabel: string;
    cancelActiveTreeButton: string;
    cancelAllRunsButton: (count: number) => string;
    graph: string;
    coordinator: string;
    runningSink: string;
    idleFor: (minutes: number) => string;
    teamLog: string;
    events: { start: string; done: string; failed: string };
    empty: string;
    fetchError: (detail: string) => string;
    nodeModeToExpanded: string;
    nodeModeToCapsule: string;
    nodeModeToggleAria: string;
    nodeDetailAria: (botName: string) => string;
    popoverProgressTitle: string;
    popoverWaitingProgress: string;
    popoverStderrLabel: string;
    popoverHandoffTitle: string;
    popoverResultTitle: string;
    popoverEvidenceLabel: string;
    popoverOpenIssuesLabel: string;
    popoverUnblockLabel: string;
    popoverArtifactsLabel: string;
    popoverTaskLabel: string;
    topologyBadge: string;
    topologyTitle: string;
    topologyHint: string;
    zoomInAria: string;
    zoomOutAria: string;
    zoomControlsAria: string;
    resetViewportLabel: string;
    resetViewportAria: string;
    nodeMovedAria: (name: string, dir: 'up' | 'down' | 'left' | 'right') => string;
    legendDispatch: string;
    legendReturn: string;
    legendPeer: string;
    telemetryBadge: string;
    telemetryTitle: string;
    telemetryHint: string;
    totalTokensTitle: string;
    modelLabel: string;
    cliDefaultModel: string;
    thinkingPrefix: string;
    tokensLabel: string;
    tokensBreakdown: (input: string, output: string) => string;
    cacheHitLabel: (pct: number) => string;
    stepsLabel: string;
    stepUnitTurn: string;
    stepUnitStep: string;
    stepUnitCall: string;
    toolsLabel: (kinds: number, calls: number) => string;
    toolsAllOk: string;
    toolsNoErrors: string;
    toolsRunningNote: string;
    toolsNone: string;
    toolsErrorCount: (errors: number) => string;
    modeAllLabel: string;
    modeDialogueLabel: string;
    autoFollowOn: string;
    autoFollowPaused: string;
    streamTaskTag: string;
    streamThinkingTag: string;
    streamToolStartTag: string;
    streamToolDoneTag: string;
    streamMessageTag: string;
    streamHandoffTag: string;
    streamErrorTag: string;
    streamFooterTree: (shortId: string, count: number) => string;
    streamFooterSeq: (seq: number) => string;
    streamFooterHint: string;
    streamEmpty: string;
  };
  runsTitle: string;
  runsAllBotsOption: string;
  runsRefreshButton: string;
  runsEmpty: string;
  runsMetaLine: (note: string, exitCode: number | null, startedAt: string) => string;
  runCallerBadge: (callerBotId: string) => string;
  runRetriedFromBadge: (shortId: string) => string;
  runsErrorPrefix: string;
  durationNa: string;
  permissionOptionLabel: (mode: PermissionMode) => string;
  runStatusLabels: Record<BotRunStatus, string>;
  cancelRunButton: string;
  cancelTreeButton: string;
  cancellingRunButton: string;
  cancelRunSuccessBanner: (count: number) => string;
  cancelRunAlreadyEndedBanner: string;
  cancelRunFailedBanner: (detail: string) => string;
  retryRunButton: string;
  retryingRunButton: string;
  retryRunSuccessBanner: (botId: string, shortRunId: string) => string;
  retryRunFailedBanner: (detail: string) => string;
  diagnoseButton: string;
  diagnosingButton: string;
  diagnoseFailedBanner: (detail: string) => string;
  diagnosePanelTitle: string;
  diagnoseGcButton: string;
  diagnoseGcRunningButton: string;
  diagnoseGcDoneBanner: (count: number, bytes: number) => string;
  diagnoseCopyButton: string;
  diagnoseCopiedBanner: string;
  diagnoseCopyFailedBanner: string;
  diagnoseHealthyLabel: string;
  diagnoseSummaryLine: (pid: number, uptimeSec: number, buildShort: string) => string;
  diagnoseRunsLine: (activeInProc: number, runningOnDisk: number, deadCount: number, lockStale: boolean) => string;
  diagnoseStorageLine: (reclaimableCount: number, reclaimableBytes: number, remainingBytes: number) => string;
  loadFullOutputButton: (kbLabel: string) => string;
  loadingFullOutputButton: string;
  loadFullOutputFailedBanner: (detail: string) => string;
  slotEpochBadge: (epoch: number) => string;
  sandboxCowBadge: string;
  sandboxReadonlyBadge: string;
  supersededBadge: string;
  mergeStatusLabels: Record<MergeStatus, string>;
  hotSwapButton: string;
  hotSwappingButton: string;
  hotSwapTargetBotLabel: string;
  hotSwapTaskPlaceholder: string;
  hotSwapConfirmButton: string;
  hotSwapSuccessBanner: (slotId: string, epoch: number, botId: string) => string;
  hotSwapFailedBanner: (detail: string) => string;
  diagnoseDaemonLine: (enabled: boolean, running: boolean, pid?: number, version?: string) => string;
  settings: {
    openAriaLabel: string;
    title: string;
    closeAriaLabel: string;
    appearanceTitle: string;
    themeLabel: string;
    themeHint: string;
    themeSystem: string;
    themeLight: string;
    themeDark: string;
    languageLabel: string;
    languageHint: string;
    updateTitle: string;
    autoUpdateLabel: string;
    autoUpdateHint: string;
    packageLabel: string;
    currentVersionLabel: string;
    latestVersionLabel: string;
    lastCheckedLabel: string;
    neverChecked: string;
    checkNowButton: string;
    checkingButton: string;
    installNowButton: string;
    installingButton: string;
    forceInstallButton: string;
    phaseLabels: Record<UpdatePhase, string>;
    activeBlockingHint: (count: number) => string;
    restartRequiredHint: string;
    concurrencyTitle: string;
    maxPerBotLabel: string;
    maxGlobalLabel: string;
    maxPerEngineLabel: string;
    envOverrideBadge: string;
    historyTitle: string;
    maxRunsLabel: string;
    saveLimitsButton: string;
    savingLimitsButton: string;
    limitsSavedBanner: string;
    limitsInvalidError: string;
    cacheLabel: string;
    cacheSummary: (orphanCount: number, reclaimableText: string, retainedText: string) => string;
    cacheLoading: string;
    cleanCacheButton: string;
    cleaningCacheButton: string;
    cacheCleanedBanner: (count: number, freedText: string) => string;
    settingsSavedBanner: string;
    settingsSaveFailedBanner: (detail: string) => string;
  };
}

export function normalizeLocale(raw: unknown): UiLocale | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return undefined;
  if (trimmed === 'zh' || trimmed.startsWith('zh-') || trimmed.startsWith('zh_')) return 'zh';
  if (trimmed === 'en' || trimmed.startsWith('en-') || trimmed.startsWith('en_')) return 'en';
  return undefined;
}

const AGENT_SUMMARIES_BY_LOCALE: Record<UiLocale, Record<AgentType, AgentSummaryInfo>> = {
  en: {
    pi: {
      label: 'Pi',
      cli: 'pi',
      summary: 'Pi coding CLI (`-p --mode json --no-session`) with fine-grained tool flags and ask-guard extension.',
      modes: {
        chat: '`--no-tools --no-mcp` (conversation only)',
        plan: '`--tools read,grep,find,ls` (read-only exploration)',
        ask: 'Ask-guard extension blocks mutating tools unless explicitly approved',
        agent: 'Workspace tools enabled (`read,bash,edit,write`)',
        full: 'Full tools + unrestricted workspace/session execution',
      },
    },
    codex: {
      label: 'Codex',
      cli: 'codex',
      summary: 'OpenAI Codex CLI (`exec --json --skip-git-repo-check --ephemeral`) with sandbox & approval flags.',
      modes: {
        chat: '`-s read-only` + no-tool prompt constraint',
        plan: '`-s read-only -a never` (read-only planning)',
        ask: 'Fail-closed ask gate in unattended execution (returns denied)',
        agent: '`--approve-for-me` workspace-scoped coding sandbox',
        full: '`--dangerously-bypass-approvals-and-sandbox`',
      },
    },
    cursor: {
      label: 'Cursor',
      cli: 'cursor-agent',
      summary: 'Cursor Agent CLI (`cursor-agent -p --output-format stream-json --trust --workspace`, never bare `agent`).',
      modes: {
        chat: '`--mode ask` with strict Q&A constraint',
        plan: '`--mode plan` (read-only exploration & planning)',
        ask: '`--mode ask` (guarded, requires approval for edits)',
        agent: 'Workspace agent mode (`--auto-review` / scoped edits)',
        full: '`--force --sandbox disabled` (unattended full execution)',
      },
    },
    opencode: {
      label: 'OpenCode',
      cli: 'opencode',
      summary: 'OpenCode CLI (`run --standalone --format json`) with isolated config/permission policies.',
      modes: {
        chat: 'Isolated read-only agent with tools/shell disabled',
        plan: '`--agent plan` with isolated permission config denying edits & bash',
        ask: 'Guarded ask policy failing closed on unapproved mutations',
        agent: '`--agent build` workspace-scoped execution',
        full: 'Unattended full execution (`--auto` / allow-all permissions)',
      },
    },
    antigravity: {
      label: 'Antigravity',
      cli: 'agy',
      summary: 'Antigravity CLI (`agy --output-format stream-json`) running Antigravity models with per-mode permission isolation.',
      modes: {
        chat: '`--mode plan --sandbox` with `toolPermission=strict` + Q&A constraint',
        plan: '`--mode plan --sandbox` with `toolPermission=request-review` + read-only command allowlist & `write_file(*)` deny',
        ask: '`--sandbox` with `toolPermission=strict` (auto-denies mutations -> denied)',
        agent: '`--mode accept-edits --sandbox` with `toolPermission=proceed-in-sandbox`',
        full: '`--dangerously-skip-permissions` (unattended full execution)',
      },
    },
    claude: {
      label: 'Claude Code',
      cli: 'claude',
      summary: 'Claude Code CLI (`claude -p --output-format stream-json --verbose`) with native permission modes and MCP bridge.',
      modes: {
        chat: '`--permission-mode plan --tools "" --strict-mcp-config` (pure Q&A, zero tools)',
        plan: '`--permission-mode plan --tools Read,Grep,Glob` (read-only exploration)',
        ask: '`--permission-mode dontAsk --allowedTools Read,Grep,Glob` (fail-closed on mutations)',
        agent: '`--permission-mode acceptEdits` (workspace-scoped edits + MCP bridge)',
        full: '`--dangerously-skip-permissions` (unattended full execution)',
      },
    },
    acp: {
      label: 'ACP (Generic)',
      cli: 'acp',
      summary: 'Standard ACP stdio JSON-RPC 2.0 adapter (`agy acp --stdio`, `claude-agent-acp`, etc.) with dynamic MCP bridge and permission gating.',
      modes: {
        chat: 'Rejects all `session/request_permission` tool calls',
        plan: 'Allows read-only & ZeroGrok read tools; denies mutations/exec',
        ask: 'Fail-closed on unapproved writes and command execution',
        agent: 'Workspace tools enabled + dynamic ZeroGrok MCP servers',
        full: 'Auto-approves all ACP permissions + dynamic ZeroGrok MCP servers',
      },
    },
  },
  zh: {
    pi: {
      label: 'Pi',
      cli: 'pi',
      summary: 'Pi 编码 CLI（`-p --mode json --no-session`），支持细粒度工具开关与 ask-guard 拦截扩展。',
      modes: {
        chat: '`--no-tools --no-mcp`（仅对话，禁用全部工具）',
        plan: '`--tools read,grep,find,ls`（只读代码探索与规划）',
        ask: 'Ask-guard 扩展会拦截所有修改类工具，未明确放行前拒绝执行',
        agent: '启用工作区编码工具（`read,bash,edit,write`）',
        full: '启用完整工具且不限制工作区与会话执行',
      },
    },
    codex: {
      label: 'Codex',
      cli: 'codex',
      summary: 'OpenAI Codex CLI（`exec --json --skip-git-repo-check --ephemeral`），通过沙箱与审批参数控制权限。',
      modes: {
        chat: '`-s read-only` 搭配禁用工具的对话约束',
        plan: '`-s read-only -a never`（只读探索与方案规划）',
        ask: '无值守执行时采用默认拒绝（fail-closed）闸门，返回 denied',
        agent: '`--approve-for-me` 工作区沙箱内自动编码',
        full: '`--dangerously-bypass-approvals-and-sandbox`（完全放行）',
      },
    },
    cursor: {
      label: 'Cursor',
      cli: 'cursor-agent',
      summary: 'Cursor Agent CLI（`cursor-agent -p --output-format stream-json --trust --workspace`，绝不直接调用裸 `agent`）。',
      modes: {
        chat: '`--mode ask` 搭配严格纯问答约束',
        plan: '`--mode plan`（只读代码探索与规划）',
        ask: '`--mode ask`（受控模式，写入/变更需审批）',
        agent: '工作区 Agent 模式（`--auto-review` / 限定范围编辑）',
        full: '`--force --sandbox disabled`（无值守全权限执行）',
      },
    },
    opencode: {
      label: 'OpenCode',
      cli: 'opencode',
      summary: 'OpenCode CLI（`run --standalone --format json`），使用隔离配置与独立权限策略执行。',
      modes: {
        chat: '隔离的只读 Agent，禁用全部工具与 Shell',
        plan: '`--agent plan` 搭配隔离权限配置，拒绝文件编辑与 Bash',
        ask: '受控 ask 策略，对未授权变更默认拒绝（fail-closed）',
        agent: '`--agent build` 工作区内编码执行',
        full: '无值守全权限执行（`--auto` / 允许全部权限）',
      },
    },
    antigravity: {
      label: 'Antigravity',
      cli: 'agy',
      summary: 'Antigravity CLI（`agy --output-format stream-json`），使用 Antigravity 原生模型与分级权限隔离执行。',
      modes: {
        chat: '`--mode plan --sandbox` 搭配 `toolPermission=strict` 纯问答约束',
        plan: '`--mode plan --sandbox` 搭配 `toolPermission=request-review` + 只读命令白名单与 `write_file(*)` 拦截',
        ask: '`--sandbox` 搭配 `toolPermission=strict`（无值守变更自动拒绝并返回 denied）',
        agent: '`--mode accept-edits --sandbox` 搭配 `toolPermission=proceed-in-sandbox`',
        full: '`--dangerously-skip-permissions`（无值守全权限执行）',
      },
    },
    claude: {
      label: 'Claude Code',
      cli: 'claude',
      summary: 'Claude Code CLI（`claude -p --output-format stream-json --verbose`），原生权限隔离与动态 MCP 网桥。',
      modes: {
        chat: '`--permission-mode plan --tools "" --strict-mcp-config`（纯问答，禁用全部工具）',
        plan: '`--permission-mode plan --tools Read,Grep,Glob`（只读探索与规划）',
        ask: '`--permission-mode dontAsk --allowedTools Read,Grep,Glob`（写操作与执行默认拒绝）',
        agent: '`--permission-mode acceptEdits`（工作区内编码与 MCP 协作网桥）',
        full: '`--dangerously-skip-permissions`（无值守全权限执行）',
      },
    },
    acp: {
      label: 'ACP (Generic)',
      cli: 'acp',
      summary: '通用标准 ACP stdio JSON-RPC 2.0 适配器（支持 `agy acp --stdio`、`claude-agent-acp` 等），原生注入动态 MCP 网桥并按模式审批工具。',
      modes: {
        chat: '通过 `session/request_permission` 拒绝全部工具调用',
        plan: '仅放行只读工具与 ZeroGrok 只读网桥，拦截所有写入与命令执行',
        ask: '写操作与命令在无值守模式下默认拒绝（fail-closed）',
        agent: '允许工作区读写并动态注入 ZeroGrok MCP 网桥',
        full: '自动放行所有 ACP 工具权限并注入 ZeroGrok MCP 网桥',
      },
    },
  },
};

const PERMISSION_DESCRIPTIONS_BY_LOCALE: Record<
  UiLocale,
  Record<PermissionMode, { label: string; summary: string }>
> = {
  en: {
    chat: {
      label: 'chat',
      summary: 'Pure conversation / Q&A only. Zero file edits, zero shell execution, zero external tools.',
    },
    plan: {
      label: 'plan',
      summary: 'Read-only exploration & planning. May read/search workspace; blocks file writes and mutating shell commands.',
    },
    ask: {
      label: 'ask',
      summary: 'Guarded mode. Safe reads allowed; mutating file edits or shell execution require explicit approval or fail-closed (denied).',
    },
    agent: {
      label: 'agent',
      summary: 'Workspace-scoped coding agent. Read/edit/run tests inside workspace sandbox; no global bypass.',
    },
    full: {
      label: 'full',
      summary: 'Unattended full execution: auto-approves edits, commands, and tools.',
    },
  },
  zh: {
    chat: {
      label: 'chat（纯对话）',
      summary: '仅限纯对话与问答：不编辑文件、不执行 Shell 命令、不调用外部工具。',
    },
    plan: {
      label: 'plan（只读规划）',
      summary: '只读探索与方案规划：允许读取和检索工作区，禁止文件写入与修改类命令。',
    },
    ask: {
      label: 'ask（变更审批）',
      summary: '受控模式：允许安全读取；涉及文件改动或命令执行时需显式审批，否则默认拒绝（denied）。',
    },
    agent: {
      label: 'agent（工作区编码）',
      summary: '工作区沙箱内自动编码：可在当前工作区内读写文件并运行测试，不绕过全局防护。',
    },
    full: {
      label: 'full（完全放行）',
      summary: '无值守全权限执行：自动批准所有文件修改、终端命令与工具调用。',
    },
  },
};

export const UI_MESSAGES: Record<UiLocale, UiMessages> = {
  en: {
    documentTitle: 'ZeroGrok',
    appTitle: 'ZeroGrok',
    enabledSummary: (enabled, total) => `${enabled}/${total} enabled`,
    pluginPausedSummary: (enabled, total) => `Paused · ${enabled}/${total}`,
    pluginSwitchLabel: 'Enable ZeroGrok',
    pluginStatusUpdatedBanner: (enabled) => (enabled ? 'ZeroGrok enabled.' : 'ZeroGrok paused.'),
    pluginDisabledBanner: 'ZeroGrok is paused. You can still manage bots and view run history.',
    pluginDisabledAndCancelledBanner: (cancelledCount) =>
      `ZeroGrok paused and cancelled ${cancelledCount} active run(s).`,
    confirmDisableTitle: (runningCount) =>
      `${runningCount} background run(s) are still active. Stop them while pausing ZeroGrok?`,
    confirmDisableAndCancelButton: (runningCount) => `Pause & Stop All (${runningCount})`,
    confirmDisableKeepRunsButton: 'Pause Only (Keep Running)',
    settingsErrorBanner: (detail) => `settings.json is unreadable (${detail}). Repair the file to resume new dispatches.`,
    dispatchBlockedPluginHint: 'ZeroGrok is paused. Enable ZeroGrok in the top bar to run test dispatches.',
    dispatchBlockedSettingsHint: 'settings.json is unreadable. Fix settings.json before running test dispatches.',
    allBotsLabel: 'All Bots',
    botSwitchAriaLabel: (name) => `Enable ${name}`,
    bulkBotsUpdatedBanner: (enabled, changedCount, enabledCount, total) => `${enabled ? 'Enabled' : 'Paused'} all bots (${enabledCount}/${total} enabled, ${changedCount} updated).`,
    bulkBotsFailedBanner: (detail) => `Failed to update all bots: ${detail}`,
    reloadButton: 'Reload',
    reloadingButton: 'Reloading...',
    reloadSuccessBanner: (buildId, cancelledRunsCount, warnings) => {
      const base = `Reloaded ZeroGrok (build ${buildId} · cancelled runs: ${cancelledRunsCount}).`;
      return warnings && warnings.length > 0 ? `${base} Warnings ${warnings.join(' · ')}` : base;
    },
    reloadFailedBanner: (detail) => `Reload failed: ${detail}`,
    legacyMcpStatusBanner: 'This panel is connected to a stale MCP tool cache (the Enable ZeroGrok switch pauses dispatches and cannot restart the host process). Click Refresh in Antigravity MCP Servers, or under Plugins → ZeroGrok turn the host plugin off and back on once, then click Refresh here; after activation, use Reload to update without restarting.',
    uiBuildMismatchBanner: (serverUiBuildId) => `A newer ZeroGrok UI (${serverUiBuildId}) is active on the server. Close and reopen this panel to load the updated UI.`,
    uiAutoUpdatedBanner: (version) =>
      version ? `ZeroGrok updated to v${version} and reloaded automatically.` : 'ZeroGrok updated and reloaded automatically.',
    langSwitchAriaLabel: 'Language',
    langLabelEn: 'EN',
    langLabelZh: '中文',
    tabs: {
      live: 'Live',
      bots: 'Bots',
      health: 'Health',
      runs: 'Runs',
    },
    newBotButton: '+ New Bot',
    refreshButton: 'Refresh',
    refreshingButton: 'Refreshing...',
    refreshSuccessBanner: (time) => `Refreshed at ${time}.`,
    dismissAriaLabel: 'Dismiss',
    loadingLabel: 'Loading ZeroGrok...',
    standaloneBanner: 'Standalone preview mode (not connected to an Antigravity MCP host).',
    standaloneErrorBanner: (detail) => `Standalone preview mode (${detail}).`,
    toolFailedBanner: 'Tool invocation failed.',
    toolCancelledBanner: (reason) => `Tool cancelled${reason ? `: ${reason}` : '.'}`,
    botStatusUpdatedBanner: (name, enabled) => `Bot "${name}" ${enabled ? 'enabled' : 'paused'}.`,
    botDeletedBanner: (id) => `Deleted bot "${id}".`,
    botCreatedBanner: (name, id) => `Created bot "${name}" (${id}).`,
    botUpdatedBanner: (name) => `Updated bot "${name}".`,
    saveLocaleFailedBanner: (detail) => `Failed to save language preference: ${detail}`,
    noBotsEmpty: 'No external agent bots configured yet.',
    botEnabledBadge: 'enabled',
    botPausedBadge: 'paused',
    botMetaModel: (model) => `model: ${model}`,
    botMetaContext: (ctx) => `context: ${ctx}`,
    botMetaEffort: (effort) => `thinking: ${effort}`,
    botMetaSpeed: (speed) => `speed: ${speed}`,
    botMetaTimeout: (timeoutMs) => (timeoutMs === 0 ? 'timeout: unlimited' : `timeout: ${timeoutMs}ms`),
    botMetaArgs: (count) => `args: ${count}`,
    disableButton: 'Disable',
    enableButton: 'Enable',
    testButton: 'Test',
    editButton: 'Edit',
    deleteButton: 'Delete',
    confirmDeleteButton: 'Confirm Delete',
    cancelButton: 'Cancel',
    formCreateTitle: 'Create Bot',
    formEditTitle: (id) => `Edit Bot: ${id}`,
    formNameLabel: 'Bot Name *',
    formNamePlaceholder: 'e.g. Codex Backend Reviewer',
    formIdImmutableLabel: 'Bot ID (immutable)',
    formIdOptionalLabel: 'Bot ID (slug, optional)',
    formIdPlaceholder: 'auto-slug-from-name',
    formAgentLabel: 'Bound Agent *',
    formPermissionLabel: 'Permission Mode *',
    formModeHintPrefix: (mode) => `Mode (${mode}):`,
    formModelLabel: 'Model (optional)',
    formModelPlaceholder: 'Optional full model ID (auto-filled or custom)',
    formModelRefreshButton: 'Refresh Models',
    formModelRefreshing: 'Loading models...',
    formModelSelectDefault: 'Agent default model',
    formModelSelectCustom: 'Custom model ID (manual)',
    formModelSearchPlaceholder: 'Search models by ID, name, or provider...',
    formModelSearchEmpty: 'No matching models found.',
    formModelPickerAriaLabel: 'Select model',
    formModelDiscoveredCount: (count, source) => `Discovered ${count} models via ${source}`,
    formModelDiscoveryError: (detail) => `Model discovery unavailable (${detail}); manual input still works.`,
    formModelRefreshError: (detail, count) =>
      detail
        ? `Failed to refresh models (${detail}); kept ${count} saved models.`
        : `Refresh returned no models; kept ${count} saved models.`,
    formModelDiscoveryEmpty: 'No models returned; you can enter a model ID manually below.',
    formContextLabel: 'Context Window (optional)',
    formContextDefaultOption: (def) => (def ? `Default (${def})` : 'Agent / model default'),
    formContextUnsupportedOption: 'Single / fixed context window',
    formContextUnsupportedHint: 'Current agent or model does not expose selectable context tiers.',
    formReasoningLabel: 'Thinking / Reasoning Effort (optional)',
    formReasoningDefaultOption: (def) => (def ? `Default (${def})` : 'Agent / model default'),
    formReasoningUnsupportedOption: 'Not supported by current agent/model',
    formReasoningUnsupportedHint: 'Current agent or model does not expose a thinking effort parameter.',
    formSpeedLabel: 'Speed Mode (optional)',
    formSpeedDefaultOption: 'Agent / model default',
    formSpeedUnsupportedOption: 'Not supported by current agent/model',
    formSpeedUnsupportedHint: 'Current agent or model does not expose a speed mode parameter.',
    agentOptionHint: (agent, kind, supported) => {
      if (!supported) {
        if (kind === 'context') {
          if (agent === 'opencode') return 'OpenCode CLI does not expose a context tier flag.';
          if (agent === 'antigravity') return 'Antigravity CLI (agy) does not expose a context tier flag.';
          return 'This model uses a single fixed context window.';
        }
        if (kind === 'reasoning') {
          if (agent === 'opencode') return 'Selected OpenCode model exposes no selectable #variant thinking tiers (or append #variant manually if supported).';
          return 'This model does not support adjustable thinking effort.';
        }
        if (agent === 'pi') return 'Pi CLI (and cursor-to-pi, which locks fast=false) does not expose a speed mode.';
        if (agent === 'opencode') return 'OpenCode CLI does not expose a speed/service-tier flag.';
        if (agent === 'antigravity') return 'Antigravity CLI (agy) does not expose a speed mode flag.';
        return 'This model does not offer a separate speed mode.';
      }
      if (kind === 'context') {
        if (agent === 'pi') return 'Sets PI_CURSOR_CONTEXT=<tier> for cursor/* models offering multiple context tiers.';
        if (agent === 'codex') return 'Passed via -c model_context_window=<tokens>.';
        return 'Encoded into parameterized Cursor --model "<id>[context=<tier>,...]" overrides.';
      }
      if (kind === 'reasoning') {
        if (agent === 'pi') return 'Passed via --thinking <level> for thinking-capable models.';
        if (agent === 'codex') return 'Passed via -c model_reasoning_effort="<level>".';
        if (agent === 'opencode') return 'Appended as #variant to OpenCode --model (-m provider/model#variant).';
        if (agent === 'antigravity') return 'Mapped to verified agy models effort variants or --effort <level>.';
        if (agent === 'claude') return 'Passed via Claude Code --effort <level> (low, medium, high, xhigh, max).';
        if (agent === 'acp') return 'Stored as preferred effort metadata (or pass CLI flags via Extra Args).';
        return 'Mapped to verified Cursor model variant or bracket parameter.';
      }
      if (agent === 'codex') return 'Passed via -c service_tier="<tier>" (e.g. default, priority, ultrafast).';
      return 'Mapped to verified Cursor -fast variant or fast=true parameter.';
    },
    effortOptionLabel: (effort) => effort,
    speedOptionLabel: (_value, rawLabel) => rawLabel,
    formTimeoutLabel: 'Timeout (ms, optional)',
    formIdleTimeoutLabel: 'Idle timeout (ms, optional)',
    formIdleTimeoutPlaceholder: '300000 (0 = disabled)',
    formAllowedPeersLabel: 'Allowed peer Bot IDs (optional)',
    formAllowedPeersPlaceholder: 'codex-reviewer, test-runner (empty = default)',
    formAllowedPeersHint: (availableIds) =>
      availableIds.length > 0 ? `Configured IDs: ${availableIds.join(', ')}` : 'Leave empty to allow all enabled peers.',
    formPreflightWarnTitle: 'Adapter capability preflight notices:',
    errIdleTimeoutRange: (min, max) => `Idle timeout must be 0 or between ${min} and ${max} ms.`,
    errAllowedPeersInvalid: (badId) => `Invalid peer bot id "${badId}": use lowercase letters, digits, and hyphens.`,
    errAllowedPeersSelf: 'Allowed peer IDs cannot include the bot itself.',
    formExtraArgsLabel: 'Extra CLI Args (optional)',
    formExtraArgsPlaceholder: 'e.g. --verbose --thinking low',
    formCliCommandLabel: 'Custom CLI Binary (ACP / override, optional)',
    formCliCommandPlaceholder: 'e.g. agy or claude-agent-acp',
    formMaxTotalTokensLabel: 'Max Total Tokens Budget (optional)',
    formMaxTotalTokensPlaceholder: 'Empty = unlimited (e.g. 200000)',
    thinkingQuotaWarning: (effort, model) => {
      const eff = effort.trim().toLowerCase();
      const isOpusHigh = Boolean(model && /opus/i.test(model) && (eff === 'high' || eff === 'xhigh' || eff === 'max'));
      if (eff === 'xhigh' || eff === 'max' || eff === 'ultra' || isOpusHigh) {
        return isOpusHigh
          ? 'High thinking on Opus can burn ~5x–8.6x tokens and exhaust 5-hour quota quickly; consider a Max Total Tokens budget.'
          : `Thinking effort "${eff}" can multiply token usage ~5x–8.6x vs "low"; consider setting Max Total Tokens.`;
      }
      return undefined;
    },
    formExtraModelsLabel: 'Additional Models (Important-Task Same-Task Fan-Out)',
    formExtraModelsHint: (maxExtra) =>
      `Normal tasks always run the primary model only. Up to ${maxExtra} extra cross-engine models can be configured for high-stakes same-task fan-out (different models on different tasks are strictly blocked).`,
    formAddExtraModelButton: '+ Add Model',
    formRemoveExtraModelAria: (index) => `Remove additional model #${index}`,
    formExtraModelAgentLabel: 'Engine',
    formExtraModelIdLabel: 'Model ID',
    formExtraModelEffortLabel: 'Reasoning',
    formExtraModelContextLabel: 'Context',
    formExtraModelSpeedLabel: 'Speed',
    errDuplicateExtraModel: (label) => `Duplicate model configuration (${label}) is not allowed.`,
    botMultiModelBadge: (extraCount) => `+${extraCount} models`,
    botMetaExtraModels: (labels) => `Extra models: ${labels.join(', ')}`,
    testMultiModelLabel: 'Important-task multi-model same-task test (fan out all configured models)',
    liveSkipMergeBadge: 'No Auto-Merge (Diff)',
    liveDiffPatchLabel: 'Isolated Diff Patch',
    liveChangedFilesLabel: (count) => `Changed Files (${count})`,
    formRoutingLabel: 'Routing / Trigger Prompt *',
    formRoutingPlaceholder: 'Describe when Antigravity should auto-route tasks to this bot and how to format them.',
    formSystemPromptLabel: 'External Agent System Prompt (optional)',
    formSystemPromptPlaceholder: 'Optional extra system instructions forwarded to the external CLI.',
    formEnabledLabel: 'Enabled for automatic routing',
    formSavingButton: 'Saving...',
    formCreateSubmitButton: 'Create Bot',
    formEditSubmitButton: 'Save Changes',
    errNameRequired: 'Bot name is required.',
    errNameTooLong: 'Bot name must be at most 100 characters.',
    errBotIdInvalid: 'Bot ID must be lowercase kebab-case (a-z, 0-9, hyphens, max 64 chars).',
    errRoutingRequired: 'Routing / trigger prompt is required.',
    errRoutingTooLong: 'Routing / trigger prompt must be at most 10000 characters.',
    errTimeoutRange: (minMs, maxMs) => `Timeout must be 0 (unlimited) or an integer between ${minMs} and ${maxMs} ms.`,
    errMaxTotalTokensInvalid: 'Max Total Tokens must be a positive integer (<= 1000000000).',
    errNotConnected: 'Not connected to MCP host.',
    extraArgsErrors: {
      empty: () => 'Empty or whitespace-only extra CLI argument is not allowed.',
      trailing_backslash: () => 'Trailing backslash in extra CLI args.',
      unterminated_quote: () => 'Unterminated quote in extra CLI args.',
      too_many: (maxArgs) => `Too many extra CLI args (max ${maxArgs}).`,
    },
    testTitle: 'Quick Test Dispatch',
    closeButton: 'Close',
    testTargetBotLabel: 'Target Bot',
    testTaskLabel: 'Test Task *',
    testTaskPlaceholder: 'Enter a test prompt to execute via the bound third-party CLI...',
    testCwdLabel: 'Working Directory (optional)',
    testCwdPlaceholder: 'Optional working directory (defaults to server cwd)',
    testRunningButton: 'Running...',
    testRunButton: 'Run Test',
    testErrSelectBot: 'Select a bot to test.',
    testErrTaskRequired: 'Test task prompt is required.',
    testExitBadge: (exitCode) => `exit ${exitCode ?? 'null'}`,
    noOutputText: '(no output)',
    healthTitle: 'External CLI Health & Capabilities',
    healthRefreshButton: 'Refresh Health',
    healthRefreshingButton: 'Checking...',
    healthLastChecked: (time) => `Last checked ${time}`,
    healthRefreshedBanner: (installed, total, time) => `Health check complete: ${installed}/${total} CLIs installed (${time}).`,
    healthEmptyConnected: 'No health data loaded yet.',
    healthEmptyDisconnected: 'Connect to MCP host to probe local CLIs.',
    healthInstalledBadge: 'installed',
    healthMissingBadge: 'missing',
    healthAuthOkBadge: 'auth ok',
    healthAuthUnverifiedBadge: 'auth unverified',
    healthVersionLine: (version) => `Version: ${version ?? 'n/a'}`,
    healthBinaryLine: (binaryPath) => `Binary: ${binaryPath ?? 'not found'}`,
    healthAuthLine: (detail) => `Auth: ${detail}`,
    healthUnsupportedText: 'unsupported',
    healthDetectSetupButton: 'Detect & Setup Tools',
    healthInstallButton: 'Install in Background',
    healthRetryInstallButton: 'Retry Install',
    onboarding: {
      cardTitle: 'Third-Party CLI Auto-Setup',
      cardSubtitle: 'Installed tools are auto-wired below. Check any missing tools to install them in the background without interrupting your work.',
      scanningSubtitle: 'Scanning your machine for Claude Code, Codex, OpenCode, Pi, and Cursor...',
      rescanButton: 'Re-scan',
      rescanningButton: 'Scanning...',
      dismissButton: 'Dismiss',
      selectAllMissing: 'Select all missing',
      installSelectedButton: (count) => `Install Selected in Background (${count})`,
      installingShortButton: 'Installing...',
      retryButton: 'Retry',
      installButton: 'Install',
      autoWiredEnabledBadge: 'auto-wired · active',
      autoWiredPausedBadge: 'auto-wired · paused (login needed)',
      installedBadge: 'installed',
      missingBadge: 'not installed',
      loginNeededHint: (loginHint) => `Run \`${loginHint}\` in terminal to sign in, then enable the bot.`,
      installQueuedBanner: (count) => `Background installation started for ${count} tool(s). You can keep using ZeroGrok normally.`,
      installNothingBanner: 'Select at least one missing tool to install.',
      progressBarText: (toolsText, remaining) =>
        remaining > 0
          ? `Installing in background: ${toolsText} (+${remaining} queued)`
          : `Installing in background: ${toolsText}`,
      phaseLabels: {
        idle: 'not installed',
        queued: 'queued',
        installing: 'installing...',
        verifying: 'verifying & wiring...',
        installed: 'installed & wired',
        failed: 'install failed',
      },
    },
    live: {
      botCount: 'Bots called',
      autoRefresh: 'LIVE · Auto-refresh',
      projectScope: 'Project scope',
      allProjects: 'All projects',
      unattributed: 'Unattributed',
      activeProject: 'running',
      abnormalBadge: (count) => `Abnormal: ${count}`,
      otherProjects: (running, abnormal) => `Other projects · ${running} running · ${abnormal} abnormal`,
      otherProjectsIdle: 'Other projects idle',
      abnormal: 'Abnormal',
      treeStripLabel: 'Project trees',
      cancelActiveTreeButton: 'Stop tree',
      cancelAllRunsButton: (count) => `Stop all (${count})`,
      graph: 'Collaboration flow',
      coordinator: 'Coordinator',
      runningSink: 'In progress',
      idleFor: (minutes) => `Idle for ${minutes} min`,
      teamLog: 'Team log',
      events: { start: 'Start', done: 'Done', failed: 'Failed' },
      empty: 'No bots have been called yet. Ask Antigravity to dispatch a task in the chat to see the live collaboration flow here.',
      fetchError: (detail) => `Could not refresh the collaboration flow: ${detail}`,
      nodeModeToExpanded: 'Expand cards',
      nodeModeToCapsule: 'Compact capsules',
      nodeModeToggleAria: 'Toggle expanded card view and compact capsule view',
      nodeDetailAria: (botName) => `Run details for ${botName}`,
      popoverProgressTitle: 'Live progress',
      popoverWaitingProgress: 'Running — waiting for progress output…',
      popoverStderrLabel: 'Recent stderr',
      popoverHandoffTitle: 'Handoff summary',
      popoverResultTitle: 'Result',
      popoverEvidenceLabel: 'Evidence',
      popoverOpenIssuesLabel: 'Open issues',
      popoverUnblockLabel: 'Unblock',
      popoverArtifactsLabel: 'Artifacts',
      popoverTaskLabel: 'Task',
      topologyBadge: 'Topology',
      topologyTitle: 'Agent Collaboration · Model & Reasoning',
      topologyHint: 'Wheel to zoom · Drag nodes or canvas · Click to sync telemetry & stream',
      zoomInAria: 'Zoom in topology',
      zoomOutAria: 'Zoom out topology',
      zoomControlsAria: 'Topology viewport controls',
      resetViewportLabel: 'Reset',
      resetViewportAria: 'Reset topology zoom, pan and node positions',
      nodeMovedAria: (name, dir) => `${name} moved ${dir}`,
      legendDispatch: 'Dispatch',
      legendReturn: 'Return',
      legendPeer: 'Peer transfer',
      telemetryBadge: 'Telemetry',
      telemetryTitle: 'Per-Agent Token, Step & Tool Usage',
      telemetryHint: 'Isolated per runId · tools deduplicated by callId',
      totalTokensTitle: 'Tree tokens',
      modelLabel: 'Model',
      cliDefaultModel: 'CLI default',
      thinkingPrefix: 'Think',
      tokensLabel: 'Tokens',
      tokensBreakdown: (input, output) => `In ${input} · Out ${output}`,
      cacheHitLabel: (pct) => `Cache ${pct}%`,
      stepsLabel: 'Steps',
      stepUnitTurn: 'turns',
      stepUnitStep: 'steps',
      stepUnitCall: 'calls',
      toolsLabel: (kinds, calls) => `Tools (${kinds} · ${calls} calls)`,
      toolsAllOk: 'All succeeded',
      toolsNoErrors: 'No tool errors',
      toolsRunningNote: 'Tool running',
      toolsNone: 'No tool calls yet',
      toolsErrorCount: (errors) => `${errors} failed`,
      modeAllLabel: 'Dialogue + Think + Tools',
      modeDialogueLabel: 'Dialogue only',
      autoFollowOn: 'Auto-scroll · ON',
      autoFollowPaused: 'Auto-scroll · Paused',
      streamTaskTag: 'Task',
      streamThinkingTag: 'Thinking',
      streamToolStartTag: 'Tool running',
      streamToolDoneTag: 'Tool done',
      streamMessageTag: 'Output',
      streamHandoffTag: 'Handoff',
      streamErrorTag: 'Error',
      streamFooterTree: (shortId, count) => `Tree: ${shortId} (${count} agents)`,
      streamFooterSeq: (seq) => `seq: ${seq}`,
      streamFooterHint: 'Scroll up to pause · near bottom to resume',
      streamEmpty: 'Waiting for agent dialogue or tool stream events…',
    },
    runsTitle: 'Run History',
    runsAllBotsOption: 'All bots',
    runsRefreshButton: 'Refresh',
    runsEmpty: 'No bot runs recorded yet.',
    runsMetaLine: (note, exitCode, startedAt) => `Enforcement: ${note} · Exit: ${exitCode ?? 'null'} · ${startedAt}`,
    runCallerBadge: (callerBotId) => `via ${callerBotId}`,
    runRetriedFromBadge: (shortId) => `retry of ${shortId}`,
    runsErrorPrefix: 'Error: ',
    durationNa: 'n/a',
    permissionOptionLabel: (mode) => mode,
    runStatusLabels: {
      running: 'running',
      completed: 'completed',
      failed: 'failed',
      denied: 'denied',
      timeout: 'timeout',
      cancelled: 'cancelled',
    },
    cancelRunButton: 'Cancel Run',
    cancelTreeButton: 'Cancel Tree',
    cancellingRunButton: 'Cancelling…',
    cancelRunSuccessBanner: (count) => `Cancelled ${count} run(s).`,
    cancelRunAlreadyEndedBanner: 'Run has already finished.',
    cancelRunFailedBanner: (detail) => `Failed to cancel run: ${detail}`,
    retryRunButton: 'Retry',
    retryingRunButton: 'Retrying…',
    retryRunSuccessBanner: (botId, shortRunId) => `Retried via ${botId} (${shortRunId}).`,
    retryRunFailedBanner: (detail) => `Failed to retry run: ${detail}`,
    diagnoseButton: 'Diagnose',
    diagnosingButton: 'Diagnosing…',
    diagnoseFailedBanner: (detail) => `Diagnostics failed: ${detail}`,
    diagnosePanelTitle: 'Runtime Diagnostics & Storage',
    diagnoseGcButton: 'Clean Orphan Files',
    diagnoseGcRunningButton: 'Cleaning…',
    diagnoseGcDoneBanner: (count, bytes) => `Cleaned ${count} orphan file(s), freed ${bytes} B.`,
    diagnoseCopyButton: 'Copy JSON',
    diagnoseCopiedBanner: 'Diagnostics JSON copied to clipboard.',
    diagnoseCopyFailedBanner: 'Clipboard copy unavailable.',
    diagnoseHealthyLabel: 'Runtime & storage look healthy.',
    diagnoseSummaryLine: (pid, uptimeSec, buildShort) => `PID ${pid} · Uptime ${uptimeSec}s · Build ${buildShort}`,
    diagnoseRunsLine: (activeInProc, runningOnDisk, deadCount, lockStale) =>
      `Active: ${activeInProc} in-proc / ${runningOnDisk} on-disk (stale: ${deadCount}) · Lock: ${lockStale ? 'stale' : 'ok'}`,
    diagnoseStorageLine: (reclaimableCount, reclaimableBytes, remainingBytes) =>
      `Orphan files: ${reclaimableCount} (${reclaimableBytes} B) · Retained aux: ${remainingBytes} B`,
    loadFullOutputButton: (kbLabel) => `Load full output (${kbLabel})`,
    loadingFullOutputButton: 'Loading full output…',
    loadFullOutputFailedBanner: (detail) => `Failed to load full output: ${detail}`,
    slotEpochBadge: (epoch) => `ep.${epoch}`,
    sandboxCowBadge: 'CoW',
    sandboxReadonlyBadge: 'RO',
    supersededBadge: 'superseded',
    mergeStatusLabels: {
      pending: 'pending',
      queued: 'queued',
      merged: 'merged',
      conflict: 'conflict',
      gate_failed: 'gate failed',
      skipped: 'no diff',
    },
    hotSwapButton: 'Hot-Swap',
    hotSwappingButton: 'Swapping…',
    hotSwapTargetBotLabel: 'Target Bot',
    hotSwapTaskPlaceholder: 'Optional revised task prompt…',
    hotSwapConfirmButton: 'Confirm Swap',
    hotSwapSuccessBanner: (slotId, epoch, botId) =>
      `Hot-swapped slot ${slotId} to ep.${epoch} (${botId}).`,
    hotSwapFailedBanner: (detail) => `Hot-swap failed: ${detail}`,
    diagnoseDaemonLine: (enabled, running, pid, version) =>
      !enabled
        ? 'zerogrokd: disabled'
        : running
          ? `zerogrokd: running (PID ${pid ?? '?'}${version ? ` · v${version}` : ''})`
          : 'zerogrokd: idle (starts on demand)',
    settings: {
      openAriaLabel: 'Open ZeroGrok settings',
      title: 'ZeroGrok Settings',
      closeAriaLabel: 'Close settings',
      appearanceTitle: 'Appearance & Language',
      themeLabel: 'Theme Mode',
      themeHint: 'Explicit Light or Dark isolates the panel from host IDE colors.',
      themeSystem: 'System',
      themeLight: 'Light',
      themeDark: 'Dark',
      languageLabel: 'Interface Language',
      languageHint: 'Synced with topbar language switch.',
      updateTitle: 'npm Auto-Update',
      autoUpdateLabel: 'Auto-update from npm',
      autoUpdateHint: 'Check npm periodically and install new releases when idle.',
      packageLabel: 'Package',
      currentVersionLabel: 'Installed',
      latestVersionLabel: 'Latest on npm',
      lastCheckedLabel: 'Last checked',
      neverChecked: 'Never',
      checkNowButton: 'Check Now',
      checkingButton: 'Checking...',
      installNowButton: 'Download & Install',
      installingButton: 'Installing...',
      forceInstallButton: 'Install Now (Interrupt Active)',
      phaseLabels: {
        idle: 'Idle',
        checking: 'Checking npm...',
        up_to_date: 'Up to date',
        available: 'Update available',
        downloading: 'Downloading tarball...',
        staged: 'Downloaded & verified (waiting for idle)',
        applying: 'Applying update...',
        applied: 'Updated',
        restart_required: 'Updated (IDE restart needed for shell changes)',
        error: 'Update error',
      },
      activeBlockingHint: (count) => `${count} active run(s) blocked auto-apply. Finish runs or click Install Now.`,
      restartRequiredHint: 'UI & runtime hot-reload immediately; shell or hook changes take effect after refreshing/restarting the Antigravity MCP server.',
      concurrencyTitle: 'Concurrency Limits',
      maxPerBotLabel: 'Per-Bot Limit (1-5)',
      maxGlobalLabel: 'Global Limit (1-50)',
      maxPerEngineLabel: 'Per-Engine Limit (1-30)',
      envOverrideBadge: 'env override',
      historyTitle: 'History & Cache',
      maxRunsLabel: 'Retained Runs (20-5000)',
      saveLimitsButton: 'Save Limits',
      savingLimitsButton: 'Saving...',
      limitsSavedBanner: 'Concurrency and history limits saved.',
      limitsInvalidError: 'Enter valid integers within the allowed range for all limits.',
      cacheLabel: 'Auxiliary Cache',
      cacheSummary: (orphanCount, reclaimableText, retainedText) =>
        `${orphanCount} orphan file(s) (${reclaimableText}) · Retained: ${retainedText}`,
      cacheLoading: 'Inspecting cache...',
      cleanCacheButton: 'Clean Cache',
      cleaningCacheButton: 'Cleaning...',
      cacheCleanedBanner: (count, freedText) => `Cleaned ${count} orphan file(s), freed ${freedText}.`,
      settingsSavedBanner: 'Settings saved.',
      settingsSaveFailedBanner: (detail) => `Failed to save settings: ${detail}`,
    },
  },
  zh: {
    documentTitle: 'ZeroGrok 管理器',
    appTitle: 'ZeroGrok',
    enabledSummary: (enabled, total) => `已启用 ${enabled}/${total}`,
    pluginPausedSummary: (enabled, total) => `已停用 · ${enabled}/${total}`,
    pluginSwitchLabel: '启用 ZeroGrok',
    pluginStatusUpdatedBanner: (enabled) => (enabled ? 'ZeroGrok 已启用。' : 'ZeroGrok 已停用。'),
    pluginDisabledBanner: 'ZeroGrok 已停用。你仍可管理 Bot 和查看运行历史。',
    pluginDisabledAndCancelledBanner: (cancelledCount) =>
      `ZeroGrok 已停用，并已停止 ${cancelledCount} 个活跃任务。`,
    confirmDisableTitle: (runningCount) =>
      `当前有 ${runningCount} 个后台任务仍在运行，停用 ZeroGrok 时是否一并停止？`,
    confirmDisableAndCancelButton: (runningCount) => `停用并停止全部 (${runningCount})`,
    confirmDisableKeepRunsButton: '仅停用（保留后台）',
    settingsErrorBanner: (detail) => `settings.json 损坏或无法读取（${detail}）。修复文件后即可恢复派发新任务。`,
    dispatchBlockedPluginHint: 'ZeroGrok 已停用，请先在顶栏启用 ZeroGrok 后再运行测试派发。',
    dispatchBlockedSettingsHint: 'settings.json 无法读取，请修复后再运行测试派发。',
    allBotsLabel: '全部 Bot',
    botSwitchAriaLabel: (name) => `启用 ${name}`,
    bulkBotsUpdatedBanner: (enabled, changedCount, enabledCount, total) => `已${enabled ? '全部启用' : '全部暂停'}（已启用 ${enabledCount}/${total}，变更 ${changedCount} 项）。`,
    bulkBotsFailedBanner: (detail) => `批量切换全部 Bot 失败：${detail}`,
    reloadButton: '重新加载',
    reloadingButton: '正在重新加载…',
    reloadSuccessBanner: (buildId, cancelledRunsCount, warnings) => {
      const base = `已重载 ZeroGrok（构建 ${buildId}，取消 ${cancelledRunsCount} 项运行）。`;
      return warnings && warnings.length > 0 ? `${base} 警告 ${warnings.join(' · ')}` : base;
    },
    reloadFailedBanner: (detail) => `重载失败：${detail}`,
    legacyMcpStatusBanner: '当前面板仍连着升级前的旧版 MCP 工具缓存（右上角「启用 ZeroGrok」用于暂停派单，无法重启宿主进程）。请在 Antigravity 的「MCP Servers → Manage MCP Servers」点击 Refresh，或在「插件 → ZeroGrok」用宿主开关关闭再开启一次；完成后点面板「刷新」即可恢复，后续更新直接用「重新加载」无需重启。',
    uiBuildMismatchBanner: (serverUiBuildId) => `服务端已加载新版界面（${serverUiBuildId}），请关闭并重新打开此面板以更新界面。`,
    uiAutoUpdatedBanner: (version) =>
      version ? `ZeroGrok 已自动热更新至 v${version} 并生效。` : 'ZeroGrok 已自动热更新并生效。',
    langSwitchAriaLabel: '切换语言',
    langLabelEn: 'EN',
    langLabelZh: '中文',
    tabs: {
      live: '当前运行情况',
      bots: 'Bot 列表',
      health: '环境检测',
      runs: '执行记录',
    },
    newBotButton: '+ 新建 Bot',
    refreshButton: '刷新',
    refreshingButton: '刷新中…',
    refreshSuccessBanner: (time) => `已刷新（${time}）。`,
    dismissAriaLabel: '关闭提示',
    loadingLabel: '正在加载 ZeroGrok...',
    standaloneBanner: '当前为独立预览模式（未连接到 Antigravity MCP 宿主）。',
    standaloneErrorBanner: (detail) => `当前为独立预览模式（${detail}）。`,
    toolFailedBanner: '工具调用失败。',
    toolCancelledBanner: (reason) => `工具调用已取消${reason ? `：${reason}` : '。'}`,
    botStatusUpdatedBanner: (name, enabled) => `Bot "${name}" 已${enabled ? '启用' : '暂停'}。`,
    botDeletedBanner: (id) => `已删除 Bot "${id}"。`,
    botCreatedBanner: (name, id) => `已创建 Bot "${name}" (${id})。`,
    botUpdatedBanner: (name) => `已更新 Bot "${name}"。`,
    saveLocaleFailedBanner: (detail) => `保存语言偏好失败：${detail}`,
    noBotsEmpty: '暂未配置外部 Agent Bot。',
    botEnabledBadge: '已启用',
    botPausedBadge: '已暂停',
    botMetaModel: (model) => `模型：${model}`,
    botMetaContext: (ctx) => `上下文：${ctx}`,
    botMetaEffort: (effort) => `思考：${effort}`,
    botMetaSpeed: (speed) => `速度：${speed}`,
    botMetaTimeout: (timeoutMs) => (timeoutMs === 0 ? '超时：不限时' : `超时：${timeoutMs}ms`),
    botMetaArgs: (count) => `附加参数：${count} 项`,
    disableButton: '暂停',
    enableButton: '启用',
    testButton: '测试',
    editButton: '编辑',
    deleteButton: '删除',
    confirmDeleteButton: '确认删除',
    cancelButton: '取消',
    formCreateTitle: '新建 Bot',
    formEditTitle: (id) => `编辑 Bot：${id}`,
    formNameLabel: 'Bot 名称 *',
    formNamePlaceholder: '例如：Codex 后端代码审查',
    formIdImmutableLabel: 'Bot ID（不可修改）',
    formIdOptionalLabel: 'Bot ID（英文短标识，可选）',
    formIdPlaceholder: '根据名称自动生成短标识',
    formAgentLabel: '绑定外部 Agent *',
    formPermissionLabel: '对话权限模式 *',
    formModeHintPrefix: (mode) => `当前模式（${mode}）：`,
    formModelLabel: '模型选择 / 完整模型名称（可选）',
    formModelPlaceholder: '可从上方下拉自动填入，或手动输入完整模型 ID',
    formModelRefreshButton: '刷新模型',
    formModelRefreshing: '正在探测模型与能力...',
    formModelSelectDefault: '使用 Agent 默认模型',
    formModelSelectCustom: '手动输入自定义模型 ID',
    formModelSearchPlaceholder: '搜索模型名称、ID 或 Provider...',
    formModelSearchEmpty: '未找到匹配的模型。',
    formModelPickerAriaLabel: '选择模型',
    formModelDiscoveredCount: (count, source) => `已从 ${source} 获取 ${count} 个完整模型`,
    formModelDiscoveryError: (detail) => `模型探测暂不可用（${detail}），仍可手动填写模型 ID。`,
    formModelRefreshError: (detail, count) =>
      detail
        ? `刷新模型失败（${detail}），已保留上次保存的 ${count} 个模型。`
        : `刷新未返回模型列表，已保留上次保存的 ${count} 个模型。`,
    formModelDiscoveryEmpty: '未探测到模型列表，可在下方手动填写模型 ID。',
    formContextLabel: '上下文长度（可选）',
    formContextDefaultOption: (def) => (def ? `默认（${def}）` : '使用默认上下文'),
    formContextUnsupportedOption: '当前模型为固定上下文',
    formContextUnsupportedHint: '当前 Agent 或所选模型没有可切换的多档上下文。',
    formReasoningLabel: '思考强度（可选）',
    formReasoningDefaultOption: (def) => (def ? `默认（${def}）` : '使用默认思考强度'),
    formReasoningUnsupportedOption: '当前 Agent 或模型不支持',
    formReasoningUnsupportedHint: '当前 Agent 或所选模型未提供思考强度参数。',
    formSpeedLabel: '速度模式（可选）',
    formSpeedDefaultOption: '使用默认速度',
    formSpeedUnsupportedOption: '当前 Agent 或模型不支持',
    formSpeedUnsupportedHint: '当前 Agent 或所选模型未提供速度模式参数。',
    agentOptionHint: (agent, kind, supported) => {
      if (!supported) {
        if (kind === 'context') {
          if (agent === 'opencode') return 'OpenCode CLI 未提供上下文长度参数。';
          if (agent === 'antigravity') return 'Antigravity CLI（agy）未提供上下文长度切换参数。';
          return '当前所选模型仅支持单一固定上下文窗口。';
        }
        if (kind === 'reasoning') {
          if (agent === 'opencode') return '当前 OpenCode 模型未提供可选思考变体（如支持可在模型 ID 后手动加 #variant）。';
          return '当前所选模型不支持调整思考强度。';
        }
        if (agent === 'pi') return 'Pi CLI 原生不支持速度模式（cursor-to-pi 扩展也固定 fast=false）；如需 Fast 请切到 Cursor。';
        if (agent === 'opencode') return 'OpenCode CLI 未提供速度档位参数。';
        if (agent === 'antigravity') return 'Antigravity CLI（agy）未提供速度模式参数。';
        return '当前所选模型未提供单独的速度模式。';
      }
      if (kind === 'context') {
        if (agent === 'pi') return '通过 PI_CURSOR_CONTEXT 环境变量为 cursor/* 多档模型切换上下文长度（如 500K / 1M）。';
        if (agent === 'codex') return '通过 -c model_context_window=<tokens> 传入真实上下文窗口上限。';
        return '通过 Cursor 参数化格式 --model "<id>[context=<档位>,...]" 精确传入（如 500k / 1m）。';
      }
      if (kind === 'reasoning') {
        if (agent === 'pi') return '通过 --thinking <level> 参数传入所选思考强度。';
        if (agent === 'codex') return '通过 -c model_reasoning_effort="<level>" 传入思考强度。';
        if (agent === 'opencode') return '自动拼接为 OpenCode 的 -m <model>#<variant> 思考变体参数。';
        if (agent === 'antigravity') return '自动映射到 agy models 真实思考变体或 --effort <level> 参数。';
        if (agent === 'claude') return '通过 Claude Code --effort <level> 参数传入思考强度（low/medium/high/xhigh/max）。';
        if (agent === 'acp') return '作为思考强度偏好记录（需要透传参数时可在附加 CLI 参数中指定）。';
        return '自动映射到 Cursor 真实变体 ID 或括号参数中的思考强度。';
      }
      if (agent === 'codex') return '通过 -c service_tier="<tier>" 传入速度档位（如标准 default、快速 priority、极速 ultrafast）。';
      return '自动映射到 Cursor 真实的 -fast 变体或 fast=true 参数。';
    },
    effortOptionLabel: (effort) => {
      const zhMap: Record<string, string> = {
        off: 'off（关闭）',
        none: 'none（无思考）',
        minimal: 'minimal（极低）',
        low: 'low（低）',
        default: 'default（标准）',
        medium: 'medium（中）',
        high: 'high（高）',
        xhigh: 'xhigh（超高）',
        max: 'max（最大）',
        ultra: 'ultra（极致）',
      };
      return zhMap[effort] ?? effort;
    },
    speedOptionLabel: (value, rawLabel) => {
      const zhMap: Record<string, string> = {
        default: '标准（default）',
        standard: '标准（standard）',
        priority: '快速（priority）',
        fast: '快速（fast）',
        ultrafast: '极速（ultrafast）',
      };
      return zhMap[value] ?? rawLabel;
    },
    formTimeoutLabel: '超时时间（毫秒，可选）',
    formIdleTimeoutLabel: '静默超时（毫秒，可选，0 = 关闭）',
    formIdleTimeoutPlaceholder: '300000（0 = 关闭）',
    formAllowedPeersLabel: '允许协作的 Peer Bot ID（可选，逗号分隔）',
    formAllowedPeersPlaceholder: 'codex-reviewer, test-runner（留空沿用默认）',
    formAllowedPeersHint: (availableIds) =>
      availableIds.length > 0 ? `当前可选 ID：${availableIds.join(', ')}` : '留空表示按默认协作权限放行。',
    formPreflightWarnTitle: '适配器能力降级提示：',
    errIdleTimeoutRange: (min, max) => `静默超时必须为 0 或在 ${min} 到 ${max} 毫秒之间。`,
    errAllowedPeersInvalid: (badId) => `协作 Bot ID "${badId}" 格式无效：仅允许小写字母、数字和连字符。`,
    errAllowedPeersSelf: '允许协作的 Peer ID 列表不能包含 Bot 自身。',
    formExtraArgsLabel: '附加 CLI 参数（可选）',
    formExtraArgsPlaceholder: '例如：--verbose --thinking low',
    formCliCommandLabel: '自定义 CLI 命令（ACP / 覆盖默认命令，可选）',
    formCliCommandPlaceholder: '例如：agy 或 claude-agent-acp',
    formMaxTotalTokensLabel: '单次最大 Token 预算（可选）',
    formMaxTotalTokensPlaceholder: '留空不限（例如 200000）',
    thinkingQuotaWarning: (effort, model) => {
      const eff = effort.trim().toLowerCase();
      const isOpusHigh = Boolean(model && /opus/i.test(model) && (eff === 'high' || eff === 'xhigh' || eff === 'max'));
      if (eff === 'xhigh' || eff === 'max' || eff === 'ultra' || isOpusHigh) {
        return isOpusHigh
          ? 'Opus 高思考档 Token 消耗可达低档的 5×–8.6×，极易耗尽 5 小时配额；建议配置单次 Token 预算上限。'
          : `思考强度 "${eff}" 的 Token 消耗约为 low 档的 5×–8.6×；建议配合设置单次最大 Token 预算。`;
      }
      return undefined;
    },
    formExtraModelsLabel: '附加模型（仅重要任务同任务多模型并发）',
    formExtraModelsHint: (maxExtra) =>
      `常规任务默认仅使用主模型单实例；最多可追加 ${maxExtra} 个跨引擎模型用于重要任务的同任务并发对比（严格禁止用不同模型并发执行不同任务）。`,
    formAddExtraModelButton: '+ 添加模型',
    formRemoveExtraModelAria: (index) => `移除第 ${index} 个附加模型`,
    formExtraModelAgentLabel: 'CLI 引擎',
    formExtraModelIdLabel: '模型 ID',
    formExtraModelEffortLabel: '思考强度',
    formExtraModelContextLabel: '上下文',
    formExtraModelSpeedLabel: '速度模式',
    errDuplicateExtraModel: (label) => `存在重复的模型配置（${label}），请保持每个模型方案唯一。`,
    botMultiModelBadge: (extraCount) => `+${extraCount} 模型`,
    botMetaExtraModels: (labels) => `附加模型：${labels.join('、')}`,
    testMultiModelLabel: '重要任务多模型同任务并发测试（同时启动全部已配置模型）',
    liveSkipMergeBadge: '未自动合并（仅对比）',
    liveDiffPatchLabel: '隔离改动补丁',
    liveChangedFilesLabel: (count) => `改动文件（${count} 个）`,
    formRoutingLabel: '自动路由 / 触发提示词 *',
    formRoutingPlaceholder: '说明 Antigravity 应在什么场景自动调度此 Bot，以及如何组织任务内容。',
    formSystemPromptLabel: '外部 Agent 系统提示词（可选）',
    formSystemPromptPlaceholder: '可选，透传给外部 CLI 的额外系统指令。',
    formEnabledLabel: '启用自动路由调度',
    formSavingButton: '保存中...',
    formCreateSubmitButton: '创建 Bot',
    formEditSubmitButton: '保存修改',
    errNameRequired: '请填写 Bot 名称。',
    errNameTooLong: 'Bot 名称最多 100 个字符。',
    errBotIdInvalid: 'Bot ID 必须为小写短横线格式（a-z、0-9、-，最多 64 个字符）。',
    errRoutingRequired: '请填写路由 / 触发提示词。',
    errRoutingTooLong: '路由 / 触发提示词最多 10000 个字符。',
    errTimeoutRange: (minMs, maxMs) => `超时时间必须为 0（不限时）或 ${minMs} 到 ${maxMs} 毫秒之间的整数。`,
    errMaxTotalTokensInvalid: '单次最大 Token 预算必须为正整数（不超过 1000000000）。',
    errNotConnected: '未连接到 MCP 宿主。',
    extraArgsErrors: {
      empty: () => '附加 CLI 参数中不允许出现空参数或纯空白参数。',
      trailing_backslash: () => '附加 CLI 参数末尾存在未转义的反斜杠。',
      unterminated_quote: () => '附加 CLI 参数中存在未闭合的引号。',
      too_many: (maxArgs) => `附加 CLI 参数数量过多（最多 ${maxArgs} 项）。`,
    },
    testTitle: '快速测试调度',
    closeButton: '关闭',
    testTargetBotLabel: '目标 Bot',
    testTaskLabel: '测试任务 *',
    testTaskPlaceholder: '输入要通过绑定第三方 CLI 独立执行的测试提示词...',
    testCwdLabel: '工作目录（可选）',
    testCwdPlaceholder: '可选工作目录（默认使用服务端当前目录）',
    testRunningButton: '执行中...',
    testRunButton: '运行测试',
    testErrSelectBot: '请选择要测试的 Bot。',
    testErrTaskRequired: '请填写测试任务提示词。',
    testExitBadge: (exitCode) => `退出码 ${exitCode ?? '无'}`,
    noOutputText: '（无输出）',
    healthTitle: '外部 CLI 环境检测与权限能力',
    healthRefreshButton: '重新检测',
    healthRefreshingButton: '检测中…',
    healthLastChecked: (time) => `上次检测 ${time}`,
    healthRefreshedBanner: (installed, total, time) => `环境检测完成：${installed}/${total} 个 CLI 已安装（${time}）。`,
    healthEmptyConnected: '暂无环境检测数据。',
    healthEmptyDisconnected: '请先连接到 MCP 宿主以检测本机 CLI 环境。',
    healthInstalledBadge: '已安装',
    healthMissingBadge: '未安装',
    healthAuthOkBadge: '鉴权正常',
    healthAuthUnverifiedBadge: '未验证鉴权',
    healthVersionLine: (version) => `版本：${version ?? '无'}`,
    healthBinaryLine: (binaryPath) => `路径：${binaryPath ?? '未找到'}`,
    healthAuthLine: (detail) => `鉴权状态：${detail}`,
    healthUnsupportedText: '不支持',
    healthDetectSetupButton: '一键检测与引导配置',
    healthInstallButton: '后台安装',
    healthRetryInstallButton: '重试安装',
    onboarding: {
      cardTitle: '三方 CLI 工具自动检测与接入',
      cardSubtitle: '已安装的工具已自动对接；勾选下方未安装的工具，系统将在后台静默安装，不影响你正常使用插件。',
      scanningSubtitle: '正在检测本机是否安装 Claude Code、Codex、OpenCode、Pi、Cursor…',
      rescanButton: '重新检测',
      rescanningButton: '检测中…',
      dismissButton: '收起',
      selectAllMissing: '全选未安装',
      installSelectedButton: (count) => `后台安装已选工具 (${count})`,
      installingShortButton: '安装中…',
      retryButton: '重试安装',
      installButton: '后台安装',
      autoWiredEnabledBadge: '已自动对接 · 已启用',
      autoWiredPausedBadge: '已自动对接 · 待登录暂停',
      installedBadge: '已安装',
      missingBadge: '未安装',
      loginNeededHint: (loginHint) => `请在终端运行 \`${loginHint}\` 完成登录后启用此 Bot。`,
      installQueuedBanner: (count) => `已启动 ${count} 个工具的后台安装，你可以继续正常使用 ZeroGrok。`,
      installNothingBanner: '请先勾选至少一个未安装的工具。',
      progressBarText: (toolsText, remaining) =>
        remaining > 0
          ? `后台正在安装：${toolsText}（另有 ${remaining} 项排队中）`
          : `后台正在安装：${toolsText}`,
      phaseLabels: {
        idle: '未安装',
        queued: '排队中',
        installing: '正在安装…',
        verifying: '校验并自动对接…',
        installed: '已安装并对接',
        failed: '安装失败',
      },
    },
    live: {
      botCount: '本次调用 Bot 数',
      autoRefresh: 'LIVE · 自动刷新',
      projectScope: '项目范围',
      allProjects: '全部项目',
      unattributed: '未归属',
      activeProject: '运行中',
      abnormalBadge: (count) => `异常：${count}`,
      otherProjects: (running, abnormal) => `其他项目 · ${running} 运行 · ${abnormal} 异常`,
      otherProjectsIdle: '其他项目空闲',
      abnormal: '异常',
      treeStripLabel: '项目任务树',
      cancelActiveTreeButton: '停止当前树',
      cancelAllRunsButton: (count) => `停止全部 (${count})`,
      graph: '协作流程图',
      coordinator: '协调者',
      runningSink: '进行中',
      idleFor: (minutes) => `空闲 ${minutes} 分钟`,
      teamLog: '协作日志',
      events: { start: '开始', done: '完成', failed: '失败' },
      empty: '还没有 Bot 被调用。在对话里让 Antigravity 派发任务后，这里会实时显示协作流程。',
      fetchError: (detail) => `无法刷新协作流程：${detail}`,
      nodeModeToExpanded: '展开卡片',
      nodeModeToCapsule: '紧凑胶囊',
      nodeModeToggleAria: '切换展开卡片态与紧凑胶囊态',
      nodeDetailAria: (botName) => `${botName} 的运行详情`,
      popoverProgressTitle: '实时进度',
      popoverWaitingProgress: '运行中，正在等待进度输出…',
      popoverStderrLabel: '近期错误输出',
      popoverHandoffTitle: '交接摘要',
      popoverResultTitle: '执行结果',
      popoverEvidenceLabel: '验证证据',
      popoverOpenIssuesLabel: '待处理问题',
      popoverUnblockLabel: '解除阻塞',
      popoverArtifactsLabel: '交付产物',
      popoverTaskLabel: '任务说明',
      topologyBadge: '运行拓扑',
      topologyTitle: '多 Agent 协作链路 · 模型与思考强度',
      topologyHint: '滚轮缩放 · 拖拽节点或画布 · 点击节点联动下方指标与实时对话流',
      zoomInAria: '放大运行拓扑',
      zoomOutAria: '缩小运行拓扑',
      zoomControlsAria: '运行拓扑视图控制',
      resetViewportLabel: '重置',
      resetViewportAria: '重置拓扑缩放、画布位置与节点布局',
      nodeMovedAria: (name, dir) => {
        const dirText = dir === 'up' ? '上' : dir === 'down' ? '下' : dir === 'left' ? '左' : '右';
        return `${name}已向${dirText}移动`;
      },
      legendDispatch: '分配任务',
      legendReturn: '返回结果',
      legendPeer: '跨 Agent 传递',
      telemetryBadge: '执行遥测',
      telemetryTitle: '各 Agent 消耗 Token、步骤数与工具调用明细',
      telemetryHint: '按单次运行（runId）统计 · 工具按 callId 去重',
      totalTokensTitle: '任务树累计 Token',
      modelLabel: '模型',
      cliDefaultModel: 'CLI 默认',
      thinkingPrefix: '思考',
      tokensLabel: '消耗 Token',
      tokensBreakdown: (input, output) => `入 ${input} · 出 ${output}`,
      cacheHitLabel: (pct) => `缓存 ${pct}%`,
      stepsLabel: '执行步骤',
      stepUnitTurn: '步 (轮)',
      stepUnitStep: '步',
      stepUnitCall: '次调用',
      toolsLabel: (kinds, calls) => `已调用工具（${kinds} 类 · 共 ${calls} 次）`,
      toolsAllOk: '全部成功',
      toolsNoErrors: '工具无报错',
      toolsRunningNote: '工具运行中',
      toolsNone: '暂无工具调用',
      toolsErrorCount: (errors) => `${errors} 次异常`,
      modeAllLabel: '对话 + 思考 + 工具',
      modeDialogueLabel: '仅看对话',
      autoFollowOn: '自动滚动 · 开启',
      autoFollowPaused: '自动滚动 · 已暂停',
      streamTaskTag: '派发任务',
      streamThinkingTag: '思考摘要',
      streamToolStartTag: '工具执行中',
      streamToolDoneTag: '工具完成',
      streamMessageTag: '实时输出',
      streamHandoffTag: '阶段结论',
      streamErrorTag: '异常',
      streamFooterTree: (shortId, count) => `当前任务树：${shortId}（共 ${count} 个协作 Agent）`,
      streamFooterSeq: (seq) => `事件水位 seq: ${seq}`,
      streamFooterHint: '向上滚动自动暂停跟随 · 距底 ≤24px 自动恢复贴底',
      streamEmpty: '正在等待 Agent 输出对话或工具执行事件…',
    },
    runsTitle: '执行记录',
    runsAllBotsOption: '全部 Bot',
    runsRefreshButton: '刷新',
    runsEmpty: '暂无 Bot 执行记录。',
    runsMetaLine: (note, exitCode, startedAt) => `权限策略：${note} · 退出码：${exitCode ?? '无'} · ${startedAt}`,
    runCallerBadge: (callerBotId) => `由 ${callerBotId} 调用`,
    runRetriedFromBadge: (shortId) => `重试自 ${shortId}`,
    runsErrorPrefix: '错误：',
    durationNa: '无',
    permissionOptionLabel: (mode) => PERMISSION_DESCRIPTIONS_BY_LOCALE.zh[mode].label,
    runStatusLabels: {
      running: '运行中',
      completed: '已完成',
      failed: '失败',
      denied: '已拒绝',
      timeout: '超时',
      cancelled: '已取消',
    },
    cancelRunButton: '取消任务',
    cancelTreeButton: '取消整树',
    cancellingRunButton: '取消中…',
    cancelRunSuccessBanner: (count) => `已取消 ${count} 个运行任务。`,
    cancelRunAlreadyEndedBanner: '该任务已处于终态。',
    cancelRunFailedBanner: (detail) => `取消任务失败：${detail}`,
    retryRunButton: '重试',
    retryingRunButton: '重派中…',
    retryRunSuccessBanner: (botId, shortRunId) => `已重新派发给 ${botId}（${shortRunId}）。`,
    retryRunFailedBanner: (detail) => `重试任务失败：${detail}`,
    diagnoseButton: '运行态自检',
    diagnosingButton: '检测中…',
    diagnoseFailedBanner: (detail) => `运行态自检失败：${detail}`,
    diagnosePanelTitle: '运行态自检与存储治理',
    diagnoseGcButton: '清理冗余文件',
    diagnoseGcRunningButton: '清理中…',
    diagnoseGcDoneBanner: (count, bytes) => `已清理 ${count} 个冗余附属文件，释放 ${bytes} B。`,
    diagnoseCopyButton: '复制诊断 JSON',
    diagnoseCopiedBanner: '诊断 JSON 已复制到剪贴板。',
    diagnoseCopyFailedBanner: '当前环境不支持剪贴板复制。',
    diagnoseHealthyLabel: '运行态与磁盘存储状态正常。',
    diagnoseSummaryLine: (pid, uptimeSec, buildShort) => `进程 PID ${pid} · 已运行 ${uptimeSec}s · 构建 ${buildShort}`,
    diagnoseRunsLine: (activeInProc, runningOnDisk, deadCount, lockStale) =>
      `运行态：进程内 ${activeInProc} / 磁盘 ${runningOnDisk}（僵尸 ${deadCount}）· 锁状态：${lockStale ? '过期' : '正常'}`,
    diagnoseStorageLine: (reclaimableCount, reclaimableBytes, remainingBytes) =>
      `可清理孤儿文件：${reclaimableCount} 个（${reclaimableBytes} B）· 保留附属文件：${remainingBytes} B`,
    loadFullOutputButton: (kbLabel) => `查看完整输出（${kbLabel}）`,
    loadingFullOutputButton: '正在加载完整输出…',
    loadFullOutputFailedBanner: (detail) => `加载完整输出失败：${detail}`,
    slotEpochBadge: (epoch) => `ep.${epoch}`,
    sandboxCowBadge: 'CoW',
    sandboxReadonlyBadge: '只读',
    supersededBadge: '已热替换',
    mergeStatusLabels: {
      pending: '待合并',
      queued: '排队合并',
      merged: '已合并',
      conflict: '冲突',
      gate_failed: '门禁拦截',
      skipped: '未改动',
    },
    hotSwapButton: '替换重新跑',
    hotSwappingButton: '替换中…',
    hotSwapTargetBotLabel: '替换为 Bot',
    hotSwapTaskPlaceholder: '可选：修订后的任务提示词…',
    hotSwapConfirmButton: '确认替换重新跑',
    hotSwapSuccessBanner: (slotId, epoch, botId) =>
      `已将槽位 ${slotId} 替换重新跑（ep.${epoch}，${botId}）。`,
    hotSwapFailedBanner: (detail) => `替换重新跑失败：${detail}`,
    diagnoseDaemonLine: (enabled, running, pid, version) =>
      !enabled
        ? 'zerogrokd 引擎：未启用'
        : running
          ? `zerogrokd 引擎：运行中（PID ${pid ?? '?'}${version ? ` · v${version}` : ''}）`
          : 'zerogrokd 引擎：待命（按需拉起）',
    settings: {
      openAriaLabel: '打开 ZeroGrok 设置',
      title: 'ZeroGrok 设置',
      closeAriaLabel: '关闭设置',
      appearanceTitle: '外观与语言',
      themeLabel: '界面模式',
      themeHint: '选白天或暗夜模式将屏蔽宿主配色变量，防止串色。',
      themeSystem: '跟随系统',
      themeLight: '白天模式',
      themeDark: '暗夜模式',
      languageLabel: '界面语言',
      languageHint: '与顶栏语言切换同步保存。',
      updateTitle: 'npm 自动更新',
      autoUpdateLabel: '开启自动更新',
      autoUpdateHint: '定期检查 npm 最新版本，空闲时自动下载并原子安装。',
      packageLabel: 'npm 包名',
      currentVersionLabel: '当前版本',
      latestVersionLabel: 'npm 最新版本',
      lastCheckedLabel: '上次检查',
      neverChecked: '尚未检查',
      checkNowButton: '立即检查',
      checkingButton: '检查中…',
      installNowButton: '下载并安装',
      installingButton: '安装中…',
      forceInstallButton: '立即应用（跳过等待）',
      phaseLabels: {
        idle: '未检查',
        checking: '正在检查 npm…',
        up_to_date: '已是最新',
        available: '发现新版本',
        downloading: '正在下载更新包…',
        staged: '已下载校验，等待任务空闲',
        applying: '正在覆盖安装…',
        applied: '已更新',
        restart_required: '已更新（需重启宿主生效）',
        error: '更新失败',
      },
      activeBlockingHint: (count) => `当前有 ${count} 个任务运行中，已暂缓覆盖；可等待完成或手动立即应用。`,
      restartRequiredHint: '新版界面与运行时已可热重载直接使用；因含服务端壳层或 Hook 变更，该部分将在下次刷新或重启 Antigravity MCP 服务时生效。',
      concurrencyTitle: '并发上限',
      maxPerBotLabel: '单 Bot 并发 (1-5)',
      maxGlobalLabel: '全局总并发 (1-50)',
      maxPerEngineLabel: '单引擎并发 (1-30)',
      envOverrideBadge: '环境变量覆盖中',
      historyTitle: '历史记录与缓存',
      maxRunsLabel: '保留运行条数 (20-5000)',
      saveLimitsButton: '保存上限设置',
      savingLimitsButton: '保存中…',
      limitsSavedBanner: '并发与历史保留上限已保存。',
      limitsInvalidError: '请为各项上限输入规定范围内的整数。',
      cacheLabel: '冗余附属缓存',
      cacheSummary: (orphanCount, reclaimableText, retainedText) =>
        `可清理 ${orphanCount} 个冗余文件（${reclaimableText}）· 已保留 ${retainedText}`,
      cacheLoading: '正在统计缓存…',
      cleanCacheButton: '清理缓存',
      cleaningCacheButton: '清理中…',
      cacheCleanedBanner: (count, freedText) => `已清理 ${count} 个冗余文件，释放 ${freedText}。`,
      settingsSavedBanner: '设置已保存。',
      settingsSaveFailedBanner: (detail) => `保存设置失败：${detail}`,
    },
  },
};

export function getAgentSummaries(locale: UiLocale): Record<AgentType, AgentSummaryInfo> {
  return AGENT_SUMMARIES_BY_LOCALE[locale];
}

export function getPermissionDescriptions(
  locale: UiLocale,
): Record<PermissionMode, { label: string; summary: string }> {
  return PERMISSION_DESCRIPTIONS_BY_LOCALE[locale];
}

export function getMessages(locale: UiLocale): UiMessages {
  return UI_MESSAGES[locale];
}
