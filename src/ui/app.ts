import {
  App,
  applyHostFonts,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import {
  AGENT_TYPES,
  DEFAULT_MAX_CONCURRENT_GLOBAL,
  DEFAULT_MAX_CONCURRENT_PER_BOT,
  DEFAULT_MAX_CONCURRENT_PER_ENGINE,
  DEFAULT_MAX_RUNS_RETAINED,
  MAX_CONCURRENT_ENGINE_LIMIT,
  MAX_CONCURRENT_GLOBAL_LIMIT,
  ADAPTER_CAPABILITY_MATRIX,
  MAX_CONCURRENT_PER_BOT_LIMIT,
  MAX_EXTRA_MODELS_PER_BOT,
  MAX_RUNS_RETAINED,
  MIN_RUNS_RETAINED,
  ONBOARDING_TOOLS,
  PERMISSION_MODES,
  collectBotPreflightWarnings,
  formatModelProfileLabel,
  modelProfileKey,
  normalizeModelProfile,
  type AgentModelOption,
  type AgentOptionChoice,
  type AgentOptionsCatalog,
  type AgentType,
  type BotConfig,
  type BotDispatchResult,
  type BotModelProfile,
  type BotRunRecord,
  type CancelRunResult,
  type DiagnosticsReport,
  type HealthStatus,
  type HotSwapSlotResult,
  type MultiModelDispatchResult,
  type OnboardingStatus,
  type OnboardingToolId,
  type OnboardingToolState,
  type PermissionMode,
  type PluginUpdateStatus,
  type ResolvedPluginSettings,
  type RunStreamEvent,
  type RunTelemetry,
  type UiLocale,
  type UiTheme,
} from '../shared/types.ts';
import {
  getAgentSummaries,
  getMessages,
  getPermissionDescriptions,
  normalizeLocale,
  type AgentSummaryInfo,
  type ExtraArgsErrorCode,
  type UiMessages,
} from './i18n.ts';
import { applyThemePreference, normalizeTheme } from './theme.ts';
import { assignAvatarSlots, avatarSpec, createBotAvatar, slotForUnknown } from './avatar.ts';
import {
  ALL_PROJECTS,
  UNATTRIBUTED_PROJECT,
  compareRunTime,
  parseConversationGroupId,
  stripGroupPrefix,
  summarizeProjects,
  type ProjectRunTree,
  type RunProjectSummary,
} from '../shared/run-projects.ts';
import {
  aggregateTreeTelemetry,
  buildRunTrees,
  clampPopoverPosition,
  computeAnchoredPopoverPosition,
  computeBotInstanceLabels,
  COORDINATOR_ID,
  formatTokenCount,
  isStalled,
  layoutRunTree,
  normalizeDisplayTools,
  SINK_ID,
  treeEvents,
  type FlowLayout,
  type PopoverRect,
  type RunTree,
} from './flow.ts';
import { advanceLiveFocus, readLiveFocus, saveLiveFocus, type LiveFocus } from './live-focus.ts';
import { computeDialogueBridgeLinks, type BridgeSourceInput, type BridgeTargetInput } from './dialogue-bridge.ts';
import {
  createTelemetrySpotlightState,
  syncTelemetrySpotlight,
  type TelemetrySpotlightState,
} from './telemetry-spotlight.ts';
import {
  createChevronSvg,
  createCustomSelect,
  createCustomSelectRegistry,
  hideTopLayerPopover,
  positionFloatingPopover,
  showTopLayerPopover,
  type CustomSelectExternalController,
} from './custom-select.ts';

declare const __ZEROGROK_APP_VERSION__: string | undefined;

function getBuildAppVersion(): string | undefined {
  return typeof __ZEROGROK_APP_VERSION__ === 'string' && __ZEROGROK_APP_VERSION__.trim()
    ? __ZEROGROK_APP_VERSION__.trim()
    : undefined;
}

export {
  getAgentSummaries,
  getMessages,
  getPermissionDescriptions,
  normalizeLocale,
  type AgentSummaryInfo,
  type ExtraArgsErrorCode,
  type UiLocale,
  type UiMessages,
};

const UI_VIEWS = ['live', 'bots', 'health', 'runs'] as const;
export type UiView = (typeof UI_VIEWS)[number];
function isUiView(value: unknown): value is UiView {
  return UI_VIEWS.some((view) => view === value);
}
export type AppCallToolResult = Awaited<ReturnType<App['callServerTool']>>;
export type HostContext = NonNullable<ReturnType<App['getHostContext']>>;
export type HostCapabilities = NonNullable<ReturnType<App['getHostCapabilities']>>;
export type ToolInputParams = Parameters<NonNullable<App['ontoolinput']>>[0];
export type ToolResultParams = Parameters<NonNullable<App['ontoolresult']>>[0];
export type ToolCancelledParams = Parameters<NonNullable<App['ontoolcancelled']>>[0];
export type HostContextChangedParams = Parameters<NonNullable<App['onhostcontextchanged']>>[0];

export interface McpAppBridge {
  ontoolinput?: ((params: ToolInputParams) => void) | undefined;
  ontoolresult?: ((params: ToolResultParams) => void) | undefined;
  ontoolcancelled?: ((params: ToolCancelledParams) => void) | undefined;
  onteardown?: App['onteardown'];
  onhostcontextchanged?: ((params: HostContextChangedParams) => void) | undefined;
  connect(): Promise<void>;
  getHostCapabilities(): HostCapabilities | undefined;
  getHostContext(): HostContext | undefined;
  callServerTool(
    params: { name: string; arguments?: Record<string, unknown> },
    options?: { signal?: AbortSignal },
  ): Promise<AppCallToolResult>;
}

export interface MountManagerOptions {
  initialView?: UiView;
  initialLocale?: UiLocale;
  initialTheme?: UiTheme;
  standalone?: boolean;
  alreadyConnected?: boolean;
  initialBanner?: ManagerState['banner'];
}

interface HotSwapPayload {
  bridge: McpAppBridge;
  view: UiView;
  locale: UiLocale;
  theme?: UiTheme;
  banner?: ManagerState['banner'];
}

interface UiChunkResponse {
  uiBuildId: string;
  chunkIndex: number;
  totalChunks: number;
  chunk: string;
}

const MAX_UI_CHUNKS = 64;

function extractHotSwapAssets(html: string, expectedBuildId: string): { styleText: string; scriptText: string } | null {
  const buildMarker = `<meta name="zerogrok-ui-build" content="${expectedBuildId}">`;
  if (!html.includes(buildMarker) || !html.includes('__ZEROGROK_HOT_SWAP__')) {
    return null;
  }
  const styleOpen = '<' + 'style>';
  const styleClose = '<' + '/style>';
  const scriptOpen = '<' + 'script>';
  const scriptClose = '<' + '/script>';

  const headEnd = html.indexOf('<' + '/head>');
  const bodyEnd = html.lastIndexOf('<' + '/body>');
  if (headEnd < 0 || bodyEnd <= headEnd) {
    return null;
  }

  const styleStart = html.indexOf(styleOpen);
  const styleEnd = styleStart >= 0 ? html.lastIndexOf(styleClose, headEnd) : -1;
  const appStart = html.indexOf('<main id="app"', headEnd);
  const scriptStart = appStart >= 0 ? html.indexOf(scriptOpen, appStart) : -1;
  const scriptEnd = scriptStart >= 0 ? html.lastIndexOf(scriptClose, bodyEnd) : -1;
  if (styleStart < 0 || styleStart >= headEnd || styleEnd <= styleStart || scriptStart < 0 || scriptEnd <= scriptStart) {
    return null;
  }
  const styleText = html.slice(styleStart + styleOpen.length, styleEnd);
  const scriptText = html.slice(scriptStart + scriptOpen.length, scriptEnd);
  if (!styleText || !scriptText) {
    return null;
  }
  return { styleText, scriptText };
}

export const AGENT_SUMMARIES: Record<AgentType, AgentSummaryInfo> = getAgentSummaries('en');

export const PERMISSION_DESCRIPTIONS: Record<PermissionMode, { label: string; summary: string }> =
  getPermissionDescriptions('en');

const BOT_ID_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 3_600_000;
const MAX_EXTRA_ARGS = 64;
const MAX_IN_FLIGHT_TOOLS = 2;
const LIVE_ACTIVE_REFRESH_MS = 1_500;
const LIVE_REFRESH_MS = 4_000;
const LIVE_HIDDEN_REFRESH_MS = 15_000;
const BANNER_AUTO_DISMISS_MS = 4_000;
const BANNER_ERROR_AUTO_DISMISS_MS = 8_000;

export function slugifyPreview(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
}

export function parseExtraArgsInput(raw: string): {
  args: string[];
  error?: string;
  errorCode?: ExtraArgsErrorCode;
} {
  const trimmed = raw.trim();
  if (!trimmed) return { args: [] };

  const args: string[] = [];
  let current = '';
  let inToken = false;
  let quote: '"' | "'" | null = null;
  let escaped = false;

  for (let i = 0; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (escaped) {
      current += ch;
      inToken = true;
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      inToken = true;
      continue;
    }
    if (quote === '"') {
      if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      inToken = true;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      inToken = true;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        if (!current.trim()) {
          return {
            args: [],
            errorCode: 'empty',
            error: 'Empty or whitespace-only extra CLI argument is not allowed.',
          };
        }
        args.push(current);
        current = '';
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }

  if (escaped) {
    return {
      args: [],
      errorCode: 'trailing_backslash',
      error: 'Trailing backslash in extra CLI args.',
    };
  }
  if (quote !== null) {
    return {
      args: [],
      errorCode: 'unterminated_quote',
      error: 'Unterminated quote in extra CLI args.',
    };
  }
  if (inToken) {
    if (!current.trim()) {
      return {
        args: [],
        errorCode: 'empty',
        error: 'Empty or whitespace-only extra CLI argument is not allowed.',
      };
    }
    args.push(current);
  }
  if (args.length > MAX_EXTRA_ARGS) {
    return {
      args: [],
      errorCode: 'too_many',
      error: `Too many extra CLI args (max ${MAX_EXTRA_ARGS}).`,
    };
  }
  return { args };
}

export function formatExtraArgsInput(args?: readonly string[]): string {
  if (!args || args.length === 0) return '';
  return args
    .map((arg) => {
      if (/^[a-zA-Z0-9_./:=+-]+$/.test(arg)) return arg;
      return `"${arg.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
    })
    .join(' ');
}

function extractTextFromResult(res: AppCallToolResult): string {
  if (!Array.isArray(res.content)) return '';
  for (const item of res.content) {
    if (item && item.type === 'text' && typeof item.text === 'string') {
      return item.text;
    }
  }
  return '';
}

export function unwrapToolResult<T>(res: AppCallToolResult, allowErrorStructured = false): T {
  const text = extractTextFromResult(res);
  if (res.isError) {
    if (allowErrorStructured && res.structuredContent !== undefined) {
      return res.structuredContent as T;
    }
    let message = text.trim();
    if (message) {
      try {
        const parsed = JSON.parse(message) as { error?: unknown; message?: unknown };
        if (typeof parsed.error === 'string' && parsed.error) message = parsed.error;
        else if (typeof parsed.message === 'string' && parsed.message) message = parsed.message;
      } catch {
        // Keep raw text message
      }
    }
    throw new Error(message || 'MCP tool call failed');
  }

  if (res.structuredContent !== undefined) {
    return res.structuredContent as T;
  }

  if (!text.trim()) {
    throw new Error('Empty MCP tool response');
  }
  return JSON.parse(text) as T;
}

export function filterCatalogModels(
  models: readonly AgentModelOption[],
  query: string,
): AgentModelOption[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [...models];
  return models.filter((m) => {
    const haystack = [
      m.id,
      m.label,
      m.provider ?? '',
      ...Object.values(m.variantModelIds ?? {}),
    ]
      .join(' ')
      .toLowerCase();
    return tokens.every((tok) => haystack.includes(tok));
  });
}

function isImeComposingKeyEvent(ev: Event, composingFlag = false): boolean {
  const ke = ev as KeyboardEvent & { keyCode?: number; which?: number };
  return (
    composingFlag ||
    ke.isComposing === true ||
    ke.key === 'Process' ||
    ke.keyCode === 229 ||
    ke.which === 229
  );
}

type LocalizableText = string | ((t: UiMessages) => string);

interface FormExtraModelDraft {
  agent: AgentType;
  model: string;
  contextWindow: string;
  reasoningEffort: string;
  speedMode: string;
}

interface FormDraft {
  mode: 'create' | 'edit';
  originalId?: string;
  name: string;
  id: string;
  idTouched: boolean;
  agent: AgentType;
  permissionMode: PermissionMode;
  routingPrompt: string;
  systemPrompt: string;
  model: string;
  catalogModelKey: string;
  modelPickerOpen: boolean;
  modelSearchQuery: string;
  contextWindow: string;
  reasoningEffort: string;
  speedMode: string;
  extraModels: FormExtraModelDraft[];
  extraModelsTouched?: boolean;
  timeoutMs: string;
  idleTimeoutMs: string;
  idleTimeoutTouched?: boolean;
  allowedPeerIds: string;
  allowedPeersTouched?: boolean;
  extraArgs: string;
  cliCommand: string;
  maxTotalTokens: string;
  enabled: boolean;
  enabledTouched?: boolean;
  error?: LocalizableText;
  submitting: boolean;
}

interface TestDraft {
  botId: string;
  task: string;
  cwd: string;
  multiModel?: boolean;
  running: boolean;
  error?: LocalizableText;
  result?: BotDispatchResult;
  multiModelResult?: MultiModelDispatchResult;
}

type EnrichedRunRecord = BotRunRecord & { enforcementNote?: string };

interface ManagerSnapshot {
  buildId?: string;
  bots?: BotConfig[];
  locale?: unknown;
  theme?: unknown;
  pluginVersion?: string;
  pluginSettings?: ResolvedPluginSettings;
  updateStatus?: PluginUpdateStatus;
  onboarding?: OnboardingStatus;
  pluginEnabled?: boolean;
  settingsError?: string;
  uiBuildId?: string;
}

interface ReloadResult {
  reloaded: boolean;
  buildId: string;
  uiBuildId: string;
  cancelledRunsCount: number;
  notificationWarnings?: string[];
  cancellationWarnings?: string[];
}

interface SettingsLimitsDraft {
  maxConcurrentPerBot: string;
  maxConcurrentGlobal: string;
  maxConcurrentPerEngine: string;
  maxRunsRetained: string;
}

interface ManagerState {
  view: UiView;
  locale: UiLocale;
  localePinned: boolean;
  userLocaleSet: boolean;
  theme: UiTheme;
  userThemeSet: boolean;
  connected: boolean;
  standalone: boolean;
  loading: boolean;
  banner?: { kind: 'info' | 'warn' | 'error'; text: LocalizableText; dataRole?: string };
  bots: BotConfig[];
  pluginEnabled: boolean;
  pluginStatusLoaded: boolean;
  legacyMcpServer: boolean;
  settingsError?: string;
  pluginVersion?: string;
  pluginSettings?: ResolvedPluginSettings;
  updateStatus?: PluginUpdateStatus;
  onboarding?: OnboardingStatus;
  onboardingSelected: OnboardingToolId[];
  onboardingBusy: boolean;
  settingsOpen: boolean;
  updateBusy: boolean;
  settingsSaving: boolean;
  settingsFeedback?: { kind: 'info' | 'error'; text: LocalizableText };
  settingsDraft: SettingsLimitsDraft;
  uiBuildId?: string;
  health: HealthStatus[];
  healthLoaded: boolean;
  healthRefreshing: boolean;
  healthCheckedAt?: number;
  agentCatalogs: Partial<Record<AgentType, AgentOptionsCatalog>>;
  agentCatalogLoading: Partial<Record<AgentType, boolean>>;
  agentCatalogRefreshErrors: Partial<Record<AgentType, string>>;
  runs: EnrichedRunRecord[];
  runsLoaded: boolean;
  runsBotFilter: string;
  liveRuns: BotRunRecord[];
  focus: LiveFocus;
  projects: RunProjectSummary[];
  trees: ProjectRunTree[];
  liveLoaded: boolean;
  confirmDeleteId: string | null;
  form: FormDraft | null;
  test: TestDraft | null;
  diagnostics?: DiagnosticsReport;
  diagnosing: boolean;
  gcRunning: boolean;
  runActionPending: Record<string, 'cancel' | 'retry'>;
  fullOutputByRun: Record<string, string>;
  fullOutputLoading: Record<string, boolean>;
}

function resolveText(value: LocalizableText, t: UiMessages): string {
  return typeof value === 'function' ? value(t) : value;
}

function detectBrowserLocale(): UiLocale | undefined {
  // Only auto-detect browser language inside real browser/WebView globals (Node 24 exposes navigator without window).
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return undefined;
  return normalizeLocale(navigator.language);
}

function createSvgElement(doc: Document, tag: string, attrs: Record<string, string>): SVGElement {
  const node = doc.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  return node;
}

function createBrandIcon(doc: Document): Element | null {
  if (typeof doc.createElementNS !== 'function') return null;
  const svgEl = createSvgElement.bind(null, doc);
  const svg = svgEl('svg', {
    class: 'brand-icon',
    viewBox: '0 0 128 128',
    fill: 'none',
    'aria-hidden': 'true',
  });
  svg.appendChild(svgEl('rect', { x: '12', y: '12', width: '104', height: '104', rx: '26', fill: '#0F172A' }));
  svg.appendChild(
    svgEl('rect', {
      x: '13',
      y: '13',
      width: '102',
      height: '102',
      rx: '25',
      stroke: '#E2E8F0',
      'stroke-opacity': '0.24',
      'stroke-width': '2',
    }),
  );
  svg.appendChild(
    svgEl('path', {
      d: 'M 88.2 54.4 A 26 26 0 1 1 73.6 39.8',
      stroke: '#F8FAFC',
      'stroke-width': '11',
      'stroke-linecap': 'round',
    }),
  );
  svg.appendChild(
    svgEl('path', {
      d: 'M 39 89 L 85 43',
      stroke: '#22D3EE',
      'stroke-width': '10.5',
      'stroke-linecap': 'round',
    }),
  );
  svg.appendChild(svgEl('circle', { cx: '91', cy: '37', r: '6.5', fill: '#67E8F9' }));
  svg.appendChild(svgEl('circle', { cx: '91', cy: '37', r: '2.8', fill: '#FFFFFF' }));
  return svg;
}

const ANTIGRAVITY_ICON_MASK_PATH =
  'M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z';

const ANTIGRAVITY_ICON_LAYERS: readonly (readonly [
  d: string,
  fill: string,
  x: string,
  y: string,
  width: string,
  height: string,
  stdDeviation: string,
])[] = [
  ['M-1.018-3.992c-.408 3.591 2.686 6.89 6.91 7.37 4.225.48 7.98-2.043 8.387-5.633.408-3.59-2.686-6.89-6.91-7.37-4.225-.479-7.98 2.043-8.387 5.633z', '#FFE432', '-3.288', '-11.917', '19.838', '17.587', '1.117'],
  ['M15.269 7.747c1.058 4.557 5.691 7.374 10.348 6.293 4.657-1.082 7.575-5.653 6.516-10.21-1.058-4.556-5.691-7.374-10.348-6.292-4.657 1.082-7.575 5.653-6.516 10.21z', '#FC413D', '4.251', '-13.493', '38.9', '38.565', '5.4'],
  ['M-12.443 10.804c1.338 4.703 7.36 7.11 13.453 5.378 6.092-1.733 9.947-6.95 8.61-11.652C8.282-.173 2.26-2.58-3.833-.848-9.925.884-13.78 6.1-12.443 10.804z', '#00B95C', '-21.889', '-10.592', '40.955', '36.517', '4.591'],
  ['M-12.443 10.804c1.338 4.703 7.36 7.11 13.453 5.378 6.092-1.733 9.947-6.95 8.61-11.652C8.282-.173 2.26-2.58-3.833-.848-9.925.884-13.78 6.1-12.443 10.804z', '#00B95C', '-21.889', '-10.592', '40.955', '36.517', '4.591'],
  ['M-7.608 14.703c3.352 3.424 9.126 3.208 12.896-.483 3.77-3.69 4.108-9.459.756-12.883C2.69-2.087-3.083-1.871-6.853 1.82c-3.77 3.69-4.108 9.458-.755 12.883z', '#00B95C', '-19.099', '-10.278', '36.632', '36.595', '4.591'],
  ['M9.932 27.617c1.04 4.482 5.384 7.303 9.7 6.3 4.316-1.002 6.971-5.448 5.93-9.93-1.04-4.483-5.384-7.304-9.7-6.301-4.316 1.002-6.971 5.448-5.93 9.93z', '#3186FF', '.981', '8.758', '33.533', '34.087', '4.363'],
  ['M2.572-8.185C.392-3.329 2.778 2.472 7.9 4.771c5.122 2.3 11.042.227 13.222-4.63 2.18-4.855-.205-10.656-5.327-12.955-5.122-2.3-11.042-.227-13.222 4.63z', '#FBBC04', '-6.143', '-21.659', '35.978', '35.276', '3.954'],
  ['M-3.267 38.686c-5.277-2.072 3.742-19.117 5.984-24.83 2.243-5.712 8.34-8.664 13.616-6.592 5.278 2.071 11.533 13.482 9.29 19.195-2.242 5.713-23.613 14.298-28.89 12.227z', '#3186FF', '-11.96', '-.46', '45.114', '46.523', '3.531'],
  ['M28.71 17.471c-1.413 1.649-5.1.808-8.236-1.878-3.135-2.687-4.531-6.201-3.118-7.85 1.412-1.649 5.1-.808 8.235 1.878s4.532 6.2 3.119 7.85z', '#749BFF', '10.485', '.58', '25.094', '24.054', '3.159'],
  ['M18.163 9.077c5.81 3.93 12.502 4.19 14.946.577 2.443-3.612-.287-9.727-6.098-13.658-5.81-3.931-12.502-4.19-14.946-.577-2.443 3.612.287 9.727 6.098 13.658z', '#FC413D', '5.833', '-12.467', '33.508', '30.007', '2.669'],
  ['M-.915 2.684c-1.44 3.473-.97 6.967 1.05 7.804 2.02.837 4.824-1.3 6.264-4.772 1.44-3.473.97-6.967-1.05-7.804-2.02-.837-4.824 1.3-6.264 4.772z', '#FFEE48', '-8.355', '-8.876', '22.194', '26.151', '3.303'],
];

let antigravityIconUid = 0;
let bridgeSvgUid = 0;

function createAntigravityIcon(doc: Document): Element | null {
  if (typeof doc.createElementNS !== 'function') return null;
  const svgEl = createSvgElement.bind(null, doc);
  const uid = `agy-coord-${++antigravityIconUid}`;
  const maskId = `${uid}-m`;
  const svg = svgEl('svg', {
    class: 'antigravity-icon',
    viewBox: '0 0 24 24',
    fill: 'none',
    'aria-hidden': 'true',
  });

  const mask = svgEl('mask', { id: maskId, maskUnits: 'userSpaceOnUse', x: '-1', y: '0', width: '26', height: '25' });
  mask.appendChild(svgEl('path', { d: ANTIGRAVITY_ICON_MASK_PATH, fill: '#fff' }));
  svg.appendChild(mask);

  const maskedGroup = svgEl('g', { mask: `url(#${maskId})` });
  const defs = svgEl('defs', {});

  for (let i = 0; i < ANTIGRAVITY_ICON_LAYERS.length; i += 1) {
    const [d, fill, x, y, width, height, stdDeviation] = ANTIGRAVITY_ICON_LAYERS[i];
    const filterId = `${uid}-f${i}`;

    const layerGroup = svgEl('g', { filter: `url(#${filterId})` });
    layerGroup.appendChild(svgEl('path', { d, fill }));
    maskedGroup.appendChild(layerGroup);

    const filter = svgEl('filter', {
      id: filterId,
      'color-interpolation-filters': 'sRGB',
      filterUnits: 'userSpaceOnUse',
      x,
      y,
      width,
      height,
    });
    filter.appendChild(svgEl('feFlood', { 'flood-opacity': '0', result: 'BackgroundImageFix' }));
    filter.appendChild(svgEl('feBlend', { in: 'SourceGraphic', in2: 'BackgroundImageFix', result: 'shape' }));
    filter.appendChild(svgEl('feGaussianBlur', { stdDeviation }));
    defs.appendChild(filter);
  }

  svg.appendChild(maskedGroup);
  svg.appendChild(defs);
  return svg;
}

function createEmptyForm(mode: 'create' | 'edit', bot?: BotConfig): FormDraft {
  if (mode === 'edit' && bot) {
    return {
      mode: 'edit',
      originalId: bot.id,
      name: bot.name,
      id: bot.id,
      idTouched: true,
      agent: bot.agent,
      permissionMode: bot.permissionMode,
      routingPrompt: bot.routingPrompt,
      systemPrompt: bot.systemPrompt ?? '',
      model: bot.model ?? '',
      catalogModelKey: bot.model ?? '',
      modelPickerOpen: false,
      modelSearchQuery: '',
      contextWindow: bot.contextWindow ?? '',
      reasoningEffort: bot.reasoningEffort ?? '',
      speedMode: bot.speedMode ?? '',
      extraModels: (bot.extraModels ?? []).map((m) => ({
        agent: m.agent,
        model: m.model ?? '',
        contextWindow: m.contextWindow ?? '',
        reasoningEffort: m.reasoningEffort ?? '',
        speedMode: m.speedMode ?? '',
      })),
      timeoutMs: bot.timeoutMs !== undefined ? String(bot.timeoutMs) : '',
      idleTimeoutMs: bot.idleTimeoutMs !== undefined ? String(bot.idleTimeoutMs) : '',
      allowedPeerIds: bot.allowedPeerIds?.join(', ') ?? '',
      extraArgs: formatExtraArgsInput(bot.extraArgs),
      cliCommand: bot.cliCommand ?? '',
      maxTotalTokens: bot.maxTotalTokens !== undefined ? String(bot.maxTotalTokens) : '',
      enabled: bot.enabled,
      submitting: false,
    };
  }
  return {
    mode: 'create',
    name: '',
    id: '',
    idTouched: false,
    agent: 'pi',
    permissionMode: 'agent',
    routingPrompt: '',
    systemPrompt: '',
    model: '',
    catalogModelKey: '',
    modelPickerOpen: false,
    modelSearchQuery: '',
    contextWindow: '',
    reasoningEffort: '',
    speedMode: '',
    extraModels: [],
    timeoutMs: '',
    idleTimeoutMs: '',
    allowedPeerIds: '',
    extraArgs: '',
    cliCommand: '',
    maxTotalTokens: '',
    enabled: true,
    submitting: false,
  };
}

function parseBracketModelSpec(raw: string): { baseId: string; params: Record<string, string> } | null {
  const m = /^([^\[\]]+)\[([^\[\]]+)\]$/.exec(raw.trim());
  if (!m) return null;
  const params: Record<string, string> = {};
  for (const part of m[2].split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    params[part.slice(0, eq).trim()] = part.slice(eq + 1).trim();
  }
  return { baseId: m[1].trim(), params };
}

function findCatalogModelEntry(
  catalog: AgentOptionsCatalog | undefined,
  form: FormDraft,
): AgentModelOption | undefined {
  if (!catalog || catalog.models.length === 0) return undefined;
  const key = form.catalogModelKey.trim();
  const model = form.model.trim();
  if (key) {
    const byKey = catalog.models.find((m) => m.id === key);
    if (byKey) return byKey;
  }
  if (model) {
    const direct = catalog.models.find((m) => m.id === model);
    if (direct) return direct;
    const byVariant = catalog.models.find(
      (m) => m.variantModelIds && Object.values(m.variantModelIds).includes(model),
    );
    if (byVariant) return byVariant;
    const bracket = parseBracketModelSpec(model);
    if (bracket) {
      const byBracket = catalog.models.find(
        (m) =>
          m.cursorParamMeta?.baseModelId === bracket.baseId ||
          m.id === bracket.baseId ||
          m.id === `cursor-${bracket.baseId}`,
      );
      if (byBracket) return byBracket;
    }
  }
  return undefined;
}

function syncFormVariantFromModel(catalog: AgentOptionsCatalog | undefined, form: FormDraft): void {
  const model = form.model.trim();
  if (!catalog || !model) return;
  const bracket = parseBracketModelSpec(model);
  if (bracket) {
    for (const entry of catalog.models) {
      if (
        entry.cursorParamMeta?.baseModelId === bracket.baseId ||
        entry.id === bracket.baseId ||
        entry.id === `cursor-${bracket.baseId}`
      ) {
        form.catalogModelKey = entry.id;
        if (bracket.params.context) {
          form.contextWindow = bracket.params.context;
        }
        const effVal =
          bracket.params.effort ||
          bracket.params.reasoning_effort ||
          bracket.params.reasoning;
        if (effVal && (entry.reasoningEfforts ?? []).includes(effVal)) {
          form.reasoningEffort = effVal;
        }
        if (bracket.params.fast === 'true') form.speedMode = 'fast';
        else if (bracket.params.fast === 'false') form.speedMode = 'standard';
        return;
      }
    }
  }
  for (const entry of catalog.models) {
    if (entry.id === model) {
      form.catalogModelKey = entry.id;
      if (entry.variantModelIds) {
        for (const [variantKey, variantId] of Object.entries(entry.variantModelIds)) {
          if (variantId === model) {
            const [effort, speed] = variantKey.split('|');
            if (effort && (entry.reasoningEfforts ?? []).includes(effort)) {
              form.reasoningEffort = effort;
            }
            if (speed && (entry.speedModes ?? []).some((s) => s.value === speed)) {
              form.speedMode = speed;
            }
            break;
          }
        }
      }
      return;
    }
    if (entry.variantModelIds) {
      for (const [variantKey, variantId] of Object.entries(entry.variantModelIds)) {
        if (variantId === model) {
          form.catalogModelKey = entry.id;
          const [effort, speed] = variantKey.split('|');
          if (effort && (entry.reasoningEfforts ?? []).includes(effort)) {
            form.reasoningEffort = effort;
          }
          if (speed && (entry.speedModes ?? []).some((s) => s.value === speed)) {
            form.speedMode = speed;
          }
          return;
        }
      }
    }
  }
  form.catalogModelKey = '';
}

function resolveVariantModelId(
  entry: AgentModelOption,
  effort: string,
  speed: string,
): { modelId: string; effort: string; speed: string } {
  const map = entry.variantModelIds;
  if (!map || Object.keys(map).length === 0) {
    return { modelId: entry.id, effort, speed };
  }

  const efforts = entry.reasoningEfforts ?? [];
  const speeds = entry.speedModes ?? [];
  const desiredEffort =
    effort && efforts.includes(effort)
      ? effort
      : entry.defaultReasoningEffort && efforts.includes(entry.defaultReasoningEffort)
        ? entry.defaultReasoningEffort
        : efforts.includes('default')
          ? 'default'
          : efforts[0] ?? 'default';
  const desiredSpeed =
    speed && speeds.some((s) => s.value === speed)
      ? speed
      : speeds.some((s) => s.value === 'standard')
        ? 'standard'
        : speeds[0]?.value ?? 'standard';

  const exact = map[`${desiredEffort}|${desiredSpeed}`];
  if (exact) {
    return {
      modelId: exact,
      effort: effort ? desiredEffort : '',
      speed: speed ? desiredSpeed : '',
    };
  }

  const sameEffortAnySpeed = Object.entries(map).find(([k]) => k.startsWith(`${desiredEffort}|`));
  if (sameEffortAnySpeed) {
    const [, matchedSpeed] = sameEffortAnySpeed[0].split('|');
    return {
      modelId: sameEffortAnySpeed[1],
      effort: effort ? desiredEffort : '',
      speed: speed ? (matchedSpeed ?? '') : '',
    };
  }

  const sameSpeedAnyEffort = Object.entries(map).find(([k]) => k.endsWith(`|${desiredSpeed}`));
  if (sameSpeedAnyEffort) {
    const [matchedEffort] = sameSpeedAnyEffort[0].split('|');
    return {
      modelId: sameSpeedAnyEffort[1],
      effort: effort ? (matchedEffort ?? '') : '',
      speed: speed ? desiredSpeed : '',
    };
  }

  return { modelId: entry.id, effort, speed };
}

function resolveCursorModelSelection(
  entry: AgentModelOption,
  contextWindow: string,
  effort: string,
  speed: string,
): { modelId: string; contextWindow: string; effort: string; speed: string } {
  const ctx = contextWindow.trim();
  if (ctx && entry.cursorParamMeta) {
    const meta = entry.cursorParamMeta;
    const parts: string[] = [`${meta.contextParamId ?? 'context'}=${ctx}`];
    if (meta.hasThinkingParam && effort) {
      parts.push(`thinking=${effort === 'none' || effort === 'off' ? 'false' : 'true'}`);
    }
    if (meta.effortParamId && effort && effort !== 'default') {
      parts.push(`${meta.effortParamId}=${effort}`);
    }
    if (meta.hasFastParam && (speed === 'fast' || speed === 'standard')) {
      parts.push(`fast=${speed === 'fast' ? 'true' : 'false'}`);
    }
    return {
      modelId: `${meta.baseModelId}[${parts.join(',')}]`,
      contextWindow: ctx,
      effort,
      speed,
    };
  }
  const resolved = resolveVariantModelId(entry, effort, speed);
  return {
    modelId: resolved.modelId,
    contextWindow: ctx,
    effort: resolved.effort,
    speed: resolved.speed,
  };
}

function getEffectiveModelCapabilities(
  catalog: AgentOptionsCatalog | undefined,
  entry: AgentModelOption | undefined,
  form: FormDraft,
): {
  contexts: AgentOptionChoice[];
  defaultContext?: string;
  supportsContext: boolean;
  efforts: string[];
  defaultEffort?: string;
  supportsEffort: boolean;
  speeds: AgentOptionChoice[];
  supportsSpeed: boolean;
} {
  if (!catalog) {
    return {
      contexts: [],
      supportsContext: false,
      efforts: [],
      supportsEffort: false,
      speeds: [],
      supportsSpeed: false,
    };
  }

  const contexts = entry?.contextWindows !== undefined
    ? entry.contextWindows
    : catalog.supportsContextWindow
      ? (catalog.defaultContextWindows ?? [])
      : [];
  const supportsContext = Boolean(catalog.supportsContextWindow) && contexts.length > 0;
  const defaultContext = entry?.defaultContextWindow;

  const efforts = entry?.reasoningEfforts !== undefined
    ? entry.reasoningEfforts
    : catalog.supportsReasoningEffort
      ? (catalog.defaultReasoningEfforts ?? [])
      : [];
  const supportsEffort = catalog.supportsReasoningEffort && efforts.length > 0;
  const defaultEffort = entry?.defaultReasoningEffort;

  let speeds = entry?.speedModes !== undefined
    ? entry.speedModes
    : catalog.supportsSpeedMode
      ? (catalog.defaultSpeedModes ?? [])
      : [];

  if (entry?.variantModelIds && form.reasoningEffort && !form.contextWindow.trim()) {
    const matchingSpeeds = new Set<string>();
    for (const key of Object.keys(entry.variantModelIds)) {
      const [e, s] = key.split('|');
      if (e === form.reasoningEffort && s) {
        matchingSpeeds.add(s);
      }
    }
    if (matchingSpeeds.size > 0) {
      speeds = speeds.filter((choice) => matchingSpeeds.has(choice.value));
    }
  }

  const supportsSpeed = catalog.supportsSpeedMode && speeds.length > 0;
  return {
    contexts,
    defaultContext,
    supportsContext,
    efforts,
    defaultEffort,
    supportsEffort,
    speeds,
    supportsSpeed,
  };
}

function applyHostContextSafe(
  doc: Document | undefined,
  themePref: UiTheme,
  ctx: HostContext | undefined,
): void {
  if (typeof document === 'undefined' && !doc) return;
  try {
    if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
    if (ctx?.styles?.css?.fonts) {
      try {
        applyHostFonts(ctx.styles.css.fonts);
      } catch {
        // Ignore font CSS errors under strict CSP
      }
    }
  } catch {
    // Ignore when running inside minimal headless test environments
  }
  applyThemePreference(doc, themePref, ctx?.theme);
}

function createGearSvg(doc: Document): Element | null {
  if (typeof doc.createElementNS !== 'function') return null;
  const svg = createSvgElement(doc, 'svg', {
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '1.8',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
  });
  svg.appendChild(createSvgElement(doc, 'circle', { cx: '12', cy: '12', r: '3' }));
  svg.appendChild(
    createSvgElement(doc, 'path', {
      d: 'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
    }),
  );
  return svg;
}

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export async function mountManagerApp(
  root: HTMLElement,
  bridge: McpAppBridge,
  options: MountManagerOptions = {},
): Promise<{
  setView: (view: UiView) => void;
  refreshAll: () => Promise<void>;
  setLocale: (locale: UiLocale) => Promise<void>;
  getLocale: () => UiLocale;
}> {
  const doc = root.ownerDocument ?? globalThis.document;
  const standalone = Boolean(options.standalone);
  const initialLocale = options.initialLocale ?? detectBrowserLocale() ?? 'en';
  const initialTheme: UiTheme = options.initialTheme ?? 'system';

  const state: ManagerState = {
    view: options.initialView ?? 'live',
    locale: initialLocale,
    localePinned: Boolean(options.initialLocale),
    userLocaleSet: false,
    theme: initialTheme,
    userThemeSet: Boolean(options.initialTheme),
    connected: false,
    standalone,
    loading: !standalone,
    banner: options.initialBanner ?? (standalone
      ? { kind: 'warn', text: (t) => t.standaloneBanner }
      : undefined),
    bots: [],
    pluginEnabled: true,
    pluginStatusLoaded: false,
    legacyMcpServer: false,
    onboardingSelected: [],
    onboardingBusy: false,
    settingsOpen: false,
    updateBusy: false,
    settingsSaving: false,
    settingsDraft: {
      maxConcurrentPerBot: String(DEFAULT_MAX_CONCURRENT_PER_BOT),
      maxConcurrentGlobal: String(DEFAULT_MAX_CONCURRENT_GLOBAL),
      maxConcurrentPerEngine: String(DEFAULT_MAX_CONCURRENT_PER_ENGINE),
      maxRunsRetained: String(DEFAULT_MAX_RUNS_RETAINED),
    },
    health: [],
    healthLoaded: false,
    healthRefreshing: false,
    agentCatalogs: {},
    agentCatalogLoading: {},
    agentCatalogRefreshErrors: {},
    runs: [],
    runsLoaded: false,
    runsBotFilter: '',
    liveRuns: [],
    focus: readLiveFocus(),
    projects: [],
    trees: [],
    liveLoaded: false,
    confirmDeleteId: null,
    form: null,
    test: null,
    diagnosing: false,
    gcRunning: false,
    runActionPending: {},
    fullOutputByRun: {},
    fullOutputLoading: {},
  };
  const frameUiBuildId = doc.querySelector?.('meta[name="zerogrok-ui-build"]')?.getAttribute('content');
  let rosterRequest = 0;
  let catalogEpoch = 0;
  let healthInFlight: Promise<void> | undefined;
  let refreshAllInFlight: Promise<void> | undefined;
  let foregroundSyncPending: Promise<void> | undefined;
  let lastForegroundSyncAt = -Infinity;
  let controlsPending: 'bot' | 'bulk' | 'plugin' | 'reload' | undefined;
  let deletingBot = false;
  const pluginPaused = () => state.pluginStatusLoaded && (!state.pluginEnabled || !!state.settingsError);
  const controlsBusy = () => controlsPending !== undefined || !!state.form?.submitting || deletingBot;
  let modelSearchComposing = false;
  let formComposing = false;
  let pendingFormSync = false;
  let formInstanceSeq = 0;
  let activeFormInstanceId = 0;
  let activeFormObj: ManagerState['form'] = null;
  let formStructureRev = 0;
  let renderedFormSignature = '';
  let lastRenderedFormLocale: UiLocale | null = null;
  let testPollController: AbortController | null = null;
  let onboardingPollTimer: ReturnType<typeof setTimeout> | undefined;
  let onboardingPollInFlight: Promise<void> | undefined;
  let liveTimer: ReturnType<typeof setTimeout> | undefined;
  let liveRequest: { seq: number; promise: Promise<void> } | undefined;
  let pollSeq = 0;
  let runsSeq = 0;
  let historyCapability: 'legacy' | 'modern' | undefined;
  let historyBuildId: string | undefined;
  let hostConvWatchSupported = false;
  let hostConvIdWatchSupported = true;
  let lastSeenHostConvSeq = 0;
  let lastSeenHostConvId = '';
  let lastHandledHostConvSeq = 0;
  let missingScopedRootId: string | null = null;
  let hostConvWatchController: AbortController | null = null;
  let hostConvWatchTimer: ReturnType<typeof setTimeout> | undefined;
  let liveSignature = '';
  let liveError: string | undefined;
  let livePanel: HTMLElement | undefined;
  let lastFlowContainerWidth: number | undefined;
  let lastFlowContainerHeight: number | undefined;
  let lastFlowRowHeight = 0;
  const measuredNodeHalfHeights = new Map<string, number>();
  let lastMeasuredHeightsSig = '';
  const readHostDisplayMode = (ctx: HostContext | undefined): string | undefined => {
    const raw = (ctx as { displayMode?: unknown } | undefined)?.displayMode;
    return typeof raw === 'string' ? raw : undefined;
  };
  const readInlineCapped = (ctx: HostContext | undefined): boolean | undefined => {
    if (!ctx || !('containerDimensions' in ctx)) return undefined;
    const dims = (ctx as { containerDimensions?: { maxHeight?: unknown; height?: unknown } }).containerDimensions;
    return typeof dims?.maxHeight === 'number'
      && Number.isFinite(dims.maxHeight)
      && dims.maxHeight > 0
      && typeof dims?.height !== 'number';
  };
  let hostDisplayMode: string | undefined = readHostDisplayMode(bridge.getHostContext?.());
  let hostInlineCapped: boolean = readInlineCapped(bridge.getHostContext?.()) ?? false;
  const syncHostDisplayModeAttr = (): void => {
    try {
      if (hostDisplayMode) {
        doc.documentElement?.setAttribute?.('data-display-mode', hostDisplayMode);
      } else {
        doc.documentElement?.removeAttribute?.('data-display-mode');
      }
      if (hostInlineCapped) {
        doc.documentElement?.setAttribute?.('data-inline-capped', 'true');
      } else {
        doc.documentElement?.removeAttribute?.('data-inline-capped');
      }
    } catch {
      // Ignore under minimal test DOM shims
    }
  };
  syncHostDisplayModeAttr();
  let flowNodeMode: 'capsule' | 'expanded' = 'capsule';
  const FLOW_MIN_SCALE = 0.35;
  const FLOW_MAX_SCALE = 2.5;
  const FLOW_DRAG_THRESHOLD_PX = 4;
  const FLOW_KEYBOARD_NUDGE_PX = 16;
  let flowZoomFactor = 1;
  let flowPanX = 0;
  let flowPanY = 0;
  const flowNodeOffsets = new Map<string, { dx: number; dy: number }>();
  let lastFlowBaseScale = 1;
  let lastFlowEffectiveScale = 1;
  let lastFlowLayout: FlowLayout | null = null;
  let lastFlowSlotOf: ((id: string) => number) | null = null;
  let suppressFlowClickUntil = 0;
  let activeFlowDrag: {
    kind: 'node' | 'pan';
    pointerId: number;
    nodeId?: string;
    nodeEl?: HTMLElement;
    baseX?: number;
    baseY?: number;
    scroller: HTMLElement;
    canvas: HTMLElement;
    startClientX: number;
    startClientY: number;
    origX: number;
    origY: number;
    hasMoved: boolean;
    captureEl?: HTMLElement;
  } | null = null;
  const boundFlowScrollers = new WeakSet<Element>();
  let flowAnnounceTimer: ReturnType<typeof setTimeout> | undefined;
  let selectedLiveRunId: string | null = null;
  let popoverManualPos: { runId: string; left: number; top: number } | null = null;
  let popoverAnchoredPos: { runId: string; left: number; top: number; side: 'right' | 'left' | 'clamped' } | null = null;
  let popoverMeasureRafId: number | null = null;
  let activePopoverDrag: {
    pointerId: number;
    runId: string;
    botId: string;
    popover: HTMLElement;
    stage: HTMLElement;
    startClientX: number;
    startClientY: number;
    origLeft: number;
    origTop: number;
    hasMoved: boolean;
    captureEl?: HTMLElement;
  } | null = null;
  let hotSwapOpenForRunId: string | null = null;
  let hotSwapBotId = '';
  let hotSwapTask = '';
  let hotSwapPending = false;
  let streamFilterRunId: string | null = null;
  let streamMode: 'all' | 'dialogue' = 'all';
  let streamAutoFollow = true;
  let pendingStreamAutoScrollRafId: number | null = null;
  let eventsCapability: 'unknown' | 'modern' | 'legacy' = 'unknown';
  const streamEventsByRun = new Map<string, RunStreamEvent[]>();
  const streamCursorByRun = new Map<string, number>();
  const streamScrollByKey = new Map<string, number>();
  const expandedToolsRunIds = new Set<string>();
  let telemetrySpotlight: TelemetrySpotlightState = createTelemetrySpotlightState();
  let telemetryAnimClearTimer: ReturnType<typeof setTimeout> | undefined;
  let telemetryBridgeFollowTimer: ReturnType<typeof setTimeout> | undefined;
  let telemetryFlipTimer: ReturnType<typeof setTimeout> | undefined;
  let telemetryFlipPlayRafId: number | null = null;
  let telemetryBridgeFlipRafId: number | null = null;
  let pendingPromoteLockedRunId: string | null = null;
  let bridgeRootRunId: string | null = null;
  const seenBridgeLinkKeys = new Set<string>();
  let hoveredBridgeRunId: string | null = null;
  let hoveredBridgeEventKey: string | null = null;
  let bridgeRafId: number | null = null;
  const boundBridgeContainers = new WeakSet<Element>();
  const bridgeArriveTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const bridgeEnterTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const enteringBridgeLinks = new Map<string, number>();
  const bridgeClipId = `zg-bridge-clip-${++bridgeSvgUid}`;
  let lastIsWideFlow: boolean | undefined;
  let tornDown = false;
  let lastView: UiView | null = null;
  let lastLocale: UiLocale | null = null;
  let lastViewDataReady = false;
  let lastFormOpen = false;
  let lastTestOpen = false;
  let lastModelPickerOpen = false;
  let lastConfirmDeleteId: string | null = null;
  let confirmDisablePending = false;
  let cancelAllPending = false;
  let lastBannerRef: ManagerState['banner'] = undefined;
  let bannerTimer: ReturnType<typeof setTimeout> | undefined;
  let bannerTimerTarget: ManagerState['banner'] = undefined;
  let bannerPaused = false;
  let dismissedUiUpdateBuildId: string | undefined;
  let pendingAutoHotSwapBuildId: string | undefined;
  let autoHotSwapAttemptedBuildId: string | undefined;
  let autoHotSwapInFlight = false;
  let lastHostContext: HostContext | undefined;
  let botFormDialog: HTMLDialogElement | null = null;
  let settingsDialog: HTMLDialogElement | null = null;
  const dropdownRegistry = createCustomSelectRegistry();
  let modelPickerExternalController: CustomSelectExternalController | null = null;
  let cleanupModelPickerWindowListeners: (() => void) | null = null;
  const syncBotFormClosedBy = (): void => {
    if (!botFormDialog || !state.form) return;
    const closedBy = state.form.submitting
      ? 'none'
      : state.form.modelPickerOpen || dropdownRegistry.hasOpen()
        ? 'closerequest'
        : 'any';
    botFormDialog.setAttribute('closedby', closedBy);
  };
  dropdownRegistry.onOpenStateChange = syncBotFormClosedBy;
  let lastSettingsOpen = false;
  let formReturnFocus: { action: string; botId?: string } | null = null;
  let settingsReturnFocus = false;
  let lastFormError: LocalizableText | undefined = undefined;
  let animFlags = {
    enterView: false,
    formEnter: false,
    settingsEnter: false,
    testEnter: false,
    popoverEnter: false,
    confirmDeleteId: null as string | null,
    bannerEnter: false,
  };

  function prefersReducedMotion(): boolean {
    return typeof window !== 'undefined' && Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches);
  }

  function captureActiveRect(selector: string): DOMRect | null {
    const node = root.querySelector?.<HTMLElement>(selector);
    return node && typeof node.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null;
  }

  function playActivePillSlide(selector: string, prev: DOMRect | null): void {
    if (!prev || prefersReducedMotion()) return;
    const nextNode = root.querySelector?.<HTMLElement>(selector);
    if (!nextNode || typeof nextNode.getBoundingClientRect !== 'function' || typeof nextNode.animate !== 'function') return;
    const next = nextNode.getBoundingClientRect();
    if (next.width <= 0 || Math.abs(prev.top - next.top) > 8) return;
    const dx = prev.left - next.left;
    const sx = prev.width / next.width;
    if (Math.abs(dx) < 1 && Math.abs(sx - 1) < 0.01) return;
    try {
      nextNode.animate(
        [
          { transform: `translateX(${dx}px) scaleX(${sx})`, transformOrigin: 'left center' },
          { transform: 'translateX(0) scaleX(1)', transformOrigin: 'left center' },
        ],
        { duration: 220, easing: 'cubic-bezier(0.23, 1, 0.32, 1)', pseudoElement: '::before' },
      );
    } catch {
      // Ignore if host WebView does not support WAAPI pseudoElement animations
    }
  }

  function syncDocumentLocale(t: UiMessages): void {
    try {
      doc.documentElement?.setAttribute?.('lang', state.locale === 'zh' ? 'zh-CN' : 'en');
      if (typeof doc.title === 'string') {
        doc.title = t.documentTitle;
      }
    } catch {
      // Ignore under minimal test DOM shims
    }
  }

  function applyHostLocale(ctx: HostContext | undefined): boolean {
    if (state.localePinned) return false;
    const hostLocale = normalizeLocale(ctx?.locale);
    if (!hostLocale || hostLocale === state.locale) return false;
    state.locale = hostLocale;
    return true;
  }

  function applyServerLocale(rawLocale: unknown): void {
    if (state.userLocaleSet) return;
    const persisted = normalizeLocale(rawLocale);
    if (!persisted) return;
    state.locale = persisted;
    state.localePinned = true;
  }

  function resolvePluginVersion(): string | undefined {
    for (const candidate of [state.updateStatus?.currentVersion, state.pluginVersion, getBuildAppVersion()]) {
      const raw = candidate?.trim();
      if (!raw) continue;
      const normalized = raw.replace(/^v/i, '');
      if (normalized) return normalized;
    }
    return undefined;
  }

  function canAutoHotSwap(): boolean {
    return (
      !tornDown &&
      !controlsBusy() &&
      !state.updateBusy &&
      !state.form &&
      !state.test &&
      !state.settingsOpen &&
      !state.confirmDeleteId &&
      !hotSwapOpenForRunId
    );
  }

  function scheduleAutoUiHotSwap(targetUiBuildId: string): void {
    if (!frameUiBuildId || targetUiBuildId === frameUiBuildId) return;
    pendingAutoHotSwapBuildId = targetUiBuildId;
    if (autoHotSwapInFlight || autoHotSwapAttemptedBuildId === targetUiBuildId || !canAutoHotSwap()) {
      return;
    }
    autoHotSwapAttemptedBuildId = targetUiBuildId;
    autoHotSwapInFlight = true;
    void tryHotSwapUi(
      targetUiBuildId,
      {
        kind: 'info',
        text: (t) => t.uiAutoUpdatedBanner(resolvePluginVersion()),
      },
      canAutoHotSwap,
    )
      .then((swapped) => {
        if (swapped || tornDown) {
          if (pendingAutoHotSwapBuildId === targetUiBuildId) {
            pendingAutoHotSwapBuildId = undefined;
          }
        } else if (!canAutoHotSwap()) {
          // Deferred while chunk fetch was in flight (e.g. modal opened); retry once idle.
          if (autoHotSwapAttemptedBuildId === targetUiBuildId) {
            autoHotSwapAttemptedBuildId = undefined;
          }
        } else if (pendingAutoHotSwapBuildId === targetUiBuildId) {
          pendingAutoHotSwapBuildId = undefined;
        }
      })
      .finally(() => {
        autoHotSwapInFlight = false;
      });
  }

  async function setLocale(next: UiLocale): Promise<void> {
    state.locale = next;
    state.localePinned = true;
    state.userLocaleSet = true;
    render();
    if (!state.connected) return;
    try {
      await callTool<{ locale: UiLocale }>('bots_set_locale', { locale: next });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isMissingManagementToolError(msg)) {
        state.legacyMcpServer = true;
        state.banner = undefined;
      } else {
        state.banner = { kind: 'error', text: (t) => t.saveLocaleFailedBanner(msg) };
      }
      render();
    }
  }

  function createAbortError(): Error {
    const err = new Error('Operation aborted');
    err.name = 'AbortError';
    return err;
  }

  function isAbortError(err: unknown): boolean {
    return err instanceof Error && err.name === 'AbortError';
  }

  function cancelTestPolling(): void {
    if (testPollController) {
      testPollController.abort();
      testPollController = null;
    }
  }

  let inFlight = 0;
  const waitQueue: Array<() => void> = [];

  async function callTool<T>(
    name: string,
    args: Record<string, unknown> = {},
    allowErrorStructured = false,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) throw createAbortError();
    if (inFlight >= MAX_IN_FLIGHT_TOOLS) {
      await new Promise<void>((resolve, reject) => {
        let settledWait = false;
        const onAbort = () => {
          if (settledWait) return;
          settledWait = true;
          const idx = waitQueue.indexOf(grant);
          if (idx >= 0) waitQueue.splice(idx, 1);
          reject(createAbortError());
        };
        const grant = () => {
          if (settledWait) return;
          settledWait = true;
          signal?.removeEventListener('abort', onAbort);
          resolve();
        };
        if (signal) {
          signal.addEventListener('abort', onAbort, { once: true });
        }
        waitQueue.push(grant);
      });
    }
    if (signal?.aborted) throw createAbortError();
    inFlight += 1;
    try {
      const res = signal
        ? await bridge.callServerTool({ name, arguments: args }, { signal })
        : await bridge.callServerTool({ name, arguments: args });
      return unwrapToolResult<T>(res, allowErrorStructured);
    } finally {
      inFlight -= 1;
      const next = waitQueue.shift();
      if (next) next();
    }
  }

  function el<K extends keyof HTMLElementTagNameMap>(
    tag: K,
    attrs: Record<string, string | boolean | undefined> = {},
    children: Array<Element | string | null> = [],
  ): HTMLElementTagNameMap[K] {
    const node = doc.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v === undefined || v === false) continue;
      if (k === 'className') {
        node.className = String(v);
      } else if (v === true) {
        node.setAttribute(k, '');
      } else {
        node.setAttribute(k, v);
      }
    }
    for (const child of children) {
      if (typeof child === 'string') {
        node.appendChild(doc.createTextNode(child));
      } else if (child) {
        node.appendChild(child);
      }
    }
    return node;
  }

  const shellHost = el('div', { className: 'app-shell-host' });
  const modalHost = el('div', { className: 'modal-host' });
  root.replaceChildren(shellHost, modalHost);

  function badge(text: string, variant: string): HTMLElement {
    return el('span', { className: `badge badge-${variant}` }, [text]);
  }

  function syncDraftFromPluginSettings(settings: ResolvedPluginSettings): void {
    state.settingsDraft = {
      maxConcurrentPerBot: String(settings.maxConcurrentPerBot),
      maxConcurrentGlobal: String(settings.maxConcurrentGlobal),
      maxConcurrentPerEngine: String(settings.maxConcurrentPerEngine),
      maxRunsRetained: String(settings.maxRunsRetained),
    };
  }

  function applyManagerSnapshot(data: ManagerSnapshot): void {
    if (Array.isArray(data.bots)) {
      state.bots = data.bots;
    }
    if (typeof data.buildId === 'string' || typeof data.uiBuildId === 'string') {
      if (state.legacyMcpServer) {
        historyCapability = undefined;
        eventsCapability = 'unknown';
      }
      state.legacyMcpServer = false;
    } else if (frameUiBuildId && Array.isArray(data.bots)
      && data.buildId === undefined && data.uiBuildId === undefined && data.pluginEnabled === undefined) {
      state.legacyMcpServer = true;
      state.pluginStatusLoaded = false;
      state.uiBuildId = undefined;
    }
    if (typeof data.pluginEnabled === 'boolean') {
      state.pluginEnabled = data.pluginEnabled;
      state.pluginStatusLoaded = true;
      state.settingsError = data.settingsError;
      if (!state.pluginEnabled) confirmDisablePending = false;
    }
    if (typeof data.buildId === 'string' && historyBuildId !== data.buildId) {
      if (historyBuildId !== undefined) {
        historyCapability = undefined;
        hostConvIdWatchSupported = true;
        lastSeenHostConvSeq = 0;
        lastSeenHostConvId = '';
        lastHandledHostConvSeq = 0;
        stopHostConversationWatch();
        if (state.connected && state.view === 'live') {
          scheduleHostConversationWatch(50);
        }
      }
      historyBuildId = data.buildId;
    }
    const prevUiBuildId = state.uiBuildId;
    if (typeof data.uiBuildId === 'string') state.uiBuildId = data.uiBuildId;
    applyServerLocale(data.locale);
    if (!state.userThemeSet) {
      const persistedTheme = normalizeTheme(data.theme);
      if (persistedTheme) {
        state.theme = persistedTheme;
        applyThemePreference(doc, state.theme, lastHostContext?.theme);
      }
    }
    if (typeof data.pluginVersion === 'string') state.pluginVersion = data.pluginVersion;
    if (data.pluginSettings) {
      state.pluginSettings = data.pluginSettings;
      if (!state.settingsOpen) syncDraftFromPluginSettings(data.pluginSettings);
    }
    if (data.updateStatus) state.updateStatus = data.updateStatus;
    if (data.onboarding) {
      applyOnboardingStatus(data.onboarding);
    }
    if (
      typeof data.uiBuildId === 'string' &&
      frameUiBuildId &&
      frameUiBuildId !== data.uiBuildId &&
      ((prevUiBuildId !== undefined && prevUiBuildId !== data.uiBuildId) || pendingAutoHotSwapBuildId === data.uiBuildId)
    ) {
      scheduleAutoUiHotSwap(data.uiBuildId);
    }
  }

  const ONBOARDING_TOOL_SET = new Set<string>(ONBOARDING_TOOLS);

  function stopOnboardingPolling(): void {
    if (onboardingPollTimer !== undefined) {
      clearTimeout(onboardingPollTimer);
      onboardingPollTimer = undefined;
    }
  }

  function applyOnboardingStatus(next: OnboardingStatus): { finishedAnyInstall: boolean; finishedScan: boolean } {
    const prev = state.onboarding;
    const prevPhases = new Map<OnboardingToolId, OnboardingToolState['installPhase']>();
    if (prev) {
      for (const item of prev.tools) prevPhases.set(item.tool, item.installPhase);
    }
    state.onboarding = next;
    state.onboardingSelected = state.onboardingSelected.filter((toolId) => {
      const item = next.tools.find((t) => t.tool === toolId);
      return Boolean(item && !item.installed && item.installPhase !== 'queued' && item.installPhase !== 'installing' && item.installPhase !== 'verifying');
    });

    const finishedAnyInstall = next.tools.some(
      (item) => item.installPhase === 'installed' && prevPhases.get(item.tool) !== 'installed',
    );
    const finishedScan = Boolean(prev?.scanning && !next.scanning);
    syncOnboardingPolling();
    return { finishedAnyInstall, finishedScan };
  }

  function syncOnboardingPolling(): void {
    const shouldPoll = Boolean(
      !tornDown &&
      state.connected &&
      state.onboarding &&
      (state.onboarding.scanning || state.onboarding.activeInstalls > 0),
    );
    if (!shouldPoll) {
      stopOnboardingPolling();
      return;
    }
    if (onboardingPollTimer !== undefined || onboardingPollInFlight) return;
    onboardingPollTimer = setTimeout(() => {
      onboardingPollTimer = undefined;
      void pollOnboardingOnce();
    }, 2_000);
    (onboardingPollTimer as { unref?: () => void }).unref?.();
  }

  async function pollOnboardingOnce(): Promise<void> {
    if (tornDown || !state.connected || onboardingPollInFlight) return;
    const task = (async () => {
      try {
        const next = await callTool<OnboardingStatus>('bots_onboarding_status', {});
        if (tornDown) return;
        const { finishedAnyInstall, finishedScan } = applyOnboardingStatus(next);
        if (finishedAnyInstall || finishedScan) {
          await loadBots().catch(() => {});
          if (state.view === 'health') {
            await loadHealth().catch(() => {});
          } else {
            state.healthLoaded = false;
          }
        }
        render();
      } catch {
        // Keep current onboarding state and let next action or manual rescan recover.
      } finally {
        onboardingPollInFlight = undefined;
        syncOnboardingPolling();
      }
    })();
    onboardingPollInFlight = task;
    return task;
  }

  async function handleOnboardingRescan(undismiss = false): Promise<void> {
    if (!state.connected || state.onboardingBusy) return;
    state.onboardingBusy = true;
    render();
    try {
      const data = await callTool<{ onboarding: OnboardingStatus; bots?: BotConfig[] }>('bots_onboarding_detect', {
        autoWire: true,
        undismiss,
      });
      if (Array.isArray(data.bots)) {
        state.bots = data.bots;
      }
      if (data.onboarding) {
        applyOnboardingStatus(data.onboarding);
      }
      if (state.view === 'health') {
        await loadHealth().catch(() => {});
      } else {
        state.healthLoaded = false;
      }
    } catch (err) {
      state.banner = { kind: 'error', text: err instanceof Error ? err.message : String(err) };
    } finally {
      state.onboardingBusy = false;
      render();
    }
  }

  async function handleOnboardingInstall(tools: OnboardingToolId[]): Promise<void> {
    if (!state.connected) return;
    if (tools.length === 0) {
      state.banner = { kind: 'warn', text: (t) => t.onboarding.installNothingBanner };
      render();
      return;
    }
    try {
      const res = await callTool<{
        onboarding: OnboardingStatus;
        acceptedTools: OnboardingToolId[];
      }>('bots_onboarding_install', { tools });
      if (res.onboarding) {
        applyOnboardingStatus(res.onboarding);
      }
      if (Array.isArray(res.acceptedTools) && res.acceptedTools.length > 0) {
        state.banner = {
          kind: 'info',
          text: (t) => t.onboarding.installQueuedBanner(res.acceptedTools.length),
        };
      }
    } catch (err) {
      state.banner = { kind: 'error', text: err instanceof Error ? err.message : String(err) };
    } finally {
      render();
    }
  }

  async function handleOnboardingDismiss(dismissed = true): Promise<void> {
    if (!state.connected || state.onboardingBusy) return;
    state.onboardingBusy = true;
    render();
    try {
      const res = await callTool<{ onboarding: OnboardingStatus }>('bots_onboarding_dismiss', { dismissed });
      if (res.onboarding) {
        applyOnboardingStatus(res.onboarding);
      }
    } catch (err) {
      state.banner = { kind: 'error', text: err instanceof Error ? err.message : String(err) };
    } finally {
      state.onboardingBusy = false;
      render();
    }
  }

  async function loadBots(): Promise<void> {
    const request = ++rosterRequest;
    const data = await callTool<ManagerSnapshot>('bots_list', {});
    if (request === rosterRequest) {
      applyManagerSnapshot(data);
    } else if (state.legacyMcpServer && (typeof data.buildId === 'string' || typeof data.uiBuildId === 'string')) {
      // A concurrent bot update invalidates the roster, but the server can still be recognized as modern.
      applyManagerSnapshot({
        buildId: data.buildId,
        uiBuildId: data.uiBuildId,
        pluginEnabled: data.pluginEnabled,
        settingsError: data.settingsError,
        locale: data.locale,
      });
    }
  }

  function formatClockTime(ms: number): string {
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
  }

  function formatLocalTimestamp(iso: string): string {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return iso.slice(0, 19).replace('T', ' ');
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${formatClockTime(ms)}`;
  }

  async function loadHealth(): Promise<void> {
    if (healthInFlight) return healthInFlight;
    state.healthRefreshing = true;
    let task!: Promise<void>;
    task = (async () => {
      try {
        const data = await callTool<{ statuses: HealthStatus[] }>('bots_check_health', {});
        state.health = Array.isArray(data.statuses) ? data.statuses : [];
        state.healthLoaded = true;
        state.healthCheckedAt = Date.now();
      } finally {
        state.healthRefreshing = false;
        healthInFlight = undefined;
      }
    })();
    healthInFlight = task;
    return task;
  }

  async function handleRefreshHealth(): Promise<void> {
    if (!state.connected || state.healthRefreshing) return;
    const pending = loadHealth();
    render();
    try {
      await pending;
      if (!tornDown) {
        const installed = state.health.filter((item) => item.installed).length;
        const checkedAt = formatClockTime(state.healthCheckedAt ?? Date.now());
        state.banner = {
          kind: 'info',
          text: (t) => t.healthRefreshedBanner(installed, state.health.length, checkedAt),
        };
      }
    } catch (err) {
      if (!tornDown) {
        state.banner = { kind: 'error', text: err instanceof Error ? err.message : String(err) };
      }
    } finally {
      render();
    }
  }

  type HostConversationInfo = {
    conversationId: string;
    seq: number;
    projectId?: string;
    rootRunId?: string;
    hasRuns: boolean;
  };
  type HistoryPayload = {
    runs: EnrichedRunRecord[];
    projects?: RunProjectSummary[];
    trees?: ProjectRunTree[];
    hostConversation?: HostConversationInfo;
    pluginEnabled?: boolean;
    settingsError?: string;
  };

  function applyPluginStatusFromHistory(data: { pluginEnabled?: boolean; settingsError?: string }): boolean {
    if (typeof data.pluginEnabled !== 'boolean' || controlsBusy()) return false;
    const changed = !state.pluginStatusLoaded ||
      state.pluginEnabled !== data.pluginEnabled ||
      state.settingsError !== data.settingsError;
    state.pluginEnabled = data.pluginEnabled;
    state.pluginStatusLoaded = true;
    state.settingsError = data.settingsError;
    if (!state.pluginEnabled) confirmDisablePending = false;
    return changed;
  }

  function syncRosterOnForeground(): Promise<void> {
    if (tornDown || !state.connected || controlsBusy() || foregroundSyncPending) {
      return foregroundSyncPending ?? Promise.resolve();
    }
    const now = Date.now();
    if (now - lastForegroundSyncAt < 500) return Promise.resolve();
    lastForegroundSyncAt = now;
    const prevStatusLoaded = state.pluginStatusLoaded;
    const prevPluginEnabled = state.pluginEnabled;
    const prevSettingsError = state.settingsError;
    const prevUiBuildId = state.uiBuildId;
    const prevBotsSig = JSON.stringify(state.bots);
    let task!: Promise<void>;
    task = (async () => {
      try {
        await loadBots();
        if (tornDown) return;
        const changed =
          state.pluginStatusLoaded !== prevStatusLoaded ||
          state.pluginEnabled !== prevPluginEnabled ||
          state.settingsError !== prevSettingsError ||
          state.uiBuildId !== prevUiBuildId ||
          JSON.stringify(state.bots) !== prevBotsSig;
        if (changed) render();
      } catch {
        // Ignore transient foreground-sync errors; explicit refresh surfaces errors.
      } finally {
        if (foregroundSyncPending === task) foregroundSyncPending = undefined;
      }
    })();
    foregroundSyncPending = task;
    return task;
  }

  function workspaceProject(projects: RunProjectSummary[]): string | undefined {
    const host = bridge.getHostContext();
    const cwd = [host?.workspacePath, host?.cwd, host?.workingDirectory].find(
      (value): value is string => typeof value === 'string' && value.startsWith('/'),
    );
    if (!cwd) return undefined;
    const workspace = cwd.replace(/\/+$/, '') || '/';
    return projects.map((project) => project.projectId)
      .filter((id) => workspace === id || workspace.startsWith(id === '/' ? id : `${id}/`))
      .sort((a, b) => b.length - a.length)[0] ?? workspace;
  }

  async function fetchHistory(projectScope: string, limit: number, botId?: string): Promise<HistoryPayload> {
    const localArgs = { limit: 50 };
    let data: HistoryPayload | undefined;
    if (historyCapability !== 'legacy') {
      try {
        data = await callTool<HistoryPayload>('bots_run_history', {
          projectId: projectScope, limit, ...(botId ? { botId } : {}),
        });
      } catch (err) {
        if (!/invalid (?:arguments?|params|parameters|input)|validation|unrecogni[sz]ed|unknown (?:key|arg|field)|unexpected (?:arg|property|key)|additional propert/i.test(String(err))) {
          throw err;
        }
      }
      if (Array.isArray(data?.projects) && Array.isArray(data?.trees)) {
        historyCapability = 'modern';
        return data;
      }
      historyCapability = 'legacy';
      if (limit !== localArgs.limit || botId) data = undefined;
    }
    return data ?? callTool<HistoryPayload>('bots_run_history', localArgs);
  }

  async function loadRuns(): Promise<void> {
    const request = ++runsSeq;
    const seq = pollSeq;
    const botId = state.runsBotFilter;
    const scope = state.focus.projectScope;
    const current = () => request === runsSeq && seq === pollSeq;
    const get = async (project: string) => {
      try {
        return await fetchHistory(project, 50, botId);
      } catch (err) {
        if (current()) throw err;
        return undefined;
      }
    };
    let data = await get(scope ?? ALL_PROJECTS);
    if (!data || !current()) return;
    let fallback = data.trees ? undefined : buildRunTrees(data.runs ?? []);
    const projects = data.projects ?? summarizeProjects(fallback!);
    if (!state.focus.projectScope) {
      const { projectScope } = advanceLiveFocus(state.focus, projects, data.trees ?? fallback!, workspaceProject(projects));
      state.focus = { ...state.focus, projectScope };
      saveLiveFocus(state.focus);
    }
    const selected = state.focus.projectScope;
    if (data.projects && selected && selected !== ALL_PROJECTS && selected !== scope) {
      data = await get(selected);
      if (!data || !current()) return;
      fallback = data.trees ? undefined : buildRunTrees(data.runs ?? []);
    }
    state.projects = data.projects ?? (fallback ? summarizeProjects(fallback) : projects);
    const projectByRun = new Map(fallback?.flatMap((tree) => tree.runs.map((run) => [run.runId, tree.projectId])));
    state.runs = (data.runs ?? []).map((run) => ({
      ...run, projectId: projectByRun.get(run.runId) ?? run.projectId ?? UNATTRIBUTED_PROJECT,
    })).filter((run) => (!selected || selected === ALL_PROJECTS || run.projectId === selected) &&
      (!botId || run.botId === botId));
    const latestRunStatus = new Map((data.runs ?? []).map((run) => [run.runId, run.status]));
    if (state.liveRuns.some((run) => run.status === 'running' && latestRunStatus.get(run.runId) !== 'running')) {
      state.liveRuns = state.liveRuns.map((run) => {
        const nextStatus = latestRunStatus.get(run.runId);
        return nextStatus && nextStatus !== run.status ? { ...run, status: nextStatus } : run;
      });
    }
    state.runsLoaded = true;
    applyPluginStatusFromHistory(data);
  }

  function syncHostConvWatermark(hc: { seq: number; conversationId?: string }): boolean {
    const convId = hc.conversationId ?? '';
    const sameConvRestart =
      hc.seq < lastSeenHostConvSeq &&
      Boolean(convId) &&
      convId === lastSeenHostConvId &&
      lastHandledHostConvSeq >= lastSeenHostConvSeq;
    if (sameConvRestart) {
      lastSeenHostConvSeq = hc.seq;
      lastHandledHostConvSeq = hc.seq;
      return false;
    }
    const seqReset =
      hc.seq < lastSeenHostConvSeq ||
      (hc.seq > 0 && hc.seq === lastSeenHostConvSeq && convId !== lastSeenHostConvId);
    if (seqReset) {
      lastSeenHostConvSeq = hc.seq;
      lastSeenHostConvId = convId;
      lastHandledHostConvSeq = 0;
      return Boolean(convId);
    }
    if (hc.seq > lastSeenHostConvSeq) {
      lastSeenHostConvSeq = hc.seq;
      lastSeenHostConvId = convId;
    }
    return false;
  }

  function stopHostConversationWatch(): void {
    if (hostConvWatchTimer !== undefined) {
      clearTimeout(hostConvWatchTimer);
      hostConvWatchTimer = undefined;
    }
    if (hostConvWatchController) {
      hostConvWatchController.abort();
      hostConvWatchController = null;
    }
  }

  function scheduleHostConversationWatch(delayMs: number): void {
    if (
      tornDown ||
      !state.connected ||
      state.view !== 'live' ||
      !hostConvWatchSupported ||
      Boolean((doc as { hidden?: boolean }).hidden) ||
      hostConvWatchController ||
      hostConvWatchTimer !== undefined
    ) {
      return;
    }
    hostConvWatchTimer = setTimeout(() => {
      hostConvWatchTimer = undefined;
      ensureHostConversationWatch();
    }, Math.max(0, delayMs));
  }

  function ensureHostConversationWatch(): void {
    if (
      tornDown ||
      !state.connected ||
      state.view !== 'live' ||
      !hostConvWatchSupported ||
      Boolean((doc as { hidden?: boolean }).hidden) ||
      hostConvWatchController ||
      hostConvWatchTimer !== undefined
    ) {
      return;
    }
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    hostConvWatchController = ctrl;
    const sentConvId = hostConvIdWatchSupported && lastSeenHostConvId ? lastSeenHostConvId : undefined;
    const watchArgs = {
      afterHostConversationSeq: lastSeenHostConvSeq,
      ...(sentConvId ? { afterHostConversationId: sentConvId } : {}),
      waitMs: 15_000,
    };
    void (async () => {
      let nextDelayMs: number | null = 100;
      try {
        const res = ctrl
          ? await bridge.callServerTool(
              {
                name: 'bots_run_history',
                arguments: watchArgs,
              },
              { signal: ctrl.signal },
            )
          : await bridge.callServerTool({
              name: 'bots_run_history',
              arguments: watchArgs,
            });
        const payload = unwrapToolResult<{
          changed?: boolean;
          hostConversation?: HostConversationInfo;
          pluginEnabled?: boolean;
          settingsError?: string;
        }>(res, false);
        if (tornDown || hostConvWatchController !== ctrl) {
          nextDelayMs = null;
          return;
        }
        if (applyPluginStatusFromHistory(payload)) {
          render();
        }
        const seqReset = payload.hostConversation
          ? syncHostConvWatermark(payload.hostConversation)
          : false;
        if ((payload.changed || seqReset) && state.view === 'live') {
          nextDelayMs = 50;
          pollSeq++;
          void refreshLive();
        }
      } catch (err) {
        if (tornDown || isAbortError(err) || ctrl?.signal.aborted) {
          nextDelayMs = null;
        } else if (/invalid (?:arguments?|params|parameters|input)|validation|unrecogni[sz]ed|unknown (?:key|arg|field)|unexpected (?:arg|property|key)|additional propert/i.test(String(err))) {
          if (sentConvId !== undefined) {
            hostConvIdWatchSupported = false;
            nextDelayMs = 0;
          } else {
            hostConvWatchSupported = false;
            nextDelayMs = null;
          }
        } else {
          nextDelayMs = 2_000;
        }
      } finally {
        if (hostConvWatchController === ctrl) {
          hostConvWatchController = null;
        }
        if (nextDelayMs !== null && !tornDown && state.connected && state.view === 'live' && hostConvWatchSupported) {
          scheduleHostConversationWatch(nextDelayMs);
        }
      }
    })();
  }

  function stopLivePolling(): void {
    if (liveTimer !== undefined) clearTimeout(liveTimer);
    liveTimer = undefined;
    clearTelemetryTimers();
  }

  function refreshLive(): Promise<void> {
    stopLivePolling();
    if (!state.connected || state.view !== 'live') return Promise.resolve();
    const seq = pollSeq;
    if (liveRequest?.seq === seq) return liveRequest.promise;
    const promise = (async () => {
      try {
        const scope = state.focus.projectScope ?? ALL_PROJECTS;
        const data = await fetchHistory(scope, historyCapability === 'modern' ? 1 : 50);
        if (seq !== pollSeq) return;
        if (!Array.isArray(data.runs)) throw new Error(getMessages(state.locale).toolFailedBanner);
        const pluginStatusChanged = applyPluginStatusFromHistory(data);
        if (data.hostConversation) {
          hostConvWatchSupported = true;
          const hc = data.hostConversation;
          syncHostConvWatermark(hc);
          const isNewHostConv = hc.seq > lastHandledHostConvSeq;
          const selectedRootId = state.focus.overviewRootRunId ?? state.focus.activeRootRunId;
          const selectedHostProjectMoved =
            scope !== ALL_PROJECTS &&
            selectedRootId === hc.rootRunId &&
            scope !== hc.projectId;
          if (hc.hasRuns && hc.projectId && hc.rootRunId && (isNewHostConv || selectedHostProjectMoved)) {
            if (isNewHostConv) lastHandledHostConvSeq = hc.seq;
            if (state.focus.projectScope !== hc.projectId || state.focus.activeRootRunId !== hc.rootRunId) {
              selectLiveFocus(
                { projectScope: hc.projectId, activeRootRunId: null, overviewRootRunId: hc.rootRunId },
                { markHostOverride: false },
              );
              return;
            }
          }
        }
        const fallback = data.trees ? undefined : buildRunTrees(data.runs);
        const allTrees = data.trees ?? fallback!;
        const projects = data.projects ?? summarizeProjects(allTrees);
        const trackedRootId = state.focus.overviewRootRunId ?? state.focus.activeRootRunId;
        if (scope !== ALL_PROJECTS && Array.isArray(data.trees) && trackedRootId) {
          if (data.trees.some((tree) => tree.rootRunId === trackedRootId)) {
            missingScopedRootId = null;
          } else if (
            missingScopedRootId !== trackedRootId &&
            projects.some((project) => project.projectId !== scope && project.totalTreeCount > 0)
          ) {
            const globalData = await fetchHistory(ALL_PROJECTS, 1);
            if (seq !== pollSeq) return;
            const movedTree = globalData.trees?.find((tree) => tree.rootRunId === trackedRootId);
            if (movedTree && movedTree.projectId !== scope) {
              selectLiveFocus(
                { projectScope: movedTree.projectId, activeRootRunId: null, overviewRootRunId: movedTree.rootRunId },
                { markHostOverride: false },
              );
              return;
            }
            missingScopedRootId = trackedRootId;
          }
        }
        const retainedRootId = state.liveRuns.length && state.liveRuns.every((run) => run.status !== 'running')
          ? state.focus.activeRootRunId ?? undefined : undefined;
        const focus = advanceLiveFocus(state.focus, projects, allTrees, workspaceProject(projects), retainedRootId);
        const { projectScope, activeRootRunId } = focus;
        if (activeRootRunId !== state.focus.activeRootRunId || projectScope !== state.focus.projectScope) {
          selectedLiveRunId = null;
          streamFilterRunId = null;
          streamAutoFollow = true;
          streamEventsByRun.clear();
          streamCursorByRun.clear();
          streamScrollByKey.clear();
          expandedToolsRunIds.clear();
          clearTelemetryTimers();
          telemetrySpotlight = createTelemetrySpotlightState();
          pendingPromoteLockedRunId = null;
          resetPopoverPositionState();
          resetFlowViewport(true);
          resetBridgeState();
        }
        const trees = allTrees.filter((tree) => projectScope === ALL_PROJECTS || tree.projectId === projectScope);
        let runs: BotRunRecord[] = [];
        if (activeRootRunId && projectScope && projectScope !== ALL_PROJECTS) {
          if (fallback) {
            runs = fallback.find((tree) => tree.rootRunId === activeRootRunId && tree.projectId === projectScope)?.runs ?? [];
          } else {
            const selected = await callTool<HistoryPayload>('bots_run_history', { projectId: projectScope, rootRunId: activeRootRunId });
            if (seq !== pollSeq) return;
            runs = selected.runs ?? [];
          }
          if (runs.length === 0 && activeRootRunId === state.focus.activeRootRunId &&
              state.liveRuns.every((run) => run.status !== 'running')) runs = state.liveRuns;
        }
        const signature = JSON.stringify([
          focus, projectScope === ALL_PROJECTS ? [projects, trees] : null, runs.map((run) => [
            run.runId,
            run.status,
            run.alive,
            Math.floor((run.idleMs ?? 0) / 10_000),
            run.lastActivityAt,
            run.lastProgress,
            run.recentStderr,
            run.finishedAt,
            run.durationMs,
            run.error,
            run.slotId,
            run.slotEpoch,
            run.isolationMode,
            run.mergeStatus,
            run.supersededByRunId,
            run.fromRunIds,
            run.peerReadRunIds,
            run.output ? run.output.slice(0, 240) : '',
            run.telemetry
              ? [
                  run.telemetry.reportedModel,
                  run.telemetry.reportedReasoningEffort,
                  run.telemetry.throughSeq,
                  run.telemetry.totalToolCalls,
                  run.telemetry.usage?.totalTokens,
                  run.telemetry.steps?.value,
                ]
              : null,
            run.handoff
              ? [
                  run.handoff.status,
                  run.handoff.summary,
                  run.handoff.evidence,
                  run.handoff.openIssues,
                  run.handoff.unblock,
                  run.handoff.artifacts,
                ]
              : null,
          ]),
        ]);
        let eventsChanged = false;
        const hasTelemetryRuns = runs.some((run) => Boolean(run.telemetry));
        const allTerminalSynced =
          runs.length > 0 &&
          runs.every((run) => run.status !== 'running') &&
          runs.every((run) => {
            if (!run.telemetry) return true;
            const through = run.telemetry.throughSeq ?? 0;
            const cur = streamCursorByRun.get(run.runId) ?? 0;
            return cur >= through && (through === 0 || streamEventsByRun.has(run.runId));
          });
        if (
          historyCapability === 'modern' &&
          hasTelemetryRuns &&
          !allTerminalSynced &&
          activeRootRunId &&
          projectScope &&
          projectScope !== ALL_PROJECTS &&
          eventsCapability !== 'legacy'
        ) {
          try {
            for (let page = 0; page < 3; page += 1) {
              const afterSeqByRun: Record<string, number> = {};
              for (const run of runs) {
                afterSeqByRun[run.runId] = streamCursorByRun.get(run.runId) ?? 0;
              }
              const evPayload = await callTool<{
                streams?: Array<{
                  runId: string;
                  events: RunStreamEvent[];
                  nextSeq: number;
                  hasMore?: boolean;
                }>;
              }>('bots_run_events', {
                projectId: projectScope,
                rootRunId: activeRootRunId,
                afterSeqByRun,
                limit: 120,
              });
              if (seq !== pollSeq) return;
              eventsCapability = 'modern';
              let anyMore = false;
              for (const stream of evPayload.streams ?? []) {
                const prevCursor = streamCursorByRun.get(stream.runId) ?? 0;
                if (stream.nextSeq > prevCursor) {
                  streamCursorByRun.set(stream.runId, stream.nextSeq);
                }
                if (stream.hasMore) anyMore = true;
                if (stream.events.length > 0) {
                  const list = streamEventsByRun.get(stream.runId) ?? [];
                  for (const ev of stream.events) {
                    const idx = ev.messageId
                      ? list.findIndex((item) => item.messageId === ev.messageId && item.kind === ev.kind)
                      : list.findIndex((item) => item.seq === ev.seq);
                    if (idx >= 0) {
                      list[idx] = ev;
                    } else {
                      list.push(ev);
                    }
                  }
                  if (list.length > 400) list.splice(0, list.length - 400);
                  streamEventsByRun.set(stream.runId, list);
                  eventsChanged = true;
                }
              }
              if (!anyMore) break;
            }
          } catch (err) {
            if (/unknown tool|not found|invalid (?:arguments?|params|parameters)|method not found/i.test(String(err))) {
              eventsCapability = 'legacy';
            }
          }
        }
        const contentChanged = !state.liveLoaded || liveSignature !== signature || liveError !== undefined || eventsChanged;
        const projectsChanged = JSON.stringify(projects) !== JSON.stringify(state.projects);
        const treesChanged = JSON.stringify(trees) !== JSON.stringify(state.trees);
        state.projects = projects;
        state.trees = trees;
        state.focus = focus;
        state.liveRuns = runs;
        state.liveLoaded = true;
        liveSignature = signature;
        liveError = undefined;
        saveLiveFocus(focus);
        if (pluginStatusChanged) {
          render();
        } else if (state.view === 'live' && (contentChanged || projectsChanged || treesChanged)) {
          repaintLive(0, true, !contentChanged);
        }
      } catch (err) {
        if (seq !== pollSeq) return;
        const message = err instanceof Error ? err.message : String(err);
        if (liveError !== message) {
          liveError = message;
          if (state.view === 'live') repaintLive();
        }
      } finally {
        if (liveRequest?.seq === seq) liveRequest = undefined;
        if (seq === pollSeq && state.connected && state.view === 'live') {
          const isHidden = Boolean((doc as { hidden?: boolean }).hidden);
          const hasRunning = state.liveRuns.some((r) => r.status === 'running');
          const delayMs = isHidden
            ? LIVE_HIDDEN_REFRESH_MS
            : hasRunning
              ? LIVE_ACTIVE_REFRESH_MS
              : LIVE_REFRESH_MS;
          liveTimer = setTimeout(() => { void refreshLive(); }, delayMs);
          ensureHostConversationWatch();
        }
      }
    })();
    liveRequest = { seq, promise };
    return promise;
  }

  function selectLiveFocus(focus: LiveFocus, options: { markHostOverride?: boolean } = {}): void {
    if (options.markHostOverride !== false && lastSeenHostConvSeq > lastHandledHostConvSeq) {
      lastHandledHostConvSeq = lastSeenHostConvSeq;
    }
    const projectChanged = focus.projectScope !== state.focus.projectScope;
    const treeChanged = focus.activeRootRunId !== state.focus.activeRootRunId;
    pollSeq++;
    state.focus = focus;
    saveLiveFocus(focus);
    if (projectChanged || treeChanged) {
      missingScopedRootId = null;
      state.liveRuns = [];
      state.liveLoaded = false;
      selectedLiveRunId = null;
      hotSwapOpenForRunId = null;
      hotSwapTask = '';
      streamFilterRunId = null;
      streamAutoFollow = true;
      streamEventsByRun.clear();
      streamCursorByRun.clear();
      streamScrollByKey.clear();
      expandedToolsRunIds.clear();
      clearTelemetryTimers();
      telemetrySpotlight = createTelemetrySpotlightState();
      pendingPromoteLockedRunId = null;
      resetPopoverPositionState();
      resetFlowViewport(true);
      resetBridgeState();
      if (projectChanged) {
        state.trees = [];
        state.runs = [];
        state.runsLoaded = false;
      }
    }
    liveError = undefined;
    if (state.view === 'live') {
      repaintLive();
      void refreshLive();
    } else {
      setView('runs', true);
    }
  }

  function selectProject(projectScope: string): void {
    if (projectScope !== state.focus.projectScope || state.focus.overviewRootRunId) {
      selectLiveFocus({ projectScope, activeRootRunId: null });
    }
  }

  function hasSavedModels(catalog: AgentOptionsCatalog | undefined): boolean {
    return Boolean(catalog && catalog.error === undefined && catalog.models.length > 0);
  }

  function ensureAgentCatalog(agent: AgentType, refresh = false): void {
    if (!state.connected) return;
    if (state.agentCatalogLoading[agent]) return;
    if (!refresh && hasSavedModels(state.agentCatalogs[agent])) return;

    const requestEpoch = catalogEpoch;
    state.agentCatalogLoading[agent] = true;
    delete state.agentCatalogRefreshErrors[agent];
    render();
    void callTool<{ catalogs: AgentOptionsCatalog[] }>('bots_agent_options', { agent, ...(refresh ? { refresh: true } : {}) })
      .then((res) => {
        if (requestEpoch !== catalogEpoch) return;
        const catalog = Array.isArray(res.catalogs)
          ? res.catalogs.find((c) => c.agent === agent) ?? res.catalogs[0]
          : undefined;
        const prev = state.agentCatalogs[agent];
        const hasPrevModels = Boolean(prev && prev.models.length > 0);
        if (catalog) {
          if (refresh && catalog.error !== undefined && catalog.models.length > 0) {
            const { error: refreshErr, ...cleanCatalog } = catalog;
            state.agentCatalogs[agent] = cleanCatalog;
            state.agentCatalogRefreshErrors[agent] = refreshErr;
            if (state.form && state.form.agent === agent) {
              syncFormVariantFromModel(cleanCatalog, state.form);
              formStructureRev += 1;
            } else if (state.form?.extraModels.some((m) => m.agent === agent)) {
              formStructureRev += 1;
            }
          } else if (refresh && hasPrevModels && (catalog.error !== undefined || catalog.models.length === 0)) {
            state.agentCatalogRefreshErrors[agent] = catalog.error ?? '';
          } else {
            state.agentCatalogs[agent] = catalog;
            delete state.agentCatalogRefreshErrors[agent];
            if (state.form && state.form.agent === agent) {
              syncFormVariantFromModel(catalog, state.form);
              formStructureRev += 1;
            } else if (state.form?.extraModels.some((m) => m.agent === agent)) {
              formStructureRev += 1;
            }
          }
        } else if (refresh && hasPrevModels) {
          state.agentCatalogRefreshErrors[agent] = '';
        }
      })
      .catch((err) => {
        if (requestEpoch !== catalogEpoch) return;
        const errMsg = (err instanceof Error ? err.message || err.name : String(err)) || 'Unknown error';
        if (state.agentCatalogs[agent]?.models.length) {
          state.agentCatalogRefreshErrors[agent] = errMsg;
        } else {
          state.agentCatalogs[agent] = {
            agent,
            source: 'error',
            models: [],
            supportsReasoningEffort: false,
            supportsSpeedMode: false,
            error: errMsg,
          };
        }
      })
      .finally(() => {
        if (requestEpoch === catalogEpoch) {
          state.agentCatalogLoading[agent] = false;
        }
        render();
      });
  }

  function openBotForm(mode: 'create' | 'edit', bot?: BotConfig): void {
    if (state.form?.submitting) return;
    const active = doc.activeElement;
    const activeAction = active?.getAttribute('data-action');
    if (activeAction === 'edit-bot' || activeAction === 'new-bot' || activeAction === 'create-first') {
      formReturnFocus = { action: activeAction, botId: active?.getAttribute('data-bot-id') ?? undefined };
    } else {
      formReturnFocus = { action: mode === 'edit' ? 'edit-bot' : 'new-bot', botId: bot?.id };
    }
    state.agentCatalogRefreshErrors = {};
    const draft = createEmptyForm(mode, bot);
    const cached = state.agentCatalogs[draft.agent];
    if (cached) {
      syncFormVariantFromModel(cached, draft);
    }
    state.settingsOpen = false;
    state.form = draft;
    const extraAgents = Array.from(
      new Set(draft.extraModels.map((m) => m.agent).filter((a) => a !== draft.agent)),
    );
    let triggeredFetch = false;
    if (state.connected && !state.agentCatalogLoading[draft.agent] && !hasSavedModels(state.agentCatalogs[draft.agent])) {
      ensureAgentCatalog(draft.agent);
      triggeredFetch = true;
    }
    for (const extraAgent of extraAgents) {
      if (state.connected && !state.agentCatalogLoading[extraAgent] && !hasSavedModels(state.agentCatalogs[extraAgent])) {
        ensureAgentCatalog(extraAgent);
        triggeredFetch = true;
      }
    }
    if (!triggeredFetch) {
      render();
    }
  }

  function closeBotForm(): void {
    if (!state.form || state.form.submitting) return;
    state.agentCatalogRefreshErrors = {};
    state.form = null;
    render();
  }

  async function refreshAll(manual = false): Promise<void> {
    if (!state.connected) {
      render();
      return;
    }
    if (refreshAllInFlight) return refreshAllInFlight;
    state.loading = true;
    render();
    let task!: Promise<void>;
    task = (async () => {
      const liveRefresh = state.view === 'live' ? refreshLive() : undefined;
      let failed = false;
      try {
        await loadBots();
        const healthPending = loadHealth();
        render();
        await Promise.all([healthPending, ...(state.view === 'live' ? [] : [loadRuns()])]);
      } catch (err) {
        failed = true;
        state.banner = {
          kind: 'error',
          text: err instanceof Error ? err.message : String(err),
        };
      } finally {
        await liveRefresh;
        state.loading = false;
        refreshAllInFlight = undefined;
        if (manual && !failed && !tornDown) {
          const refreshedAt = formatClockTime(Date.now());
          state.banner = {
            kind: 'info',
            text: (t) => t.refreshSuccessBanner(refreshedAt),
          };
        }
        render();
      }
    })();
    refreshAllInFlight = task;
    return task;
  }

  function setView(view: UiView, forceRefresh = false): void {
    const changed = state.view !== view;
    if (view !== 'live') {
      if (state.view === 'live') pollSeq++;
      stopLivePolling();
      stopHostConversationWatch();
      cancelActiveFlowDrag();
      selectedLiveRunId = null;
    }
    if (changed && state.view === 'runs') runsSeq++;
    state.view = view;
    if (!changed && view === 'live') repaintLive();
    else render();
    if (state.connected) {
      if (view === 'live' && (changed || forceRefresh || (!liveRequest && liveTimer === undefined))) {
        void refreshLive();
      } else if (view === 'health' && (forceRefresh || !state.healthLoaded)) {
        state.healthLoaded = true;
        const pending = loadHealth();
        render();
        void pending.then(render).catch((err) => {
          state.healthLoaded = false;
          state.banner = { kind: 'error', text: err instanceof Error ? err.message : String(err) };
          render();
        });
      } else if (view === 'runs' && (forceRefresh || !state.runsLoaded)) {
        void loadRuns().then(render).catch((err) => {
          state.runsLoaded = false;
          state.banner = { kind: 'error', text: err instanceof Error ? err.message : String(err) };
          render();
        });
      }
    }
  }

  function isMissingManagementToolError(message: string): boolean {
    return /\btool\s+"?bots_[a-z0-9_]+"?\s+not found\b/i.test(message);
  }

  async function runControl(
    kind: NonNullable<typeof controlsPending>,
    update: () => Promise<void>,
    formatFailure?: (t: UiMessages, message: string) => string,
  ): Promise<void> {
    if (!state.connected || controlsBusy() || (state.legacyMcpServer && kind !== 'bot')) return;
    controlsPending = kind;
    render();
    try {
      await update();
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (isMissingManagementToolError(message)) {
        state.legacyMcpServer = true;
        state.banner = undefined;
      } else {
        state.banner = { kind: 'error', text: formatFailure ? (t) => formatFailure(t, message) : message };
      }
    } finally {
      controlsPending = undefined;
      if (!tornDown) render();
    }
  }

  async function handleToggleBot(botId: string): Promise<void> {
    const bot = state.bots.find((candidate) => candidate.id === botId);
    if (!bot) return;
    await runControl('bot', async () => {
      const { bot: updated } = await callTool<{ bot: BotConfig }>('bots_update', {
        id: bot.id,
        enabled: !bot.enabled,
      });
      ++rosterRequest;
      state.bots = state.bots.map((candidate) => candidate.id === bot.id ? updated : candidate);
      state.banner = { kind: 'info', text: (t) => t.botStatusUpdatedBanner(updated.name, updated.enabled) };
    });
  }

  async function handleToggleAll(): Promise<void> {
    if (!state.bots.length) return;
    const enabled = state.bots.some((bot) => !bot.enabled);
    await runControl('bulk', async () => {
      const result = await callTool<{ bots: BotConfig[]; changedCount: number; enabledCount: number; total: number }>(
        'bots_set_all_enabled', { enabled },
      );
      ++rosterRequest;
      state.bots = result.bots;
      state.banner = {
        kind: 'info',
        text: (t) => t.bulkBotsUpdatedBanner(enabled, result.changedCount, result.enabledCount, result.total),
      };
    }, (t, message) => t.bulkBotsFailedBanner(message));
  }

  function totalRunningRuns(): number {
    const projectRunning = state.projects.reduce((sum, project) => sum + project.runningCount, 0);
    if (state.view === 'live') {
      return Math.max(projectRunning, state.liveRuns.filter((run) => run.status === 'running').length);
    }
    if (state.view === 'runs') {
      return Math.max(projectRunning, state.runs.filter((run) => run.status === 'running').length);
    }
    if (state.projects.length > 0) return projectRunning;
    return Math.max(
      state.liveRuns.filter((run) => run.status === 'running').length,
      state.runs.filter((run) => run.status === 'running').length,
    );
  }

  function clearCancelledLocalRuns(cancelledRunIds: readonly string[], clearAllRunning = false): void {
    const cancelledSet = new Set(cancelledRunIds);
    const patch = (run: BotRunRecord): BotRunRecord => (
      run.status === 'running' && (clearAllRunning || cancelledSet.has(run.runId))
        ? { ...run, status: 'cancelled' as const }
        : run
    );
    state.liveRuns = state.liveRuns.map(patch);
    state.runs = state.runs.map(patch);
    if (clearAllRunning || cancelledSet.size > 0) {
      state.projects = state.projects.map((p) => (
        clearAllRunning ? { ...p, activeTreeCount: 0, runningCount: 0 } : p
      ));
    }
  }

  async function executePluginToggle(enabled: boolean, cancelActiveRuns: boolean): Promise<void> {
    confirmDisablePending = false;
    await runControl('plugin', async () => {
      const payload = !enabled && cancelActiveRuns
        ? { enabled: false, cancelActiveRuns: true }
        : { enabled };
      const result = await callTool<{ pluginEnabled: boolean; cancelledCount?: number; cancelledRunIds?: string[] }>(
        'bots_set_plugin_enabled',
        payload,
      );
      ++rosterRequest;
      applyManagerSnapshot(result);
      if (result.pluginEnabled) {
        state.banner = { kind: 'info', text: (t) => t.pluginStatusUpdatedBanner(true) };
      } else if (cancelActiveRuns) {
        const cancelledIds = result.cancelledRunIds ?? [];
        const count = result.cancelledCount ?? cancelledIds.length;
        clearCancelledLocalRuns(cancelledIds, true);
        state.banner = {
          kind: 'warn',
          text: (t) => t.pluginDisabledAndCancelledBanner(count),
          dataRole: 'plugin-status',
        };
        await (state.view === 'live' ? refreshLive() : loadRuns()).catch(() => {});
      } else {
        state.banner = { kind: 'warn', text: (t) => t.pluginDisabledBanner, dataRole: 'plugin-status' };
      }
    });
  }

  async function handleTogglePlugin(): Promise<void> {
    if (!state.pluginStatusLoaded) return;
    const targetEnabled = pluginPaused();
    if (!targetEnabled && totalRunningRuns() > 0) {
      confirmDisablePending = true;
      render();
      return;
    }
    await executePluginToggle(targetEnabled, false);
  }

  async function refreshActiveRunsView(): Promise<void> {
    if (state.view === 'live') await refreshLive().catch(() => {});
    else await loadRuns().catch(() => {});
  }

  function applyCancelResult(cancelledRunIds: readonly string[], alreadyTerminal: boolean): void {
    clearCancelledLocalRuns(alreadyTerminal ? [] : cancelledRunIds, true);
    state.banner = alreadyTerminal && cancelledRunIds.length === 0
      ? { kind: 'info', text: (t) => t.cancelRunAlreadyEndedBanner }
      : { kind: 'info', text: (t) => t.cancelRunSuccessBanner(cancelledRunIds.length || 1) };
  }

  async function handleCancelAllRuns(): Promise<void> {
    if (!state.connected || cancelAllPending) return;
    cancelAllPending = true;
    render();
    try {
      const res = await callTool<CancelRunResult>('bots_cancel_run', { all: true });
      applyCancelResult(res.cancelledRunIds, Boolean(res.alreadyTerminal));
      await refreshActiveRunsView();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      state.banner = { kind: 'error', text: (t) => t.cancelRunFailedBanner(msg) };
    } finally {
      cancelAllPending = false;
      if (!tornDown) render();
    }
  }

  function clearBannerTimer(): void {
    if (bannerTimer !== undefined) {
      clearTimeout(bannerTimer);
      bannerTimer = undefined;
    }
  }

  function syncBannerTimer(): void {
    if (tornDown || !state.banner || state.standalone || bannerPaused) {
      clearBannerTimer();
      if (!state.banner) bannerTimerTarget = undefined;
      return;
    }
    if (bannerTimer !== undefined && bannerTimerTarget === state.banner) {
      return;
    }
    clearBannerTimer();
    const target = state.banner;
    bannerTimerTarget = target;
    const delayMs = target.kind === 'error' ? BANNER_ERROR_AUTO_DISMISS_MS : BANNER_AUTO_DISMISS_MS;
    bannerTimer = setTimeout(() => {
      bannerTimer = undefined;
      bannerTimerTarget = undefined;
      if (!tornDown && state.banner === target) {
        state.banner = undefined;
        render();
      }
    }, delayMs);
    (bannerTimer as { unref?: () => void } | undefined)?.unref?.();
  }

  async function tryHotSwapUi(
    expectedBuildId: string,
    successBanner: NonNullable<ManagerState['banner']>,
    canCommit?: () => boolean,
  ): Promise<boolean> {
    if (!doc.head || !doc.body || typeof doc.querySelector !== 'function' || typeof doc.createElement !== 'function') {
      return false;
    }
    try {
      const first = await callTool<UiChunkResponse>('bots_read_ui_chunk', { chunkIndex: 0 });
      if (
        !first ||
        first.uiBuildId !== expectedBuildId ||
        !Number.isInteger(first.totalChunks) ||
        first.totalChunks < 1 ||
        first.totalChunks > MAX_UI_CHUNKS ||
        first.chunkIndex !== 0 ||
        typeof first.chunk !== 'string'
      ) {
        return false;
      }
      const chunks: string[] = [first.chunk];
      for (let idx = 1; idx < first.totalChunks; idx += 1) {
        const next = await callTool<UiChunkResponse>('bots_read_ui_chunk', { chunkIndex: idx });
        if (!next || next.uiBuildId !== expectedBuildId || next.chunkIndex !== idx || typeof next.chunk !== 'string') {
          return false;
        }
        chunks.push(next.chunk);
      }
      const assets = extractHotSwapAssets(chunks.join(''), expectedBuildId);
      if (!assets || tornDown || (canCommit && !canCommit())) return false;

      const metaEl = doc.querySelector('meta[name="zerogrok-ui-build"]');
      const prevBuildContent = metaEl?.getAttribute('content') ?? null;
      const styleEl = (doc.head as { querySelector?: (sel: string) => Element | null } | undefined)?.querySelector?.('style')
        ?? doc.querySelector('style');
      const prevStyleText = styleEl ? styleEl.textContent : null;

      const g = globalThis as { __ZEROGROK_HOT_SWAP__?: HotSwapPayload };
      disposeInstance();

      metaEl?.setAttribute('content', expectedBuildId);
      if (styleEl) {
        styleEl.textContent = assets.styleText;
      }
      g.__ZEROGROK_HOT_SWAP__ = {
        bridge,
        view: state.view,
        locale: state.locale,
        theme: state.theme,
        banner: successBanner,
      };

      const prevScript = doc.querySelector('script') as (HTMLScriptElement & { getAttribute?: (k: string) => string | null }) | null;
      const scriptNonce = prevScript?.nonce || prevScript?.getAttribute?.('nonce') || '';
      const nextScript = doc.createElement('script');
      if (scriptNonce) {
        nextScript.nonce = scriptNonce;
        nextScript.setAttribute('nonce', scriptNonce);
      }
      nextScript.textContent = assets.scriptText;
      doc.body.appendChild(nextScript);

      if (!g.__ZEROGROK_HOT_SWAP__) {
        return true;
      }

      // Roll back if CSP blocked inline script execution or new bundle failed to boot.
      delete g.__ZEROGROK_HOT_SWAP__;
      (nextScript as { remove?: () => void }).remove?.();
      if (metaEl && prevBuildContent !== null) {
        metaEl.setAttribute('content', prevBuildContent);
      }
      if (styleEl && prevStyleText !== null) {
        styleEl.textContent = prevStyleText;
      }
      tornDown = false;
      attachDocListeners();
      flowResizeObserver?.observe(root);
      render();
      return false;
    } catch {
      return false;
    }
  }

  async function handleReload(): Promise<void> {
    await runControl('reload', async () => {
      stopHostConversationWatch();
      const result = await callTool<ReloadResult>('bots_reload', {});
      state.uiBuildId = result.uiBuildId;
      historyCapability = undefined;
      eventsCapability = 'unknown';
      hostConvWatchSupported = false;
      hostConvIdWatchSupported = true;
      lastSeenHostConvSeq = 0;
      lastSeenHostConvId = '';
      lastHandledHostConvSeq = 0;
      missingScopedRootId = null;
      catalogEpoch += 1;
      state.agentCatalogs = {};
      state.agentCatalogLoading = {};
      state.agentCatalogRefreshErrors = {};
      const reloadWarnings = [
        ...(result.cancellationWarnings ?? []),
        ...(result.notificationWarnings ?? []),
      ];
      const successBanner: NonNullable<ManagerState['banner']> = {
        kind: reloadWarnings.length ? 'warn' : 'info',
        text: (t) => t.reloadSuccessBanner(result.buildId, result.cancelledRunsCount, reloadWarnings),
      };
      if (frameUiBuildId && result.uiBuildId && frameUiBuildId !== result.uiBuildId) {
        const swapped = await tryHotSwapUi(result.uiBuildId, successBanner);
        if (swapped) return;
        autoHotSwapAttemptedBuildId = result.uiBuildId;
      }
      const refreshed = await Promise.allSettled([
        loadBots(), loadHealth(), loadRuns(),
        ...(state.view === 'live' ? [refreshLive()] : []),
      ]);
      const warnings = [
        ...reloadWarnings,
        ...refreshed.flatMap((item) => item.status === 'rejected' ? [String(item.reason)] : []),
      ];
      state.banner = {
        kind: warnings.length ? 'warn' : 'info',
        text: (t) => t.reloadSuccessBanner(result.buildId, result.cancelledRunsCount, warnings),
      };
    }, (t, message) => t.reloadFailedBanner(message));
  }

  async function handleCancelRun(runId: string, cascade: boolean): Promise<void> {
    if (!state.connected || state.runActionPending[runId]) return;
    state.runActionPending[runId] = 'cancel';
    render();
    try {
      const res = await callTool<CancelRunResult>('bots_cancel_run', { runId, cascade });
      applyCancelResult(res.cancelledRunIds, Boolean(res.alreadyTerminal));
      await refreshActiveRunsView();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      state.banner = { kind: 'error', text: (t) => t.cancelRunFailedBanner(msg) };
    } finally {
      delete state.runActionPending[runId];
      render();
    }
  }

  async function handleCancelActiveTree(tree: ProjectRunTree): Promise<void> {
    if (!parseConversationGroupId(tree.rootRunId)) {
      await handleCancelRun(tree.rootRunId, true);
      return;
    }
    const liveRunningRoots = Array.from(
      new Set(
        state.liveRuns
          .filter((run) => run.status === 'running')
          .map((run) => run.rootRunId ?? run.runId),
      ),
    );
    const runningRoots = liveRunningRoots.length > 0 ? liveRunningRoots : (tree.rootRunIds ?? []);
    if (runningRoots.length === 0) return;
    if (!state.connected || state.runActionPending[tree.rootRunId]) return;
    state.runActionPending[tree.rootRunId] = 'cancel';
    render();
    try {
      const cancelledIds = new Set<string>();
      let allAlreadyTerminal = true;
      for (const rootId of runningRoots) {
        const res = await callTool<CancelRunResult>('bots_cancel_run', { runId: rootId, cascade: true });
        if (!res.alreadyTerminal) allAlreadyTerminal = false;
        for (const id of res.cancelledRunIds) cancelledIds.add(id);
      }
      applyCancelResult(Array.from(cancelledIds), allAlreadyTerminal);
      await refreshActiveRunsView();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      state.banner = { kind: 'error', text: (t) => t.cancelRunFailedBanner(msg) };
    } finally {
      delete state.runActionPending[tree.rootRunId];
      render();
    }
  }

  async function handleRetryRun(runId: string): Promise<void> {
    if (!state.connected || state.runActionPending[runId]) return;
    state.runActionPending[runId] = 'retry';
    render();
    try {
      const res = await callTool<BotDispatchResult & { retriedFromRunId?: string }>('bots_retry_run', {
        runId,
        waitMs: 0,
      }, true);
      state.banner = {
        kind: 'info',
        text: (t) => t.retryRunSuccessBanner(res.botId, res.runId.slice(0, 8)),
      };
      if (state.view === 'live') await refreshLive().catch(() => {});
      else await loadRuns().catch(() => {});
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      state.banner = { kind: 'error', text: (t) => t.retryRunFailedBanner(msg) };
    } finally {
      delete state.runActionPending[runId];
      render();
    }
  }

  async function handleHotSwapSlot(run: BotRunRecord): Promise<void> {
    if (!state.connected || hotSwapPending || !run.slotId) return;
    hotSwapPending = true;
    repaintLive(0, false, false, false);
    try {
      const targetBotId = hotSwapBotId.trim() || run.botId;
      const revisedTask = hotSwapTask.trim();
      const res = await callTool<HotSwapSlotResult>(
        'hot_swap_slot',
        {
          slotId: run.slotId,
          runId: run.runId,
          newBotId: targetBotId,
          ...(revisedTask ? { revisedTask } : {}),
          reason: 'ui_topology_hot_swap',
          waitMs: 0,
        },
        true,
      );
      if ('code' in res && !('newRunId' in res)) {
        const errPayload = res as unknown as { error?: string };
        throw new Error(errPayload.error || 'Hot-swap rejected');
      }
      hotSwapOpenForRunId = null;
      hotSwapTask = '';
      selectedLiveRunId = res.newRunId;
      streamFilterRunId = res.newRunId;
      state.banner = {
        kind: 'info',
        text: (t) => t.hotSwapSuccessBanner(res.slotId, res.epoch, res.botId),
      };
      await refreshLive().catch(() => {});
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      state.banner = { kind: 'error', text: (t) => t.hotSwapFailedBanner(msg) };
    } finally {
      hotSwapPending = false;
      render();
    }
  }

  async function handleDiagnose(runGc: boolean): Promise<void> {
    if (!state.connected || state.diagnosing || state.gcRunning) return;
    if (runGc) state.gcRunning = true;
    else state.diagnosing = true;
    render();
    try {
      const report = await callTool<DiagnosticsReport>('bots_diagnose', { runGc });
      state.diagnostics = report;
      if (runGc) {
        const totalRemoved = report.gc.removedOutputs + report.gc.removedEvents + report.gc.removedHookStates;
        state.banner = {
          kind: 'info',
          text: (t) => t.diagnoseGcDoneBanner(totalRemoved, report.gc.freedBytes),
        };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      state.banner = { kind: 'error', text: (t) => t.diagnoseFailedBanner(msg) };
    } finally {
      state.diagnosing = false;
      state.gcRunning = false;
      render();
    }
  }

  function openSettingsDrawer(): void {
    if (state.form && !state.form.submitting) {
      state.form = null;
      state.agentCatalogRefreshErrors = {};
    }
    if (state.pluginSettings) {
      syncDraftFromPluginSettings(state.pluginSettings);
    }
    state.settingsFeedback = undefined;
    state.settingsOpen = true;
    settingsReturnFocus = true;
    render();
    if (state.connected && !state.legacyMcpServer && !state.diagnosing && !state.gcRunning) {
      void handleDiagnose(false);
    }
  }

  function closeSettingsDrawer(): void {
    if (!state.settingsOpen) return;
    state.settingsOpen = false;
    state.settingsFeedback = undefined;
    render();
  }

  async function persistSettingsPatch(patch: {
    theme?: UiTheme;
    locale?: UiLocale;
    autoUpdate?: boolean;
    maxConcurrentPerBot?: number;
    maxConcurrentGlobal?: number;
    maxConcurrentPerEngine?: number;
    maxRunsRetained?: number;
  }): Promise<{
    theme: UiTheme;
    locale?: UiLocale;
    pluginSettings: ResolvedPluginSettings;
    updateStatus: PluginUpdateStatus;
  }> {
    const res = await callTool<{
      theme: UiTheme;
      locale?: UiLocale;
      pluginSettings: ResolvedPluginSettings;
      updateStatus: PluginUpdateStatus;
    }>('bots_update_settings', patch);
    if (res.pluginSettings) {
      state.pluginSettings = res.pluginSettings;
      syncDraftFromPluginSettings(res.pluginSettings);
    }
    if (res.updateStatus) state.updateStatus = res.updateStatus;
    return res;
  }

  async function handleSetTheme(next: UiTheme): Promise<void> {
    state.theme = next;
    state.userThemeSet = true;
    state.settingsFeedback = undefined;
    applyThemePreference(doc, next, lastHostContext?.theme);
    render();
    if (!state.connected || state.legacyMcpServer) return;
    try {
      await persistSettingsPatch({ theme: next });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isMissingManagementToolError(msg)) {
        state.legacyMcpServer = true;
      } else {
        state.settingsFeedback = { kind: 'error', text: (t) => t.settings.settingsSaveFailedBanner(msg) };
      }
    }
    render();
  }

  async function handleToggleAutoUpdate(): Promise<void> {
    if (!state.connected || state.legacyMcpServer || state.settingsSaving) return;
    const next = !(state.pluginSettings?.autoUpdate ?? state.updateStatus?.autoUpdate ?? false);
    state.settingsSaving = true;
    state.settingsFeedback = undefined;
    render();
    try {
      await persistSettingsPatch({ autoUpdate: next });
      state.settingsFeedback = { kind: 'info', text: (t) => t.settings.settingsSavedBanner };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      state.settingsFeedback = { kind: 'error', text: (t) => t.settings.settingsSaveFailedBanner(msg) };
    } finally {
      state.settingsSaving = false;
      render();
    }
  }

  async function handleCheckUpdate(): Promise<void> {
    if (!state.connected || state.legacyMcpServer || state.updateBusy) return;
    state.updateBusy = true;
    state.settingsFeedback = undefined;
    render();
    try {
      const status = await callTool<PluginUpdateStatus>('bots_check_update', {});
      state.updateStatus = status;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      state.settingsFeedback = { kind: 'error', text: (t) => t.settings.settingsSaveFailedBanner(msg) };
    } finally {
      state.updateBusy = false;
      render();
    }
  }

  async function handleInstallUpdate(forceWhileBusy: boolean): Promise<void> {
    if (!state.connected || state.legacyMcpServer || state.updateBusy) return;
    state.updateBusy = true;
    state.settingsFeedback = undefined;
    render();
    try {
      const status = await callTool<PluginUpdateStatus>('bots_install_update', { forceWhileBusy });
      state.updateStatus = status;
      state.pluginVersion = status.currentVersion;
      if (status.reloadRequired) {
        state.settingsOpen = false;
        state.updateBusy = false;
        await handleReload();
        return;
      }
      if (status.error) {
        state.settingsFeedback = { kind: 'error', text: status.error };
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      state.settingsFeedback = { kind: 'error', text: (t) => t.settings.settingsSaveFailedBanner(msg) };
    } finally {
      state.updateBusy = false;
      render();
    }
  }

  async function handleSaveLimits(): Promise<void> {
    if (!state.connected || state.legacyMcpServer || state.settingsSaving) return;
    const parseIntInput = (raw: string, min: number, max: number): number | null => {
      const trimmed = raw.trim();
      if (!/^\d+$/.test(trimmed)) return null;
      const n = Number(trimmed);
      return Number.isSafeInteger(n) && n >= min && n <= max ? n : null;
    };
    const perBot = parseIntInput(state.settingsDraft.maxConcurrentPerBot, 1, MAX_CONCURRENT_PER_BOT_LIMIT);
    const global = parseIntInput(state.settingsDraft.maxConcurrentGlobal, 1, MAX_CONCURRENT_GLOBAL_LIMIT);
    const perEngine = parseIntInput(state.settingsDraft.maxConcurrentPerEngine, 1, MAX_CONCURRENT_ENGINE_LIMIT);
    const maxRuns = parseIntInput(state.settingsDraft.maxRunsRetained, MIN_RUNS_RETAINED, MAX_RUNS_RETAINED);
    if (perBot === null || global === null || perEngine === null || maxRuns === null) {
      state.settingsFeedback = { kind: 'error', text: (t) => t.settings.limitsInvalidError };
      render();
      return;
    }
    state.settingsSaving = true;
    state.settingsFeedback = undefined;
    render();
    try {
      await persistSettingsPatch({
        maxConcurrentPerBot: perBot,
        maxConcurrentGlobal: global,
        maxConcurrentPerEngine: perEngine,
        maxRunsRetained: maxRuns,
      });
      state.settingsFeedback = { kind: 'info', text: (t) => t.settings.limitsSavedBanner };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      state.settingsFeedback = { kind: 'error', text: (t) => t.settings.settingsSaveFailedBanner(msg) };
    } finally {
      state.settingsSaving = false;
      render();
    }
  }

  async function handleCleanCacheFromSettings(): Promise<void> {
    if (!state.connected || state.legacyMcpServer || state.gcRunning || state.diagnosing) return;
    state.gcRunning = true;
    state.settingsFeedback = undefined;
    render();
    try {
      const report = await callTool<DiagnosticsReport>('bots_diagnose', { runGc: true });
      state.diagnostics = report;
      const totalRemoved = report.gc.removedOutputs + report.gc.removedEvents + report.gc.removedHookStates;
      const freedText = formatByteSize(report.gc.freedBytes);
      state.settingsFeedback = {
        kind: 'info',
        text: (t) => t.settings.cacheCleanedBanner(totalRemoved, freedText),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      state.settingsFeedback = { kind: 'error', text: (t) => t.diagnoseFailedBanner(msg) };
    } finally {
      state.gcRunning = false;
      render();
    }
  }

  async function handleCopyDiagnostics(): Promise<void> {
    if (!state.diagnostics) return;
    const text = JSON.stringify(state.diagnostics, null, 2);
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(text);
        state.banner = { kind: 'info', text: (t) => t.diagnoseCopiedBanner };
      } else {
        state.banner = { kind: 'warn', text: (t) => t.diagnoseCopyFailedBanner };
      }
    } catch {
      state.banner = { kind: 'warn', text: (t) => t.diagnoseCopyFailedBanner };
    }
    render();
  }

  async function handleLoadFullOutput(runId: string): Promise<void> {
    if (!state.connected || state.fullOutputLoading[runId]) return;
    state.fullOutputLoading[runId] = true;
    if (state.view === 'live') repaintLive(0, false, false, false);
    else render();
    try {
      const payload = await callTool<HistoryPayload>('bots_run_history', {
        runId,
        includeFullOutput: true,
      });
      const target = payload.runs?.find((r) => r.runId === runId) ?? payload.runs?.[0];
      if (target) {
        state.fullOutputByRun[runId] = target.output;
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      state.banner = { kind: 'error', text: (t) => t.loadFullOutputFailedBanner(msg) };
    } finally {
      delete state.fullOutputLoading[runId];
      if (state.view === 'live') repaintLive(0, false, false, false);
      else render();
    }
  }

  async function handleConfirmDelete(botId: string): Promise<void> {
    if (!state.connected || controlsBusy()) return;
    deletingBot = true;
    try {
      await callTool<{ deleted: boolean; id: string }>('bots_delete', { id: botId });
      ++rosterRequest;
      state.bots = state.bots.filter((b) => b.id !== botId);
      state.confirmDeleteId = null;
      if (state.form?.originalId === botId) state.form = null;
      if (state.test?.botId === botId) {
        cancelTestPolling();
        state.test = null;
      }
      if (state.runsBotFilter === botId) {
        state.runsBotFilter = '';
        state.runsLoaded = false;
      }
      state.banner = { kind: 'info', text: (t) => t.botDeletedBanner(botId) };
    } catch (err) {
      state.banner = { kind: 'error', text: err instanceof Error ? err.message : String(err) };
    }
    deletingBot = false;
    render();
  }

  async function handleFormSubmit(): Promise<void> {
    const form = state.form;
    if (!form || controlsBusy()) return;

    const name = form.name.trim();
    const id = form.id.trim();
    const routingPrompt = form.routingPrompt.trim();
    const systemPrompt = form.systemPrompt.trim();
    const model = form.model.trim();
    const contextWindow = form.contextWindow.trim();
    const reasoningEffort = form.reasoningEffort.trim();
    const speedMode = form.speedMode.trim();
    const timeoutRaw = form.timeoutMs.trim();
    const idleTimeoutRaw = form.idleTimeoutMs.trim();
    const allowedPeersRaw = form.allowedPeerIds.trim();
    const cliCommand = form.cliCommand.trim();
    const maxTokensRaw = form.maxTotalTokens.trim();
    const parsedArgs = parseExtraArgsInput(form.extraArgs);

    if (!name) {
      form.error = (t) => t.errNameRequired;
      render();
      return;
    }
    if (name.length > 100) {
      form.error = (t) => t.errNameTooLong;
      render();
      return;
    }
    if (form.mode === 'create' && id && (!BOT_ID_PATTERN.test(id) || id.length > 64)) {
      form.error = (t) => t.errBotIdInvalid;
      render();
      return;
    }
    if (!routingPrompt) {
      form.error = (t) => t.errRoutingRequired;
      render();
      return;
    }
    if (routingPrompt.length > 10_000) {
      form.error = (t) => t.errRoutingTooLong;
      render();
      return;
    }
    let timeoutMs: number | undefined;
    if (timeoutRaw) {
      const n = Number(timeoutRaw);
      if (!Number.isInteger(n) || (n !== 0 && (n < MIN_TIMEOUT_MS || n > MAX_TIMEOUT_MS))) {
        form.error = (t) => t.errTimeoutRange(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
        render();
        return;
      }
      timeoutMs = n;
    }
    let maxTotalTokens: number | undefined;
    if (maxTokensRaw) {
      const n = Number(maxTokensRaw);
      if (!Number.isInteger(n) || n <= 0 || n > 1_000_000_000) {
        form.error = (t) => t.errMaxTotalTokensInvalid;
        render();
        return;
      }
      maxTotalTokens = n;
    }
    let idleTimeoutMs: number | undefined;
    if (idleTimeoutRaw) {
      const n = Number(idleTimeoutRaw);
      if (!Number.isInteger(n) || (n !== 0 && (n < MIN_TIMEOUT_MS || n > MAX_TIMEOUT_MS))) {
        form.error = (t) => t.errIdleTimeoutRange(MIN_TIMEOUT_MS, MAX_TIMEOUT_MS);
        render();
        return;
      }
      idleTimeoutMs = n;
    }
    const parsedAllowedPeers: string[] = [];
    if (allowedPeersRaw) {
      const selfId = form.mode === 'edit' ? (form.originalId ?? id) : (id || slugifyPreview(name));
      for (const token of allowedPeersRaw.split(/[,，\s]+/).map((s) => s.trim()).filter(Boolean)) {
        if (!BOT_ID_PATTERN.test(token) || token.length > 64) {
          form.error = (t) => t.errAllowedPeersInvalid(token);
          render();
          return;
        }
        if (selfId && token === selfId) {
          form.error = (t) => t.errAllowedPeersSelf;
          render();
          return;
        }
        if (!parsedAllowedPeers.includes(token)) parsedAllowedPeers.push(token);
      }
    }
    if (parsedArgs.errorCode) {
      const code = parsedArgs.errorCode;
      form.error = (t) => t.extraArgsErrors[code](MAX_EXTRA_ARGS);
      render();
      return;
    }
    if (parsedArgs.error) {
      form.error = parsedArgs.error;
      render();
      return;
    }

    if (!state.connected) {
      form.error = (t) => t.errNotConnected;
      render();
      return;
    }

    const normalizedExtraModels: BotModelProfile[] = [];
    const primaryProfile = normalizeModelProfile({
      agent: form.agent,
      model,
      contextWindow,
      reasoningEffort,
      speedMode,
    });
    const seenProfileKeys = new Set<string>([modelProfileKey(primaryProfile)]);
    for (const row of form.extraModels) {
      const normalized = normalizeModelProfile({
        agent: row.agent,
        model: row.model,
        contextWindow: row.contextWindow,
        reasoningEffort: row.reasoningEffort,
        speedMode: row.speedMode,
      });
      const key = modelProfileKey(normalized);
      if (seenProfileKeys.has(key)) {
        const label = formatModelProfileLabel(normalized);
        form.error = (t) => t.errDuplicateExtraModel(label);
        render();
        return;
      }
      seenProfileKeys.add(key);
      normalizedExtraModels.push(normalized);
    }

    form.error = undefined;
    form.submitting = true;
    render();

    try {
      if (form.mode === 'create') {
        const payload: Record<string, unknown> = {
          name,
          agent: form.agent,
          permissionMode: form.permissionMode,
          routingPrompt,
          enabled: form.enabled,
        };
        if (id) payload.id = id;
        if (model) payload.model = model;
        if (contextWindow) payload.contextWindow = contextWindow;
        if (reasoningEffort) payload.reasoningEffort = reasoningEffort;
        if (speedMode) payload.speedMode = speedMode;
        if (normalizedExtraModels.length > 0) payload.extraModels = normalizedExtraModels;
        if (systemPrompt) payload.systemPrompt = systemPrompt;
        if (timeoutMs !== undefined) payload.timeoutMs = timeoutMs;
        if (idleTimeoutMs !== undefined) payload.idleTimeoutMs = idleTimeoutMs;
        if (parsedAllowedPeers.length > 0) payload.allowedPeerIds = parsedAllowedPeers;
        if (parsedArgs.args.length > 0) payload.extraArgs = parsedArgs.args;
        if (cliCommand) payload.cliCommand = cliCommand;
        if (maxTotalTokens !== undefined) payload.maxTotalTokens = maxTotalTokens;

        const res = await callTool<{ bot: BotConfig }>('bots_create', payload);
        ++rosterRequest;
        state.bots = [...state.bots, res.bot];
        state.form = null;
        state.banner = { kind: 'info', text: (t) => t.botCreatedBanner(res.bot.name, res.bot.id) };
      } else {
        const targetId = form.originalId ?? id;
        const origBot = state.bots.find((b) => b.id === targetId);
        const includeIdle = Boolean(form.idleTimeoutTouched || origBot?.idleTimeoutMs !== undefined || idleTimeoutMs !== undefined);
        const includePeers = Boolean(form.allowedPeersTouched || origBot?.allowedPeerIds !== undefined || parsedAllowedPeers.length > 0);
        const includeExtraModels = Boolean(
          form.extraModelsTouched || (origBot?.extraModels?.length ?? 0) > 0 || normalizedExtraModels.length > 0,
        );
        const payload: Record<string, unknown> = {
          id: targetId,
          name,
          agent: form.agent,
          permissionMode: form.permissionMode,
          routingPrompt,
          ...(form.enabledTouched ? { enabled: form.enabled } : {}),
          model: model ? model : null,
          contextWindow: contextWindow ? contextWindow : null,
          reasoningEffort: reasoningEffort ? reasoningEffort : null,
          speedMode: speedMode ? speedMode : null,
          ...(includeExtraModels
            ? { extraModels: normalizedExtraModels.length > 0 ? normalizedExtraModels : null }
            : {}),
          systemPrompt: systemPrompt ? systemPrompt : null,
          timeoutMs: timeoutMs !== undefined ? timeoutMs : null,
          ...(includeIdle ? { idleTimeoutMs: idleTimeoutMs !== undefined ? idleTimeoutMs : null } : {}),
          ...(includePeers ? { allowedPeerIds: parsedAllowedPeers.length > 0 ? parsedAllowedPeers : null } : {}),
          extraArgs: parsedArgs.args.length > 0 ? parsedArgs.args : null,
          cliCommand: cliCommand ? cliCommand : null,
          maxTotalTokens: maxTotalTokens !== undefined ? maxTotalTokens : null,
        };
        const res = await callTool<{ bot: BotConfig }>('bots_update', payload);
        ++rosterRequest;
        state.bots = state.bots.map((b) => (b.id === targetId ? res.bot : b));
        state.form = null;
        state.banner = { kind: 'info', text: (t) => t.botUpdatedBanner(res.bot.name) };
      }
    } catch (err) {
      form.error = err instanceof Error ? err.message : String(err);
      form.submitting = false;
    }
    render();
  }

  async function handleTestSubmit(): Promise<void> {
    const test = state.test;
    if (!test || test.running || pluginPaused() || controlsPending === 'reload') return;
    const task = test.task.trim();
    if (!test.botId) {
      test.error = (t) => t.testErrSelectBot;
      render();
      return;
    }
    if (!task) {
      test.error = (t) => t.testErrTaskRequired;
      render();
      return;
    }
    if (!state.connected) {
      test.error = (t) => t.errNotConnected;
      render();
      return;
    }

    cancelTestPolling();
    const controller = new AbortController();
    testPollController = controller;
    const renderBotsOnly = () => {
      if (!tornDown && state.view === 'bots') {
        render();
      }
    };

    test.error = undefined;
    test.running = true;
    test.result = undefined;
    test.multiModelResult = undefined;
    renderBotsOnly();

    try {
      const payload: Record<string, unknown> = {
        botId: test.botId,
        task,
      };
      if (test.cwd.trim()) payload.cwd = test.cwd.trim();
      if (test.multiModel) payload.multiModel = true;
      const rawRes = await callTool<BotDispatchResult | MultiModelDispatchResult>(
        'bots_test_dispatch',
        payload,
        true,
        controller.signal,
      );
      if (tornDown || controller.signal.aborted || state.test !== test) return;
      if ('multiModel' in rawRes && rawRes.multiModel === true) {
        let mmState: MultiModelDispatchResult = rawRes;
        test.multiModelResult = mmState;
        renderBotsOnly();
        if (mmState.status === 'running' && mmState.runIds.length > 0) {
          for (let poll = 0; poll < 450; poll += 1) {
            if (tornDown || controller.signal.aborted || state.test !== test) return;
            const firstRunning = mmState.runs.find((r) => r.status === 'running');
            if (!firstRunning) break;
            // Long-poll an active child runId first (queryRunsPayload only waits when runId is specified).
            await callTool<{ runs: EnrichedRunRecord[] }>(
              'bots_run_history',
              { runId: firstRunning.runId, waitMs: 4_000 },
              false,
              controller.signal,
            );
            if (tornDown || controller.signal.aborted || state.test !== test) return;
            const hist = await callTool<{ runs: EnrichedRunRecord[] }>(
              'bots_run_history',
              { rootRunId: mmState.multiModelGroupId },
              false,
              controller.signal,
            );
            if (tornDown || controller.signal.aborted || state.test !== test) return;
            let progressed = false;
            if (Array.isArray(hist.runs) && hist.runs.length > 0) {
              const byId = new Map(hist.runs.map((r) => [r.runId, r]));
              const resolveLatest = (startId: string): EnrichedRunRecord | undefined => {
                let cur = byId.get(startId);
                const seen = new Set<string>();
                while (cur?.supersededByRunId && !seen.has(cur.runId)) {
                  seen.add(cur.runId);
                  const next = byId.get(cur.supersededByRunId);
                  if (!next) break;
                  cur = next;
                }
                return cur;
              };
              const nextRuns = mmState.runs.map((item) => {
                const live = resolveLatest(item.runId);
                if (!live) return item;
                if (
                  live.runId !== item.runId ||
                  live.status !== item.status ||
                  live.diffPatchPath !== item.diffPatchPath ||
                  live.error !== item.error
                ) {
                  progressed = true;
                }
                return {
                  runId: live.runId,
                  botId: live.botId,
                  agent: live.agent,
                  ...(live.telemetry?.requestedModel ? { model: live.telemetry.requestedModel } : item.model ? { model: item.model } : {}),
                  modelProfileKey: live.modelProfileKey ?? item.modelProfileKey,
                  permissionMode: live.permissionMode,
                  status: live.status,
                  exitCode: live.exitCode,
                  output: live.output || live.error || '',
                  durationMs: live.durationMs ?? item.durationMs,
                  ...(live.handoff ? { handoff: live.handoff } : {}),
                  ...(live.failureReport ? { failureReport: live.failureReport } : {}),
                  ...(live.mergeStatus ? { mergeStatus: live.mergeStatus } : {}),
                  ...(live.diffPatchPath ? { diffPatchPath: live.diffPatchPath } : {}),
                  ...(live.changedFiles ? { changedFiles: live.changedFiles } : {}),
                  ...(live.error ? { error: live.error } : {}),
                };
              });
              const stillRunning = nextRuns.some((r) => r.status === 'running');
              mmState = {
                ...mmState,
                runs: nextRuns,
                runIds: nextRuns.map((r) => r.runId),
                status: stillRunning
                  ? 'running'
                  : nextRuns.every((r) => r.status === 'completed')
                    ? 'completed'
                    : nextRuns.every((r) => r.status === 'denied')
                      ? 'denied'
                      : nextRuns.every((r) => r.status === 'timeout')
                        ? 'timeout'
                        : nextRuns.every((r) => r.status === 'cancelled')
                          ? 'cancelled'
                          : 'failed',
              };
              test.multiModelResult = mmState;
              if (!stillRunning) break;
              renderBotsOnly();
            }
            if (!progressed) {
              await new Promise<void>((resolve) => {
                const onAbort = () => {
                  clearTimeout(timer);
                  resolve();
                };
                const timer = setTimeout(() => {
                  controller.signal.removeEventListener('abort', onAbort);
                  resolve();
                }, 400);
                controller.signal.addEventListener('abort', onAbort, { once: true });
              });
            }
          }
        }
      } else {
        let current = rawRes as BotDispatchResult;
        if (!current.runId) throw new Error(current.error ?? getMessages(state.locale).toolFailedBanner);
        test.result = current;
        renderBotsOnly();

        for (let poll = 0; current.status === 'running' && poll < 450; poll += 1) {
          if (tornDown || controller.signal.aborted || state.test !== test) return;
          const hist = await callTool<{ runs: EnrichedRunRecord[] }>(
            'bots_run_history',
            {
              runId: current.runId,
              waitMs: 4_000,
            },
            false,
            controller.signal,
          );
          if (tornDown || controller.signal.aborted || state.test !== test) return;
          const run = Array.isArray(hist.runs) ? hist.runs[0] : undefined;
          if (!run) break;
          current = {
            runId: run.runId,
            botId: run.botId,
            agent: run.agent,
            permissionMode: run.permissionMode,
            executedBy: 'external_cli',
            status: run.status,
            exitCode: run.exitCode,
            output: run.output || run.error || current.output,
            durationMs: run.durationMs ?? current.durationMs,
            enforcementNote: run.enforcementNote ?? current.enforcementNote,
            ...(run.pid !== undefined ? { pid: run.pid } : {}),
            ...(run.alive !== undefined ? { alive: run.alive } : {}),
            ...(run.lastActivityAt !== undefined ? { lastActivityAt: run.lastActivityAt } : {}),
            ...(run.idleMs !== undefined ? { idleMs: run.idleMs } : {}),
            ...(run.lastProgress !== undefined ? { lastProgress: run.lastProgress } : {}),
            ...(run.recentStderr !== undefined ? { recentStderr: run.recentStderr } : {}),
          };
          test.result = current;
          if (run.status !== 'running' || run.alive === false) break;
          renderBotsOnly();
        }
      }

      if (tornDown || controller.signal.aborted || state.test !== test) return;
      test.running = false;
      renderBotsOnly();
      await loadRuns().catch(() => {});
      if (!tornDown && !controller.signal.aborted && (state.view === 'bots' || state.view === 'runs')) {
        render();
      }
    } catch (err) {
      if (tornDown || controller.signal.aborted || isAbortError(err) || state.test !== test) {
        return;
      }
      test.error = err instanceof Error ? err.message : String(err);
      test.running = false;
      renderBotsOnly();
    } finally {
      if (testPollController === controller) {
        testPollController = null;
      }
    }
  }

  function renderForm(
    t: UiMessages,
    agentSummaries: Record<AgentType, AgentSummaryInfo>,
    permDescriptions: Record<PermissionMode, { label: string; summary: string }>,
  ): HTMLElement {
    const form = state.form!;
    const formEl = el('form', {
      className: 'bot-modal-form',
      'data-role': 'bot-form',
    });
    formEl.addEventListener('submit', (ev) => {
      ev.preventDefault();
      void handleFormSubmit();
    });

    const titleText = form.mode === 'create' ? t.formCreateTitle : t.formEditTitle(form.originalId ?? form.id);
    const closeBtn = el('button', {
      type: 'button',
      className: 'modal-close',
      'data-action': 'close-form',
      'aria-label': t.closeButton,
      title: t.closeButton,
      disabled: form.submitting,
    }, ['×']);
    closeBtn.addEventListener('click', closeBotForm);

    formEl.appendChild(el('header', { className: 'modal-header' }, [
      el('h1', { id: 'bot-form-title', className: 'panel-title modal-title' }, [titleText]),
      closeBtn,
    ]));

    const bodyEl = el('div', { className: 'modal-body' });

    if (form.error) {
      bodyEl.appendChild(
        el('div', { className: 'banner banner-error form-error', role: 'alert' }, [resolveText(form.error, t)]),
      );
    }

    const grid = el('div', { className: 'form-grid' });

    // Name
    const nameInput = el('input', {
      type: 'text',
      name: 'name',
      required: true,
      autofocus: animFlags.formEnter,
      placeholder: t.formNamePlaceholder,
    });
    nameInput.value = form.name;
    nameInput.addEventListener('input', () => {
      form.name = nameInput.value;
      if (form.mode === 'create' && !form.idTouched) {
        form.id = slugifyPreview(form.name);
        idInput.value = form.id;
      }
    });
    grid.appendChild(el('label', { className: 'field' }, [el('span', { className: 'field-label' }, [t.formNameLabel]), nameInput]));

    // ID slug
    const idInput = el('input', {
      type: 'text',
      name: 'id',
      placeholder: t.formIdPlaceholder,
      readonly: form.mode === 'edit',
    });
    idInput.value = form.id;
    idInput.readOnly = form.mode === 'edit';
    idInput.addEventListener('input', () => {
      if (form.mode === 'create') {
        form.id = idInput.value;
        form.idTouched = idInput.value.trim().length > 0;
      }
    });
    grid.appendChild(
      el('label', { className: 'field' }, [
        el('span', { className: 'field-label' }, [form.mode === 'edit' ? t.formIdImmutableLabel : t.formIdOptionalLabel]),
        idInput,
      ]),
    );

    // Agent
    const agentSelect = createCustomSelect({
      doc,
      registry: dropdownRegistry,
      name: 'agent',
      id: 'bot-form-agent',
      value: form.agent,
      options: AGENT_TYPES.map((agent) => ({
        value: agent,
        label: `${agentSummaries[agent].label} (${agentSummaries[agent].cli})`,
      })),
      onChange: (nextVal) => {
        form.agent = nextVal as AgentType;
        form.model = '';
        form.catalogModelKey = '';
        form.modelPickerOpen = false;
        form.modelSearchQuery = '';
        form.contextWindow = '';
        form.reasoningEffort = '';
        form.speedMode = '';
        formStructureRev += 1;
        delete state.agentCatalogRefreshErrors[form.agent];
        ensureAgentCatalog(form.agent);
        render();
      },
    });

    // Permission Mode
    let agentSummaryBox!: HTMLElement;
    let permSummaryBox!: HTMLElement;
    let syncFormPreflight!: () => void;

    const permSelect = createCustomSelect({
      doc,
      registry: dropdownRegistry,
      name: 'permissionMode',
      id: 'bot-form-permission',
      value: form.permissionMode,
      options: PERMISSION_MODES.map((mode) => ({
        value: mode,
        label: t.permissionOptionLabel(mode),
      })),
      onChange: (nextVal) => {
        form.permissionMode = nextVal as PermissionMode;
        agentSummaryBox.textContent = formatAgentHint(form.agent, form.permissionMode);
        permSummaryBox.textContent = permDescriptions[form.permissionMode].summary;
        syncFormPreflight();
      },
    });

    const formatAgentHint = (agent: AgentType, mode: PermissionMode): string =>
      `${agentSummaries[agent].summary} ${t.formModeHintPrefix(mode)} ${agentSummaries[agent].modes[mode]}`;

    agentSummaryBox = el('div', { className: 'hint-box agent-summary' }, [
      formatAgentHint(form.agent, form.permissionMode),
    ]);
    permSummaryBox = el('div', { className: 'hint-box permission-summary' }, [
      permDescriptions[form.permissionMode].summary,
    ]);

    const preflightHost = el('div', { className: 'form-preflight-host' });
    syncFormPreflight = (): void => {
      const peerIds = form.allowedPeerIds
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const warnings = collectBotPreflightWarnings({
        agent: form.agent,
        model: form.model || undefined,
        permissionMode: form.permissionMode,
        contextWindow: form.contextWindow || undefined,
        reasoningEffort: form.reasoningEffort || undefined,
        speedMode: form.speedMode || undefined,
        extraModels: form.extraModels.map((m) => ({
          agent: m.agent,
          ...(m.model.trim() ? { model: m.model.trim() } : {}),
          ...(m.contextWindow.trim() ? { contextWindow: m.contextWindow.trim() } : {}),
          ...(m.reasoningEffort.trim() ? { reasoningEffort: m.reasoningEffort.trim() } : {}),
          ...(m.speedMode.trim() ? { speedMode: m.speedMode.trim() } : {}),
        })),
        ...(peerIds.length > 0 ? { allowedPeerIds: peerIds } : {}),
      });
      if (warnings.length === 0) {
        preflightHost.replaceChildren();
        return;
      }
      preflightHost.replaceChildren(
        el('div', { className: 'hint-box hint-box-warn', 'data-role': 'form-preflight-warnings' }, [
          el('div', { className: 'preflight-title' }, [t.formPreflightWarnTitle]),
          el('ul', { className: 'diagnostics-issues' }, warnings.map((w) => el('li', {}, [w]))),
        ]),
      );
    };

    grid.appendChild(
      el('div', { className: 'field' }, [
        el('label', { className: 'field-label', for: 'bot-form-agent' }, [t.formAgentLabel]),
        agentSelect,
        agentSummaryBox,
      ]),
    );
    grid.appendChild(
      el('div', { className: 'field' }, [
        el('label', { className: 'field-label', for: 'bot-form-permission' }, [t.formPermissionLabel]),
        permSelect,
        permSummaryBox,
      ]),
    );

    // Model selector + editable full model ID + Timeout
    const catalog = state.agentCatalogs[form.agent];
    const isLoadingCatalog = Boolean(state.agentCatalogLoading[form.agent]);
    const selectedCatalogEntry = findCatalogModelEntry(catalog, form);
    const caps = getEffectiveModelCapabilities(catalog, selectedCatalogEntry, form);

    const modelHeaderRow = el('div', { className: 'field-label-row' }, [
      el('span', { className: 'field-label' }, [t.formModelLabel]),
    ]);
    if (state.connected) {
      const refreshModelsBtn = el(
        'button',
        {
          type: 'button',
          className: 'btn btn-xs btn-ghost',
          'data-action': 'refresh-agent-options',
          disabled: isLoadingCatalog,
        },
        [isLoadingCatalog ? t.formModelRefreshing : t.formModelRefreshButton],
      );
      refreshModelsBtn.addEventListener('click', () => {
        form.modelPickerOpen = false;
        form.modelSearchQuery = '';
        ensureAgentCatalog(form.agent, true);
      });
      modelHeaderRow.appendChild(refreshModelsBtn);
    }

    let modelPickerTriggerRef: HTMLElement | undefined;
    const selectModelValue = (picked: string): void => {
      form.modelPickerOpen = false;
      form.modelSearchQuery = '';
      modelSearchComposing = false;
      formStructureRev += 1;
      modelPickerTriggerRef?.focus?.({ preventScroll: true });
      if (picked === '') {
        form.catalogModelKey = '';
        form.model = '';
        form.contextWindow = '';
        form.reasoningEffort = '';
        form.speedMode = '';
        render();
        return;
      }
      const entry = catalog?.models.find((m) => m.id === picked);
      form.catalogModelKey = picked;
      if (entry) {
        const validContexts = entry.contextWindows ?? [];
        const validEfforts = entry.reasoningEfforts ?? [];
        const validSpeeds = entry.speedModes ?? [];
        if (form.contextWindow && !validContexts.some((c) => c.value === form.contextWindow)) {
          form.contextWindow = '';
        }
        if (form.reasoningEffort && !validEfforts.includes(form.reasoningEffort)) {
          form.reasoningEffort = '';
        }
        if (form.speedMode && !validSpeeds.some((s) => s.value === form.speedMode)) {
          form.speedMode = '';
        }
        if (entry.variantModelIds || entry.cursorParamMeta) {
          const resolved = resolveCursorModelSelection(
            entry,
            form.contextWindow,
            form.reasoningEffort,
            form.speedMode,
          );
          form.model = resolved.modelId;
          form.contextWindow = resolved.contextWindow;
          form.reasoningEffort = resolved.effort;
          form.speedMode = resolved.speed;
        } else {
          form.model = entry.id;
        }
      } else {
        form.model = picked;
      }
      render();
    };

    const modelStack = el('div', { className: 'model-control-stack' });
    if (catalog && catalog.models.length > 0) {
      const picker = el('div', { className: 'model-picker', 'data-role': 'model-picker' });
      const triggerText = selectedCatalogEntry
        ? selectedCatalogEntry.label
        : form.model.trim()
          ? form.model.trim()
          : t.formModelSelectDefault;

      const caretNode = el('span', { className: 'zg-select-caret', 'aria-hidden': 'true' });
      const chevron = createChevronSvg(doc);
      if (typeof chevron === 'string') caretNode.textContent = chevron;
      else caretNode.appendChild(chevron);
      const triggerBtn = el(
        'button',
        {
          type: 'button',
          className: 'model-picker-trigger',
          'data-action': 'toggle-model-picker',
          'aria-label': t.formModelPickerAriaLabel,
          'aria-haspopup': 'listbox',
          'aria-expanded': form.modelPickerOpen ? 'true' : 'false',
        },
        [
          el('span', { className: 'model-picker-trigger-text' }, [triggerText]),
          caretNode,
        ],
      );
      modelPickerTriggerRef = triggerBtn;
      const toggleModelPicker = (forceOpen?: boolean): void => {
        const nextOpen = forceOpen ?? !form.modelPickerOpen;
        if (nextOpen === form.modelPickerOpen) return;
        if (nextOpen) {
          dropdownRegistry.close(false);
        }
        form.modelPickerOpen = nextOpen;
        if (!form.modelPickerOpen) {
          form.modelSearchQuery = '';
          modelSearchComposing = false;
        }
        render();
        if (form.modelPickerOpen) {
          queueMicrotask(() => {
            const searchEl = root.querySelector?.('[data-role="model-search"]') as HTMLElement | null | undefined;
            searchEl?.focus?.();
          });
        }
      };
      triggerBtn.addEventListener('click', (ev) => {
        ev.preventDefault();
        ev.stopPropagation?.();
        toggleModelPicker();
      });
      triggerBtn.addEventListener('keydown', (ev) => {
        const key = (ev as KeyboardEvent).key;
        if (key === 'ArrowDown' || key === 'ArrowUp') {
          ev.preventDefault();
          toggleModelPicker(true);
        }
      });
      picker.appendChild(triggerBtn);

      if (form.modelPickerOpen) {
        const popover = el('div', {
          className: animFlags.popoverEnter ? 'model-picker-popover anim-popover-enter' : 'model-picker-popover',
          'data-role': 'model-picker-popover',
        });
        popover.addEventListener('pointerdown', (ev) => ev.stopPropagation?.());
        popover.addEventListener('pointerup', (ev) => ev.stopPropagation?.());
        popover.addEventListener('click', (ev) => ev.stopPropagation?.());
        const searchInput = el('input', {
          type: 'text',
          className: 'model-picker-search',
          name: 'modelSearch',
          'data-role': 'model-search',
          placeholder: t.formModelSearchPlaceholder,
          autocomplete: 'off',
        });
        searchInput.value = form.modelSearchQuery;

        const listEl = el('div', {
          className: 'model-picker-list',
          role: 'listbox',
          'data-role': 'model-picker-list',
        });

        let optionEntries: Array<{ value: string; btn: HTMLElement }> = [];
        let highlightedIdx = -1;
        const updatePickerHighlight = (): void => {
          optionEntries.forEach((entry, idx) => {
            const active = entry.btn.getAttribute('aria-selected') === 'true';
            entry.btn.className = [
              'model-picker-option',
              active ? 'active' : '',
              idx === highlightedIdx ? 'highlighted' : '',
            ]
              .filter(Boolean)
              .join(' ');
          });
          const activeBtn = optionEntries[highlightedIdx]?.btn as (HTMLElement & { scrollIntoView?: (arg: { block: string }) => void }) | undefined;
          activeBtn?.scrollIntoView?.({ block: 'nearest' });
        };

        const closeModelPickerPopover = (restoreFocus = false): void => {
          cleanupModelPickerWindowListeners?.();
          cleanupModelPickerWindowListeners = null;
          if (modelPickerExternalController) {
            const ctrl = modelPickerExternalController;
            modelPickerExternalController = null;
            dropdownRegistry.clearExternalOpen(ctrl);
          }
          hideTopLayerPopover(popover);
          if (form.modelPickerOpen) {
            form.modelPickerOpen = false;
            form.modelSearchQuery = '';
            modelSearchComposing = false;
            render();
            if (restoreFocus) {
              const btn = root.querySelector?.('[data-action="toggle-model-picker"]') as HTMLElement | null | undefined;
              btn?.focus?.({ preventScroll: true });
            }
          }
        };

        const populateOptions = (): void => {
          const items: HTMLElement[] = [];
          optionEntries = [];
          const q = form.modelSearchQuery.trim().toLowerCase();
          if (!q || t.formModelSelectDefault.toLowerCase().includes(q)) {
            const isDefaultActive = !form.model.trim() && !selectedCatalogEntry;
            const defaultBtn = el(
              'button',
              {
                type: 'button',
                role: 'option',
                className: isDefaultActive ? 'model-picker-option active' : 'model-picker-option',
                'data-action': 'pick-model',
                'data-model-value': '',
                'aria-selected': isDefaultActive ? 'true' : 'false',
              },
              [t.formModelSelectDefault],
            );
            defaultBtn.addEventListener('click', () => selectModelValue(''));
            const entryIdx = optionEntries.length;
            defaultBtn.addEventListener('pointerenter', () => {
              if (highlightedIdx !== entryIdx) {
                highlightedIdx = entryIdx;
                updatePickerHighlight();
              }
            });
            items.push(defaultBtn);
            optionEntries.push({ value: '', btn: defaultBtn });
          }

          const matchedModels = filterCatalogModels(catalog.models, form.modelSearchQuery);
          for (const m of matchedModels) {
            const isActive = selectedCatalogEntry?.id === m.id;
            const optBtn = el(
              'button',
              {
                type: 'button',
                role: 'option',
                className: isActive ? 'model-picker-option active' : 'model-picker-option',
                'data-action': 'pick-model',
                'data-model-value': m.id,
                'aria-selected': isActive ? 'true' : 'false',
              },
              [m.label],
            );
            optBtn.addEventListener('click', () => selectModelValue(m.id));
            const entryIdx = optionEntries.length;
            optBtn.addEventListener('pointerenter', () => {
              if (highlightedIdx !== entryIdx) {
                highlightedIdx = entryIdx;
                updatePickerHighlight();
              }
            });
            items.push(optBtn);
            optionEntries.push({ value: m.id, btn: optBtn });
          }

          if (items.length === 0) {
            highlightedIdx = -1;
            items.push(el('div', { className: 'model-picker-empty' }, [t.formModelSearchEmpty]));
          } else {
            const activeIdx = optionEntries.findIndex((e) => e.btn.getAttribute('aria-selected') === 'true');
            highlightedIdx = !q && activeIdx >= 0 ? activeIdx : 0;
          }
          listEl.replaceChildren(...items);
          updatePickerHighlight();
        };

        populateOptions();

        let modelPickerLockedSide: 'bottom' | 'top' | undefined;
        const repositionModelPicker = (): void => {
          if (!form.modelPickerOpen) return;
          const placement = positionFloatingPopover(triggerBtn, popover, {
            maxHeight: 300,
            preferredSide: modelPickerLockedSide,
          });
          if (placement === 'hidden') {
            closeModelPickerPopover(false);
            return;
          }
          if (!modelPickerLockedSide) {
            modelPickerLockedSide = placement;
          }
        };

        searchInput.addEventListener('compositionstart', () => {
          modelSearchComposing = true;
        });
        searchInput.addEventListener('compositionend', () => {
          modelSearchComposing = false;
          form.modelSearchQuery = searchInput.value;
          populateOptions();
          repositionModelPicker();
          flushPendingFormSync();
        });
        searchInput.addEventListener('blur', () => {
          modelSearchComposing = false;
          flushPendingFormSync();
        });
        searchInput.addEventListener('input', () => {
          form.modelSearchQuery = searchInput.value;
          populateOptions();
          repositionModelPicker();
        });
        searchInput.addEventListener('keydown', (ev) => {
          if (isImeComposingKeyEvent(ev, modelSearchComposing)) {
            return;
          }
          const key = (ev as KeyboardEvent).key;
          if (key === 'ArrowDown') {
            ev.preventDefault();
            if (optionEntries.length > 0) {
              highlightedIdx = highlightedIdx < 0 ? 0 : (highlightedIdx + 1) % optionEntries.length;
              updatePickerHighlight();
            }
          } else if (key === 'ArrowUp') {
            ev.preventDefault();
            if (optionEntries.length > 0) {
              highlightedIdx = highlightedIdx < 0
                ? optionEntries.length - 1
                : (highlightedIdx - 1 + optionEntries.length) % optionEntries.length;
              updatePickerHighlight();
            }
          } else if (key === 'Escape') {
            ev.preventDefault();
            ev.stopPropagation?.();
            closeModelPickerPopover(true);
          } else if (key === 'Enter') {
            ev.preventDefault();
            const picked =
              (highlightedIdx >= 0 ? optionEntries[highlightedIdx]?.value : undefined) ??
              optionEntries[0]?.value;
            if (picked !== undefined) {
              selectModelValue(picked);
            }
          } else if (key === 'Tab') {
            queueMicrotask(() => closeModelPickerPopover(false));
          }
        });

        popover.appendChild(el('div', { className: 'model-picker-search-wrap' }, [searchInput]));
        popover.appendChild(listEl);
        picker.appendChild(popover);

        const pickerController: CustomSelectExternalController = {
          close: (restoreFocus = false) => {
            closeModelPickerPopover(restoreFocus);
          },
          containsTarget: (target) => {
            if (!target) return false;
            const tNode = target as { closest?: (sel: string) => unknown };
            if (typeof tNode.closest === 'function') {
              return Boolean(tNode.closest('[data-role="model-picker"]'));
            }
            return target === (picker as unknown) || target === (popover as unknown);
          },
          isInsideContainer: (container) => {
            if (typeof container.contains === 'function') {
              try {
                return container.contains(picker);
              } catch {
                return false;
              }
            }
            const withFind = container as Element & { findOne?: (pred: (n: unknown) => boolean) => unknown };
            return Boolean(withFind.findOne?.((n) => n === picker));
          },
          reposition: () => repositionModelPicker(),
        };
        modelPickerExternalController = pickerController;
        dropdownRegistry.registerExternalOpen(pickerController);

        queueMicrotask(() => {
          if (!form.modelPickerOpen) return;
          showTopLayerPopover(popover);
          repositionModelPicker();
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => {
              if (form.modelPickerOpen) repositionModelPicker();
            });
          }
          cleanupModelPickerWindowListeners?.();
          if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            const onScroll = (ev: Event): void => {
              if (!form.modelPickerOpen) return;
              const tNode = ev.target as Node | null;
              if (tNode && typeof popover.contains === 'function' && popover.contains(tNode)) return;
              repositionModelPicker();
            };
            const onResize = (): void => repositionModelPicker();
            const dialogHost = typeof triggerBtn.closest === 'function' ? triggerBtn.closest('dialog') : null;
            const onDialogAnimEnd = (): void => {
              if (form.modelPickerOpen) repositionModelPicker();
            };
            window.addEventListener('scroll', onScroll, true);
            window.addEventListener('resize', onResize);
            dialogHost?.addEventListener?.('animationend', onDialogAnimEnd, { once: true });
            cleanupModelPickerWindowListeners = () => {
              if (typeof window.removeEventListener === 'function') {
                window.removeEventListener('scroll', onScroll, true);
                window.removeEventListener('resize', onResize);
              }
              dialogHost?.removeEventListener?.('animationend', onDialogAnimEnd);
            };
          }
        });
      }

      modelStack.appendChild(picker);
    }

    const modelInput = el('input', {
      type: 'text',
      name: 'model',
      placeholder: t.formModelPlaceholder,
    });
    modelInput.value = form.model;
    modelInput.addEventListener('input', () => {
      form.model = modelInput.value;
      syncFormVariantFromModel(catalog, form);
      syncFormPreflight();
      const warnText = t.thinkingQuotaWarning(form.reasoningEffort, form.model);
      const warnEl = grid.querySelector('[data-role="thinking-quota-warning"]');
      const reasoningField = grid.querySelector('#bot-form-reasoning')?.closest('.field');
      if (warnText) {
        if (warnEl) {
          warnEl.textContent = warnText;
        } else if (reasoningField) {
          reasoningField.appendChild(
            el('div', { className: 'hint-box hint-box-warn', 'data-role': 'thinking-quota-warning' }, [warnText]),
          );
        }
      } else if (warnEl) {
        warnEl.remove();
      }
    });
    modelInput.addEventListener('change', () => {
      form.model = modelInput.value;
      syncFormVariantFromModel(catalog, form);
      formStructureRev += 1;
      render();
    });
    modelStack.appendChild(modelInput);

    const refreshError = state.agentCatalogRefreshErrors[form.agent];
    if (isLoadingCatalog) {
      modelStack.appendChild(el('div', { className: 'hint-box' }, [t.formModelRefreshing]));
    } else if (refreshError !== undefined && catalog && catalog.models.length > 0) {
      modelStack.appendChild(
        el(
          'div',
          { className: 'hint-box hint-box-warn', 'data-role': 'model-refresh-error' },
          [t.formModelRefreshError(refreshError, catalog.models.length)],
        ),
      );
    } else if (catalog?.error && catalog.models.length === 0) {
      modelStack.appendChild(el('div', { className: 'hint-box' }, [t.formModelDiscoveryError(catalog.error)]));
    } else if (catalog && catalog.models.length > 0) {
      modelStack.appendChild(
        el('div', { className: 'hint-box' }, [t.formModelDiscoveredCount(catalog.models.length, catalog.source)]),
      );
    } else if (catalog) {
      modelStack.appendChild(el('div', { className: 'hint-box' }, [t.formModelDiscoveryEmpty]));
    }

    grid.appendChild(el('div', { className: 'field' }, [modelHeaderRow, modelStack]));

    // Context Window + Thinking Effort + Speed Mode + Timeout
    const contextOptions = !caps.supportsContext
      ? [{ value: '', label: t.formContextUnsupportedOption }]
      : [
          { value: '', label: t.formContextDefaultOption(caps.defaultContext) },
          ...caps.contexts.map((cw) => ({ value: cw.value, label: cw.label })),
          ...(form.contextWindow && !caps.contexts.some((c) => c.value === form.contextWindow)
            ? [{ value: form.contextWindow, label: form.contextWindow }]
            : []),
        ];
    const contextSelect = createCustomSelect({
      doc,
      registry: dropdownRegistry,
      name: 'contextWindow',
      id: 'bot-form-context',
      disabled: !caps.supportsContext,
      value: caps.supportsContext ? form.contextWindow : '',
      options: contextOptions,
      onChange: (nextVal) => {
        form.contextWindow = nextVal;
        if (selectedCatalogEntry && (selectedCatalogEntry.variantModelIds || selectedCatalogEntry.cursorParamMeta)) {
          const resolved = resolveCursorModelSelection(
            selectedCatalogEntry,
            form.contextWindow,
            form.reasoningEffort,
            form.speedMode,
          );
          form.model = resolved.modelId;
          form.reasoningEffort = resolved.effort;
          form.speedMode = resolved.speed;
        }
        formStructureRev += 1;
        render();
      },
    });
    const contextHint = t.agentOptionHint(form.agent, 'context', caps.supportsContext);
    grid.appendChild(
      el('div', { className: 'field' }, [
        el('label', { className: 'field-label', for: 'bot-form-context' }, [t.formContextLabel]),
        contextSelect,
        el('div', { className: 'hint-box' }, [contextHint]),
      ]),
    );

    const timeoutInput = el('input', {
      type: 'number',
      name: 'timeoutMs',
      min: '0',
      max: String(MAX_TIMEOUT_MS),
      placeholder: '600000 (0 = unlimited)',
    });
    timeoutInput.value = form.timeoutMs;
    timeoutInput.addEventListener('input', () => {
      form.timeoutMs = timeoutInput.value;
    });
    grid.appendChild(el('label', { className: 'field' }, [el('span', { className: 'field-label' }, [t.formTimeoutLabel]), timeoutInput]));

    // Reasoning Effort & Speed Mode
    const reasoningOptions = !caps.supportsEffort
      ? [{ value: '', label: t.formReasoningUnsupportedOption }]
      : [
          { value: '', label: t.formReasoningDefaultOption(caps.defaultEffort) },
          ...caps.efforts.map((eff) => ({ value: eff, label: t.effortOptionLabel(eff) })),
          ...(form.reasoningEffort && !caps.efforts.includes(form.reasoningEffort)
            ? [{ value: form.reasoningEffort, label: t.effortOptionLabel(form.reasoningEffort) }]
            : []),
        ];
    const reasoningSelect = createCustomSelect({
      doc,
      registry: dropdownRegistry,
      name: 'reasoningEffort',
      id: 'bot-form-reasoning',
      disabled: !caps.supportsEffort,
      value: caps.supportsEffort ? form.reasoningEffort : '',
      options: reasoningOptions,
      onChange: (nextVal) => {
        form.reasoningEffort = nextVal;
        if (selectedCatalogEntry && (selectedCatalogEntry.variantModelIds || selectedCatalogEntry.cursorParamMeta)) {
          const resolved = resolveCursorModelSelection(
            selectedCatalogEntry,
            form.contextWindow,
            form.reasoningEffort,
            form.speedMode,
          );
          form.model = resolved.modelId;
          form.speedMode = resolved.speed;
        }
        formStructureRev += 1;
        render();
      },
    });
    const reasoningHint = t.agentOptionHint(form.agent, 'reasoning', caps.supportsEffort);
    const thinkingWarn = t.thinkingQuotaWarning(form.reasoningEffort, form.model);
    grid.appendChild(
      el('div', { className: 'field' }, [
        el('label', { className: 'field-label', for: 'bot-form-reasoning' }, [t.formReasoningLabel]),
        reasoningSelect,
        el('div', { className: 'hint-box' }, [reasoningHint]),
        ...(thinkingWarn
          ? [el('div', { className: 'hint-box hint-box-warn', 'data-role': 'thinking-quota-warning' }, [thinkingWarn])]
          : []),
      ]),
    );

    const speedOptions = !caps.supportsSpeed
      ? [{ value: '', label: t.formSpeedUnsupportedOption }]
      : [
          { value: '', label: t.formSpeedDefaultOption },
          ...caps.speeds.map((sp) => ({ value: sp.value, label: t.speedOptionLabel(sp.value, sp.label) })),
          ...(form.speedMode && !caps.speeds.some((s) => s.value === form.speedMode)
            ? [{ value: form.speedMode, label: t.speedOptionLabel(form.speedMode, form.speedMode) }]
            : []),
        ];
    const speedSelect = createCustomSelect({
      doc,
      registry: dropdownRegistry,
      name: 'speedMode',
      id: 'bot-form-speed',
      disabled: !caps.supportsSpeed,
      value: caps.supportsSpeed ? form.speedMode : '',
      options: speedOptions,
      onChange: (nextVal) => {
        form.speedMode = nextVal;
        if (selectedCatalogEntry && (selectedCatalogEntry.variantModelIds || selectedCatalogEntry.cursorParamMeta)) {
          const resolved = resolveCursorModelSelection(
            selectedCatalogEntry,
            form.contextWindow,
            form.reasoningEffort,
            form.speedMode,
          );
          form.model = resolved.modelId;
          form.reasoningEffort = resolved.effort;
        }
        formStructureRev += 1;
        render();
      },
    });
    const speedHint = t.agentOptionHint(form.agent, 'speed', caps.supportsSpeed);
    grid.appendChild(
      el('div', { className: 'field' }, [
        el('label', { className: 'field-label', for: 'bot-form-speed' }, [t.formSpeedLabel]),
        speedSelect,
        el('div', { className: 'hint-box' }, [speedHint]),
      ]),
    );

    // Additional cross-engine models for important same-task fan-out
    const addExtraBtn = el(
      'button',
      {
        type: 'button',
        className: 'btn btn-xs',
        'data-action': 'add-extra-model',
        disabled: form.extraModels.length >= MAX_EXTRA_MODELS_PER_BOT || form.submitting,
      },
      [t.formAddExtraModelButton],
    );
    addExtraBtn.addEventListener('click', () => {
      if (form.extraModels.length >= MAX_EXTRA_MODELS_PER_BOT) return;
      const defaultAgent =
        AGENT_TYPES.find((a) => a !== form.agent && !form.extraModels.some((m) => m.agent === a)) ??
        form.agent;
      form.extraModels.push({
        agent: defaultAgent,
        model: '',
        contextWindow: '',
        reasoningEffort: '',
        speedMode: '',
      });
      form.extraModelsTouched = true;
      formStructureRev += 1;
      if (state.connected && !state.agentCatalogLoading[defaultAgent] && !hasSavedModels(state.agentCatalogs[defaultAgent])) {
        ensureAgentCatalog(defaultAgent);
      } else {
        render();
      }
    });

    const extraSection = el('div', { className: 'field field-full extra-models-section', 'data-role': 'extra-models-section' }, [
      el('div', { className: 'field-label-row' }, [
        el('span', { className: 'field-label' }, [t.formExtraModelsLabel]),
        addExtraBtn,
      ]),
      el('div', { className: 'hint-box' }, [t.formExtraModelsHint(MAX_EXTRA_MODELS_PER_BOT)]),
    ]);

    if (form.extraModels.length > 0) {
      const rowsList = el('div', { className: 'extra-models-list' });
      form.extraModels.forEach((row, idx) => {
        const rowCatalog = state.agentCatalogs[row.agent];
        const pruneExtraRowIncompatibleParams = () => {
          const entry = rowCatalog?.models.find((m) => m.id === row.model);
          const efforts = entry?.reasoningEfforts ?? rowCatalog?.defaultReasoningEfforts ?? [];
          if (efforts.length > 0 && row.reasoningEffort && !efforts.includes(row.reasoningEffort)) {
            row.reasoningEffort = '';
          }
          const ctxChoices = entry?.contextWindows ?? rowCatalog?.defaultContextWindows ?? [];
          const supportsCtx = Boolean(ADAPTER_CAPABILITY_MATRIX[row.agent]?.supportsContextWindow || ctxChoices.length > 0);
          if (row.contextWindow && (!supportsCtx || (ctxChoices.length > 0 && !ctxChoices.some((c) => c.value === row.contextWindow)))) {
            row.contextWindow = '';
          }
          const spdChoices = entry?.speedModes ?? rowCatalog?.defaultSpeedModes ?? [];
          const supportsSpd = Boolean(ADAPTER_CAPABILITY_MATRIX[row.agent]?.supportsSpeedMode || spdChoices.length > 0);
          if (row.speedMode && (!supportsSpd || (spdChoices.length > 0 && !spdChoices.some((s) => s.value === row.speedMode)))) {
            row.speedMode = '';
          }
        };
        const rowAgentSelect = createCustomSelect({
          doc,
          registry: dropdownRegistry,
          name: `extraModelAgent_${idx}`,
          id: `extra-model-agent-${idx}`,
          dataAction: 'extra-model-agent',
          dataIndex: String(idx),
          value: row.agent,
          options: AGENT_TYPES.map((ag) => ({
            value: ag,
            label: `${agentSummaries[ag].label} (${agentSummaries[ag].cli})`,
          })),
          onChange: (nextVal) => {
            row.agent = nextVal as AgentType;
            row.model = '';
            row.contextWindow = '';
            row.reasoningEffort = '';
            row.speedMode = '';
            form.extraModelsTouched = true;
            formStructureRev += 1;
            if (state.connected && !state.agentCatalogLoading[row.agent] && !hasSavedModels(state.agentCatalogs[row.agent])) {
              ensureAgentCatalog(row.agent);
            } else {
              render();
            }
          },
        });

        const rowModelInput = el('input', {
          type: 'text',
          id: `extra-model-input-${idx}`,
          name: `extraModel_${idx}`,
          'data-action': 'extra-model-input',
          'data-index': String(idx),
          placeholder: t.formModelPlaceholder,
        });
        rowModelInput.value = row.model;
        rowModelInput.addEventListener('input', () => {
          row.model = rowModelInput.value;
          form.extraModelsTouched = true;
          syncFormPreflight();
        });
        rowModelInput.addEventListener('change', () => {
          row.model = rowModelInput.value;
          pruneExtraRowIncompatibleParams();
          form.extraModelsTouched = true;
          formStructureRev += 1;
          render();
        });

        const rowControls: Array<Element> = [];
        if (rowCatalog && rowCatalog.models.length > 0) {
          const pickedVal = rowCatalog.models.some((m) => m.id === row.model) ? row.model : '';
          const quickPick = createCustomSelect({
            doc,
            registry: dropdownRegistry,
            name: `extraModelPick_${idx}`,
            id: `extra-model-pick-${idx}`,
            dataAction: 'extra-model-pick',
            dataIndex: String(idx),
            value: pickedVal,
            searchable: true,
            searchPlaceholder: t.formModelSearchPlaceholder,
            emptyText: t.formModelSearchEmpty,
            minMenuWidth: 260,
            options: [
              { value: '', label: t.formModelSelectDefault },
              ...rowCatalog.models.map((m) => ({
                value: m.id,
                label: m.label,
                title: m.id,
                searchText: [m.id, m.label, m.provider ?? '', ...Object.values(m.variantModelIds ?? {})].join(' '),
              })),
            ],
            onChange: (nextVal) => {
              row.model = nextVal;
              rowModelInput.value = nextVal;
              pruneExtraRowIncompatibleParams();
              form.extraModelsTouched = true;
              formStructureRev += 1;
              render();
            },
          });
          rowControls.push(quickPick);
        }
        rowControls.push(rowModelInput);

        const effortOpts =
          rowCatalog?.models.find((m) => m.id === row.model)?.reasoningEfforts ??
          rowCatalog?.defaultReasoningEfforts ??
          [];
        const rowEffortEl =
          effortOpts.length > 0
            ? createCustomSelect({
                doc,
                registry: dropdownRegistry,
                name: `extraModelEffort_${idx}`,
                id: `extra-model-effort-${idx}`,
                dataAction: 'extra-model-effort',
                dataIndex: String(idx),
                value: row.reasoningEffort,
                options: [
                  { value: '', label: t.formReasoningDefaultOption() },
                  ...effortOpts.map((eff) => ({ value: eff, label: t.effortOptionLabel(eff) })),
                  ...(row.reasoningEffort && !effortOpts.includes(row.reasoningEffort)
                    ? [{ value: row.reasoningEffort, label: row.reasoningEffort }]
                    : []),
                ],
                onChange: (nextVal) => {
                  row.reasoningEffort = nextVal;
                  form.extraModelsTouched = true;
                  syncFormPreflight();
                },
              })
            : (() => {
                const inp = el('input', {
                  type: 'text',
                  id: `extra-model-effort-${idx}`,
                  name: `extraModelEffort_${idx}`,
                  placeholder: 'high / xhigh',
                });
                inp.value = row.reasoningEffort;
                inp.addEventListener('input', () => {
                  row.reasoningEffort = inp.value;
                  form.extraModelsTouched = true;
                  syncFormPreflight();
                });
                return inp;
              })();

        const removeBtn = el(
          'button',
          {
            type: 'button',
            className: 'btn btn-xs btn-ghost btn-danger-outline',
            'data-action': 'remove-extra-model',
            'data-index': String(idx),
            'aria-label': t.formRemoveExtraModelAria(idx + 1),
          },
          ['×'],
        );
        removeBtn.addEventListener('click', () => {
          form.extraModels.splice(idx, 1);
          form.extraModelsTouched = true;
          formStructureRev += 1;
          render();
        });

        const rowCatalogEntry = rowCatalog?.models.find((m) => m.id === row.model);
        const contextChoices = rowCatalogEntry?.contextWindows ?? rowCatalog?.defaultContextWindows ?? [];
        const supportsRowContext =
          ADAPTER_CAPABILITY_MATRIX[row.agent]?.supportsContextWindow ||
          contextChoices.length > 0 ||
          Boolean(row.contextWindow);
        const rowContextField = supportsRowContext
          ? (() => {
              if (contextChoices.length > 0) {
                return createCustomSelect({
                  doc,
                  registry: dropdownRegistry,
                  name: `extraModelContext_${idx}`,
                  id: `extra-model-context-${idx}`,
                  dataAction: 'extra-model-context',
                  dataIndex: String(idx),
                  value: row.contextWindow,
                  options: [
                    { value: '', label: t.formContextDefaultOption() },
                    ...contextChoices.map((cw) => ({ value: cw.value, label: cw.label })),
                    ...(row.contextWindow && !contextChoices.some((c) => c.value === row.contextWindow)
                      ? [{ value: row.contextWindow, label: row.contextWindow }]
                      : []),
                  ],
                  onChange: (nextVal) => {
                    row.contextWindow = nextVal;
                    form.extraModelsTouched = true;
                    syncFormPreflight();
                  },
                });
              }
              const inp = el('input', {
                type: 'text',
                id: `extra-model-context-${idx}`,
                name: `extraModelContext_${idx}`,
                placeholder: '200k / 1m',
              });
              inp.value = row.contextWindow;
              inp.addEventListener('input', () => {
                row.contextWindow = inp.value;
                form.extraModelsTouched = true;
                syncFormPreflight();
              });
              return inp;
            })()
          : null;

        const speedChoices = rowCatalogEntry?.speedModes ?? rowCatalog?.defaultSpeedModes ?? [];
        const supportsRowSpeed =
          ADAPTER_CAPABILITY_MATRIX[row.agent]?.supportsSpeedMode ||
          speedChoices.length > 0 ||
          Boolean(row.speedMode);
        const rowSpeedField = supportsRowSpeed
          ? (() => {
              if (speedChoices.length > 0) {
                return createCustomSelect({
                  doc,
                  registry: dropdownRegistry,
                  name: `extraModelSpeed_${idx}`,
                  id: `extra-model-speed-${idx}`,
                  dataAction: 'extra-model-speed',
                  dataIndex: String(idx),
                  value: row.speedMode,
                  options: [
                    { value: '', label: t.formSpeedDefaultOption },
                    ...speedChoices.map((sp) => ({
                      value: sp.value,
                      label: t.speedOptionLabel(sp.value, sp.label),
                    })),
                    ...(row.speedMode && !speedChoices.some((s) => s.value === row.speedMode)
                      ? [{ value: row.speedMode, label: row.speedMode }]
                      : []),
                  ],
                  onChange: (nextVal) => {
                    row.speedMode = nextVal;
                    form.extraModelsTouched = true;
                    syncFormPreflight();
                  },
                });
              }
              const inp = el('input', {
                type: 'text',
                id: `extra-model-speed-${idx}`,
                name: `extraModelSpeed_${idx}`,
                placeholder: 'default / priority',
              });
              inp.value = row.speedMode;
              inp.addEventListener('input', () => {
                row.speedMode = inp.value;
                form.extraModelsTouched = true;
                syncFormPreflight();
              });
              return inp;
            })()
          : null;

        rowsList.appendChild(
          el('div', { className: 'extra-model-row', 'data-index': String(idx) }, [
            el('div', { className: 'extra-model-row-head' }, [
              el('span', { className: 'extra-model-index' }, [`#${idx + 2}`]),
              removeBtn,
            ]),
            el('div', { className: 'extra-model-fields' }, [
              el('div', { className: 'field' }, [
                el('label', { className: 'field-label', for: `extra-model-agent-${idx}` }, [t.formExtraModelAgentLabel]),
                rowAgentSelect,
              ]),
              el('div', { className: 'field' }, [
                el('label', {
                  className: 'field-label',
                  for: rowCatalog && rowCatalog.models.length > 0 ? `extra-model-pick-${idx}` : `extra-model-input-${idx}`,
                }, [t.formExtraModelIdLabel]),
                el('div', { className: 'model-control-stack' }, rowControls),
              ]),
              el('div', { className: 'field' }, [
                el('label', { className: 'field-label', for: `extra-model-effort-${idx}` }, [t.formExtraModelEffortLabel]),
                rowEffortEl,
              ]),
              ...(rowContextField
                ? [
                    el('div', { className: 'field' }, [
                      el('label', { className: 'field-label', for: `extra-model-context-${idx}` }, [t.formExtraModelContextLabel]),
                      rowContextField,
                    ]),
                  ]
                : []),
              ...(rowSpeedField
                ? [
                    el('div', { className: 'field' }, [
                      el('label', { className: 'field-label', for: `extra-model-speed-${idx}` }, [t.formExtraModelSpeedLabel]),
                      rowSpeedField,
                    ]),
                  ]
                : []),
            ]),
          ]),
        );
      });
      extraSection.appendChild(rowsList);
    }
    grid.appendChild(extraSection);

    // Extra CLI Args
    const extraArgsInput = el('input', {
      type: 'text',
      name: 'extraArgs',
      placeholder: t.formExtraArgsPlaceholder,
    });
    extraArgsInput.value = form.extraArgs;
    extraArgsInput.addEventListener('input', () => {
      form.extraArgs = extraArgsInput.value;
    });
    grid.appendChild(
      el('label', { className: 'field field-full' }, [el('span', { className: 'field-label' }, [t.formExtraArgsLabel]), extraArgsInput]),
    );

    if (form.agent === 'acp' || form.cliCommand) {
      const cliCommandInput = el('input', {
        type: 'text',
        name: 'cliCommand',
        placeholder: t.formCliCommandPlaceholder,
      });
      cliCommandInput.value = form.cliCommand;
      cliCommandInput.addEventListener('input', () => {
        form.cliCommand = cliCommandInput.value;
      });
      grid.appendChild(
        el('label', { className: 'field field-full' }, [el('span', { className: 'field-label' }, [t.formCliCommandLabel]), cliCommandInput]),
      );
    }

    const maxTokensInput = el('input', {
      type: 'number',
      name: 'maxTotalTokens',
      min: '1',
      max: '1000000000',
      placeholder: t.formMaxTotalTokensPlaceholder,
    });
    maxTokensInput.value = form.maxTotalTokens;
    maxTokensInput.addEventListener('input', () => {
      form.maxTotalTokens = maxTokensInput.value;
    });
    grid.appendChild(
      el('label', { className: 'field' }, [el('span', { className: 'field-label' }, [t.formMaxTotalTokensLabel]), maxTokensInput]),
    );

    // Idle Timeout + Allowed Peer Bot IDs
    const idleTimeoutInput = el('input', {
      type: 'number',
      name: 'idleTimeoutMs',
      min: '0',
      max: String(MAX_TIMEOUT_MS),
      placeholder: t.formIdleTimeoutPlaceholder,
    });
    idleTimeoutInput.value = form.idleTimeoutMs;
    idleTimeoutInput.addEventListener('input', () => {
      form.idleTimeoutMs = idleTimeoutInput.value;
      form.idleTimeoutTouched = true;
    });
    grid.appendChild(
      el('label', { className: 'field' }, [el('span', { className: 'field-label' }, [t.formIdleTimeoutLabel]), idleTimeoutInput]),
    );

    const selfId = form.mode === 'edit' ? (form.originalId ?? form.id) : form.id;
    const candidatePeerIds = state.bots.map((b) => b.id).filter((id) => id !== selfId);
    const allowedPeersInput = el('input', {
      type: 'text',
      name: 'allowedPeerIds',
      placeholder: t.formAllowedPeersPlaceholder,
    });
    allowedPeersInput.value = form.allowedPeerIds;
    allowedPeersInput.addEventListener('input', () => {
      form.allowedPeerIds = allowedPeersInput.value;
      form.allowedPeersTouched = true;
      syncFormPreflight();
    });
    grid.appendChild(
      el('label', { className: 'field' }, [
        el('span', { className: 'field-label' }, [t.formAllowedPeersLabel]),
        allowedPeersInput,
        el('div', { className: 'hint-box' }, [t.formAllowedPeersHint(candidatePeerIds)]),
      ]),
    );

    // Routing Prompt
    const routingInput = el('textarea', {
      name: 'routingPrompt',
      rows: '3',
      required: true,
      placeholder: t.formRoutingPlaceholder,
    });
    routingInput.value = form.routingPrompt;
    routingInput.addEventListener('input', () => {
      form.routingPrompt = routingInput.value;
    });
    grid.appendChild(
      el('label', { className: 'field field-full' }, [
        el('span', { className: 'field-label' }, [t.formRoutingLabel]),
        routingInput,
      ]),
    );

    // System Prompt
    const sysInput = el('textarea', {
      name: 'systemPrompt',
      rows: '2',
      placeholder: t.formSystemPromptPlaceholder,
    });
    sysInput.value = form.systemPrompt;
    sysInput.addEventListener('input', () => {
      form.systemPrompt = sysInput.value;
    });
    grid.appendChild(
      el('label', { className: 'field field-full' }, [
        el('span', { className: 'field-label' }, [t.formSystemPromptLabel]),
        sysInput,
      ]),
    );

    // Enabled checkbox
    const enabledInput = el('input', { type: 'checkbox', name: 'enabled' });
    const persisted = state.bots.find((bot) => bot.id === form.originalId);
    enabledInput.checked = form.enabledTouched ? form.enabled : persisted?.enabled ?? form.enabled;
    enabledInput.addEventListener('change', () => {
      form.enabled = enabledInput.checked;
      form.enabledTouched = true;
    });
    grid.appendChild(
      el('label', { className: 'checkbox-field field-full' }, [
        enabledInput,
        el('span', {}, [t.formEnabledLabel]),
      ]),
    );

    syncFormPreflight();
    bodyEl.appendChild(grid);
    bodyEl.appendChild(preflightHost);
    formEl.appendChild(bodyEl);

    const actions = el('footer', { className: 'modal-footer form-actions' });
    const submitBtn = el('button', { type: 'submit', className: 'btn btn-primary', disabled: controlsBusy() }, [
      form.submitting ? t.formSavingButton : form.mode === 'create' ? t.formCreateSubmitButton : t.formEditSubmitButton,
    ]);
    const cancelBtn = el('button', {
      type: 'button', className: 'btn btn-ghost', 'data-action': 'cancel-form', disabled: form.submitting,
    }, [t.cancelButton]);
    cancelBtn.addEventListener('click', closeBotForm);
    actions.appendChild(cancelBtn);
    actions.appendChild(submitBtn);
    formEl.appendChild(actions);

    return formEl;
  }

  function renderTestRunner(t: UiMessages): HTMLElement {
    const test = state.test!;
    const formEl = el('form', {
      className: animFlags.testEnter ? 'panel test-panel anim-panel-enter' : 'panel test-panel',
      'data-role': 'test-form',
    });
    formEl.addEventListener('submit', (ev) => {
      ev.preventDefault();
      void handleTestSubmit();
    });

    const header = el('div', { className: 'panel-header' }, [
      el('h2', { className: 'panel-title' }, [t.testTitle]),
    ]);
    const closeBtn = el('button', { type: 'button', className: 'btn btn-ghost btn-sm', 'data-action': 'close-test' }, [t.closeButton]);
    closeBtn.addEventListener('click', () => {
      cancelTestPolling();
      state.test = null;
      render();
    });
    header.appendChild(closeBtn);
    formEl.appendChild(header);

    if (test.error) {
      formEl.appendChild(el('div', { className: 'banner banner-error', role: 'alert' }, [resolveText(test.error, t)]));
    }

    const botSelect = createCustomSelect({
      doc,
      registry: dropdownRegistry,
      name: 'testBotId',
      id: 'test-bot-id',
      value: test.botId,
      options: state.bots.map((bot) => ({
        value: bot.id,
        label: `${bot.name} (${bot.agent} · ${bot.permissionMode})`,
      })),
      onChange: (nextVal) => {
        test.botId = nextVal;
        const nextBot = state.bots.find((b) => b.id === test.botId);
        if (!nextBot?.extraModels?.length) {
          test.multiModel = false;
        }
        render();
      },
    });

    const taskInput = el('textarea', {
      name: 'testTask',
      rows: '3',
      required: true,
      placeholder: t.testTaskPlaceholder,
    });
    taskInput.value = test.task;
    taskInput.addEventListener('input', () => {
      test.task = taskInput.value;
    });

    const cwdInput = el('input', {
      type: 'text',
      name: 'testCwd',
      placeholder: t.testCwdPlaceholder,
    });
    cwdInput.value = test.cwd;
    cwdInput.addEventListener('input', () => {
      test.cwd = cwdInput.value;
    });

    formEl.appendChild(
      el('div', { className: 'field' }, [
        el('label', { className: 'field-label', for: 'test-bot-id' }, [t.testTargetBotLabel]),
        botSelect,
      ]),
    );
    formEl.appendChild(el('label', { className: 'field' }, [el('span', { className: 'field-label' }, [t.testTaskLabel]), taskInput]));
    formEl.appendChild(el('label', { className: 'field' }, [el('span', { className: 'field-label' }, [t.testCwdLabel]), cwdInput]));

    const selectedTestBot = state.bots.find((b) => b.id === test.botId);
    if (selectedTestBot?.extraModels?.length) {
      const mmCheck = el('input', { type: 'checkbox', name: 'testMultiModel' });
      mmCheck.checked = Boolean(test.multiModel);
      mmCheck.addEventListener('change', () => {
        test.multiModel = mmCheck.checked;
      });
      formEl.appendChild(
        el('label', { className: 'checkbox-field' }, [mmCheck, el('span', {}, [t.testMultiModelLabel])]),
      );
    }

    const actions = el('div', { className: 'form-actions' }, [
      el('button', {
        type: 'submit',
        className: 'btn btn-primary',
        disabled: test.running || pluginPaused() || controlsPending === 'reload',
      }, [
        test.running ? t.testRunningButton : t.testRunButton,
      ]),
    ]);
    formEl.appendChild(actions);
    if (pluginPaused()) {
      formEl.appendChild(el('p', { className: 'muted' }, [
        state.settingsError ? t.dispatchBlockedSettingsHint : t.dispatchBlockedPluginHint,
      ]));
    }

    if (test.result) {
      const r = test.result;
      const liveText = formatLiveStatusLine(r);
      const resultChildren: HTMLElement[] = [
        el('div', { className: 'badge-row' }, [
          badge(t.runStatusLabels[r.status] ?? r.status, `status-${r.status}`),
          badge(t.testExitBadge(r.exitCode), 'neutral'),
          badge(`${r.durationMs}ms`, 'neutral'),
          badge(r.enforcementNote || `${r.agent}:${r.permissionMode}`, 'info'),
        ]),
      ];
      if (liveText) {
        resultChildren.push(el('div', { className: 'meta-line' }, [liveText]));
      }
      resultChildren.push(el('pre', { className: 'output-pre' }, [r.output || t.noOutputText]));
      formEl.appendChild(el('div', { className: 'test-result' }, resultChildren));
    }

    if (test.multiModelResult) {
      const mm = test.multiModelResult;
      const rows = mm.runs.map((item) =>
        el('div', { className: 'test-mm-row' }, [
          el('div', { className: 'badge-row' }, [
            badge(item.modelProfileKey, 'info'),
            badge(t.runStatusLabels[item.status] ?? item.status, `status-${item.status}`),
            badge(`${item.durationMs}ms`, 'neutral'),
            ...(item.diffPatchPath ? [badge(t.liveSkipMergeBadge, 'neutral')] : []),
          ]),
          ...(item.diffPatchPath ? [el('div', { className: 'meta-line' }, [`${t.liveDiffPatchLabel}: ${item.diffPatchPath}`])] : []),
          el('pre', { className: 'output-pre' }, [item.handoff?.summary || item.output || item.error || t.noOutputText]),
        ]),
      );
      formEl.appendChild(
        el('div', { className: 'test-result test-multimodel-summary' }, [
          el('div', { className: 'badge-row' }, [
            badge(t.runStatusLabels[mm.status] ?? mm.status, `status-${mm.status}`),
            badge(`${mm.runs.length} models`, 'info'),
            ...(mm.skipMerge ? [badge(t.liveSkipMergeBadge, 'neutral')] : []),
          ]),
          ...rows,
        ]),
      );
    }

    return formEl;
  }

  function formatLiveStatusLine(item: {
    status: string;
    pid?: number;
    alive?: boolean;
    idleMs?: number;
    lastProgress?: string;
    recentStderr?: string;
  }): string | undefined {
    if (item.status !== 'running' && item.alive === undefined && !item.lastProgress && !item.recentStderr) {
      return undefined;
    }
    const parts: string[] = [];
    if (item.pid !== undefined) parts.push(`pid:${item.pid}`);
    if (item.alive !== undefined) parts.push(`alive:${item.alive}`);
    if (item.idleMs !== undefined) parts.push(`idle:${item.idleMs}ms`);
    if (item.lastProgress) parts.push(`progress:${item.lastProgress}`);
    if (item.recentStderr) parts.push(`stderr:${item.recentStderr.slice(-160)}`);
    return parts.length > 0 ? parts.join(' · ') : undefined;
  }

  function renderSwitch(action: string, label: string, checked: boolean, botId?: string) {
    return el('button', {
      type: 'button',
      role: 'switch',
      className: 'btn toggle-switch',
      'data-action': action,
      'data-bot-id': botId,
      'aria-label': label,
      'aria-checked': String(checked),
      'aria-disabled': controlsBusy() ? 'true' : undefined,
      disabled: !state.connected || (!botId && (!state.pluginStatusLoaded || state.legacyMcpServer)),
    }, [
      el('span', { className: 'toggle-track', 'aria-hidden': 'true' }),
      botId ? null : label,
    ]);
  }

  function renderBotsView(
    t: UiMessages,
  ): HTMLElement {
    const container = el('div', { className: animFlags.enterView ? 'view-section anim-enter' : 'view-section' });

    if (state.test) {
      container.appendChild(renderTestRunner(t));
    }

    const enabledCount = state.bots.filter((bot) => bot.enabled).length;
    const allEnabled = state.bots.length > 0 && state.bots.length === enabledCount;
    const mixed = enabledCount > 0 && !allEnabled;
    const bulk = el('input', {
      type: 'checkbox',
      'data-action': 'toggle-all-bots',
      'aria-disabled': controlsBusy() ? 'true' : undefined,
      disabled: !state.connected || state.legacyMcpServer || state.bots.length === 0,
    });
    bulk.checked = allEnabled;
    bulk.indeterminate = mixed;
    bulk.addEventListener('click', (event) => {
      if (controlsBusy()) event.preventDefault();
    });
    bulk.addEventListener('change', () => {
      bulk.checked = allEnabled;
      bulk.indeterminate = mixed;
      void handleToggleAll();
    });
    const newBotBtn = el(
      'button',
      { type: 'button', className: 'btn btn-primary btn-sm', 'data-action': 'new-bot' },
      [t.newBotButton],
    );
    newBotBtn.addEventListener('click', () => {
      openBotForm('create');
    });
    container.appendChild(el('div', { className: 'toolbar bots-toolbar' }, [
      el('div', { className: 'bots-toolbar-meta' }, [
        el('label', { className: 'all-bots-control' }, [bulk, t.allBotsLabel]),
        el('span', { className: 'muted' }, [t.enabledSummary(enabledCount, state.bots.length)]),
      ]),
      newBotBtn,
    ]));

    if (state.onboarding && !state.onboarding.dismissed) {
      container.appendChild(renderOnboardingCard(t));
    }

    if (state.bots.length === 0) {
      const empty = el('div', { className: 'panel empty-state' }, [
        el('p', {}, [t.noBotsEmpty]),
      ]);
      const createFirst = el('button', { type: 'button', className: 'btn btn-primary', 'data-action': 'create-first' }, [t.newBotButton]);
      createFirst.addEventListener('click', () => {
        openBotForm('create');
      });
      empty.appendChild(createFirst);
      container.appendChild(empty);
      return container;
    }

    const avatarSlots = assignAvatarSlots(state.bots);
    const list = el('div', { className: 'card-list bot-grid' });
    let botIndex = 0;
    for (const bot of state.bots) {
      const slot = avatarSlots.get(bot.id) ?? slotForUnknown(bot.id);
      const { light, dark } = avatarSpec(slot).palette;
      const card = el('article', {
        className: 'card bot-card',
        'data-bot-id': bot.id,
        style: `--stagger-i:${Math.min(botIndex++, 7)};--bot-hue-l:${light.body};--bot-hue-d:${dark.body}`,
      });

      const headerBand = el('div', { className: 'bot-header-band' }, [
        el('div', { className: 'card-title-group' }, [
          el('h3', { className: 'card-title' }, [bot.name]),
          el('code', { className: 'bot-id' }, [bot.id]),
        ]),
        el('div', { className: 'bot-avatar-badge' }, [
          createBotAvatar(doc, slot, 32),
        ]),
      ]);
      card.appendChild(headerBand);

      const body = el('div', { className: 'bot-body' }, [
        el('div', { className: 'badge-row' }, [
          badge(bot.enabled ? t.botEnabledBadge : t.botPausedBadge, bot.enabled ? 'enabled' : 'paused'),
          badge(bot.agent, 'agent'),
          badge(bot.permissionMode, 'mode'),
          ...(bot.extraModels?.length ? [badge(t.botMultiModelBadge(bot.extraModels.length), 'multimodel')] : []),
        ]),
        el('p', { className: 'routing-preview' }, [bot.routingPrompt]),
      ]);

      const metaParts: string[] = [];
      if (bot.model) metaParts.push(t.botMetaModel(bot.model));
      if (bot.contextWindow) metaParts.push(t.botMetaContext(bot.contextWindow));
      if (bot.reasoningEffort) metaParts.push(t.botMetaEffort(bot.reasoningEffort));
      if (bot.speedMode) metaParts.push(t.botMetaSpeed(bot.speedMode));
      if (bot.extraModels?.length) {
        metaParts.push(t.botMetaExtraModels(bot.extraModels.map((m) => formatModelProfileLabel(m))));
      }
      if (bot.timeoutMs !== undefined) metaParts.push(t.botMetaTimeout(bot.timeoutMs));
      if (bot.extraArgs && bot.extraArgs.length > 0) metaParts.push(t.botMetaArgs(bot.extraArgs.length));
      if (metaParts.length > 0) {
        body.appendChild(el('div', { className: 'meta-line' }, [metaParts.join(' · ')]));
      }
      card.appendChild(body);

      const actions = el('div', { className: 'card-actions' });
      const toggleBtn = renderSwitch('toggle-bot', t.botSwitchAriaLabel(bot.name), bot.enabled, bot.id);
      toggleBtn.addEventListener('click', () => {
        void handleToggleBot(bot.id);
      });

      const testBtn = el(
        'button',
        {
          type: 'button',
          className: 'btn btn-sm',
          'data-action': 'test-bot',
          'data-bot-id': bot.id,
          disabled: pluginPaused() || controlsPending === 'reload',
          title: pluginPaused() ? (state.settingsError ? t.dispatchBlockedSettingsHint : t.dispatchBlockedPluginHint) : undefined,
        },
        [t.testButton],
      );
      testBtn.addEventListener('click', () => {
        if (pluginPaused() || controlsPending === 'reload') return;
        state.test = {
          botId: bot.id,
          task: state.test?.task ?? '',
          cwd: state.test?.cwd ?? '',
          running: false,
        };
        render();
      });

      const editBtn = el(
        'button',
        {
          type: 'button',
          className: 'btn btn-sm',
          'data-action': 'edit-bot',
          'data-bot-id': bot.id,
        },
        [t.editButton],
      );
      editBtn.addEventListener('click', () => {
        openBotForm('edit', bot);
      });

      actions.appendChild(toggleBtn);
      actions.appendChild(testBtn);
      actions.appendChild(editBtn);

      if (state.confirmDeleteId === bot.id) {
        const animConfirm = animFlags.confirmDeleteId === bot.id ? ' anim-confirm-enter' : '';
        const confirmBtn = el(
          'button',
          {
            type: 'button',
            className: `btn btn-sm btn-danger${animConfirm}`,
            'data-action': 'confirm-delete-bot',
            'data-bot-id': bot.id,
          },
          [t.confirmDeleteButton],
        );
        confirmBtn.addEventListener('click', () => {
          void handleConfirmDelete(bot.id);
        });
        const cancelDelBtn = el(
          'button',
          {
            type: 'button',
            className: `btn btn-sm btn-ghost${animConfirm}`,
            'data-action': 'cancel-delete-bot',
            'data-bot-id': bot.id,
          },
          [t.cancelButton],
        );
        cancelDelBtn.addEventListener('click', () => {
          state.confirmDeleteId = null;
          render();
        });
        actions.appendChild(confirmBtn);
        actions.appendChild(cancelDelBtn);
      } else {
        const delBtn = el(
          'button',
          {
            type: 'button',
            className: 'btn btn-sm btn-danger-outline',
            'data-action': 'delete-bot',
            'data-bot-id': bot.id,
          },
          [t.deleteButton],
        );
        delBtn.addEventListener('click', () => {
          state.confirmDeleteId = bot.id;
          render();
        });
        actions.appendChild(delBtn);
      }

      card.appendChild(actions);
      list.appendChild(card);
    }
    container.appendChild(list);
    return container;
  }

  function renderHealthView(t: UiMessages, agentSummaries: Record<AgentType, AgentSummaryInfo>): HTMLElement {
    const container = el('div', { className: animFlags.enterView ? 'view-section anim-enter' : 'view-section' });
    const toolbar = el('div', { className: 'toolbar' }, [
      el('h2', { className: 'panel-title' }, [t.healthTitle]),
    ]);
    const toolbarControls = el('div', { className: 'toolbar-controls' });
    if (state.healthCheckedAt !== undefined) {
      toolbarControls.appendChild(
        el(
          'span',
          { className: 'health-checked-at', 'data-role': 'health-checked-at' },
          [t.healthLastChecked(formatClockTime(state.healthCheckedAt))],
        ),
      );
    }
    const diagnoseBtn = el(
      'button',
      {
        type: 'button',
        className: 'btn btn-sm',
        'data-action': 'run-diagnose',
        'aria-busy': state.diagnosing ? 'true' : undefined,
        disabled: !state.connected || state.diagnosing || state.gcRunning,
      },
      [state.diagnosing ? t.diagnosingButton : t.diagnoseButton],
    );
    diagnoseBtn.addEventListener('click', () => {
      void handleDiagnose(false);
    });
    const refreshHealthBtn = el(
      'button',
      {
        type: 'button',
        className: 'btn btn-sm',
        'data-action': 'refresh-health',
        'aria-busy': state.healthRefreshing ? 'true' : undefined,
        disabled: !state.connected || state.healthRefreshing,
      },
      [state.healthRefreshing ? t.healthRefreshingButton : t.healthRefreshButton],
    );
    refreshHealthBtn.addEventListener('click', () => {
      void handleRefreshHealth();
    });
    const setupToolsBtn = el(
      'button',
      {
        type: 'button',
        className: 'btn btn-sm',
        'data-action': 'health-open-onboarding',
        disabled: !state.connected || state.onboardingBusy,
      },
      [state.onboardingBusy ? t.onboarding.rescanningButton : t.healthDetectSetupButton],
    );
    setupToolsBtn.addEventListener('click', () => {
      void handleOnboardingRescan(true).then(() => {
        setView('bots');
      });
    });
    toolbarControls.appendChild(diagnoseBtn);
    toolbarControls.appendChild(setupToolsBtn);
    toolbarControls.appendChild(refreshHealthBtn);
    toolbar.appendChild(toolbarControls);
    container.appendChild(toolbar);

    if (state.diagnostics) {
      const diag = state.diagnostics;
      const reclaimable = diag.gc.removedOutputs + diag.gc.removedEvents + diag.gc.removedHookStates;
      const diagPanel = el('section', { className: 'panel diagnostics-panel', 'data-role': 'diagnostics-panel' });
      const diagHead = el('div', { className: 'panel-header' }, [
        el('h3', { className: 'card-title' }, [t.diagnosePanelTitle]),
      ]);
      const diagActions = el('div', { className: 'toolbar-controls' });
      const gcBtn = el(
        'button',
        {
          type: 'button',
          className: 'btn btn-sm',
          'data-action': 'run-gc',
          disabled: !state.connected || state.gcRunning || state.diagnosing,
        },
        [state.gcRunning ? t.diagnoseGcRunningButton : t.diagnoseGcButton],
      );
      gcBtn.addEventListener('click', () => {
        void handleDiagnose(true);
      });
      const copyDiagBtn = el(
        'button',
        {
          type: 'button',
          className: 'btn btn-sm btn-ghost',
          'data-action': 'copy-diagnose',
        },
        [t.diagnoseCopyButton],
      );
      copyDiagBtn.addEventListener('click', () => {
        void handleCopyDiagnostics();
      });
      diagActions.appendChild(gcBtn);
      diagActions.appendChild(copyDiagBtn);
      diagHead.appendChild(diagActions);
      diagPanel.appendChild(diagHead);

      diagPanel.appendChild(
        el('div', { className: 'meta-stack' }, [
          el('div', { className: 'meta-line' }, [
            t.diagnoseSummaryLine(diag.runtime.pid, diag.runtime.uptimeSec, diag.runtime.loadedBuildId.slice(0, 12)),
          ]),
          el('div', { className: 'meta-line' }, [
            t.diagnoseRunsLine(
              diag.summary.activeInProcessCount,
              diag.summary.runningOnDiskCount,
              diag.summary.deadRunningCount,
              diag.store.lock.stale,
            ),
          ]),
          el('div', { className: 'meta-line' }, [
            t.diagnoseStorageLine(
              diag.gc.executed ? 0 : reclaimable,
              diag.gc.executed ? 0 : diag.gc.freedBytes,
              diag.gc.remainingBytes,
            ),
          ]),
          ...(diag.daemon
            ? [
                el('div', { className: 'meta-line' }, [
                  t.diagnoseDaemonLine(
                    diag.daemon.enabled,
                    diag.daemon.running,
                    diag.daemon.pid,
                    diag.daemon.version,
                  ),
                ]),
              ]
            : []),
        ]),
      );

      if (diag.issues.length > 0) {
        const issueList = el('ul', { className: 'diagnostics-issues' });
        for (const issue of diag.issues) {
          issueList.appendChild(
            el('li', { className: `diagnostics-issue is-${issue.severity}` }, [
              badge(issue.code, issue.severity === 'error' ? 'status-failed' : 'paused'),
              el('span', {}, [issue.message]),
            ]),
          );
        }
        diagPanel.appendChild(issueList);
      } else {
        diagPanel.appendChild(el('div', { className: 'hint-box' }, [t.diagnoseHealthyLabel]));
      }
      container.appendChild(diagPanel);
    }

    if (state.health.length === 0) {
      container.appendChild(
        el('div', { className: 'panel empty-state' }, [
          el('p', {}, [state.connected ? t.healthEmptyConnected : t.healthEmptyDisconnected]),
        ]),
      );
      return container;
    }

    const grid = el('div', { className: 'health-grid' });
    let healthIndex = 0;
    for (const status of state.health) {
      const card = el('article', {
        className: 'card health-card',
        'data-agent': status.agent,
        style: `--stagger-i:${Math.min(healthIndex++, 7)}`,
      });
      card.appendChild(
        el('div', { className: 'card-top' }, [
          el('h3', { className: 'card-title' }, [agentSummaries[status.agent].label]),
          el('div', { className: 'badge-row' }, [
            badge(status.installed ? t.healthInstalledBadge : t.healthMissingBadge, status.installed ? 'enabled' : 'status-failed'),
            badge(status.authenticated ? t.healthAuthOkBadge : t.healthAuthUnverifiedBadge, status.authenticated ? 'info' : 'paused'),
          ]),
        ]),
      );

      const details = el('div', { className: 'meta-stack' }, [
        el('div', { className: 'meta-line' }, [t.healthVersionLine(status.version)]),
        el('div', { className: 'meta-line' }, [t.healthBinaryLine(status.binaryPath)]),
        el('div', { className: 'meta-line' }, [t.healthAuthLine(status.authDetail)]),
      ]);
      card.appendChild(details);

      const capList = el('ul', { className: 'cap-list' });
      for (const mode of PERMISSION_MODES) {
        const cap = status.capabilities[mode];
        capList.appendChild(
          el('li', { className: 'cap-item' }, [
            badge(mode, cap?.supported ? 'mode' : 'paused'),
            el('span', { className: 'cap-text' }, [cap?.enforcement ?? t.healthUnsupportedText]),
          ]),
        );
      }
      card.appendChild(capList);

      if (!status.installed && ONBOARDING_TOOL_SET.has(status.agent)) {
        const toolId = status.agent as OnboardingToolId;
        const obTool = state.onboarding?.tools.find((item) => item.tool === toolId);
        const phase = obTool?.installPhase ?? 'idle';
        const isActiveInstall = phase === 'queued' || phase === 'installing' || phase === 'verifying';
        const installBtnLabel = isActiveInstall
          ? t.onboarding.phaseLabels[phase]
          : phase === 'failed'
            ? t.healthRetryInstallButton
            : t.healthInstallButton;
        const installBtn = el(
          'button',
          {
            type: 'button',
            className: 'btn btn-sm btn-primary health-install-btn',
            'data-action': 'health-install-tool',
            'data-tool': toolId,
            disabled: !state.connected || isActiveInstall,
          },
          [installBtnLabel],
        );
        installBtn.addEventListener('click', () => {
          void handleOnboardingInstall([toolId]);
        });
        const installFooter = el('div', { className: 'health-install-row' }, [installBtn]);
        if (obTool?.installError) {
          installFooter.appendChild(el('span', { className: 'onboarding-error-text' }, [obTool.installError]));
        }
        card.appendChild(installFooter);
      }

      grid.appendChild(card);
    }
    container.appendChild(grid);
    return container;
  }

  function renderOnboardingCard(t: UiMessages): HTMLElement {
    const ob = state.onboarding!;
    const missingTools = ob.tools.filter(
      (item) =>
        !item.installed &&
        item.installPhase !== 'queued' &&
        item.installPhase !== 'installing' &&
        item.installPhase !== 'verifying',
    );
    const missingIds = missingTools.map((item) => item.tool);
    const allSelected =
      missingIds.length > 0 && missingIds.every((id) => state.onboardingSelected.includes(id));

    const rescanBtn = el(
      'button',
      {
        type: 'button',
        className: 'btn btn-xs',
        'data-action': 'onboarding-rescan',
        disabled: !state.connected || state.onboardingBusy || ob.scanning,
      },
      [ob.scanning || state.onboardingBusy ? t.onboarding.rescanningButton : t.onboarding.rescanButton],
    );
    rescanBtn.addEventListener('click', () => {
      void handleOnboardingRescan(false);
    });

    const dismissBtn = el(
      'button',
      {
        type: 'button',
        className: 'btn btn-xs btn-ghost',
        'data-action': 'onboarding-dismiss',
        disabled: !state.connected || state.onboardingBusy,
      },
      [t.onboarding.dismissButton],
    );
    dismissBtn.addEventListener('click', () => {
      void handleOnboardingDismiss(true);
    });

    const card = el('section', { className: 'panel onboarding-card', 'data-role': 'onboarding-card' }, [
      el('div', { className: 'onboarding-head' }, [
        el('div', { className: 'onboarding-title-wrap' }, [
          el('h2', { className: 'panel-title' }, [t.onboarding.cardTitle]),
          el('p', { className: 'muted onboarding-subtitle' }, [
            ob.scanning ? t.onboarding.scanningSubtitle : t.onboarding.cardSubtitle,
          ]),
        ]),
        el('div', { className: 'onboarding-head-actions' }, [rescanBtn, dismissBtn]),
      ]),
    ]);

    const list = el('div', { className: 'onboarding-tool-list' });
    for (const item of ob.tools) {
      const isInstalling =
        item.installPhase === 'queued' ||
        item.installPhase === 'installing' ||
        item.installPhase === 'verifying';
      const row = el('div', {
        className: `onboarding-tool-row${item.installed ? ' is-installed' : isInstalling ? ' is-installing' : ''}`,
        'data-onboarding-tool': item.tool,
      });

      const left = el('div', { className: 'onboarding-tool-left' });
      if (!item.installed && !isInstalling) {
        const checked = state.onboardingSelected.includes(item.tool);
        const checkbox = el('input', {
          type: 'checkbox',
          checked: checked ? 'checked' : undefined,
          'data-action': 'onboarding-toggle-tool',
          'data-tool': item.tool,
          'aria-label': item.label,
        }) as HTMLInputElement;
        checkbox.checked = checked;
        checkbox.addEventListener('change', () => {
          if (checkbox.checked) {
            if (!state.onboardingSelected.includes(item.tool)) {
              state.onboardingSelected = [...state.onboardingSelected, item.tool];
            }
          } else {
            state.onboardingSelected = state.onboardingSelected.filter((id) => id !== item.tool);
          }
          render();
        });
        left.appendChild(checkbox);
      }

      const titleLine = el('div', { className: 'onboarding-tool-title-line' }, [
        el('strong', { className: 'onboarding-tool-name' }, [item.label]),
        el('code', { className: 'onboarding-cli-tag' }, [item.cliName]),
      ]);
      if (item.version) {
        titleLine.appendChild(el('span', { className: 'muted onboarding-version' }, [item.version]));
      }

      const info = el('div', { className: 'onboarding-tool-info' }, [titleLine]);
      if (item.installed && !item.authenticated && !item.botEnabled) {
        info.appendChild(
          el('div', { className: 'onboarding-subline is-warn' }, [
            t.onboarding.loginNeededHint(item.loginHint),
          ]),
        );
      } else if (!item.installed && item.installError) {
        info.appendChild(
          el('div', { className: 'onboarding-subline is-error' }, [item.installError]),
        );
      } else if (isInstalling && item.installLogTail) {
        info.appendChild(
          el('div', { className: 'onboarding-subline onboarding-log-tail' }, [item.installLogTail]),
        );
      } else if (!item.installed) {
        info.appendChild(
          el('div', { className: 'onboarding-subline muted' }, [item.installCommandPreview]),
        );
      }
      left.appendChild(info);
      row.appendChild(left);

      const right = el('div', { className: 'onboarding-tool-right' });
      if (item.installed) {
        if (item.botId) {
          right.appendChild(
            badge(
              item.botEnabled ? t.onboarding.autoWiredEnabledBadge : t.onboarding.autoWiredPausedBadge,
              item.botEnabled ? 'enabled' : 'paused',
            ),
          );
        } else {
          right.appendChild(badge(t.onboarding.installedBadge, 'enabled'));
        }
      } else if (isInstalling) {
        right.appendChild(badge(t.onboarding.phaseLabels[item.installPhase], 'info'));
      } else if (item.installPhase === 'failed') {
        right.appendChild(badge(t.onboarding.phaseLabels.failed, 'status-failed'));
        const retryBtn = el(
          'button',
          {
            type: 'button',
            className: 'btn btn-xs',
            'data-action': 'onboarding-retry-tool',
            'data-tool': item.tool,
          },
          [t.onboarding.retryButton],
        );
        retryBtn.addEventListener('click', () => {
          void handleOnboardingInstall([item.tool]);
        });
        right.appendChild(retryBtn);
      } else {
        right.appendChild(badge(t.onboarding.missingBadge, 'neutral'));
      }

      row.appendChild(right);
      list.appendChild(row);
    }
    card.appendChild(list);

    if (missingIds.length > 0) {
      const selectAllCheckbox = el('input', {
        type: 'checkbox',
        checked: allSelected ? 'checked' : undefined,
        'data-action': 'onboarding-select-all',
      }) as HTMLInputElement;
      selectAllCheckbox.checked = allSelected;
      selectAllCheckbox.addEventListener('change', () => {
        state.onboardingSelected = selectAllCheckbox.checked ? [...missingIds] : [];
        render();
      });

      const selectedToInstall = state.onboardingSelected.filter((id) => missingIds.includes(id));
      const installSelectedBtn = el(
        'button',
        {
          type: 'button',
          className: 'btn btn-primary btn-sm',
          'data-action': 'onboarding-install-selected',
          disabled: !state.connected || selectedToInstall.length === 0,
        },
        [t.onboarding.installSelectedButton(selectedToInstall.length)],
      );
      installSelectedBtn.addEventListener('click', () => {
        void handleOnboardingInstall(selectedToInstall);
      });

      card.appendChild(
        el('div', { className: 'onboarding-footer' }, [
          el('label', { className: 'onboarding-select-all' }, [
            selectAllCheckbox,
            t.onboarding.selectAllMissing,
          ]),
          installSelectedBtn,
        ]),
      );
    }

    return card;
  }

  function measureFlowWidth(): number | undefined {
    const scrollerWidth = livePanel?.querySelector?.<HTMLElement>('.flow-scroll')?.clientWidth ?? 0;
    if (scrollerWidth > 0) return scrollerWidth;
    const panelWidth = livePanel?.clientWidth ?? 0;
    if (panelWidth > 2) return panelWidth - 2;
    const rootWidth = root.clientWidth ?? 0;
    return rootWidth > 34 ? rootWidth - 34 : undefined;
  }

  function measureFlowHeight(): number | undefined {
    const scrollerHeight = livePanel?.querySelector?.<HTMLElement>('.flow-scroll')?.clientHeight ?? 0;
    return scrollerHeight > 0 ? scrollerHeight : undefined;
  }

  function isWideFlowViewport(): boolean {
    const vw = root.clientWidth > 0
      ? root.clientWidth
      : (typeof window !== 'undefined' ? (window.innerWidth ?? 0) : 0);
    return vw >= 1020 && hostDisplayMode !== 'inline';
  }

  function setAttrIfChanged(elem: Element, name: string, value: string): void {
    if (elem.getAttribute(name) !== value) elem.setAttribute(name, value);
  }

  function setTextIfChanged(elem: Element, text: string): void {
    if (elem.textContent !== text) elem.textContent = text;
  }

  function syncElementChildren(parent: Element, desired: Element[]): void {
    const current = Array.from(parent.children);
    if (current.length === desired.length && current.every((child, idx) => child === desired[idx])) return;
    if (typeof (parent as { insertBefore?: unknown }).insertBefore === 'function' &&
        current.every((child) => typeof (child as { remove?: unknown }).remove === 'function')) {
      const keep = new Set(desired);
      for (const old of current) {
        if (!keep.has(old)) old.remove();
      }
      let cursor: Element | null = parent.children[0] ?? null;
      for (const target of desired) {
        if (target === cursor) {
          cursor = cursor.nextElementSibling;
        } else {
          parent.insertBefore(target, cursor);
        }
      }
      return;
    }
    parent.replaceChildren(...desired);
  }

  function createCheckmarkBadge(): HTMLElement {
    const wrap = el('span', { className: 'flow-node-check', 'aria-hidden': 'true' });
    if (typeof doc.createElementNS === 'function') {
      const svg = createSvgElement(doc, 'svg', {
        class: 'flow-check-svg', viewBox: '0 0 16 16', width: '11', height: '11', 'aria-hidden': 'true',
      });
      svg.appendChild(createSvgElement(doc, 'path', {
        d: 'M3.5 8.5 6.6 11.6 12.6 4.6',
        fill: 'none',
        stroke: 'currentColor',
        'stroke-width': '2.2',
        'stroke-linecap': 'round',
        'stroke-linejoin': 'round',
      }));
      wrap.appendChild(svg);
    }
    return wrap;
  }

  function buildStalledNotice(run: BotRunRecord, minutes: number, t: UiMessages): HTMLElement {
    return el('aside', { className: 'flow-stalled' }, [
      el('code', {}, ['/stalled']),
      el('strong', { className: 'flow-stalled-summary' }, [
        el('span', { className: 'flow-stalled-name', title: run.botName }, [run.botName]),
        el('span', {}, [` · ${t.live.idleFor(minutes)}`]),
      ]),
      ...(run.lastProgress ? [el('span', { className: 'flow-progress', title: run.lastProgress }, [run.lastProgress])] : []),
    ]);
  }

  function truncateText(text: string, maxChars: number): string {
    const chars = Array.from(text.trim());
    return chars.length > maxChars ? `${chars.slice(0, maxChars - 1).join('')}…` : chars.join('');
  }

  function formatRunDuration(run: BotRunRecord, t: UiMessages): string {
    let ms = run.durationMs;
    if (ms === undefined && run.status === 'running') {
      const start = Date.parse(run.startedAt);
      if (Number.isFinite(start)) {
        const ref = Math.max(Date.now(), Date.parse(run.lastActivityAt ?? run.startedAt) || start);
        ms = Math.max(0, ref - start);
      }
    }
    if (ms === undefined || !Number.isFinite(ms)) return t.durationNa;
    if (ms < 1_000) return `${Math.round(ms)}ms`;
    const totalSec = Math.floor(ms / 1_000);
    if (totalSec < 60) return `${(ms / 1_000).toFixed(ms < 10_000 ? 1 : 0)}s`;
    return `${Math.floor(totalSec / 60)}m ${totalSec % 60}s`;
  }

  const liveNodeFocusKey = (runId: string): string => ['node', runId].join(':');

  function resolveRunModelAndEffort(run: BotRunRecord): { modelLabel?: string; effortLabel?: string } {
    const tel = run.telemetry;
    const modelLabel = tel?.reportedModel || tel?.requestedModel || undefined;
    const effortLabel = tel?.reportedReasoningEffort || tel?.requestedReasoningEffort || undefined;
    return { modelLabel, effortLabel };
  }

  function isNodeFailureStatus(status: BotRunRecord['status']): boolean {
    return status === 'failed' || status === 'timeout' || status === 'denied';
  }

  function buildNodeStatusTrailing(run: BotRunRecord, t: UiMessages): HTMLElement | null {
    if (isNodeFailureStatus(run.status)) {
      return el('span', { className: 'flow-node-fail-badge' }, [t.runStatusLabels.failed]);
    }
    if (run.status === 'running') {
      return el('span', { className: 'flow-node-running-dot', 'aria-hidden': 'true' });
    }
    if (run.status === 'completed') {
      return createCheckmarkBadge();
    }
    return null;
  }

  function toggleLiveRunSelection(runId: string): void {
    const nextId = selectedLiveRunId === runId ? null : runId;
    selectedLiveRunId = nextId;
    if (popoverManualPos && popoverManualPos.runId !== nextId) {
      resetPopoverPositionState();
    }
    if (nextId) {
      pendingPromoteLockedRunId = nextId;
    } else {
      streamAutoFollow = true;
      streamScrollByKey.delete('__all__');
    }
    if (hotSwapOpenForRunId && hotSwapOpenForRunId !== nextId) {
      hotSwapOpenForRunId = null;
      hotSwapTask = '';
    }
    streamFilterRunId = nextId;
    repaintLive(0, false, false, false);
  }

  function selectStreamFilterRun(runId: string | null, promoteSpotlight = false): void {
    const prevKey = streamFilterRunId ?? '__all__';
    const viewport = livePanel?.querySelector?.<HTMLElement>('.flow-stream-viewport');
    if (viewport && typeof viewport.scrollTop === 'number' && prevKey !== '__all__') {
      streamScrollByKey.set(prevKey, viewport.scrollTop);
    }
    streamFilterRunId = runId;
    if (runId && promoteSpotlight) {
      pendingPromoteLockedRunId = runId;
    } else if (!runId) {
      pendingPromoteLockedRunId = null;
      streamAutoFollow = true;
      streamScrollByKey.delete('__all__');
    }
    if (selectedLiveRunId && selectedLiveRunId !== runId) {
      selectedLiveRunId = runId;
      resetPopoverPositionState();
    }
    repaintLive(0, false, false, false);
  }

  function clearLiveRunPin(restoreFocus = false): void {
    const prevSelectedId = selectedLiveRunId;
    if (!prevSelectedId && !streamFilterRunId && streamAutoFollow) return;
    const prevKey = streamFilterRunId ?? '__all__';
    const viewport = livePanel?.querySelector?.<HTMLElement>('.flow-stream-viewport');
    if (viewport && typeof viewport.scrollTop === 'number' && prevKey !== '__all__') {
      streamScrollByKey.set(prevKey, viewport.scrollTop);
    }
    selectedLiveRunId = null;
    streamFilterRunId = null;
    pendingPromoteLockedRunId = null;
    streamAutoFollow = true;
    streamScrollByKey.delete('__all__');
    resetPopoverPositionState();
    hotSwapOpenForRunId = null;
    hotSwapTask = '';
    repaintLive(0, false, false, false);
    if (restoreFocus && prevSelectedId) restoreLiveControlFocus(liveNodeFocusKey(prevSelectedId));
  }

  function closeLiveNodePopover(restoreFocus = false): void {
    clearLiveRunPin(restoreFocus);
  }

  function buildFlowArrowDefs(documentRef: Document): SVGElement {
    const defs = createSvgElement(documentRef, 'defs', { 'data-flow-defs': 'true' });
    const specs = [
      { id: 'flow-arrow-dispatch', size: 8, refX: 7.2, refY: 4, path: 'M1.2 1.6 L7.2 4 L1.2 6.4 L2.6 4 Z' },
      { id: 'flow-arrow-return', size: 8, refX: 7.2, refY: 4, path: 'M1.2 1.6 L7.2 4 L1.2 6.4 L2.6 4 Z' },
      { id: 'flow-arrow-peer', size: 7, refX: 6.2, refY: 3.5, path: 'M1 1.4 L6.2 3.5 L1 5.6 L2.2 3.5 Z' },
      { id: 'flow-arrow-sink', size: 7, refX: 6.2, refY: 3.5, path: 'M1 1.4 L6.2 3.5 L1 5.6 L2.2 3.5 Z' },
    ];
    for (const s of specs) {
      const marker = createSvgElement(documentRef, 'marker', {
        id: s.id,
        viewBox: `0 0 ${s.size} ${s.size}`,
        markerWidth: String(s.size),
        markerHeight: String(s.size),
        refX: String(s.refX),
        refY: String(s.refY),
        orient: 'auto',
        markerUnits: 'userSpaceOnUse',
      });
      marker.appendChild(createSvgElement(documentRef, 'path', { d: s.path, fill: 'context-stroke' }));
      defs.appendChild(marker);
    }
    return defs;
  }

  function roundEdgeCoord(n: number): number {
    return Math.round(n * 10) / 10;
  }

  interface FlowEndpoint {
    id: string;
    x: number;
    y: number;
    radius: number;
    halfHeight: number;
    column: number;
    isCircle: boolean;
  }

  interface ObstacleBox {
    id: string;
    left: number;
    right: number;
    top: number;
    bottom: number;
  }

  interface EdgeRouteContext {
    portOffsets: Map<string, { dispatchY: number; returnY: number }>;
    bypassLanes: Map<string, { useTop: boolean; corridorY: number; laneIdx: number; hasReversePair: boolean }>;
    obstacles: ObstacleBox[];
    canvasHeight: number;
    minCorridorY: number;
    maxCorridorY: number;
  }

  function cubicHitsAnyBox(
    sx: number,
    sy: number,
    c1x: number,
    c1y: number,
    c2x: number,
    c2y: number,
    tx: number,
    ty: number,
    boxes: readonly ObstacleBox[],
  ): boolean {
    if (boxes.length === 0) return false;
    for (let i = 1; i <= 32; i += 1) {
      const t = i / 33;
      const mt = 1 - t;
      const x = mt * mt * mt * sx + 3 * mt * mt * t * c1x + 3 * mt * t * t * c2x + t * t * t * tx;
      const y = mt * mt * mt * sy + 3 * mt * mt * t * c1y + 3 * mt * t * t * c2y + t * t * t * ty;
      for (const box of boxes) {
        if (x >= box.left && x <= box.right && y >= box.top && y <= box.bottom) return true;
      }
    }
    return false;
  }

  function buildEdgeRouteContext(
    edges: FlowLayout['edges'],
    points: ReadonlyMap<string, FlowEndpoint>,
    canvasHeight: number,
  ): EdgeRouteContext {
    const portOffsets = new Map<string, { dispatchY: number; returnY: number }>();
    const childrenByParent = new Map<string, FlowLayout['edges']>();
    const pairKeys = new Set<string>();
    for (const edge of edges) {
      if (edge.kind !== 'sink') pairKeys.add(`${edge.fromId}->${edge.toId}`);
      if (edge.kind !== 'dispatch') continue;
      const from = points.get(edge.fromId);
      const to = points.get(edge.toId);
      if (!from || !to || Math.abs(from.column - to.column) >= 2) continue;
      const list = childrenByParent.get(edge.fromId) ?? [];
      list.push(edge);
      childrenByParent.set(edge.fromId, list);
    }
    for (const [parentId, list] of childrenByParent) {
      const parent = points.get(parentId);
      if (!parent) continue;
      if (list.length === 1) {
        const edge = list[0];
        portOffsets.set(`${parentId}->${edge.toId}`, {
          dispatchY: edge.bidirectional ? -8 : 0,
          returnY: 8,
        });
        continue;
      }
      const sorted = [...list].sort((a, b) => (points.get(a.toId)?.y ?? 0) - (points.get(b.toId)?.y ?? 0));
      const span = Math.max(12, Math.min(22, parent.halfHeight - 12));
      for (let i = 0; i < sorted.length; i += 1) {
        const edge = sorted[i];
        const bandY = -span + (2 * span * i) / (sorted.length - 1);
        portOffsets.set(`${parentId}->${edge.toId}`, {
          dispatchY: edge.bidirectional ? bandY - 5 : bandY,
          returnY: bandY + 5,
        });
      }
    }

    const bypassLanes = new Map<string, { useTop: boolean; corridorY: number; laneIdx: number; hasReversePair: boolean }>();
    const topSpans: Array<[number, number]> = [];
    const bottomSpans: Array<[number, number]> = [];
    const allocLane = (spans: Array<[number, number]>, minCol: number, maxCol: number): number => {
      let lane = 0;
      while (lane < spans.length) {
        const [a, b] = spans[lane];
        if (maxCol <= a || minCol >= b) break;
        lane += 1;
      }
      if (lane === spans.length) spans.push([minCol, maxCol]);
      else spans[lane] = [Math.min(spans[lane][0], minCol), Math.max(spans[lane][1], maxCol)];
      return lane;
    };
    const allEndpoints = Array.from(points.values());
    const obstacles: ObstacleBox[] = allEndpoints.map((p) => ({
      id: p.id,
      left: p.x - p.radius - 8,
      right: p.x + p.radius + 8,
      top: p.y - p.halfHeight - 8,
      bottom: p.y + p.halfHeight + 8,
    }));

    const minCorridorY = Math.min(10, ...allEndpoints.map((p) => p.y - p.halfHeight - 24));
    const maxCorridorY = Math.max(canvasHeight - 10, ...allEndpoints.map((p) => p.y + p.halfHeight + 24));

    for (const edge of edges) {
      const from = points.get(edge.fromId);
      const to = points.get(edge.toId);
      if (!from || !to || Math.abs(from.column - to.column) < 2) continue;

      const minCol = Math.min(from.column, to.column);
      const maxCol = Math.max(from.column, to.column);
      const inter = allEndpoints.filter((p) => p.column > minCol && p.column < maxCol);
      const minTop = inter.length > 0 ? Math.min(...inter.map((p) => p.y - p.halfHeight)) : Math.min(from.y, to.y);
      const maxBottom = inter.length > 0 ? Math.max(...inter.map((p) => p.y + p.halfHeight)) : Math.max(from.y, to.y);
      const involvesAnchor = from.isCircle || to.isCircle;
      const midY = (from.y + to.y) / 2;
      const useTop = edge.kind === 'sink'
        ? from.y <= canvasHeight / 2
        : involvesAnchor
          ? midY <= canvasHeight / 2 + 12
          : midY <= canvasHeight / 2;
      const laneIdx = useTop ? allocLane(topSpans, minCol, maxCol) : allocLane(bottomSpans, minCol, maxCol);
      const corridorY = useTop
        ? Math.max(minCorridorY, minTop - 26 - laneIdx * 15)
        : Math.min(maxCorridorY, maxBottom + 26 + laneIdx * 15);
      const key = `${edge.kind}:${edge.fromId}->${edge.toId}`;
      const hasReversePair = pairKeys.has(`${edge.toId}->${edge.fromId}`);
      bypassLanes.set(key, { useTop, corridorY, laneIdx, hasReversePair });
    }
    return { portOffsets, bypassLanes, obstacles, canvasHeight, minCorridorY, maxCorridorY };
  }

  function computeBypassCorridorPath(
    edge: FlowLayout['edges'][number],
    from: FlowEndpoint,
    to: FlowEndpoint,
    bypass: { useTop: boolean; corridorY: number; laneIdx: number; hasReversePair: boolean },
    routeCtx: EdgeRouteContext,
  ): { d: string; endX: number; endY: number; anchorX: number; anchorY: number } {
    const dir = to.x >= from.x ? 1 : -1;
    const { useTop, laneIdx, hasReversePair } = bypass;
    const ySign = useTop ? -1 : 1;
    const laneOffset = edge.kind === 'return'
      ? 8
      : hasReversePair && edge.kind === 'dispatch'
        ? -8
        : 0;

    const cardAttachY = (p: FlowEndpoint, bias: number): number => {
      const minY = p.y - p.halfHeight + 10;
      const maxY = p.y + p.halfHeight - 10;
      const raw = minY <= maxY ? p.y + bias : p.y;
      return Math.max(minY, Math.min(maxY, raw));
    };

    const circleAngle = (isTop: boolean, lane: number): number => {
      const base = isTop ? -0.52 : 0.52;
      const delta = lane === 0 ? 0 : (lane % 2 === 1 ? 0.16 : -0.14);
      return base + (isTop ? -delta : delta);
    };

    let sx: number;
    let sy: number;
    if (from.isCircle) {
      const ang = circleAngle(useTop, laneIdx);
      sx = from.x + dir * (from.radius * Math.cos(ang));
      sy = from.y + from.radius * Math.sin(ang);
    } else {
      sx = from.x + dir * from.radius;
      sy = cardAttachY(from, laneOffset !== 0 ? laneOffset : ySign * Math.min(12, Math.max(4, from.halfHeight - 14)));
    }

    let tx: number;
    let ty: number;
    if (to.isCircle) {
      const ang = circleAngle(useTop, laneIdx);
      tx = to.x - dir * (to.radius * Math.cos(ang));
      ty = to.y + to.radius * Math.sin(ang);
    } else {
      tx = to.x - dir * to.radius;
      ty = cardAttachY(to, laneOffset !== 0 ? laneOffset : ySign * Math.min(12, Math.max(4, to.halfHeight - 14)));
    }

    const otherBoxes = routeCtx.obstacles.filter((b) => b.id !== from.id && b.id !== to.id);
    const spanX = tx - sx;

    if (Math.abs(to.x - from.x) < from.radius + to.radius + 16) {
      const goDown = to.y >= from.y;
      const sxVert = from.x + laneOffset;
      const txVert = to.x + laneOffset;
      const syVert = circleEdgeY(from, sxVert, goDown ? 1 : -1);
      const tyVert = circleEdgeY(to, txVert, goDown ? -1 : 1);
      const midYVert = (syVert + tyVert) / 2;
      return {
        d: `M${roundEdgeCoord(sxVert)} ${roundEdgeCoord(syVert)} C${roundEdgeCoord(sxVert)} ${roundEdgeCoord(midYVert)},${roundEdgeCoord(txVert)} ${roundEdgeCoord(midYVert)},${roundEdgeCoord(txVert)} ${roundEdgeCoord(tyVert)}`,
        endX: roundEdgeCoord(txVert),
        endY: roundEdgeCoord(tyVert),
        anchorX: roundEdgeCoord(txVert),
        anchorY: roundEdgeCoord(tyVert),
      };
    }

    // Try a clean direct S-curve first when there are no reverse-lane conflicts and zero card collisions
    if (!hasReversePair) {
      const dc1x = sx + spanX * 0.45;
      const dc2x = sx + spanX * 0.55;
      if (!cubicHitsAnyBox(sx, sy, dc1x, sy, dc2x, ty, tx, ty, otherBoxes)) {
        return {
          d: `M${roundEdgeCoord(sx)} ${roundEdgeCoord(sy)} C${roundEdgeCoord(dc1x)} ${roundEdgeCoord(sy)},${roundEdgeCoord(dc2x)} ${roundEdgeCoord(ty)},${roundEdgeCoord(tx)} ${roundEdgeCoord(ty)}`,
          endX: roundEdgeCoord(tx),
          endY: roundEdgeCoord(ty),
          anchorX: roundEdgeCoord(tx),
          anchorY: roundEdgeCoord(ty),
        };
      }
    }

    // Sweeping outer arch guaranteed clear of every obstacle box
    const avgY = (sy + ty) / 2;
    let apexY = useTop
      ? Math.min(bypass.corridorY, Math.min(sy, ty) - 24 - laneIdx * 12)
      : Math.max(bypass.corridorY, Math.max(sy, ty) + 24 + laneIdx * 12);
    const cx1 = sx + spanX * 0.22;
    const cx2 = sx + spanX * 0.78;
    let ctrlY = (apexY - 0.25 * avgY) / 0.75;
    for (let attempt = 0; attempt < 6; attempt += 1) {
      if (!cubicHitsAnyBox(sx, sy, cx1, ctrlY, cx2, ctrlY, tx, ty, otherBoxes)) break;
      apexY = useTop
        ? Math.max(routeCtx.minCorridorY - 2, apexY - 14)
        : Math.min(routeCtx.maxCorridorY + 2, apexY + 14);
      ctrlY = (apexY - 0.25 * avgY) / 0.75;
    }

    const d = `M${roundEdgeCoord(sx)} ${roundEdgeCoord(sy)} C${roundEdgeCoord(cx1)} ${roundEdgeCoord(ctrlY)},${roundEdgeCoord(cx2)} ${roundEdgeCoord(ctrlY)},${roundEdgeCoord(tx)} ${roundEdgeCoord(ty)}`;
    return {
      d,
      endX: roundEdgeCoord(tx),
      endY: roundEdgeCoord(ty),
      anchorX: roundEdgeCoord(tx),
      anchorY: roundEdgeCoord(ty),
    };
  }

  function circleEdgeY(p: FlowEndpoint, x: number, dir: 1 | -1): number {
    if (!p.isCircle) return p.y + dir * p.halfHeight;
    const dx = Math.min(p.radius * 0.9, Math.abs(x - p.x));
    return p.y + dir * Math.sqrt(Math.max(0, p.radius * p.radius - dx * dx));
  }

  function computeFlowEdgePath(
    edge: FlowLayout['edges'][number],
    from: FlowEndpoint,
    to: FlowEndpoint,
    routeCtx: EdgeRouteContext,
  ): { d: string; endX: number; endY: number; anchorX: number; anchorY: number } {
    const bypass = routeCtx.bypassLanes.get(`${edge.kind}:${edge.fromId}->${edge.toId}`);
    if (bypass) {
      return computeBypassCorridorPath(edge, from, to, bypass, routeCtx);
    }
    const circleEdgeX = (p: FlowEndpoint, y: number, dir: 1 | -1): number => {
      if (!p.isCircle) return p.x + dir * p.radius;
      const dy = Math.min(p.radius * 0.9, Math.abs(y - p.y));
      return p.x + dir * Math.sqrt(Math.max(0, p.radius * p.radius - dy * dy));
    };
    const horizontalCubic = (x1: number, y1: number, x2: number, y2: number) => {
      const bend = (x1 + x2) / 2;
      return {
        d: `M${roundEdgeCoord(x1)} ${roundEdgeCoord(y1)} C${roundEdgeCoord(bend)} ${roundEdgeCoord(y1)},${roundEdgeCoord(bend)} ${roundEdgeCoord(y2)},${roundEdgeCoord(x2)} ${roundEdgeCoord(y2)}`,
        endX: roundEdgeCoord(x2),
        endY: roundEdgeCoord(y2),
        anchorX: roundEdgeCoord(x2),
        anchorY: roundEdgeCoord(y2),
      };
    };
    const verticalCubic = (xShift: number) => {
      const goDown = to.y >= from.y;
      const sx = from.x + xShift;
      const tx = to.x + xShift;
      const sy = circleEdgeY(from, sx, goDown ? 1 : -1);
      const ty = circleEdgeY(to, tx, goDown ? -1 : 1);
      const midY = (sy + ty) / 2;
      return {
        d: `M${roundEdgeCoord(sx)} ${roundEdgeCoord(sy)} C${roundEdgeCoord(sx)} ${roundEdgeCoord(midY)},${roundEdgeCoord(tx)} ${roundEdgeCoord(midY)},${roundEdgeCoord(tx)} ${roundEdgeCoord(ty)}`,
        endX: roundEdgeCoord(tx),
        endY: roundEdgeCoord(ty),
        anchorX: roundEdgeCoord(tx),
        anchorY: roundEdgeCoord(ty),
      };
    };

    if (edge.kind === 'return') {
      const pairOffsets = routeCtx.portOffsets.get(`${edge.toId}->${edge.fromId}`);
      const portOffset = pairOffsets ? pairOffsets.returnY : 8;
      const y1 = from.y + 7;
      const y2 = to.y + portOffset;
      const x1L = circleEdgeX(from, y1, -1);
      const x2R = circleEdgeX(to, y2, 1);
      if (x1L >= x2R + 8) return horizontalCubic(x1L, y1, x2R, y2);
      const x1R = circleEdgeX(from, y1, 1);
      const x2L = circleEdgeX(to, y2, -1);
      if (x2L >= x1R + 8) return horizontalCubic(x1R, y1, x2L, y2);
      return verticalCubic(8);
    }
    if (edge.kind === 'context' || edge.kind === 'read') {
      const isRead = edge.kind === 'read';
      if (Math.abs(from.x - to.x) < 12) {
        const otherBoxes = routeCtx.obstacles.filter((b) => b.id !== from.id && b.id !== to.id);
        const spanBoost = Math.min(28, Math.abs(from.y - to.y) * 0.08);
        const desiredOut = (isRead ? 36 : 24) + spanBoost;
        const x1R = from.x + from.radius;
        const x2R = to.x + to.radius;
        let chosenX1 = x1R;
        let chosenX2 = x2R;
        let chosenArcX = Math.max(x1R, x2R) + desiredOut;
        let resolved = false;
        for (const out of [desiredOut, Math.min(desiredOut, 22), 14, 10]) {
          const candArcX = Math.max(x1R, x2R) + out;
          if (!cubicHitsAnyBox(x1R, from.y, candArcX, from.y, candArcX, to.y, x2R, to.y, otherBoxes)) {
            chosenArcX = candArcX;
            resolved = true;
            break;
          }
        }
        if (!resolved) {
          const x1L = from.x - from.radius;
          const x2L = to.x - to.radius;
          for (const out of [desiredOut, Math.min(desiredOut, 22), 14, 10]) {
            const candArcX = Math.min(x1L, x2L) - out;
            if (!cubicHitsAnyBox(x1L, from.y, candArcX, from.y, candArcX, to.y, x2L, to.y, otherBoxes)) {
              chosenX1 = x1L;
              chosenX2 = x2L;
              chosenArcX = candArcX;
              resolved = true;
              break;
            }
          }
          if (!resolved) {
            chosenArcX = Math.max(x1R, x2R) + 12;
          }
        }
        return {
          d: `M${roundEdgeCoord(chosenX1)} ${roundEdgeCoord(from.y)} C${roundEdgeCoord(chosenArcX)} ${roundEdgeCoord(from.y)},${roundEdgeCoord(chosenArcX)} ${roundEdgeCoord(to.y)},${roundEdgeCoord(chosenX2)} ${roundEdgeCoord(to.y)}`,
          endX: roundEdgeCoord(chosenX2),
          endY: roundEdgeCoord(to.y),
          anchorX: roundEdgeCoord(chosenX2),
          anchorY: roundEdgeCoord(to.y),
        };
      }
      const leftToRight = from.x < to.x;
      const yOffset = isRead ? 8 : -8;
      const y1 = from.y + yOffset;
      const y2 = to.y + yOffset;
      const x1 = circleEdgeX(from, y1, leftToRight ? 1 : -1);
      const x2 = circleEdgeX(to, y2, leftToRight ? -1 : 1);
      if ((leftToRight && x2 < x1 + 6) || (!leftToRight && x1 < x2 + 6)) {
        return verticalCubic(isRead ? 10 : -10);
      }
      const midY = (y1 + y2) / 2 + (isRead ? 28 : -28);
      const c1x = x1 + (x2 - x1) * 0.35;
      const c2x = x1 + (x2 - x1) * 0.65;
      return {
        d: `M${roundEdgeCoord(x1)} ${roundEdgeCoord(y1)} C${roundEdgeCoord(c1x)} ${roundEdgeCoord(midY)},${roundEdgeCoord(c2x)} ${roundEdgeCoord(midY)},${roundEdgeCoord(x2)} ${roundEdgeCoord(y2)}`,
        endX: roundEdgeCoord(x2),
        endY: roundEdgeCoord(y2),
        anchorX: roundEdgeCoord(x2),
        anchorY: roundEdgeCoord(y2),
      };
    }
    const pairOffsets = edge.kind === 'dispatch' ? routeCtx.portOffsets.get(`${edge.fromId}->${edge.toId}`) : undefined;
    const startOffset = pairOffsets ? pairOffsets.dispatchY : (edge.kind === 'dispatch' && edge.bidirectional ? -8 : 0);
    const endOffset = edge.kind === 'dispatch' && edge.bidirectional ? -7 : 0;
    const y1 = from.y + startOffset;
    const y2 = to.y + endOffset;
    const x1R = circleEdgeX(from, y1, 1);
    const x2L = circleEdgeX(to, y2, -1);
    if (x2L >= x1R + 8) return horizontalCubic(x1R, y1, x2L, y2);
    const x1L = circleEdgeX(from, y1, -1);
    const x2R = circleEdgeX(to, y2, 1);
    if (x1L >= x2R + 8) return horizontalCubic(x1L, y1, x2R, y2);
    return verticalCubic(edge.kind === 'dispatch' && edge.bidirectional ? -8 : 0);
  }

  function syncFlowPacket(
    documentRef: Document,
    existing: Element | undefined,
    packetKey: string,
    d: string,
    className: string,
    edgeStyle: string,
    dur: string,
    directional: boolean,
  ): Element {
    if (!existing) {
      const attrs: Record<string, string> = directional
        ? {
            'data-packet-key': packetKey,
            'data-path': d,
            class: className,
            points: '-3.6,-2.2 3,0 -3.6,2.2',
            style: edgeStyle,
          }
        : {
            'data-packet-key': packetKey,
            'data-path': d,
            class: className,
            r: '2.8',
            style: edgeStyle,
          };
      const packetEl = createSvgElement(documentRef, directional ? 'polygon' : 'circle', attrs);
      const motionAttrs: Record<string, string> = { dur, repeatCount: 'indefinite', path: d };
      if (directional) motionAttrs.rotate = 'auto';
      packetEl.appendChild(createSvgElement(documentRef, 'animateMotion', motionAttrs));
      return packetEl;
    }
    setAttrIfChanged(existing, 'class', className);
    setAttrIfChanged(existing, 'style', edgeStyle);
    if (existing.getAttribute('data-path') !== d) {
      existing.setAttribute('data-path', d);
      const motion = Array.from(existing.children)[0];
      if (motion) setAttrIfChanged(motion, 'path', d);
    }
    return existing;
  }

  function setFlowClassFlag(elem: HTMLElement | undefined | null, cls: string, active: boolean): void {
    if (!elem) return;
    const parts = elem.className.split(/\s+/).filter(Boolean);
    const exists = parts.includes(cls);
    if (active && !exists) elem.className = [...parts, cls].join(' ');
    else if (!active && exists) elem.className = parts.filter((p) => p !== cls).join(' ');
  }

  function closestFlowMatch(target: unknown, selector: string): HTMLElement | null {
    if (!target || typeof target !== 'object') return null;
    const obj = target as { closest?: (sel: string) => Element | null };
    if (typeof obj.closest === 'function') return obj.closest(selector) as HTMLElement | null;
    return null;
  }

  function computeEffectiveFlowScale(baseScale: number, factor = flowZoomFactor): number {
    return Math.round(Math.max(FLOW_MIN_SCALE, Math.min(FLOW_MAX_SCALE, baseScale * factor)) * 1000) / 1000;
  }

  function hasFlowViewportTransform(): boolean {
    return Math.abs(flowZoomFactor - 1) >= 0.001 || Math.abs(flowPanX) >= 0.5 || Math.abs(flowPanY) >= 0.5;
  }

  function buildFlowCanvasStyle(layout: FlowLayout, effectiveScale: number): string {
    const scaleRule = hasFlowViewportTransform()
      ? `;transform:translate(${roundEdgeCoord(flowPanX)}px,${roundEdgeCoord(flowPanY)}px) scale(${effectiveScale});transform-origin:0 0`
      : effectiveScale < 1
        ? `;transform:scale(${effectiveScale});transform-origin:0 0`
        : '';
    return `width:${layout.width}px;height:${layout.height}px;--flow-node-w:${layout.nodeWidth}px;--flow-coord-d:${layout.coordinator.radius * 2}px;--flow-sink-d:${layout.sink.radius * 2}px${scaleRule}`;
  }

  function applyFlowViewportToDom(scroller: HTMLElement, canvas: HTMLElement): void {
    if (lastFlowLayout) {
      lastFlowEffectiveScale = computeEffectiveFlowScale(lastFlowLayout.scale);
      setAttrIfChanged(canvas, 'style', buildFlowCanvasStyle(lastFlowLayout, lastFlowEffectiveScale));
    }
    const readout = scroller.querySelector<HTMLElement>('.flow-zoom-readout');
    if (readout) setTextIfChanged(readout, `${Math.round(lastFlowEffectiveScale * 100)}%`);
    const zoomOutBtn = scroller.querySelector<HTMLButtonElement>('[data-action="flow-zoom-out"]');
    if (zoomOutBtn) zoomOutBtn.disabled = lastFlowEffectiveScale <= FLOW_MIN_SCALE + 0.001;
    const zoomInBtn = scroller.querySelector<HTMLButtonElement>('[data-action="flow-zoom-in"]');
    if (zoomInBtn) zoomInBtn.disabled = lastFlowEffectiveScale >= FLOW_MAX_SCALE - 0.001;
    const resetBtn = scroller.querySelector<HTMLButtonElement>('[data-action="flow-zoom-reset"]');
    if (resetBtn) resetBtn.disabled = !hasFlowViewportTransform() && flowNodeOffsets.size === 0;
    if (selectedLiveRunId && !popoverManualPos) {
      const stage = livePanel?.querySelector?.<HTMLElement>('.flow-stage');
      const popover = stage?.querySelector<HTMLElement>('.flow-node-popover');
      const selectedRun = state.liveRuns.find((entry) => entry.runId === selectedLiveRunId);
      if (stage && popover && selectedRun && lastFlowSlotOf && popover.getAttribute('data-popover-run-id') === selectedLiveRunId) {
        positionFlowNodePopover(stage, popover, selectedRun, lastFlowSlotOf);
      }
    }
  }

  function cancelActivePopoverDrag(): void {
    if (!activePopoverDrag) return;
    setFlowClassFlag(activePopoverDrag.popover, 'is-dragging', false);
    if (activePopoverDrag.captureEl && typeof activePopoverDrag.captureEl.releasePointerCapture === 'function') {
      try {
        activePopoverDrag.captureEl.releasePointerCapture(activePopoverDrag.pointerId);
      } catch {
        // Ignore if capture already released
      }
    }
    activePopoverDrag = null;
  }

  function resetPopoverPositionState(): void {
    cancelActivePopoverDrag();
    popoverManualPos = null;
    popoverAnchoredPos = null;
    if (popoverMeasureRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(popoverMeasureRafId);
    }
    popoverMeasureRafId = null;
  }

  function cancelActiveFlowDrag(): void {
    cancelActivePopoverDrag();
    if (!activeFlowDrag) return;
    setFlowClassFlag(activeFlowDrag.nodeEl, 'is-dragging', false);
    setFlowClassFlag(activeFlowDrag.scroller, 'is-node-dragging', false);
    setFlowClassFlag(activeFlowDrag.scroller, 'is-panning', false);
    if (activeFlowDrag.captureEl && typeof activeFlowDrag.captureEl.releasePointerCapture === 'function') {
      try {
        activeFlowDrag.captureEl.releasePointerCapture(activeFlowDrag.pointerId);
      } catch {
        // Ignore if capture already released
      }
    }
    activeFlowDrag = null;
  }

  function resetFlowViewport(clearOffsets = true): void {
    cancelActiveFlowDrag();
    flowZoomFactor = 1;
    flowPanX = 0;
    flowPanY = 0;
    if (clearOffsets) flowNodeOffsets.clear();
  }

  function getFlowOffsetPoint(id: string, baseX: number, baseY: number): { x: number; y: number } {
    const offset = flowNodeOffsets.get(id);
    return offset ? { x: roundEdgeCoord(baseX + offset.dx), y: roundEdgeCoord(baseY + offset.dy) } : { x: baseX, y: baseY };
  }

  function buildFlowPoints(layout: FlowLayout): Map<string, FlowEndpoint> {
    const maxColumn = Math.max(0, ...layout.nodes.map((node) => node.column));
    const coordVisualRadius = Math.max(18, Math.round(layout.coordinator.radius * 0.78));
    const sinkVisualRadius = Math.max(16, Math.round(layout.sink.radius * 0.68));
    const defaultNodeHalfHeight = Math.max(36, Math.round(((lastFlowRowHeight || 68) - 14) / 2));
    const coordPos = getFlowOffsetPoint(COORDINATOR_ID, layout.coordinator.x, layout.coordinator.y);
    const sinkPos = getFlowOffsetPoint(SINK_ID, layout.sink.x, layout.sink.y);
    return new Map<string, FlowEndpoint>([
      [COORDINATOR_ID, {
        id: COORDINATOR_ID, x: coordPos.x, y: coordPos.y,
        radius: coordVisualRadius, halfHeight: coordVisualRadius, column: 0, isCircle: true,
      }],
      [SINK_ID, {
        id: SINK_ID, x: sinkPos.x, y: sinkPos.y,
        radius: sinkVisualRadius, halfHeight: sinkVisualRadius, column: maxColumn + 1, isCircle: true,
      }],
      ...layout.nodes.map(({ run, x, y, column }) => {
        const nodePos = getFlowOffsetPoint(run.runId, x, y);
        return [
          run.runId,
          {
            id: run.runId,
            x: nodePos.x,
            y: nodePos.y,
            radius: layout.nodeWidth / 2,
            halfHeight: measuredNodeHalfHeights.get(run.runId) ?? defaultNodeHalfHeight,
            column,
            isCircle: false,
          },
        ] as const;
      }),
    ]);
  }

  function syncFlowEdges(
    canvas: HTMLElement,
    layout: FlowLayout,
    points: ReadonlyMap<string, FlowEndpoint>,
    slotOf: (id: string) => number,
  ): Element | null {
    if (typeof doc.createElementNS !== 'function') return null;
    const routeCtx = buildEdgeRouteContext(layout.edges, points, layout.height);
    const activeFocusId = selectedLiveRunId || streamFilterRunId;
    let svg = canvas.querySelector('.flow-edges');
    if (!svg) {
      svg = createSvgElement(doc, 'svg', {
        class: 'flow-edges', viewBox: `0 0 ${layout.width} ${layout.height}`, 'aria-hidden': 'true',
      });
    } else {
      setAttrIfChanged(svg, 'viewBox', `0 0 ${layout.width} ${layout.height}`);
    }
    let defsEl: Element | undefined;
    const existingPaths = new Map<string, Element>();
    const existingAnchors = new Map<string, Element>();
    const existingPackets = new Map<string, Element>();
    for (const child of Array.from(svg.children)) {
      if (child.getAttribute('data-flow-defs') === 'true') {
        defsEl = child;
        continue;
      }
      const ek = child.getAttribute('data-edge-key');
      const ak = child.getAttribute('data-anchor-key');
      const pk = child.getAttribute('data-packet-key');
      if (ek) existingPaths.set(ek, child);
      else if (ak) existingAnchors.set(ak, child);
      else if (pk) existingPackets.set(pk, child);
    }
    if (!defsEl) defsEl = buildFlowArrowDefs(doc);

    const nextPaths: Element[] = [];
    const nextAnchors: Element[] = [];
    const nextPackets: Element[] = [];
    const allowMotion = !prefersReducedMotion();
    for (const edge of layout.edges) {
      const from = points.get(edge.fromId);
      const to = points.get(edge.toId);
      if (!from || !to) continue;
      const { d, anchorX, anchorY } = computeFlowEdgePath(edge, from, to, routeCtx);
      const { light, dark } = avatarSpec(slotOf(edge.botId)).palette;
      const edgeStyle = `--edge-light:${light.body};--edge-dark:${dark.body}`;
      const isPeer = edge.kind === 'context' || edge.kind === 'read';
      const edgeKey = edge.kind === 'dispatch' || edge.kind === 'sink'
        ? `${edge.fromId}->${edge.toId}`
        : `${edge.kind}:${edge.fromId}->${edge.toId}`;

      const isEdgeHighlighted = Boolean(activeFocusId && (edge.fromId === activeFocusId || edge.toId === activeFocusId));
      const isEdgeDimmed = Boolean(activeFocusId && !isEdgeHighlighted);
      const focusSuffix = isEdgeHighlighted ? ' is-edge-highlighted' : isEdgeDimmed ? ' is-edge-dimmed' : '';

      let edgeClass = 'flow-edge';
      let markerId = 'flow-arrow-dispatch';
      if (edge.kind === 'return') {
        edgeClass = edge.outcome === 'failed'
          ? 'flow-edge flow-edge-return flow-edge-return-failed'
          : 'flow-edge flow-edge-return';
        markerId = 'flow-arrow-return';
      } else if (isPeer) {
        edgeClass = 'flow-edge flow-edge-peer';
        markerId = 'flow-arrow-peer';
      } else {
        if (edge.kind === 'sink') markerId = 'flow-arrow-sink';
        if (edge.active) edgeClass = 'flow-edge flow-edge-active';
      }
      edgeClass += focusSuffix;

      const markerEnd = `url(#${markerId})`;
      let pathEl = existingPaths.get(edgeKey);
      if (!pathEl) {
        pathEl = createSvgElement(doc, 'path', {
          'data-edge-key': edgeKey,
          'data-edge-kind': edge.kind,
          'data-from-id': edge.fromId,
          'data-to-id': edge.toId,
          class: edgeClass,
          d,
          style: edgeStyle,
          'marker-end': markerEnd,
        });
      } else {
        setAttrIfChanged(pathEl, 'data-edge-kind', edge.kind);
        setAttrIfChanged(pathEl, 'data-from-id', edge.fromId);
        setAttrIfChanged(pathEl, 'data-to-id', edge.toId);
        setAttrIfChanged(pathEl, 'class', edgeClass);
        setAttrIfChanged(pathEl, 'd', d);
        setAttrIfChanged(pathEl, 'style', edgeStyle);
        setAttrIfChanged(pathEl, 'marker-end', markerEnd);
      }
      nextPaths.push(pathEl);

      if (edge.kind === 'return') {
        const anchorClass = `${edge.outcome === 'failed' ? 'flow-edge-anchor is-failed' : 'flow-edge-anchor'}${focusSuffix}`;
        let anchorEl = existingAnchors.get(edgeKey);
        if (!anchorEl) {
          anchorEl = createSvgElement(doc, 'circle', {
            'data-anchor-key': edgeKey,
            class: anchorClass,
            cx: String(anchorX),
            cy: String(anchorY),
            r: '2.4',
            style: edgeStyle,
          });
        } else {
          setAttrIfChanged(anchorEl, 'class', anchorClass);
          setAttrIfChanged(anchorEl, 'cx', String(anchorX));
          setAttrIfChanged(anchorEl, 'cy', String(anchorY));
          setAttrIfChanged(anchorEl, 'style', edgeStyle);
        }
        nextAnchors.push(anchorEl);
      }

      if (allowMotion) {
        if ((edge.kind === 'dispatch' || edge.kind === 'sink') && edge.active) {
          nextPackets.push(syncFlowPacket(
            doc, existingPackets.get(edgeKey), edgeKey, d, 'flow-edge-packet', edgeStyle, '1.65s', false,
          ));
        } else if (edge.kind === 'return') {
          const retClass = edge.outcome === 'failed'
            ? `flow-edge-return-packet is-failed${focusSuffix}`
            : `flow-edge-return-packet${focusSuffix}`;
          nextPackets.push(syncFlowPacket(
            doc, existingPackets.get(edgeKey), edgeKey, d, retClass, edgeStyle, '2.2s', true,
          ));
        } else if (isPeer) {
          nextPackets.push(syncFlowPacket(
            doc, existingPackets.get(edgeKey), edgeKey, d, `flow-edge-peer-packet${focusSuffix}`, edgeStyle, '2.0s', true,
          ));
        }
      }
    }
    syncElementChildren(svg, [defsEl, ...nextPaths, ...nextAnchors, ...nextPackets]);
    return svg;
  }

  function recomputeFlowGraphPositions(scroller: HTMLElement, canvas: HTMLElement): void {
    if (!lastFlowLayout || !lastFlowSlotOf) return;
    const position = ({ x, y }: { x: number; y: number }): string => `left:${x}px;top:${y}px`;
    const coordAnchor = canvas.querySelector<HTMLElement>('[data-anchor="coordinator"]');
    if (coordAnchor) {
      setAttrIfChanged(coordAnchor, 'style', position(getFlowOffsetPoint(COORDINATOR_ID, lastFlowLayout.coordinator.x, lastFlowLayout.coordinator.y)));
    }
    const sinkAnchor = canvas.querySelector<HTMLElement>('[data-anchor="sink"]');
    if (sinkAnchor) {
      setAttrIfChanged(sinkAnchor, 'style', position(getFlowOffsetPoint(SINK_ID, lastFlowLayout.sink.x, lastFlowLayout.sink.y)));
    }
    const nodeById = new Map(lastFlowLayout.nodes.map((node) => [node.run.runId, node]));
    for (const nodeEl of canvas.querySelectorAll<HTMLElement>('.flow-node')) {
      const nid = nodeEl.getAttribute('data-node-id');
      const node = nid ? nodeById.get(nid) : undefined;
      if (!node) continue;
      const pos = getFlowOffsetPoint(node.run.runId, node.x, node.y);
      setAttrIfChanged(nodeEl, 'style', `${position(pos)};--stagger-i:${Math.min(node.index - 1, 7)}`);
    }
    syncFlowEdges(canvas, lastFlowLayout, buildFlowPoints(lastFlowLayout), lastFlowSlotOf);
    applyFlowViewportToDom(scroller, canvas);
  }

  function zoomFlowAroundPoint(scroller: HTMLElement, nextZoomFactor: number, clientX?: number, clientY?: number): void {
    const canvas = scroller.querySelector<HTMLElement>('.flow-canvas');
    if (!canvas || !lastFlowLayout) return;
    const baseScale = lastFlowBaseScale || 1;
    const oldScale = lastFlowEffectiveScale || baseScale;
    const newScale = computeEffectiveFlowScale(baseScale, nextZoomFactor);
    flowZoomFactor = newScale / baseScale;
    const fitBox = scroller.querySelector<HTMLElement>('.flow-fit-box');
    let anchorX = (lastFlowLayout.width * oldScale) / 2;
    let anchorY = (lastFlowLayout.height * oldScale) / 2;
    if (fitBox && typeof fitBox.getBoundingClientRect === 'function') {
      const fitRect = fitBox.getBoundingClientRect();
      if (clientX !== undefined && clientY !== undefined) {
        anchorX = clientX - fitRect.left;
        anchorY = clientY - fitRect.top;
      } else if (typeof scroller.getBoundingClientRect === 'function') {
        const scRect = scroller.getBoundingClientRect();
        anchorX = scRect.left + scRect.width / 2 - fitRect.left;
        anchorY = scRect.top + scRect.height / 2 - fitRect.top;
      }
    }
    const ratio = oldScale > 0 ? newScale / oldScale : 1;
    flowPanX = flowPanX + (anchorX - flowPanX) * (1 - ratio);
    flowPanY = flowPanY + (anchorY - flowPanY) * (1 - ratio);
    applyFlowViewportToDom(scroller, canvas);
  }

  function announceFlowMove(scroller: HTMLElement, text: string): void {
    const region = scroller.querySelector<HTMLElement>('.flow-live-region');
    if (!region) return;
    setTextIfChanged(region, text);
    if (flowAnnounceTimer !== undefined) clearTimeout(flowAnnounceTimer);
    flowAnnounceTimer = setTimeout(() => {
      flowAnnounceTimer = undefined;
      if (!tornDown && region) setTextIfChanged(region, '');
    }, 1_200);
  }

  function bindFlowViewportInteractions(scroller: HTMLElement): void {
    if (boundFlowScrollers.has(scroller)) return;
    boundFlowScrollers.add(scroller);
    scroller.addEventListener('wheel', (ev) => {
      const wheelEv = ev as WheelEvent;
      if (closestFlowMatch(wheelEv.target, '.flow-viewport-controls')) return;
      if (typeof wheelEv.preventDefault === 'function') wheelEv.preventDefault();
      const rawDelta = typeof wheelEv.deltaY === 'number' ? wheelEv.deltaY : 0;
      if (rawDelta === 0) return;
      const deltaPx = wheelEv.deltaMode === 1 ? rawDelta * 16 : wheelEv.deltaMode === 2 ? rawDelta * 240 : rawDelta;
      const clampedDelta = Math.max(-180, Math.min(180, deltaPx));
      const sensitivity = wheelEv.ctrlKey ? 0.008 : 0.0018;
      const factor = Math.exp(-clampedDelta * sensitivity);
      zoomFlowAroundPoint(scroller, flowZoomFactor * factor, wheelEv.clientX, wheelEv.clientY);
    }, { passive: false } as unknown as AddEventListenerOptions);

    scroller.addEventListener('pointerdown', (ev) => {
      const ptrEv = ev as PointerEvent;
      if (ptrEv.button !== undefined && ptrEv.button !== 0) return;
      if (closestFlowMatch(ptrEv.target, '.flow-viewport-controls')) return;
      cancelActiveFlowDrag();
      const canvas = scroller.querySelector<HTMLElement>('.flow-canvas');
      if (!canvas || !lastFlowLayout) return;

      const nodeEl = closestFlowMatch(ptrEv.target, '.flow-node');
      const anchorEl = nodeEl ? null : closestFlowMatch(ptrEv.target, '.flow-anchor');
      const targetEl = nodeEl ?? anchorEl;
      let nodeId: string | undefined;
      let baseX: number | undefined;
      let baseY: number | undefined;
      if (nodeEl) {
        nodeId = nodeEl.getAttribute('data-node-id') ?? undefined;
        const found = nodeId ? lastFlowLayout.nodes.find((n) => n.run.runId === nodeId) : undefined;
        if (found) {
          baseX = found.x;
          baseY = found.y;
        }
      } else if (anchorEl) {
        const kind = anchorEl.getAttribute('data-anchor');
        if (kind === 'coordinator') {
          nodeId = COORDINATOR_ID;
          baseX = lastFlowLayout.coordinator.x;
          baseY = lastFlowLayout.coordinator.y;
        } else if (kind === 'sink') {
          nodeId = SINK_ID;
          baseX = lastFlowLayout.sink.x;
          baseY = lastFlowLayout.sink.y;
        }
      }

      if (targetEl && nodeId && baseX !== undefined && baseY !== undefined) {
        const current = flowNodeOffsets.get(nodeId) ?? { dx: 0, dy: 0 };
        activeFlowDrag = {
          kind: 'node',
          pointerId: ptrEv.pointerId ?? 1,
          nodeId,
          nodeEl: targetEl,
          baseX,
          baseY,
          scroller,
          canvas,
          startClientX: ptrEv.clientX ?? 0,
          startClientY: ptrEv.clientY ?? 0,
          origX: current.dx,
          origY: current.dy,
          hasMoved: false,
        };
      } else {
        activeFlowDrag = {
          kind: 'pan',
          pointerId: ptrEv.pointerId ?? 1,
          scroller,
          canvas,
          startClientX: ptrEv.clientX ?? 0,
          startClientY: ptrEv.clientY ?? 0,
          origX: flowPanX,
          origY: flowPanY,
          hasMoved: false,
        };
      }
    });

    scroller.addEventListener('dblclick', (ev) => {
      if (closestFlowMatch(ev.target, '.flow-node, .flow-anchor, .flow-viewport-controls')) return;
      const canvas = scroller.querySelector<HTMLElement>('.flow-canvas');
      if (!canvas) return;
      resetFlowViewport(false);
      applyFlowViewportToDom(scroller, canvas);
    });

    scroller.addEventListener('keydown', (ev) => {
      const kEv = ev as KeyboardEvent;
      if (kEv.target !== scroller || isImeComposingKeyEvent(ev)) return;
      const canvas = scroller.querySelector<HTMLElement>('.flow-canvas');
      if (!canvas) return;
      if (kEv.key === '+' || kEv.key === '=') {
        kEv.preventDefault();
        zoomFlowAroundPoint(scroller, flowZoomFactor * 1.2);
      } else if (kEv.key === '-' || kEv.key === '_') {
        kEv.preventDefault();
        zoomFlowAroundPoint(scroller, flowZoomFactor / 1.2);
      } else if (kEv.key === '0') {
        kEv.preventDefault();
        resetFlowViewport(true);
        recomputeFlowGraphPositions(scroller, canvas);
      }
    });
  }

  function ensureFlowViewportControls(scroller: HTMLElement, t: UiMessages): { controls: HTMLElement; liveRegion: HTMLElement } {
    let controls = scroller.querySelector<HTMLElement>('.flow-viewport-controls');
    if (!controls) {
      const zoomOutBtn = el('button', {
        type: 'button',
        className: 'flow-vc-btn',
        'data-action': 'flow-zoom-out',
        'aria-label': t.live.zoomOutAria,
        title: t.live.zoomOutAria,
      }, ['−']);
      const readoutEl = el('span', { className: 'flow-zoom-readout', 'aria-live': 'off' }, [
        `${Math.round(lastFlowEffectiveScale * 100)}%`,
      ]);
      const zoomInBtn = el('button', {
        type: 'button',
        className: 'flow-vc-btn',
        'data-action': 'flow-zoom-in',
        'aria-label': t.live.zoomInAria,
        title: t.live.zoomInAria,
      }, ['+']);
      const resetBtn = el('button', {
        type: 'button',
        className: 'flow-vc-btn flow-vc-reset',
        'data-action': 'flow-zoom-reset',
        'aria-label': t.live.resetViewportAria,
        title: t.live.resetViewportAria,
      }, [t.live.resetViewportLabel]);

      zoomOutBtn.addEventListener('click', (ev) => {
        (ev as { stopPropagation?: () => void }).stopPropagation?.();
        zoomFlowAroundPoint(scroller, flowZoomFactor / 1.2);
      });
      zoomInBtn.addEventListener('click', (ev) => {
        (ev as { stopPropagation?: () => void }).stopPropagation?.();
        zoomFlowAroundPoint(scroller, flowZoomFactor * 1.2);
      });
      resetBtn.addEventListener('click', (ev) => {
        (ev as { stopPropagation?: () => void }).stopPropagation?.();
        const canvas = scroller.querySelector<HTMLElement>('.flow-canvas');
        resetFlowViewport(true);
        if (canvas) recomputeFlowGraphPositions(scroller, canvas);
      });
      controls = el('div', {
        className: 'flow-viewport-controls',
        role: 'toolbar',
        'aria-label': t.live.zoomControlsAria,
      }, [zoomOutBtn, readoutEl, zoomInBtn, resetBtn]);
    } else {
      setAttrIfChanged(controls, 'aria-label', t.live.zoomControlsAria);
      const outBtn = controls.querySelector<HTMLElement>('[data-action="flow-zoom-out"]');
      if (outBtn) {
        setAttrIfChanged(outBtn, 'aria-label', t.live.zoomOutAria);
        setAttrIfChanged(outBtn, 'title', t.live.zoomOutAria);
      }
      const inBtn = controls.querySelector<HTMLElement>('[data-action="flow-zoom-in"]');
      if (inBtn) {
        setAttrIfChanged(inBtn, 'aria-label', t.live.zoomInAria);
        setAttrIfChanged(inBtn, 'title', t.live.zoomInAria);
      }
      const rstBtn = controls.querySelector<HTMLElement>('[data-action="flow-zoom-reset"]');
      if (rstBtn) {
        setAttrIfChanged(rstBtn, 'aria-label', t.live.resetViewportAria);
        setAttrIfChanged(rstBtn, 'title', t.live.resetViewportAria);
        setTextIfChanged(rstBtn, t.live.resetViewportLabel);
      }
    }
    let liveRegion = scroller.querySelector<HTMLElement>('.flow-live-region');
    if (!liveRegion) {
      liveRegion = el('div', { className: 'visually-hidden flow-live-region', 'aria-live': 'polite' });
    }
    return { controls, liveRegion };
  }

  // Syncs Live flow graph in place by runId and edge key so 4s polling and resizes do not reset animations.
  function syncFlowGraph(
    scroller: HTMLElement,
    t: UiMessages,
    tree: RunTree,
    slotOf: (id: string) => number,
    minRowHeight: number,
  ): void {
    bindFlowViewportInteractions(scroller);
    const isWideFlow = isWideFlowViewport();
    lastIsWideFlow = isWideFlow;
    const effectiveExpanded = isWideFlow && flowNodeMode === 'expanded';
    const containerWidth = measureFlowWidth();
    const containerHeight = measureFlowHeight();
    const rowHeight = effectiveExpanded
      ? Math.max(minRowHeight, tree.runs.some((run) => isStalled(run)) ? 164 : 124)
      : Math.max(minRowHeight, tree.runs.some((run) => isStalled(run)) ? 108 : 68);
    lastFlowContainerWidth = containerWidth;
    lastFlowContainerHeight = containerHeight;
    lastFlowRowHeight = rowHeight;
    const layout = effectiveExpanded
      ? layoutRunTree(tree, { rowHeight, containerWidth, containerHeight, expanded: true })
      : layoutRunTree(tree, { rowHeight, containerWidth, containerHeight });
    const { coordinator, nodes, sink, width, height, scale, nodeWidth, compact } = layout;
    lastFlowBaseScale = scale;
    lastFlowEffectiveScale = computeEffectiveFlowScale(scale);
    lastFlowLayout = layout;
    lastFlowSlotOf = slotOf;
    setAttrIfChanged(scroller, 'aria-label', t.live.graph);

    let fitBox = scroller.querySelector<HTMLElement>('.flow-fit-box');
    const fitBoxStyle = `width:${Math.ceil(width * scale)}px;height:${Math.ceil(height * scale)}px`;
    let canvas = scroller.querySelector<HTMLElement>('.flow-canvas');
    const canvasClass = effectiveExpanded
      ? 'flow-canvas flow-canvas-expanded'
      : compact
        ? 'flow-canvas flow-canvas-compact'
        : 'flow-canvas';
    const canvasStyle = buildFlowCanvasStyle(layout, lastFlowEffectiveScale);
    if (!canvas) {
      canvas = el('div', { className: canvasClass, style: canvasStyle });
    } else {
      if (canvas.className !== canvasClass) canvas.className = canvasClass;
      setAttrIfChanged(canvas, 'style', canvasStyle);
    }
    if (!fitBox) {
      fitBox = el('div', { className: 'flow-fit-box', style: fitBoxStyle }, [canvas]);
    } else {
      setAttrIfChanged(fitBox, 'style', fitBoxStyle);
      if (canvas.parentElement !== fitBox) syncElementChildren(fitBox, [canvas]);
    }
    const { controls: viewportControls, liveRegion } = ensureFlowViewportControls(scroller, t);
    syncElementChildren(scroller, [fitBox, viewportControls, liveRegion]);
    applyFlowViewportToDom(scroller, canvas);

    const points = buildFlowPoints(layout);
    const desiredCanvasChildren: Element[] = [];
    const svg = syncFlowEdges(canvas, layout, points, slotOf);
    if (svg) desiredCanvasChildren.push(svg);

    const position = ({ x, y }: { x: number; y: number }): string => `left:${x}px;top:${y}px`;
    const coordPos = getFlowOffsetPoint(COORDINATOR_ID, coordinator.x, coordinator.y);
    const coordDragging = Boolean(activeFlowDrag?.hasMoved && activeFlowDrag.nodeId === COORDINATOR_ID);
    const coordWrapClass = `flow-anchor${coordDragging ? ' is-dragging' : ''}`;
    let coordAnchor = canvas.querySelector<HTMLElement>('[data-anchor="coordinator"]');
    const coordLabelText = `Antigravity · ${t.live.coordinator}`;
    const coordStatusClass = `flow-coordinator flow-status-${tree.status}`;
    if (!coordAnchor) {
      coordAnchor = el('div', { className: coordWrapClass, 'data-anchor': 'coordinator', style: position(coordPos) }, [
        el('div', { className: coordStatusClass }, [createAntigravityIcon(doc)]),
        el('span', { className: 'flow-anchor-label' }, [coordLabelText]),
      ]);
    } else {
      if (coordAnchor.className !== coordWrapClass) coordAnchor.className = coordWrapClass;
      setAttrIfChanged(coordAnchor, 'style', position(coordPos));
      const ring = coordAnchor.querySelector<HTMLElement>('.flow-coordinator');
      if (ring && ring.className !== coordStatusClass) ring.className = coordStatusClass;
      const lbl = coordAnchor.querySelector<HTMLElement>('.flow-anchor-label');
      if (lbl) setTextIfChanged(lbl, coordLabelText);
    }
    desiredCanvasChildren.push(coordAnchor);

    const existingNodes = new Map<string, HTMLElement>();
    for (const nodeEl of canvas.querySelectorAll<HTMLElement>('.flow-node')) {
      const nid = nodeEl.getAttribute('data-node-id');
      if (nid) existingNodes.set(nid, nodeEl);
    }
    const avatarSize = 22;
    for (const node of nodes) {
      const { run, index, stalled } = node;
      const nodeSlot = slotOf(run.botId);
      const { light, dark } = avatarSpec(nodeSlot).palette;
      const nodePos = getFlowOffsetPoint(run.runId, node.x, node.y);
      const nodeStyle = `${position(nodePos)};--stagger-i:${Math.min(index - 1, 7)}`;
      const isDraggingNode = Boolean(activeFlowDrag?.hasMoved && activeFlowDrag.nodeId === run.runId);
      const nodeWrapClass = `flow-node${isDraggingNode ? ' is-dragging' : ''}`;
      const isSelected = selectedLiveRunId === run.runId;
      const isFocused = isSelected || streamFilterRunId === run.runId;
      const cardClass = `flow-node-card flow-status-${run.status}${isFocused ? ' flow-node-selected' : ''}${run.supersededByRunId ? ' flow-node-superseded' : ''}`;
      const cardStyle = `--bot-hue-l:${light.body};--bot-hue-d:${dark.body}`;
      const modelText = resolveRunModelAndEffort(run).modelLabel ?? t.live.cliDefaultModel;
      const excerptText = (run.handoff?.summary || run.lastProgress || run.error || run.task || '').trim();
      const showExcerpt = effectiveExpanded && excerptText.length > 0;
      let item = existingNodes.get(run.runId);
      if (!item) {
        const av = createBotAvatar(doc, nodeSlot, avatarSize);
        if (av) av.setAttribute('data-slot', String(nodeSlot));
        const card = el('div', {
          className: cardClass,
          'data-run-id': run.runId,
          'data-live-focus': liveNodeFocusKey(run.runId),
          role: 'button',
          tabindex: '0',
          'aria-expanded': String(isSelected),
          style: cardStyle,
        }, [
          av,
          el('div', { className: 'flow-node-text' }, [
            el('strong', { className: 'flow-node-name', title: run.botName }, [run.botName]),
            el('span', { className: 'flow-node-model', title: modelText }, [modelText]),
          ]),
          buildNodeStatusTrailing(run, t),
          showExcerpt ? el('p', { className: 'flow-node-excerpt', title: excerptText }, [excerptText]) : null,
        ]);
        card.addEventListener('click', (ev) => {
          (ev as { stopPropagation?: () => void }).stopPropagation?.();
          if (Date.now() < suppressFlowClickUntil) {
            suppressFlowClickUntil = 0;
            return;
          }
          const rid = card.getAttribute('data-run-id');
          if (rid) toggleLiveRunSelection(rid);
        });
        card.addEventListener('keydown', (ev) => {
          if (isImeComposingKeyEvent(ev)) return;
          const kEv = ev as KeyboardEvent;
          const key = kEv.key;
          if (key === 'Enter' || key === ' ') {
            ev.preventDefault();
            const rid = card.getAttribute('data-run-id');
            if (rid) toggleLiveRunSelection(rid);
            return;
          }
          const nudgeMap: Record<string, { dx: number; dy: number; dir: 'up' | 'down' | 'left' | 'right' }> = {
            ArrowUp: { dx: 0, dy: -FLOW_KEYBOARD_NUDGE_PX, dir: 'up' },
            ArrowDown: { dx: 0, dy: FLOW_KEYBOARD_NUDGE_PX, dir: 'down' },
            ArrowLeft: { dx: -FLOW_KEYBOARD_NUDGE_PX, dy: 0, dir: 'left' },
            ArrowRight: { dx: FLOW_KEYBOARD_NUDGE_PX, dy: 0, dir: 'right' },
          };
          const nudge = nudgeMap[key];
          if (nudge) {
            ev.preventDefault();
            const rid = card.getAttribute('data-run-id');
            const nodeScroller = closestFlowMatch(card, '.flow-scroll') ?? livePanel?.querySelector<HTMLElement>('.flow-scroll');
            const nodeCanvas = closestFlowMatch(card, '.flow-canvas') ?? livePanel?.querySelector<HTMLElement>('.flow-canvas');
            if (rid && nodeScroller && nodeCanvas) {
              const prev = flowNodeOffsets.get(rid) ?? { dx: 0, dy: 0 };
              flowNodeOffsets.set(rid, { dx: prev.dx + nudge.dx, dy: prev.dy + nudge.dy });
              recomputeFlowGraphPositions(nodeScroller, nodeCanvas);
              const labelName = card.querySelector('.flow-node-name')?.textContent || rid;
              announceFlowMove(nodeScroller, getMessages(state.locale).live.nodeMovedAria(labelName, nudge.dir));
            }
          }
        });
        item = el('div', { className: nodeWrapClass, 'data-node-id': run.runId, style: nodeStyle }, [card]);
        if (stalled) {
          item.appendChild(buildStalledNotice(run, Math.floor((run.idleMs ?? 0) / 60_000), t));
        }
      } else {
        if (item.className !== nodeWrapClass) item.className = nodeWrapClass;
        setAttrIfChanged(item, 'style', nodeStyle);
        const card = item.querySelector<HTMLElement>('.flow-node-card')!;
        if (card.className !== cardClass) card.className = cardClass;
        setAttrIfChanged(card, 'style', cardStyle);
        setAttrIfChanged(card, 'data-run-id', run.runId);
        setAttrIfChanged(card, 'data-live-focus', liveNodeFocusKey(run.runId));
        setAttrIfChanged(card, 'aria-expanded', String(isSelected));
        let avEl = card.querySelector('.bot-avatar');
        if (avEl) {
          if (avEl.getAttribute('data-slot') === String(nodeSlot)) {
            setAttrIfChanged(avEl, 'width', String(avatarSize));
            setAttrIfChanged(avEl, 'height', String(avatarSize));
          } else {
            const nextAv = createBotAvatar(doc, nodeSlot, avatarSize);
            if (nextAv) {
              nextAv.setAttribute('data-slot', String(nodeSlot));
              avEl = nextAv;
            }
          }
        }
        const textEl = card.querySelector<HTMLElement>('.flow-node-text');
        const nameEl = card.querySelector<HTMLElement>('.flow-node-name');
        if (nameEl) {
          setTextIfChanged(nameEl, run.botName);
          setAttrIfChanged(nameEl, 'title', run.botName);
        }
        const modelEl = card.querySelector<HTMLElement>('.flow-node-model');
        if (modelEl) {
          setTextIfChanged(modelEl, modelText);
          setAttrIfChanged(modelEl, 'title', modelText);
        }
        let trailingEl: HTMLElement | null = null;
        if (isNodeFailureStatus(run.status)) {
          const existingFail = card.querySelector<HTMLElement>('.flow-node-fail-badge');
          if (existingFail) {
            setTextIfChanged(existingFail, t.runStatusLabels.failed);
            trailingEl = existingFail;
          } else {
            trailingEl = buildNodeStatusTrailing(run, t);
          }
        } else if (run.status === 'running') {
          trailingEl = card.querySelector<HTMLElement>('.flow-node-running-dot') ?? buildNodeStatusTrailing(run, t);
        } else if (run.status === 'completed') {
          trailingEl = card.querySelector<HTMLElement>('.flow-node-check') ?? createCheckmarkBadge();
        }
        let excerptEl = card.querySelector<HTMLElement>('.flow-node-excerpt');
        if (showExcerpt) {
          if (!excerptEl) {
            excerptEl = el('p', { className: 'flow-node-excerpt', title: excerptText }, [excerptText]);
          } else {
            setTextIfChanged(excerptEl, excerptText);
            setAttrIfChanged(excerptEl, 'title', excerptText);
          }
        } else {
          excerptEl = null;
        }
        const desiredCardChildren = [avEl, textEl, trailingEl, excerptEl].filter((c): c is Element => Boolean(c));
        syncElementChildren(card, desiredCardChildren);

        const existingStalled = item.querySelector<HTMLElement>('.flow-stalled');
        if (stalled) {
          const nextStalled = buildStalledNotice(run, Math.floor((run.idleMs ?? 0) / 60_000), t);
          if (!existingStalled) {
            item.appendChild(nextStalled);
          } else if (!existingStalled.isEqualNode(nextStalled)) {
            syncElementChildren(item, [card, nextStalled]);
          }
        } else if (existingStalled) {
          syncElementChildren(item, [card]);
        }
      }
      desiredCanvasChildren.push(item);
    }

    const sinkPos = getFlowOffsetPoint(SINK_ID, sink.x, sink.y);
    const sinkDragging = Boolean(activeFlowDrag?.hasMoved && activeFlowDrag.nodeId === SINK_ID);
    let sinkAnchor = canvas.querySelector<HTMLElement>('[data-anchor="sink"]');
    const sinkClass = `flow-anchor flow-status-${sink.status}${sinkDragging ? ' is-dragging' : ''}`;
    const sinkLabelText = sink.status === 'running' ? t.live.runningSink : t.runStatusLabels[sink.status];
    if (!sinkAnchor) {
      sinkAnchor = el('div', { className: sinkClass, 'data-anchor': 'sink', style: position(sinkPos) }, [
        el('div', { className: 'flow-sink', 'aria-hidden': 'true' }),
        el('span', { className: 'flow-anchor-label' }, [sinkLabelText]),
      ]);
    } else {
      if (sinkAnchor.className !== sinkClass) sinkAnchor.className = sinkClass;
      setAttrIfChanged(sinkAnchor, 'style', position(sinkPos));
      const lbl = sinkAnchor.querySelector<HTMLElement>('.flow-anchor-label');
      if (lbl) setTextIfChanged(lbl, sinkLabelText);
    }
    desiredCanvasChildren.push(sinkAnchor);
    syncElementChildren(canvas, desiredCanvasChildren);
  }

  function clearTelemetryTimers(): void {
    if (telemetryAnimClearTimer !== undefined) {
      clearTimeout(telemetryAnimClearTimer);
      telemetryAnimClearTimer = undefined;
    }
    if (telemetryBridgeFollowTimer !== undefined) {
      clearTimeout(telemetryBridgeFollowTimer);
      telemetryBridgeFollowTimer = undefined;
    }
    if (telemetryFlipTimer !== undefined) {
      clearTimeout(telemetryFlipTimer);
      telemetryFlipTimer = undefined;
    }
    if (telemetryFlipPlayRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(telemetryFlipPlayRafId);
      telemetryFlipPlayRafId = null;
    }
    if (telemetryBridgeFlipRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(telemetryBridgeFlipRafId);
      telemetryBridgeFlipRafId = null;
    }
  }

  function isStreamEventVisible(ev: RunStreamEvent): boolean {
    return streamMode !== 'dialogue'
      || ev.kind === 'task'
      || ev.kind === 'message'
      || ev.kind === 'handoff'
      || ev.kind === 'error';
  }

  function latestVisibleStreamEvent(runId: string): RunStreamEvent | undefined {
    const events = streamEventsByRun.get(runId);
    if (!events?.length) return undefined;
    let latest: RunStreamEvent | undefined;
    for (const ev of events) {
      if (!isStreamEventVisible(ev)) continue;
      if (!latest) {
        latest = ev;
        continue;
      }
      const timeCmp = compareRunTime(ev.at, latest.at);
      if (timeCmp > 0 || (timeCmp === 0 && ev.seq > latest.seq)) {
        latest = ev;
      }
    }
    return latest;
  }

  function buildRunActivitySignature(run: BotRunRecord): string {
    const lastEv = latestVisibleStreamEvent(run.runId);
    return lastEv ? `${lastEv.seq}:${lastEv.at}:${lastEv.messageId ?? ''}:${lastEv.text.length}` : '';
  }

  function buildRunActivityTimeMs(run: BotRunRecord): number {
    const lastEv = latestVisibleStreamEvent(run.runId);
    return lastEv ? Date.parse(lastEv.at) || 0 : 0;
  }

  function rebaselineTelemetrySpotlight(): void {
    for (const run of state.liveRuns) {
      if (telemetrySpotlight.activitySigByRun.has(run.runId)) {
        telemetrySpotlight.activitySigByRun.set(run.runId, buildRunActivitySignature(run));
      }
    }
  }

  function measurePopoverStageAndNode(
    stage: HTMLElement,
    popover: HTMLElement,
    runId: string,
  ): {
    stageLeft: number;
    stageTop: number;
    stageWidth: number;
    stageHeight: number;
    maxBottom: number;
    popoverWidth: number;
    popoverHeight: number;
    nodeRect: PopoverRect;
  } {
    const rawStageRect = typeof stage.getBoundingClientRect === 'function' ? stage.getBoundingClientRect() : null;
    const stageLeft = rawStageRect?.left ?? 0;
    const stageTop = rawStageRect?.top ?? 0;
    const stageWidth = (rawStageRect && rawStageRect.width > 0 ? rawStageRect.width : 0)
      || stage.clientWidth
      || lastFlowContainerWidth
      || 960;
    const stageHeight = (rawStageRect && rawStageRect.height > 0 ? rawStageRect.height : 0)
      || lastFlowContainerHeight
      || 360;
    const maxBottom = typeof window !== 'undefined' && typeof window.innerHeight === 'number' && window.innerHeight > 0
      ? Math.max(stageHeight, window.innerHeight - stageTop - 12)
      : Math.max(stageHeight, 480);

    const popoverWidth = (popover as { offsetWidth?: number }).offsetWidth
      || Math.min(352, Math.max(260, stageWidth - 24));
    const popoverHeight = popover.offsetHeight || 280;

    let nodeRect: PopoverRect | null = null;
    for (const nodeEl of stage.querySelectorAll<HTMLElement>('.flow-node')) {
      if (nodeEl.getAttribute('data-node-id') !== runId) continue;
      const cardEl = nodeEl.querySelector<HTMLElement>('.flow-node-card') ?? nodeEl;
      if (typeof cardEl.getBoundingClientRect === 'function') {
        const r = cardEl.getBoundingClientRect();
        if (r && r.width > 0 && r.height > 0) {
          nodeRect = {
            left: r.left - stageLeft,
            top: r.top - stageTop,
            right: r.right - stageLeft,
            bottom: r.bottom - stageTop,
          };
          break;
        }
      }
    }

    if (!nodeRect && lastFlowLayout) {
      const node = lastFlowLayout.nodes.find((entry) => entry.run.runId === runId);
      if (node) {
        const pt = getFlowOffsetPoint(runId, node.x, node.y);
        const effScale = lastFlowEffectiveScale || 1;
        const halfW = (lastFlowLayout.nodeWidth * effScale) / 2;
        const halfH = ((measuredNodeHalfHeights.get(runId) ?? 32) * effScale);
        const cx = pt.x * effScale + flowPanX;
        const cy = pt.y * effScale + flowPanY;
        nodeRect = {
          left: cx - halfW,
          top: cy - halfH,
          right: cx + halfW,
          bottom: cy + halfH,
        };
      }
    }

    if (!nodeRect) {
      nodeRect = {
        left: Math.round(stageWidth * 0.25),
        top: 64,
        right: Math.round(stageWidth * 0.45),
        bottom: 120,
      };
    }

    return {
      stageLeft,
      stageTop,
      stageWidth,
      stageHeight,
      maxBottom,
      popoverWidth,
      popoverHeight,
      nodeRect,
    };
  }

  function applyPopoverStyle(
    popover: HTMLElement,
    botId: string,
    slotOf: (id: string) => number,
    pos: { left: number; top: number; side: 'right' | 'left' | 'clamped' | 'dragged' } | null,
  ): void {
    const { light, dark } = avatarSpec(slotOf(botId)).palette;
    const baseStyle = `--bot-hue-l:${light.body};--bot-hue-d:${dark.body}`;
    const style = pos ? `${baseStyle};left:${pos.left}px;top:${pos.top}px` : baseStyle;
    setAttrIfChanged(popover, 'style', style);
    setAttrIfChanged(popover, 'data-popover-side', pos?.side ?? 'inline');
    setAttrIfChanged(popover, 'data-popover-dragged', pos?.side === 'dragged' ? 'true' : 'false');
    dropdownRegistry.repositionOpen();
  }

  function positionFlowNodePopover(
    stage: HTMLElement,
    popover: HTMLElement,
    run: Pick<BotRunRecord, 'runId' | 'botId'>,
    slotOf: (id: string) => number,
  ): void {
    const m = measurePopoverStageAndNode(stage, popover, run.runId);
    if (m.stageWidth > 0 && m.stageWidth < 520) {
      applyPopoverStyle(popover, run.botId, slotOf, null);
      return;
    }
    if (popoverManualPos && popoverManualPos.runId === run.runId) {
      const clamped = clampPopoverPosition(
        { left: popoverManualPos.left, top: popoverManualPos.top },
        { stageWidth: m.stageWidth, maxBottom: m.maxBottom, popoverWidth: m.popoverWidth, popoverHeight: m.popoverHeight },
      );
      popoverManualPos = { runId: run.runId, left: clamped.left, top: clamped.top };
      applyPopoverStyle(popover, run.botId, slotOf, { ...clamped, side: 'dragged' });
      return;
    }
    const anchored = computeAnchoredPopoverPosition({
      stageWidth: m.stageWidth,
      stageHeight: m.stageHeight,
      maxBottom: m.maxBottom,
      nodeRect: m.nodeRect,
      popoverWidth: m.popoverWidth,
      popoverHeight: m.popoverHeight,
    });
    popoverAnchoredPos = { runId: run.runId, ...anchored };
    applyPopoverStyle(popover, run.botId, slotOf, anchored);
  }

  function buildPopoverContent(
    t: UiMessages,
    run: BotRunRecord,
    slotOf: (id: string) => number,
    runningInTree = 1,
  ): Element[] {
    const slot = slotOf(run.botId);
    const stalled = isStalled(run);
    const closeBtn = el('button', {
      type: 'button',
      className: 'btn-dismiss flow-popover-close',
      'data-action': 'close-node-popover',
      'data-live-focus': 'popover-close',
      'aria-label': t.closeButton,
    }, ['×']);
    closeBtn.addEventListener('click', (ev) => {
      (ev as { stopPropagation?: () => void }).stopPropagation?.();
      closeLiveNodePopover(true);
    });

    const header = el('div', {
      className: 'flow-popover-header',
      'data-popover-drag-handle': 'true',
      title: state.locale === 'zh' ? '按住拖动弹窗' : 'Drag to move popover',
    }, [
      el('div', { className: 'flow-popover-title-wrap' }, [
        el('span', { className: 'flow-popover-grip', 'aria-hidden': 'true' }, ['⋮⋮']),
        createBotAvatar(doc, slot, 28),
        el('div', { className: 'flow-popover-heading' }, [
          el('strong', { className: 'flow-popover-title' }, [run.botName]),
          el('code', { className: 'flow-popover-id' }, [run.botId]),
        ]),
      ]),
      closeBtn,
    ]);
    header.addEventListener('pointerdown', (ev) => {
      const ptrEv = ev as PointerEvent;
      if (ptrEv.button !== undefined && ptrEv.button !== 0) return;
      if (closestFlowMatch(ptrEv.target, 'button, .flow-popover-close')) return;
      (ev as { stopPropagation?: () => void }).stopPropagation?.();
      const stage = livePanel?.querySelector?.<HTMLElement>('.flow-stage');
      const popover = stage?.querySelector?.<HTMLElement>('.flow-node-popover');
      if (!stage || !popover) return;
      const m = measurePopoverStageAndNode(stage, popover, run.runId);
      if (m.stageWidth > 0 && m.stageWidth < 520) return;
      cancelActivePopoverDrag();
      let origLeft: number;
      let origTop: number;
      if (popoverManualPos && popoverManualPos.runId === run.runId) {
        origLeft = popoverManualPos.left;
        origTop = popoverManualPos.top;
      } else if (popoverAnchoredPos && popoverAnchoredPos.runId === run.runId) {
        origLeft = popoverAnchoredPos.left;
        origTop = popoverAnchoredPos.top;
      } else if (typeof popover.getBoundingClientRect === 'function') {
        const pr = popover.getBoundingClientRect();
        origLeft = pr && pr.width > 0 ? pr.left - m.stageLeft : 12;
        origTop = pr && pr.height > 0 ? pr.top - m.stageTop : 12;
      } else {
        origLeft = 12;
        origTop = 12;
      }
      activePopoverDrag = {
        pointerId: ptrEv.pointerId ?? 1,
        runId: run.runId,
        botId: run.botId,
        popover,
        stage,
        startClientX: ptrEv.clientX ?? 0,
        startClientY: ptrEv.clientY ?? 0,
        origLeft,
        origTop,
        hasMoved: false,
      };
    });

    const mergeBadgeVariant =
      run.mergeStatus === 'merged'
        ? 'merge-merged'
        : run.mergeStatus === 'conflict' || run.mergeStatus === 'gate_failed'
          ? 'merge-conflict'
          : 'neutral';
    const meta = el('div', { className: 'flow-popover-meta' }, [
      badge(`${run.agent}:${run.permissionMode}`, 'mode'),
      badge(t.runStatusLabels[run.status] ?? run.status, `status-${run.status}`),
      badge(formatRunDuration(run, t), 'neutral'),
      ...(run.slotEpoch ? [badge(t.slotEpochBadge(run.slotEpoch), 'epoch')] : []),
      ...(run.isolationMode
        ? [
            badge(
              run.isolationMode === 'cow' ? t.sandboxCowBadge : t.sandboxReadonlyBadge,
              run.isolationMode === 'cow' ? 'cow' : 'neutral',
            ),
          ]
        : []),
      ...(run.mergeStatus
        ? [
            badge(
              run.mergeStatus === 'skipped' && run.diffPatchPath
                ? t.liveSkipMergeBadge
                : t.mergeStatusLabels[run.mergeStatus] ?? run.mergeStatus,
              run.mergeStatus === 'skipped' && run.diffPatchPath ? 'info' : mergeBadgeVariant,
            ),
          ]
        : []),
      ...(run.supersededByRunId ? [badge(t.supersededBadge, 'superseded')] : []),
      ...(run.slotId ? [badge(run.slotId.slice(0, 14), 'neutral')] : []),
      ...(run.callerBotId ? [badge(t.runCallerBadge(run.callerBotId), 'info')] : []),
    ]);

    const body: Element[] = [header, meta];

    const pendingAction = state.runActionPending[run.runId];
    const canHotSwap = Boolean(run.slotId && !run.supersededByRunId);
    if (run.status === 'running' || run.task.trim() || canHotSwap) {
      const actionBar = el('div', { className: 'flow-popover-actions' });
      if (run.status === 'running') {
        const cancelBtn = el('button', {
          type: 'button',
          className: 'btn btn-xs btn-danger-outline',
          'data-action': 'cancel-run',
          'data-run-id': run.runId,
          disabled: !state.connected || Boolean(pendingAction),
        }, [pendingAction === 'cancel' ? t.cancellingRunButton : t.cancelRunButton]);
        cancelBtn.addEventListener('click', (ev) => {
          (ev as { stopPropagation?: () => void }).stopPropagation?.();
          void handleCancelRun(run.runId, false);
        });
        actionBar.appendChild(cancelBtn);
        if (runningInTree > 1) {
          const cancelTreeBtn = el('button', {
            type: 'button',
            className: 'btn btn-xs btn-danger-outline',
            'data-action': 'cancel-tree',
            'data-run-id': run.runId,
            disabled: !state.connected || Boolean(pendingAction),
          }, [t.cancelTreeButton]);
          cancelTreeBtn.addEventListener('click', (ev) => {
            (ev as { stopPropagation?: () => void }).stopPropagation?.();
            void handleCancelRun(run.runId, true);
          });
          actionBar.appendChild(cancelTreeBtn);
        }
      } else if (run.task.trim()) {
        const retryBtn = el('button', {
          type: 'button',
          className: 'btn btn-xs',
          'data-action': 'retry-run',
          'data-run-id': run.runId,
          disabled: !state.connected || Boolean(pendingAction),
        }, [pendingAction === 'retry' ? t.retryingRunButton : t.retryRunButton]);
        retryBtn.addEventListener('click', (ev) => {
          (ev as { stopPropagation?: () => void }).stopPropagation?.();
          void handleRetryRun(run.runId);
        });
        actionBar.appendChild(retryBtn);
      }
      if (canHotSwap) {
        const hotSwapBtn = el('button', {
          type: 'button',
          className: 'btn btn-xs',
          'data-action': 'open-hotswap',
          'data-run-id': run.runId,
          disabled: !state.connected || hotSwapPending,
        }, [hotSwapPending ? t.hotSwappingButton : t.hotSwapButton]);
        hotSwapBtn.addEventListener('click', (ev) => {
          (ev as { stopPropagation?: () => void }).stopPropagation?.();
          if (hotSwapOpenForRunId === run.runId) {
            hotSwapOpenForRunId = null;
          } else {
            hotSwapOpenForRunId = run.runId;
            hotSwapBotId = run.botId;
            hotSwapTask = '';
          }
          repaintLive(0, false, false, false);
        });
        actionBar.appendChild(hotSwapBtn);
      }
      if (actionBar.children.length > 0) body.push(actionBar);

      if (canHotSwap && hotSwapOpenForRunId === run.runId) {
        const enabledBots = state.bots.filter((b) => b.enabled);
        const optionsList = enabledBots.some((b) => b.id === run.botId)
          ? enabledBots
          : [{ id: run.botId, name: run.botName } as BotConfig, ...enabledBots];
        const selectedBotId = hotSwapBotId || run.botId;
        const hotSwapBotSelectId = `hotswap-bot-${run.runId}`;
        const botSelect = createCustomSelect({
          doc,
          registry: dropdownRegistry,
          id: hotSwapBotSelectId,
          triggerClassName: 'zg-select-trigger-sm',
          dataAction: 'hotswap-bot',
          ariaLabel: t.hotSwapTargetBotLabel,
          disabled: hotSwapPending,
          value: selectedBotId,
          options: optionsList.map((b) => ({
            value: b.id,
            label: `${b.name} (${b.id})`,
          })),
          onChange: (nextVal) => {
            hotSwapBotId = nextVal;
          },
        });

        const taskInput = el('input', {
          type: 'text',
          className: 'input input-sm',
          'data-action': 'hotswap-task',
          value: hotSwapTask,
          placeholder: t.hotSwapTaskPlaceholder,
          disabled: hotSwapPending,
        }) as HTMLInputElement;
        taskInput.addEventListener('input', () => {
          hotSwapTask = taskInput.value;
        });

        const confirmBtn = el('button', {
          type: 'button',
          className: 'btn btn-xs btn-primary',
          'data-action': 'confirm-hotswap',
          'data-run-id': run.runId,
          disabled: !state.connected || hotSwapPending,
        }, [hotSwapPending ? t.hotSwappingButton : t.hotSwapConfirmButton]);
        confirmBtn.addEventListener('click', (ev) => {
          (ev as { stopPropagation?: () => void }).stopPropagation?.();
          void handleHotSwapSlot(run);
        });

        const cancelSwapBtn = el('button', {
          type: 'button',
          className: 'btn btn-xs btn-ghost',
          'data-action': 'cancel-hotswap',
          disabled: hotSwapPending,
        }, [t.cancelButton]);
        cancelSwapBtn.addEventListener('click', (ev) => {
          (ev as { stopPropagation?: () => void }).stopPropagation?.();
          hotSwapOpenForRunId = null;
          hotSwapTask = '';
          repaintLive(0, false, false, false);
        });

        body.push(
          el('div', { className: 'flow-hotswap-form' }, [
            el('div', { className: 'flow-hotswap-row' }, [
              el('label', { className: 'flow-popover-label', for: hotSwapBotSelectId }, [t.hotSwapTargetBotLabel]),
              botSelect,
            ]),
            taskInput,
            el('div', { className: 'flow-hotswap-actions' }, [confirmBtn, cancelSwapBtn]),
          ]),
        );
      }
    }

    const showProgress = run.status === 'running' || stalled || Boolean(run.lastProgress) || Boolean(run.recentStderr);
    if (showProgress) {
      const progressChildren: Array<Element | string | null> = [
        el('div', { className: 'flow-popover-label' }, [t.live.popoverProgressTitle]),
      ];
      const statusBits: string[] = [];
      if (run.alive !== undefined) statusBits.push(`alive:${run.alive}`);
      if (stalled) statusBits.push(t.live.idleFor(Math.floor((run.idleMs ?? 0) / 60_000)));
      else if (run.idleMs !== undefined && run.status === 'running') statusBits.push(`idle:${Math.floor(run.idleMs / 1_000)}s`);
      if (statusBits.length > 0) {
        progressChildren.push(el('p', { className: 'flow-popover-sub' }, [statusBits.join(' · ')]));
      }
      if (run.lastProgress) {
        progressChildren.push(el('p', { className: 'flow-popover-text' }, [truncateText(run.lastProgress, 320)]));
      } else if (run.status === 'running') {
        progressChildren.push(el('p', { className: 'flow-popover-sub' }, [t.live.popoverWaitingProgress]));
      }
      if (run.recentStderr && (run.status !== 'completed' || stalled)) {
        progressChildren.push(el('div', { className: 'flow-popover-label' }, [t.live.popoverStderrLabel]));
        const stderrTail = Array.from(run.recentStderr.trim()).slice(-320).join('');
        progressChildren.push(el('pre', { className: 'flow-popover-pre flow-popover-stderr' }, [stderrTail]));
      }
      body.push(el('div', { className: 'flow-popover-section flow-popover-progress' }, progressChildren));
    }

    if (run.handoff) {
      const h = run.handoff;
      const handoffVariant = h.status === 'done' ? 'status-completed' : h.status === 'partial' ? 'info' : 'status-failed';
      const handoffChildren: Array<Element | string | null> = [
        el('div', { className: 'flow-popover-label' }, [
          t.live.popoverHandoffTitle,
          badge(h.status, handoffVariant),
        ]),
      ];
      if (h.summary) {
        handoffChildren.push(el('p', { className: 'flow-popover-text' }, [truncateText(h.summary, 600)]));
      }
      if (h.evidence?.length) {
        handoffChildren.push(el('div', { className: 'flow-popover-label' }, [t.live.popoverEvidenceLabel]));
        const items = h.evidence.slice(0, 4).map((line) => el('li', {}, [truncateText(line, 180)]));
        if (h.evidence.length > 4) items.push(el('li', {}, [`+${h.evidence.length - 4}`]));
        handoffChildren.push(el('ul', { className: 'flow-popover-list' }, items));
      }
      if (h.openIssues?.length) {
        handoffChildren.push(el('div', { className: 'flow-popover-label' }, [t.live.popoverOpenIssuesLabel]));
        const items = h.openIssues.slice(0, 4).map((line) => el('li', {}, [truncateText(line, 180)]));
        if (h.openIssues.length > 4) items.push(el('li', {}, [`+${h.openIssues.length - 4}`]));
        handoffChildren.push(el('ul', { className: 'flow-popover-list' }, items));
      }
      if (h.unblock) {
        handoffChildren.push(el('div', { className: 'flow-popover-label' }, [t.live.popoverUnblockLabel]));
        handoffChildren.push(el('p', { className: 'flow-popover-text' }, [truncateText(h.unblock, 240)]));
      }
      if (h.artifacts?.length) {
        handoffChildren.push(el('div', { className: 'flow-popover-label' }, [t.live.popoverArtifactsLabel]));
        const items = h.artifacts.slice(0, 4).map((art) =>
          el('li', {}, [truncateText(`[${art.kind}] ${art.path}${art.note ? ` · ${art.note}` : ''}`, 180)]),
        );
        if (h.artifacts.length > 4) items.push(el('li', {}, [`+${h.artifacts.length - 4}`]));
        handoffChildren.push(el('ul', { className: 'flow-popover-list' }, items));
      }
      if (state.fullOutputByRun[run.runId] !== undefined) {
        handoffChildren.push(el('pre', { className: 'flow-popover-pre' }, [state.fullOutputByRun[run.runId]]));
      }
      if (
        run.outputRef &&
        (run.outputRef.truncated || Boolean(run.handoff) || Boolean(run.failureReport)) &&
        state.fullOutputByRun[run.runId] === undefined
      ) {
        const kbLabel = `${Math.max(1, Math.round(run.outputRef.bytes / 1024))} KB`;
        const fullBtn = el('button', {
          type: 'button',
          className: 'btn btn-xs btn-ghost',
          'data-action': 'load-full-output',
          'data-run-id': run.runId,
          disabled: !state.connected || Boolean(state.fullOutputLoading[run.runId]),
        }, [state.fullOutputLoading[run.runId] ? t.loadingFullOutputButton : t.loadFullOutputButton(kbLabel)]);
        fullBtn.addEventListener('click', (ev) => {
          (ev as { stopPropagation?: () => void }).stopPropagation?.();
          void handleLoadFullOutput(run.runId);
        });
        handoffChildren.push(fullBtn);
      }
      body.push(el('div', { className: 'flow-popover-section flow-popover-result' }, handoffChildren));
    } else if (run.error || run.output) {
      const hydratedOutput = state.fullOutputByRun[run.runId] ?? run.output;
      const resultChildren: Array<Element | string | null> = [
        el('div', { className: 'flow-popover-label' }, [t.live.popoverResultTitle]),
      ];
      if (run.error) {
        resultChildren.push(el('pre', { className: 'flow-popover-pre flow-popover-stderr' }, [truncateText(run.error, 400)]));
      }
      if (hydratedOutput) {
        resultChildren.push(
          el('pre', { className: 'flow-popover-pre' }, [
            state.fullOutputByRun[run.runId] !== undefined ? hydratedOutput : truncateText(hydratedOutput, 400),
          ]),
        );
      }
      if (run.outputRef && (run.outputRef.truncated || Boolean(run.failureReport)) && state.fullOutputByRun[run.runId] === undefined) {
        const kbLabel = `${Math.max(1, Math.round(run.outputRef.bytes / 1024))} KB`;
        const fullBtn = el('button', {
          type: 'button',
          className: 'btn btn-xs btn-ghost',
          'data-action': 'load-full-output',
          'data-run-id': run.runId,
          disabled: !state.connected || Boolean(state.fullOutputLoading[run.runId]),
        }, [state.fullOutputLoading[run.runId] ? t.loadingFullOutputButton : t.loadFullOutputButton(kbLabel)]);
        fullBtn.addEventListener('click', (ev) => {
          (ev as { stopPropagation?: () => void }).stopPropagation?.();
          void handleLoadFullOutput(run.runId);
        });
        resultChildren.push(fullBtn);
      }
      body.push(el('div', { className: 'flow-popover-section flow-popover-result' }, resultChildren));
    }

    if (run.diffPatchPath || run.changedFiles?.length) {
      const diffChildren: Array<Element | string | null> = [
        el('div', { className: 'flow-popover-label' }, [
          t.liveDiffPatchLabel,
          ...(run.mergeStatus === 'skipped' ? [badge(t.liveSkipMergeBadge, 'info')] : []),
        ]),
      ];
      if (run.diffPatchPath) {
        diffChildren.push(el('p', { className: 'flow-popover-sub' }, [run.diffPatchPath]));
      }
      if (run.changedFiles?.length) {
        diffChildren.push(el('div', { className: 'flow-popover-label' }, [t.liveChangedFilesLabel(run.changedFiles.length)]));
        const fileItems = run.changedFiles.slice(0, 8).map((f) => el('li', {}, [truncateText(f, 160)]));
        if (run.changedFiles.length > 8) fileItems.push(el('li', {}, [`+${run.changedFiles.length - 8}`]));
        diffChildren.push(el('ul', { className: 'flow-popover-list' }, fileItems));
      }
      body.push(el('div', { className: 'flow-popover-section flow-popover-diff' }, diffChildren));
    }

    if (run.task.trim()) {
      body.push(el('div', { className: 'flow-popover-section flow-popover-task' }, [
        el('div', { className: 'flow-popover-label' }, [t.live.popoverTaskLabel]),
        el('p', { className: 'flow-popover-text flow-popover-task-text' }, [truncateText(run.task, 240)]),
      ]));
    }

    return body;
  }

  function syncFlowNodePopover(
    stage: HTMLElement,
    t: UiMessages,
    tree: RunTree,
    slotOf: (id: string) => number,
  ): void {
    const scroller = stage.querySelector<HTMLElement>('.flow-scroll');
    if (!scroller) return;
    const run = selectedLiveRunId ? tree.runs.find((entry) => entry.runId === selectedLiveRunId) : undefined;
    if (!run) {
      selectedLiveRunId = null;
      resetPopoverPositionState();
      dropdownRegistry.closeInside(stage, false);
      syncElementChildren(stage, [scroller]);
      return;
    }
    const ariaLabel = t.live.nodeDetailAria(run.botName);
    const runningInTree = tree.runs.filter((entry) => entry.status === 'running').length;
    const existing = stage.querySelector<HTMLElement>('.flow-node-popover');
    let popover: HTMLElement;
    let isFreshPopover = false;
    if (existing && existing.getAttribute('data-popover-run-id') === run.runId) {
      popover = existing;
      setAttrIfChanged(popover, 'aria-label', ariaLabel);
      const existingSwapForm = popover.querySelector<HTMLElement>('.flow-hotswap-form');
      const canHotSwap = Boolean(run.slotId && !run.supersededByRunId);
      if (!(hotSwapOpenForRunId === run.runId && canHotSwap && existingSwapForm && !hotSwapPending)) {
        if (!canHotSwap && hotSwapOpenForRunId === run.runId) {
          hotSwapOpenForRunId = null;
          hotSwapTask = '';
        }
        dropdownRegistry.closeInside(popover, false);
        const content = buildPopoverContent(t, run, slotOf, runningInTree);
        popover.replaceChildren(...content);
      }
    } else {
      isFreshPopover = true;
      dropdownRegistry.closeInside(stage, false);
      if (popoverManualPos && popoverManualPos.runId !== run.runId) {
        popoverManualPos = null;
      }
      popoverAnchoredPos = null;
      const content = buildPopoverContent(t, run, slotOf, runningInTree);
      popover = el('aside', {
        className: 'flow-node-popover anim-popover-enter',
        'data-popover-run-id': run.runId,
        role: 'region',
        'aria-label': ariaLabel,
      }, content);
    }
    syncElementChildren(stage, [scroller, popover]);
    positionFlowNodePopover(stage, popover, run, slotOf);
    if (isFreshPopover && typeof requestAnimationFrame === 'function') {
      if (popoverMeasureRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(popoverMeasureRafId);
      }
      popoverMeasureRafId = requestAnimationFrame(() => {
        popoverMeasureRafId = null;
        if (tornDown || selectedLiveRunId !== run.runId) return;
        const activeStage = livePanel?.querySelector?.<HTMLElement>('.flow-stage');
        const activePopover = activeStage?.querySelector<HTMLElement>('.flow-node-popover');
        if (activeStage && activePopover && activePopover.getAttribute('data-popover-run-id') === run.runId) {
          positionFlowNodePopover(activeStage, activePopover, run, slotOf);
        }
      });
    }
  }

  function renderFlowStage(t: UiMessages, tree: RunTree, slotOf: (id: string) => number, minRowHeight: number): HTMLElement {
    const scroller = el('div', { className: 'flow-scroll', tabindex: '0', role: 'region', 'aria-label': t.live.graph });
    syncFlowGraph(scroller, t, tree, slotOf, minRowHeight);
    const stage = el('div', { className: 'flow-stage' }, [scroller]);
    syncFlowNodePopover(stage, t, tree, slotOf);
    return stage;
  }

  function stepUnitText(unit: 'turn' | 'step' | 'call' | undefined, t: UiMessages): string {
    if (unit === 'call') return t.live.stepUnitCall;
    if (unit === 'step') return t.live.stepUnitStep;
    return t.live.stepUnitTurn;
  }

  function buildTelemetryCard(
    run: BotRunRecord,
    t: UiMessages,
    slotOf: (id: string) => number,
    spotlightMeta: { slotIndex: number | null; isLocked: boolean; animKind: 'swap' | 'pulse' | null } = {
      slotIndex: null,
      isLocked: false,
      animKind: null,
    },
  ): HTMLElement {
    const tel: RunTelemetry | undefined = run.telemetry;
    const { modelLabel, effortLabel } = resolveRunModelAndEffort(run);
    const isSelected = selectedLiveRunId === run.runId || streamFilterRunId === run.runId;
    const slot = slotOf(run.botId);
    const { light, dark } = avatarSpec(slot).palette;
    const cardStyle = `--bot-hue-l:${light.body};--bot-hue-d:${dark.body};--bot-shade-l:${light.shade};--bot-shade-d:${dark.shade}`;
    const avatarSvg = createBotAvatar(doc, slot, 22);
    if (avatarSvg) avatarSvg.setAttribute('data-slot', String(slot));
    const agentLeadEl = avatarSvg
      ? el('span', { className: 'tc-avatar-wrap', 'aria-hidden': 'true' }, [
          avatarSvg,
          el('span', { className: `tc-dot flow-status-${run.status}` }),
        ])
      : el('span', { className: `tc-dot flow-status-${run.status}`, 'aria-hidden': 'true' });
    const isLinkHovered = hoveredBridgeRunId === run.runId;
    const spotlightClasses = [
      spotlightMeta.slotIndex !== null ? `is-spotlight is-spotlight-slot-${spotlightMeta.slotIndex + 1}` : 'is-rest-card',
      spotlightMeta.isLocked ? 'is-pinned' : '',
      spotlightMeta.animKind === 'swap' ? 'is-spotlight-entering' : spotlightMeta.animKind === 'pulse' ? 'is-spotlight-pulse' : '',
    ].filter(Boolean).join(' ');
    const cardClass = `flow-telemetry-card flow-status-${run.status}${isSelected ? ' is-selected' : ''}${isLinkHovered ? ' is-link-hovered' : ''}${spotlightClasses ? ` ${spotlightClasses}` : ''}`;

    const usage = tel?.usage;
    const totalTok = usage ? formatTokenCount(usage.totalTokens) : '0';
    const inTok = usage ? formatTokenCount(usage.inputTokens) : '0';
    const outTok = usage ? formatTokenCount(usage.outputTokens) : '0';
    const cachePct = usage && usage.inputTokens > 0 && usage.cacheReadTokens
      ? Math.min(100, Math.round((usage.cacheReadTokens / usage.inputTokens) * 100))
      : 0;
    const totalForBar = usage && usage.totalTokens > 0 ? usage.totalTokens : 1;
    const cacheWidth = usage?.cacheReadTokens ? Math.min(100, Math.round((usage.cacheReadTokens / totalForBar) * 100)) : 0;
    const outWidth = usage ? Math.min(100 - cacheWidth, Math.round((usage.outputTokens / totalForBar) * 100)) : 0;
    const inWidth = usage ? Math.max(0, 100 - cacheWidth - outWidth) : 0;

    const stepsVal = tel?.steps?.value ?? 0;
    const stepsUnit = stepUnitText(tel?.steps?.unit, t);
    const stepsText = tel?.steps?.partial ? `${stepsVal}*` : String(stepsVal);
    const tools = normalizeDisplayTools(tel?.tools ?? []);
    const totalToolCalls = tel?.totalToolCalls ?? 0;
    const isRunActive = run.status === 'running';
    const runningTool = isRunActive ? tools.find((item) => item.running > 0) : undefined;
    const errorTotal = tools.reduce((sum, item) => sum + item.errors, 0);
    const isAbnormalTerminal =
      run.status === 'cancelled' ||
      run.status === 'failed' ||
      run.status === 'timeout' ||
      run.status === 'denied';
    const toolStatusLabel = runningTool
      ? t.live.toolsRunningNote
      : errorTotal > 0
        ? t.live.toolsErrorCount(errorTotal)
        : tools.length > 0
          ? (isAbnormalTerminal ? t.live.toolsNoErrors : t.live.toolsAllOk)
          : '';
    const toolStatusClass = runningTool
      ? 'is-running'
      : errorTotal > 0
        ? 'is-error'
        : isAbnormalTerminal
          ? 'is-muted'
          : 'is-ok';
    const modelHintText = [modelLabel ?? t.live.cliDefaultModel, effortLabel].filter(Boolean).join(' · ');
    const modelHintTitle = [
      modelLabel ?? t.live.cliDefaultModel,
      effortLabel,
      run.slotEpoch ? t.slotEpochBadge(run.slotEpoch) : undefined,
      run.isolationMode === 'cow' ? t.sandboxCowBadge : undefined,
    ].filter(Boolean).join(' · ');
    const stepStatusText = run.supersededByRunId
      ? `${t.runStatusLabels[run.status] ?? run.status} · ${t.supersededBadge}`
      : (t.runStatusLabels[run.status] ?? run.status);

    const isToolsExpanded = tools.length > 0 && expandedToolsRunIds.has(run.runId);
    const toolsTitleEl = tools.length > 0
      ? (() => {
          const toggleBtn = el('button', {
            type: 'button',
            className: `tc-tools-title tc-tools-toggle${isToolsExpanded ? ' is-expanded' : ''}`,
            'data-action': 'toggle-tools',
            'data-run-id': run.runId,
            'data-live-focus': `tel-tools:${run.runId}`,
            'aria-expanded': String(isToolsExpanded),
          }, [
            el('span', { className: 'tc-tools-heading' }, [
              el('span', { className: 'tc-tools-caret', 'aria-hidden': 'true' }, ['▸']),
              el('span', {}, [t.live.toolsLabel(tools.length, totalToolCalls)]),
            ]),
            toolStatusLabel ? el('span', { className: `tc-tools-status ${toolStatusClass}` }, [toolStatusLabel]) : null,
          ]);
          toggleBtn.addEventListener('click', (ev) => {
            (ev as { stopPropagation?: () => void }).stopPropagation?.();
            if (expandedToolsRunIds.has(run.runId)) {
              expandedToolsRunIds.delete(run.runId);
            } else {
              expandedToolsRunIds.add(run.runId);
            }
            repaintLive(0, false, false, false);
            scheduleDialogueBridgeSync();
          });
          toggleBtn.addEventListener('keydown', (ev) => {
            (ev as { stopPropagation?: () => void }).stopPropagation?.();
          });
          return toggleBtn;
        })()
      : el('div', { className: 'tc-tools-title' }, [
          el('span', {}, [t.live.toolsLabel(0, 0)]),
          el('span', { className: 'tc-tools-status is-empty' }, [t.live.toolsNone]),
        ]);

    const toolsListEl = isToolsExpanded
      ? el('div', { className: 'tc-tools-list' }, tools.slice(0, 8).map((tool) => {
          const isToolRunning = isRunActive && tool.running > 0;
          const chipClass = isToolRunning
            ? 'tc-tool-chip is-running'
            : tool.errors > 0
              ? 'tc-tool-chip is-error'
              : tool.name === 'submit_handoff'
                ? 'tc-tool-chip is-handoff'
                : 'tc-tool-chip';
          return el('span', { className: chipClass }, [
            isToolRunning ? '● ' : '',
            tool.name,
            el('span', { className: 'tc-tool-cnt' }, [`×${tool.count}`]),
          ]);
        }))
      : null;

    const card = el('div', {
      role: 'button',
      tabindex: '0',
      className: cardClass,
      'data-run-id': run.runId,
      'data-live-focus': `tel:${run.runId}`,
      'data-spotlight-slot': spotlightMeta.slotIndex !== null ? String(spotlightMeta.slotIndex + 1) : 'rest',
      'data-spotlight-locked': String(spotlightMeta.isLocked),
      'aria-pressed': String(isSelected),
      style: cardStyle,
    }, [
      el('span', { className: 'tc-swap-sheen', 'aria-hidden': 'true' }),
      el('div', { className: 'tc-head' }, [
        el('div', { className: 'tc-agent' }, [
          spotlightMeta.slotIndex !== null
            ? el('span', { className: 'tc-slot-badge', 'aria-hidden': 'true' }, [`0${spotlightMeta.slotIndex + 1}`])
            : null,
          agentLeadEl,
          el('span', { className: 'tc-agent-name', title: run.botName }, [run.botName]),
        ]),
        el('span', { className: 'tc-model-hint', title: modelHintTitle }, [modelHintText]),
      ]),
      el('div', { className: 'tc-metrics' }, [
        el('div', { className: 'tc-metric-box' }, [
          el('div', { className: 'tc-m-label' }, [
            el('span', {}, [t.live.tokensLabel]),
            cachePct > 0 ? el('span', { className: 'tc-cache-tag' }, [t.live.cacheHitLabel(cachePct)]) : null,
          ]),
          el('div', { className: 'tc-m-value tc-m-value-tokens' }, [
            totalTok,
            el('span', { className: 'tc-m-unit' }, ['tok']),
          ]),
          el('div', { className: 'tc-m-sub' }, [t.live.tokensBreakdown(inTok, outTok)]),
          el('div', { className: 'tc-token-bar', 'aria-hidden': 'true' }, usage ? [
            el('span', { className: 'tb-in', style: `width:${inWidth}%` }),
            cacheWidth > 0 ? el('span', { className: 'tb-cache', style: `width:${cacheWidth}%` }) : null,
            outWidth > 0 ? el('span', { className: 'tb-out', style: `width:${outWidth}%` }) : null,
          ] : []),
        ]),
        el('div', { className: 'tc-metric-box' }, [
          el('div', { className: 'tc-m-label' }, [
            el('span', {}, [t.live.stepsLabel]),
            el('span', {}, [formatRunDuration(run, t)]),
          ]),
          el('div', { className: 'tc-m-value tc-m-value-steps' }, [
            stepsText,
            el('span', { className: 'tc-m-unit' }, [stepsUnit]),
          ]),
          el('div', { className: 'tc-m-sub tc-m-status-row' }, [
            el('span', { className: `tc-status-pill flow-status-${run.status}`, title: stepStatusText }, [stepStatusText]),
          ]),
        ]),
      ]),
      el('div', { className: 'tc-tools-wrap' }, [
        toolsTitleEl,
        toolsListEl,
      ]),
      el('span', { className: 'tc-link-port', 'aria-hidden': 'true' }),
    ]);
    card.addEventListener('click', (ev) => {
      (ev as { stopPropagation?: () => void }).stopPropagation?.();
      const next = streamFilterRunId === run.runId ? null : run.runId;
      selectStreamFilterRun(next, false);
    });
    card.addEventListener('keydown', (ev) => {
      if (isImeComposingKeyEvent(ev)) return;
      const targetEl = ev.target as { closest?: (sel: string) => unknown } | null;
      if (ev.target !== card && targetEl?.closest?.('button')) return;
      const key = (ev as KeyboardEvent).key;
      if (key === 'Enter' || key === ' ') {
        ev.preventDefault();
        const next = streamFilterRunId === run.runId ? null : run.runId;
        selectStreamFilterRun(next, false);
      }
    });
    return card;
  }

  function scheduleTelemetryAnimClear(gridEl: HTMLElement): void {
    if (telemetryAnimClearTimer !== undefined) {
      clearTimeout(telemetryAnimClearTimer);
      telemetryAnimClearTimer = undefined;
    }
    telemetryAnimClearTimer = setTimeout(() => {
      telemetryAnimClearTimer = undefined;
      if (tornDown) return;
      for (const card of Array.from(gridEl.querySelectorAll<HTMLElement>('.flow-telemetry-card'))) {
        setFlowClassFlag(card, 'is-spotlight-entering', false);
        setFlowClassFlag(card, 'is-spotlight-pulse', false);
      }
    }, 650);
  }

  function applyTelemetryGridResult(
    sectionEl: HTMLElement,
    t: UiMessages,
    tree: RunTree,
    slotOf: (id: string) => number,
    result: ReturnType<typeof syncTelemetrySpotlight>,
    lockedRunId: string | null,
  ): void {
    let gridEl = sectionEl.querySelector<HTMLElement>('.flow-telemetry-grid');
    const allowMotion = !prefersReducedMotion();

    // FLIP First: capture current visual positions and existing DOM cards (supports mid-flight retargeting & DOM reuse).
    const firstRects = new Map<string, { left: number; top: number }>();
    const existingCardsById = new Map<string, HTMLElement>();
    if (gridEl) {
      for (const existingCard of Array.from(gridEl.querySelectorAll<HTMLElement>('.flow-telemetry-card'))) {
        const rid = existingCard.getAttribute('data-run-id');
        if (!rid) continue;
        existingCardsById.set(rid, existingCard);
        if (allowMotion && typeof existingCard.getBoundingClientRect === 'function') {
          const rect = existingCard.getBoundingClientRect();
          if (rect && Number.isFinite(rect.left) && Number.isFinite(rect.top)) {
            firstRects.set(rid, { left: rect.left, top: rect.top });
          }
        }
      }
    }

    const children: HTMLElement[] = [];
    const totalCount = result.orderedRuns.length;

    for (let idx = 0; idx < totalCount; idx += 1) {
      const run = result.orderedRuns[idx];
      if (idx === result.spotlightCount && totalCount > result.spotlightCount) {
        const restCount = totalCount - result.spotlightCount;
        const dividerText = state.locale === 'zh' ? `其余 ${restCount} 个 Agent` : `${restCount} more agents`;
        children.push(el('div', { className: 'tc-rest-divider', 'aria-hidden': 'true' }, [
          el('span', { className: 'tc-rest-divider-label' }, [dividerText]),
        ]));
      }
      const slotIndex = result.slotIndexByRunId.get(run.runId) ?? null;
      const rawAnimKind = result.recentSwap && result.recentSwap.runId === run.runId ? result.recentSwap.kind : null;
      // Existing cards moving positions use FLIP transform glide instead of conflicting keyframe transform animations.
      const animKind = rawAnimKind === 'swap' && firstRects.has(run.runId) ? null : rawAnimKind;
      const nextCard = buildTelemetryCard(run, t, slotOf, {
        slotIndex,
        isLocked: lockedRunId === run.runId,
        animKind,
      });
      const existingCard = existingCardsById.get(run.runId);
      if (existingCard) {
        const wasFlipMoving = existingCard.className.includes('is-flip-moving');
        const wasFlipPromoted = existingCard.className.includes('is-flip-promoted');
        if (existingCard.className !== nextCard.className) {
          existingCard.className = nextCard.className;
        }
        if (wasFlipMoving) setFlowClassFlag(existingCard, 'is-flip-moving', true);
        if (wasFlipPromoted) setFlowClassFlag(existingCard, 'is-flip-promoted', true);
        for (const attr of ['data-live-focus', 'data-spotlight-slot', 'data-spotlight-locked', 'aria-pressed'] as const) {
          const val = nextCard.getAttribute(attr);
          if (val !== null) setAttrIfChanged(existingCard, attr, val);
        }
        existingCard.replaceChildren(...Array.from(nextCard.children));
        children.push(existingCard);
      } else {
        children.push(nextCard);
      }
    }

    if (gridEl) {
      gridEl.replaceChildren(...children);
      if (sectionEl.children.length !== 1 || sectionEl.children[0] !== gridEl) {
        sectionEl.replaceChildren(gridEl);
      }
    } else {
      gridEl = el('div', { className: 'flow-telemetry-grid' }, children);
      sectionEl.replaceChildren(gridEl);
    }
    bindBridgeScrollTarget(gridEl);

    if (result.recentSwap) {
      scheduleTelemetryAnimClear(gridEl);
    }

    const movedCards: Array<{ card: HTMLElement; dy: number; promoted: boolean }> = [];
    if (allowMotion && firstRects.size > 0) {
      for (const card of Array.from(gridEl.querySelectorAll<HTMLElement>('.flow-telemetry-card'))) {
        const rid = card.getAttribute('data-run-id');
        if (!rid) continue;
        const first = firstRects.get(rid);
        if (!first || typeof card.getBoundingClientRect !== 'function' || !card.style) continue;
        const last = card.getBoundingClientRect();
        if (!last || !Number.isFinite(last.left) || !Number.isFinite(last.top)) continue;
        const dx = first.left - last.left;
        const dy = first.top - last.top;
        if (Math.abs(dx) <= 1 && Math.abs(dy) <= 1) continue;

        const promoted = Boolean(
          (result.recentSwap?.kind === 'swap' && result.recentSwap.runId === rid) || dy > 1,
        );
        setFlowClassFlag(card, 'is-flip-moving', true);
        setFlowClassFlag(card, 'is-flip-promoted', promoted);
        card.style.transition = 'none';
        card.style.transform = `translate3d(${dx}px, ${dy}px, 0)`;
        movedCards.push({ card, dy, promoted });
      }
    }

    if (movedCards.length > 0) {
      if (telemetryFlipTimer !== undefined) {
        clearTimeout(telemetryFlipTimer);
        telemetryFlipTimer = undefined;
      }
      if (telemetryFlipPlayRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(telemetryFlipPlayRafId);
        telemetryFlipPlayRafId = null;
      }
      if (telemetryBridgeFlipRafId !== null && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(telemetryBridgeFlipRafId);
        telemetryBridgeFlipRafId = null;
      }
      // Force single layout reflow so inverted transform commits before transitioning to identity.
      void gridEl.offsetHeight;
      const cleanupMoved = (card: HTMLElement) => {
        setFlowClassFlag(card, 'is-flip-moving', false);
        setFlowClassFlag(card, 'is-flip-promoted', false);
        if (card.style) {
          card.style.transition = '';
          card.style.transform = '';
        }
      };
      const startPlay = () => {
        if (tornDown) return;
        for (const { card } of movedCards) {
          if (card.style) {
            card.style.transition = '';
            card.style.transform = '';
          }
          if (typeof card.addEventListener === 'function') {
            const onEnd = (ev: Event) => {
              const prop = (ev as TransitionEvent).propertyName;
              if (prop && prop !== 'transform') return;
              if (typeof card.removeEventListener === 'function') {
                card.removeEventListener('transitionend', onEnd);
              }
              cleanupMoved(card);
            };
            card.addEventListener('transitionend', onEnd);
          }
        }
      };
      if (typeof requestAnimationFrame === 'function') {
        telemetryFlipPlayRafId = requestAnimationFrame(() => {
          if (tornDown) {
            telemetryFlipPlayRafId = null;
            return;
          }
          telemetryFlipPlayRafId = requestAnimationFrame(() => {
            telemetryFlipPlayRafId = null;
            startPlay();
          });
        });
        const glideEndAt = Date.now() + 500;
        const stepBridge = () => {
          telemetryBridgeFlipRafId = null;
          if (tornDown || state.view !== 'live') return;
          syncDialogueBridge();
          if (Date.now() < glideEndAt) {
            telemetryBridgeFlipRafId = requestAnimationFrame(stepBridge);
          }
        };
        telemetryBridgeFlipRafId = requestAnimationFrame(stepBridge);
      } else {
        startPlay();
      }
      telemetryFlipTimer = setTimeout(() => {
        telemetryFlipTimer = undefined;
        if (tornDown) return;
        for (const { card } of movedCards) cleanupMoved(card);
        if (state.view === 'live') scheduleDialogueBridgeSync();
      }, 520);
    } else if (result.swapped) {
      if (telemetryBridgeFollowTimer !== undefined) {
        clearTimeout(telemetryBridgeFollowTimer);
      }
      telemetryBridgeFollowTimer = setTimeout(() => {
        telemetryBridgeFollowTimer = undefined;
        if (!tornDown && state.view === 'live') scheduleDialogueBridgeSync();
      }, 340);
    }
  }

  function syncTelemetrySection(sectionEl: HTMLElement, t: UiMessages, tree: RunTree, slotOf: (id: string) => number): void {
    const activityByRun = new Map<string, string>();
    const activityTimeByRun = new Map<string, number>();
    for (const run of tree.runs) {
      activityByRun.set(run.runId, buildRunActivitySignature(run));
      activityTimeByRun.set(run.runId, buildRunActivityTimeMs(run));
    }
    const lockedRunId = streamFilterRunId ?? selectedLiveRunId;
    const promoteLocked = Boolean(lockedRunId && pendingPromoteLockedRunId === lockedRunId);
    pendingPromoteLockedRunId = null;

    const result = syncTelemetrySpotlight(telemetrySpotlight, {
      rootRunId: tree.rootRunId,
      runs: tree.runs,
      activityByRun,
      activityTimeByRun,
      lockedRunId,
      promoteLocked,
      nowMs: Date.now(),
    });
    applyTelemetryGridResult(sectionEl, t, tree, slotOf, result, lockedRunId);
  }

  function renderTelemetrySection(t: UiMessages, tree: RunTree, slotOf: (id: string) => number): HTMLElement {
    const section = el('div', { className: 'flow-telemetry-section' });
    syncTelemetrySection(section, t, tree, slotOf);
    return section;
  }

  function streamKindMeta(kind: RunStreamEvent['kind'], t: UiMessages): { label: string; tagClass: string; stateText: string; stateKind: 'ok' | 'err' | 'running' } {
    switch (kind) {
      case 'task':
        return { label: t.live.streamTaskTag, tagClass: 'tag-task', stateText: 'task', stateKind: 'ok' };
      case 'thinking':
        return { label: t.live.streamThinkingTag, tagClass: 'tag-thinking', stateText: 'think', stateKind: 'ok' };
      case 'tool_start':
        return { label: t.live.streamToolStartTag, tagClass: 'tag-tool', stateText: 'running', stateKind: 'running' };
      case 'tool_end':
        return { label: t.live.streamToolDoneTag, tagClass: 'tag-tool', stateText: 'ok', stateKind: 'ok' };
      case 'handoff':
        return { label: t.live.streamHandoffTag, tagClass: 'tag-handoff', stateText: 'handoff', stateKind: 'ok' };
      case 'error':
        return { label: t.live.streamErrorTag, tagClass: 'tag-error', stateText: 'err', stateKind: 'err' };
      case 'message':
      default:
        return { label: t.live.streamMessageTag, tagClass: 'tag-message', stateText: 'msg', stateKind: 'ok' };
    }
  }

  function formatTerminalTime(iso: string): string {
    const ms = Date.parse(iso);
    if (!Number.isFinite(ms)) return iso.slice(0, 8);
    return formatClockTime(ms);
  }

  function renderStreamEventBody(ev: RunStreamEvent): Array<HTMLElement | string> {
    if (ev.kind === 'tool_start' || ev.kind === 'tool_end') {
      let toolName = ev.toolName?.trim() || '';
      let detail = '';
      if (toolName) {
        if (ev.text.startsWith(`${toolName}: `)) {
          detail = ev.text.slice(toolName.length + 2).trim();
        } else if (ev.text.trim() !== toolName) {
          detail = ev.text.trim();
        }
      } else {
        const colonIdx = ev.text.indexOf(': ');
        if (colonIdx > 0) {
          toolName = ev.text.slice(0, colonIdx).trim();
          detail = ev.text.slice(colonIdx + 2).trim();
        } else {
          toolName = ev.text;
        }
      }
      return [
        el('div', { className: 'flow-tool-line' }, [
          el('code', { className: 'flow-tool-name' }, [toolName || ev.text]),
          detail ? el('span', { className: 'flow-tool-detail', title: detail }, [detail]) : null,
        ]),
      ];
    }
    return [ev.text];
  }

  // Renders and incrementally patches the scrollable agent conversation & execution stream inside the unified workbench.
  function syncFlowTerminal(termEl: HTMLElement, t: UiMessages, tree: RunTree, slotOf: (id: string) => number, animateNew = false): void {
    setAttrIfChanged(termEl, 'aria-label', t.live.teamLog);
    const activeFilter = streamFilterRunId && tree.runs.some((r) => r.runId === streamFilterRunId)
      ? streamFilterRunId
      : null;

    const allEvents: RunStreamEvent[] = [];
    for (const run of tree.runs) {
      if (activeFilter && run.runId !== activeFilter) continue;
      const runEvents = streamEventsByRun.get(run.runId);
      if (runEvents?.length) allEvents.push(...runEvents);
    }
    allEvents.sort((a, b) => compareRunTime(a.at, b.at) || a.seq - b.seq);

    const visibleStreamEvents = allEvents.filter(isStreamEventVisible);

    const instanceLabels = computeBotInstanceLabels(tree.runs);
    const multiRunBotIds = new Set<string>();
    const seenStreamBotIds = new Set<string>();
    for (const run of tree.runs) {
      if (seenStreamBotIds.has(run.botId)) multiRunBotIds.add(run.botId);
      else seenStreamBotIds.add(run.botId);
    }
    const buildEpochBadge = (run: BotRunRecord | undefined): HTMLElement | null => {
      if (!run?.slotEpoch) return null;
      return el('span', {
        className: `flow-tab-epoch${run.slotEpoch > 1 ? ' is-swapped' : ''}${run.supersededByRunId ? ' is-superseded' : ''}`,
      }, [t.slotEpochBadge(run.slotEpoch)]);
    };

    // Build sticky stream toolbar (controls only; per-agent filter tabs removed per design)
    const allCount = tree.runs.reduce((sum, run) => sum + (streamEventsByRun.get(run.runId)?.length ?? 0), 0);

    const modeAllBtn = el('button', {
      type: 'button',
      className: `flow-filter-btn${streamMode === 'all' ? ' is-active' : ''}`,
      'data-live-focus': 'stream-mode:all',
      'aria-pressed': String(streamMode === 'all'),
    }, [t.live.modeAllLabel]);
    modeAllBtn.addEventListener('click', (ev) => {
      (ev as { stopPropagation?: () => void }).stopPropagation?.();
      if (streamMode !== 'all') {
        streamMode = 'all';
        rebaselineTelemetrySpotlight();
        repaintLive(0, false, false, false);
      }
    });
    const modeDialogueBtn = el('button', {
      type: 'button',
      className: `flow-filter-btn${streamMode === 'dialogue' ? ' is-active' : ''}`,
      'data-live-focus': 'stream-mode:dialogue',
      'aria-pressed': String(streamMode === 'dialogue'),
    }, [t.live.modeDialogueLabel]);
    modeDialogueBtn.addEventListener('click', (ev) => {
      (ev as { stopPropagation?: () => void }).stopPropagation?.();
      if (streamMode !== 'dialogue') {
        streamMode = 'dialogue';
        rebaselineTelemetrySpotlight();
        repaintLive(0, false, false, false);
      }
    });

    const autoFollowBtn = el('button', {
      type: 'button',
      className: `flow-autofollow-btn${streamAutoFollow ? ' is-on' : ''}`,
      'data-live-focus': 'stream-autofollow',
      'aria-pressed': String(streamAutoFollow),
    }, [
      el('span', { className: 'flow-live-dot', 'aria-hidden': 'true' }),
      streamAutoFollow ? t.live.autoFollowOn : t.live.autoFollowPaused,
    ]);
    autoFollowBtn.addEventListener('click', (ev) => {
      (ev as { stopPropagation?: () => void }).stopPropagation?.();
      streamAutoFollow = !streamAutoFollow;
      repaintLive(0, false, false, false);
    });

    const toolbar = el('div', { className: 'flow-stream-toolbar' }, [
      el('div', { className: 'flow-stream-controls' }, [
        el('div', { className: 'flow-filter-seg', role: 'group' }, [modeAllBtn, modeDialogueBtn]),
        autoFollowBtn,
      ]),
    ]);

    let existingToolbar = termEl.querySelector<HTMLElement>('.flow-stream-toolbar');
    let viewport = termEl.querySelector<HTMLElement>('.flow-stream-viewport');
    let list = termEl.querySelector<HTMLElement>('.flow-terminal-list');
    let footer = termEl.querySelector<HTMLElement>('.flow-workbench-footer');

    if (!existingToolbar) {
      existingToolbar = toolbar;
    } else if (!existingToolbar.isEqualNode(toolbar)) {
      existingToolbar.replaceChildren(...Array.from(toolbar.children));
    }

    if (!viewport) {
      viewport = el('div', { className: 'flow-stream-viewport' });
      if (typeof viewport.addEventListener === 'function') {
        viewport.addEventListener('scroll', () => {
          scheduleDialogueBridgeSync();
          const vp = viewport as HTMLElement & { scrollHeight?: number; scrollTop?: number; clientHeight?: number };
          if (typeof vp.scrollHeight !== 'number' || typeof vp.scrollTop !== 'number' || typeof vp.clientHeight !== 'number') return;
          if (vp.scrollHeight <= 0 || vp.clientHeight <= 0) return;
          const distFromBottom = vp.scrollHeight - vp.scrollTop - vp.clientHeight;
          const nextAuto = distFromBottom <= 24;
          streamScrollByKey.set(streamFilterRunId ?? '__all__', vp.scrollTop);
          if (nextAuto !== streamAutoFollow) {
            streamAutoFollow = nextAuto;
            const btn = termEl.querySelector<HTMLElement>('.flow-autofollow-btn');
            if (btn) {
              btn.className = `flow-autofollow-btn${streamAutoFollow ? ' is-on' : ''}`;
              setAttrIfChanged(btn, 'aria-pressed', String(streamAutoFollow));
              const latestMessages = getMessages(state.locale);
              btn.replaceChildren(
                el('span', { className: 'flow-live-dot', 'aria-hidden': 'true' }),
                streamAutoFollow ? latestMessages.live.autoFollowOn : latestMessages.live.autoFollowPaused,
              );
            }
          }
        });
      }
    }

    if (!list) {
      list = el('ol', { className: 'flow-terminal-list' });
    }

    const existingRows = new Map<string, HTMLElement>();
    for (const child of Array.from(list.children) as HTMLElement[]) {
      const k = child.getAttribute('data-event-key');
      if (k) existingRows.set(k, child);
    }

    let desiredRows: HTMLElement[];
    if (visibleStreamEvents.length > 0) {
      const runById = new Map(tree.runs.map((r) => [r.runId, r]));
      desiredRows = visibleStreamEvents.map((ev) => {
        const key = ev.messageId ? `${ev.runId}:msg:${ev.messageId}:${ev.kind}` : `${ev.runId}:seq:${ev.seq}`;
        const timeStr = formatTerminalTime(ev.at);
        const meta = streamKindMeta(ev.kind, t);
        const isErr = Boolean(ev.isError) || ev.kind === 'error';
        const run = runById.get(ev.runId);
        const modelHint = run ? resolveRunModelAndEffort(run).modelLabel : undefined;
        const stepBadge = ev.step !== undefined ? `Step ${ev.step}` : '';
        const rightMeta = [stepBadge, modelHint, ev.deltaTokens ? `+${ev.deltaTokens} tok` : ''].filter(Boolean).join(' · ');

        let row = existingRows.get(key);
        const cardClass = `flow-stream-card kind-${ev.kind}${isErr ? ' is-error' : ''}`;
        const { light: rowLight, dark: rowDark } = avatarSpec(slotOf(ev.botId)).palette;
        const rowStyle = `--bot-hue-l:${rowLight.body};--bot-hue-d:${rowDark.body}`;
        const instanceIndex = instanceLabels.get(ev.runId);
        if (!row) {
          row = el('li', {
            className: animateNew ? 'flow-terminal-row flow-stream-row flow-term-enter' : 'flow-terminal-row flow-stream-row',
            'data-event-key': key,
            'data-run-id': ev.runId,
            style: rowStyle,
          }, [
            el('time', { className: 'flow-term-time', datetime: ev.at }, [timeStr]),
            el('div', { className: cardClass }, [
              el('div', { className: 'flow-stream-meta' }, [
                el('div', { className: 'flow-stream-author' }, [
                  el('code', { className: 'flow-term-bot' }, [ev.botName || ev.botId]),
                  instanceIndex !== undefined
                    ? el('span', { className: 'flow-tab-instance' }, [`#${instanceIndex}`])
                    : null,
                  run && multiRunBotIds.has(run.botId) ? buildEpochBadge(run) : null,
                  el('span', { className: `flow-stream-tag ${meta.tagClass}` }, [meta.label]),
                ]),
                rightMeta ? el('span', { className: 'flow-stream-step' }, [rightMeta]) : null,
              ]),
              el('div', { className: 'flow-term-text flow-stream-body' }, renderStreamEventBody(ev)),
            ]),
          ]);
        } else {
          setAttrIfChanged(row, 'data-run-id', ev.runId);
          setAttrIfChanged(row, 'style', rowStyle);
          const timeEl = row.querySelector<HTMLElement>('.flow-term-time');
          if (timeEl) {
            setTextIfChanged(timeEl, timeStr);
            setAttrIfChanged(timeEl, 'datetime', ev.at);
          }
          const cardEl = row.querySelector<HTMLElement>('.flow-stream-card');
          if (cardEl && cardEl.className !== cardClass) cardEl.className = cardClass;
          const authorEl = row.querySelector<HTMLElement>('.flow-stream-author');
          const botEl = row.querySelector<HTMLElement>('.flow-term-bot');
          if (botEl) setTextIfChanged(botEl, ev.botName || ev.botId);
          const tagEl = row.querySelector<HTMLElement>('.flow-stream-tag');
          if (tagEl) {
            const nextTagClass = `flow-stream-tag ${meta.tagClass}`;
            if (tagEl.className !== nextTagClass) tagEl.className = nextTagClass;
            setTextIfChanged(tagEl, meta.label);
          }
          if (authorEl && botEl && tagEl) {
            const existingInstEl = authorEl.querySelector<HTMLElement>('.flow-tab-instance');
            let instEl: HTMLElement | null = null;
            if (instanceIndex !== undefined) {
              const nextInstText = `#${instanceIndex}`;
              instEl = existingInstEl ?? el('span', { className: 'flow-tab-instance' }, [nextInstText]);
              setTextIfChanged(instEl, nextInstText);
            }
            const showAuthorEpoch = Boolean(run?.slotEpoch && multiRunBotIds.has(run.botId));
            const existingEpochEl = authorEl.querySelector<HTMLElement>('.flow-tab-epoch');
            let epochEl: HTMLElement | null = null;
            if (showAuthorEpoch && run) {
              const nextEpochClass = `flow-tab-epoch${run.slotEpoch! > 1 ? ' is-swapped' : ''}${run.supersededByRunId ? ' is-superseded' : ''}`;
              const nextEpochText = t.slotEpochBadge(run.slotEpoch!);
              epochEl = existingEpochEl ?? el('span', { className: nextEpochClass }, [nextEpochText]);
              if (epochEl.className !== nextEpochClass) epochEl.className = nextEpochClass;
              setTextIfChanged(epochEl, nextEpochText);
            }
            const desiredAuthorChildren = [botEl, instEl, epochEl, tagEl].filter((c): c is HTMLElement => Boolean(c));
            syncElementChildren(authorEl, desiredAuthorChildren);
          }
          const metaEl = row.querySelector<HTMLElement>('.flow-stream-meta');
          const stepEl = row.querySelector<HTMLElement>('.flow-stream-step');
          if (rightMeta) {
            if (stepEl) {
              setTextIfChanged(stepEl, rightMeta);
            } else if (metaEl) {
              metaEl.appendChild(el('span', { className: 'flow-stream-step' }, [rightMeta]));
            }
          }
          const bodyEl = row.querySelector<HTMLElement>('.flow-stream-body');
          if (bodyEl) {
            const rendered = renderStreamEventBody(ev);
            const first = rendered[0];
            if (typeof first === 'string') {
              if (bodyEl.querySelector('.flow-tool-line')) {
                bodyEl.textContent = first;
              } else {
                setTextIfChanged(bodyEl, first);
              }
            } else {
              const existingLine = bodyEl.querySelector<HTMLElement>('.flow-tool-line');
              if (!existingLine || !existingLine.isEqualNode(first)) {
                bodyEl.replaceChildren(first);
              }
            }
          }
        }
        return row;
      });
    } else if (allCount > 0) {
      desiredRows = [
        el('li', {
          className: 'flow-stream-empty',
          'data-event-key': 'empty:filtered',
        }, [t.live.streamEmpty]),
      ];
    } else {
      // Seamless fallback to lifecycle rows when a legacy run has no JSONL stream events yet.
      const botNames = new Map(state.bots.map((bot) => [bot.id, bot.name]));
      const runById = new Map(tree.runs.map((run) => [run.runId, run]));
      const recent = treeEvents(tree, botNames)
        .filter((ev) => !activeFilter || ev.runId === activeFilter)
        .slice(-3);
      desiredRows = recent.map((ev) => {
        const run = runById.get(ev.runId);
        const isRunActive = run?.status === 'running';
        const isRunFailed = Boolean(run && run.status !== 'running' && run.status !== 'completed');
        const stateKind = ev.kind === 'failed' || (ev.kind === 'start' && isRunFailed)
          ? 'err'
          : ev.kind === 'start' && isRunActive
            ? 'running'
            : 'ok';
        const detail = ev.kind === 'start' && isRunActive && run?.lastProgress
          ? `${ev.text} · ${Array.from(run.lastProgress).slice(0, 80).join('')}`
          : ev.text;
        const timeStr = formatTerminalTime(ev.at);
        const key = `${ev.runId}:${ev.kind}`;
        const { light: rowLight, dark: rowDark } = avatarSpec(slotOf(ev.botId)).palette;
        const rowStyle = `--bot-hue-l:${rowLight.body};--bot-hue-d:${rowDark.body}`;
        let row = existingRows.get(key);
        if (!row) {
          row = el('li', {
            className: animateNew ? 'flow-terminal-row flow-term-enter' : 'flow-terminal-row',
            'data-event-key': key,
            'data-run-id': ev.runId,
            style: rowStyle,
          }, [
            el('time', { className: 'flow-term-time', datetime: ev.at }, [timeStr]),
            el('code', { className: 'flow-term-bot' }, [ev.botId]),
            el('span', { className: 'flow-term-text', title: detail }, [detail]),
            stateKind === 'running'
              ? el('span', { className: 'flow-term-state flow-term-state-running', 'aria-label': t.runStatusLabels.running })
              : el('span', { className: `flow-term-state flow-term-state-${stateKind}` }, [stateKind]),
          ]);
        } else {
          setAttrIfChanged(row, 'data-run-id', ev.runId);
          setAttrIfChanged(row, 'style', rowStyle);
          const timeEl = row.querySelector<HTMLElement>('.flow-term-time');
          if (timeEl) {
            setTextIfChanged(timeEl, timeStr);
            setAttrIfChanged(timeEl, 'datetime', ev.at);
          }
          const botEl = row.querySelector<HTMLElement>('.flow-term-bot');
          if (botEl) setTextIfChanged(botEl, ev.botId);
          const textEl = row.querySelector<HTMLElement>('.flow-term-text');
          if (textEl) {
            setTextIfChanged(textEl, detail);
            setAttrIfChanged(textEl, 'title', detail);
          }
          const prevStateEl = row.querySelector<HTMLElement>('.flow-term-state');
          const nextStateClass = `flow-term-state flow-term-state-${stateKind}`;
          if (prevStateEl && prevStateEl.className !== nextStateClass) {
            const nextStateEl = stateKind === 'running'
              ? el('span', { className: nextStateClass, 'aria-label': t.runStatusLabels.running })
              : el('span', { className: nextStateClass }, [stateKind]);
            syncElementChildren(row, Array.from(row.children).map((c) => (c === prevStateEl ? nextStateEl : c)));
          }
        }
        return row;
      });
    }

    syncElementChildren(list, desiredRows);
    syncElementChildren(viewport, [list]);

    const agg = aggregateTreeTelemetry(tree.runs);
    const maxSeq = Math.max(agg.throughSeq, ...Array.from(streamCursorByRun.values(), (v) => v ?? 0), 0);
    const nextFooter = el('footer', { className: 'flow-workbench-footer' }, [
      el('div', { className: 'flow-footer-left' }, [
        el('span', {}, [t.live.streamFooterTree(shortTreeId(tree.rootRunId), tree.botIds.length)]),
        el('span', { className: 'flow-seq-pill' }, [t.live.streamFooterSeq(maxSeq)]),
      ]),
      el('span', { className: 'flow-footer-hint' }, [t.live.streamFooterHint]),
    ]);
    if (!footer) {
      footer = nextFooter;
    } else if (!footer.isEqualNode(nextFooter)) {
      footer.replaceChildren(...Array.from(nextFooter.children));
    }

    syncElementChildren(termEl, [existingToolbar, viewport, footer]);

    const vp = viewport as HTMLElement & { scrollHeight?: number; scrollTop?: number; clientHeight?: number; isConnected?: boolean };
    if (streamAutoFollow) {
      const canSyncNow = typeof vp.scrollHeight === 'number' && vp.scrollHeight > 0 && vp.isConnected !== false;
      if (canSyncNow && typeof vp.scrollTop === 'number') {
        vp.scrollTop = vp.scrollHeight!;
      }
      if (!canSyncNow && typeof requestAnimationFrame === 'function') {
        if (pendingStreamAutoScrollRafId !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(pendingStreamAutoScrollRafId);
        }
        pendingStreamAutoScrollRafId = requestAnimationFrame(() => {
          pendingStreamAutoScrollRafId = null;
          if (tornDown || !streamAutoFollow) return;
          const latestVp = livePanel?.querySelector?.<HTMLElement>('.flow-stream-viewport') as
            | (HTMLElement & { scrollHeight?: number; scrollTop?: number })
            | null
            | undefined;
          if (latestVp && typeof latestVp.scrollHeight === 'number') {
            latestVp.scrollTop = latestVp.scrollHeight;
            scheduleDialogueBridgeSync();
          }
        });
      }
    } else if (typeof vp.scrollHeight === 'number' && typeof vp.scrollTop === 'number') {
      const saved = streamScrollByKey.get(activeFilter ?? '__all__');
      if (saved !== undefined) vp.scrollTop = saved;
    }
  }

  function renderFlowTerminal(t: UiMessages, tree: RunTree, slotOf: (id: string) => number): HTMLElement {
    const term = el('div', { className: 'flow-terminal flow-stream-panel', role: 'log', 'aria-label': t.live.teamLog });
    syncFlowTerminal(term, t, tree, slotOf, false);
    return term;
  }

  function resetBridgeState(): void {
    bridgeRootRunId = null;
    seenBridgeLinkKeys.clear();
    hoveredBridgeRunId = null;
    hoveredBridgeEventKey = null;
    if (bridgeRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(bridgeRafId);
    }
    bridgeRafId = null;
    for (const timer of bridgeArriveTimers.values()) clearTimeout(timer);
    bridgeArriveTimers.clear();
    for (const timer of bridgeEnterTimers.values()) clearTimeout(timer);
    bridgeEnterTimers.clear();
    enteringBridgeLinks.clear();
  }

  function bindBridgeScrollTarget(elTarget: Element | null | undefined): void {
    if (!elTarget || boundBridgeContainers.has(elTarget) || typeof elTarget.addEventListener !== 'function') return;
    boundBridgeContainers.add(elTarget);
    elTarget.addEventListener('scroll', () => scheduleDialogueBridgeSync(), { passive: true });
  }

  function createBridgeOverlay(): Element | null {
    if (typeof doc.createElementNS !== 'function') return null;
    const svgEl = createSvgElement.bind(null, doc);
    const clipRect = svgEl('rect', { class: 'flow-bridge-clip-rect', x: '0', y: '0', width: '0', height: '0' });
    const clipPath = svgEl('clipPath', { id: bridgeClipId });
    clipPath.appendChild(clipRect);
    const defs = svgEl('defs', {});
    defs.appendChild(clipPath);
    const linksGroup = svgEl('g', { class: 'flow-bridge-links', 'clip-path': `url(#${bridgeClipId})` });
    const svg = svgEl('svg', {
      class: 'flow-link-bridge',
      'data-active': 'false',
      'aria-hidden': 'true',
    });
    svg.appendChild(defs);
    svg.appendChild(linksGroup);
    return svg;
  }

  function applyBridgeHoverState(bodyEl: Element): void {
    const focusRunId = hoveredBridgeRunId ?? streamFilterRunId ?? selectedLiveRunId;
    const focusEventKey = hoveredBridgeEventKey;
    const hasHover = Boolean(hoveredBridgeRunId || hoveredBridgeEventKey);
    const hasFocus = Boolean(focusRunId);

    for (const card of Array.from(bodyEl.querySelectorAll<HTMLElement>('.flow-telemetry-card'))) {
      const rid = card.getAttribute('data-run-id');
      const isHovered = Boolean(hoveredBridgeRunId && rid === hoveredBridgeRunId);
      const base = card.className.replace(/\bis-link-hovered\b/g, '').trim().replace(/\s+/g, ' ');
      const next = isHovered ? `${base} is-link-hovered` : base;
      if (card.className !== next) card.className = next;
    }

    const svg = bodyEl.querySelector('.flow-link-bridge');
    const linksGroup = svg?.querySelector('.flow-bridge-links');
    if (!linksGroup) return;

    for (const group of Array.from(linksGroup.children)) {
      const rid = group.getAttribute('data-run-id');
      const ek = group.getAttribute('data-link-key');
      const isHighlighted = hasHover
        ? (focusEventKey ? ek === focusEventKey : rid === hoveredBridgeRunId)
        : Boolean(focusRunId && rid === focusRunId);
      const isDimmed = hasHover
        ? !isHighlighted
        : Boolean(hasFocus && rid !== focusRunId);

      const prevClass = group.getAttribute('class') ?? '';
      const baseClass = prevClass
        .replace(/\bis-highlighted\b/g, '')
        .replace(/\bis-dimmed\b/g, '')
        .trim()
        .replace(/\s+/g, ' ');
      const nextClass = [baseClass, isHighlighted ? 'is-highlighted' : '', isDimmed ? 'is-dimmed' : '']
        .filter(Boolean)
        .join(' ');
      setAttrIfChanged(group, 'class', nextClass);
    }
  }

  function bindWorkbenchBridgeEvents(bodyEl: HTMLElement): void {
    if (boundBridgeContainers.has(bodyEl) || typeof bodyEl.addEventListener !== 'function') return;
    boundBridgeContainers.add(bodyEl);

    const resolveHoverFromTarget = (target: EventTarget | null): { runId: string | null; eventKey: string | null } => {
      const elNode = target as { closest?: (sel: string) => Element | null } | null;
      if (!elNode || typeof elNode.closest !== 'function') return { runId: null, eventKey: null };
      const card = elNode.closest('.flow-telemetry-card[data-run-id]');
      if (card) return { runId: card.getAttribute('data-run-id'), eventKey: null };
      const row = elNode.closest('.flow-terminal-row[data-event-key][data-run-id]');
      if (row) return { runId: row.getAttribute('data-run-id'), eventKey: row.getAttribute('data-event-key') };
      return { runId: null, eventKey: null };
    };

    const setHover = (nextRunId: string | null, nextEventKey: string | null) => {
      if (hoveredBridgeRunId === nextRunId && hoveredBridgeEventKey === nextEventKey) return;
      hoveredBridgeRunId = nextRunId;
      hoveredBridgeEventKey = nextEventKey;
      applyBridgeHoverState(bodyEl);
    };

    bodyEl.addEventListener('pointerover', (ev) => {
      const { runId, eventKey } = resolveHoverFromTarget(ev.target);
      if (runId) setHover(runId, eventKey);
    });
    bodyEl.addEventListener('pointerout', (ev) => {
      const { runId } = resolveHoverFromTarget(ev.target);
      if (!runId) return;
      const related = (ev as PointerEvent).relatedTarget ?? null;
      const nextHover = resolveHoverFromTarget(related);
      if (!nextHover.runId) {
        setHover(null, null);
      }
    });
    bodyEl.addEventListener('pointerleave', () => {
      setHover(null, null);
    });
    bodyEl.addEventListener('focusin', (ev) => {
      const { runId, eventKey } = resolveHoverFromTarget(ev.target);
      if (runId) setHover(runId, eventKey);
    });
    bodyEl.addEventListener('focusout', (ev) => {
      const related = (ev as FocusEvent).relatedTarget ?? null;
      const nextHover = resolveHoverFromTarget(related);
      if (!nextHover.runId) setHover(null, null);
    });
  }

  function triggerDialogueCardArrival(rowEl: Element | undefined, eventKey: string): void {
    if (!rowEl || prefersReducedMotion()) return;
    const cardEl = rowEl.querySelector<HTMLElement>('.flow-stream-card') ?? (rowEl as HTMLElement);
    const prevTimer = bridgeArriveTimers.get(eventKey);
    if (prevTimer) clearTimeout(prevTimer);
    if (!cardEl.className.includes('is-link-arriving')) {
      cardEl.className = `${cardEl.className} is-link-arriving`.trim();
    }
    const timer = setTimeout(() => {
      bridgeArriveTimers.delete(eventKey);
      if (tornDown) return;
      cardEl.className = cardEl.className.replace(/\bis-link-arriving\b/g, '').trim().replace(/\s+/g, ' ');
    }, 950);
    bridgeArriveTimers.set(eventKey, timer);
  }

  function syncDialogueBridge(): void {
    if (tornDown || state.view !== 'live' || !livePanel) return;
    if (typeof doc.createElementNS !== 'function') return;
    const bodyEl = livePanel.querySelector<HTMLElement>('.flow-workbench-body');
    const gridEl = bodyEl?.querySelector<HTMLElement>('.flow-telemetry-grid');
    const viewportEl = bodyEl?.querySelector<HTMLElement>('.flow-stream-viewport');
    const svgEl = bodyEl?.querySelector('.flow-link-bridge');
    if (!bodyEl || !gridEl || !viewportEl || !svgEl) return;
    if (typeof bodyEl.getBoundingClientRect !== 'function'
      || typeof gridEl.getBoundingClientRect !== 'function'
      || typeof viewportEl.getBoundingClientRect !== 'function') {
      return;
    }

    const isAllProjects = state.focus.projectScope === ALL_PROJECTS && state.trees.length > 0;
    const tree = !isAllProjects ? buildRunTrees(state.liveRuns)[0] : undefined;
    const linksGroup = svgEl.querySelector('.flow-bridge-links');
    if (!tree || !linksGroup) {
      setAttrIfChanged(svgEl, 'data-active', 'false');
      if (linksGroup) syncElementChildren(linksGroup, []);
      return;
    }

    if (bridgeRootRunId !== tree.rootRunId) {
      bridgeRootRunId = tree.rootRunId;
      seenBridgeLinkKeys.clear();
      for (const timer of bridgeArriveTimers.values()) clearTimeout(timer);
      bridgeArriveTimers.clear();
      for (const timer of bridgeEnterTimers.values()) clearTimeout(timer);
      bridgeEnterTimers.clear();
      enteringBridgeLinks.clear();
    }

    const bodyRect = bodyEl.getBoundingClientRect();
    const telemetryGridRect = gridEl.getBoundingClientRect();
    const streamViewportRect = viewportEl.getBoundingClientRect();

    const runById = new Map(tree.runs.map((r) => [r.runId, r]));
    const cards = Array.from(gridEl.querySelectorAll<HTMLElement>('.flow-telemetry-card'));
    const sources: BridgeSourceInput[] = [];
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      const runId = card.getAttribute('data-run-id');
      if (!runId || typeof card.getBoundingClientRect !== 'function') continue;
      const run = runById.get(runId);
      if (!run) continue;
      sources.push({
        runId,
        botId: run.botId,
        status: run.status,
        cardRect: card.getBoundingClientRect(),
        index: sources.length,
        total: cards.length,
      });
    }
    for (const s of sources) s.total = sources.length;

    const rows = Array.from(viewportEl.querySelectorAll<HTMLElement>('.flow-terminal-row'));
    const lastRowByRun = new Map<string, string>();
    const rowElByEventKey = new Map<string, HTMLElement>();
    for (const row of rows) {
      const ek = row.getAttribute('data-event-key');
      const rid = row.getAttribute('data-run-id');
      if (ek && rid) {
        lastRowByRun.set(rid, ek);
        rowElByEventKey.set(ek, row);
      }
    }

    const targets: BridgeTargetInput[] = [];
    for (const row of rows) {
      const eventKey = row.getAttribute('data-event-key');
      const runId = row.getAttribute('data-run-id');
      if (!eventKey || !runId || typeof row.getBoundingClientRect !== 'function') continue;
      const rowRect = row.getBoundingClientRect();
      if (rowRect.height <= 0) continue;
      targets.push({
        eventKey,
        runId,
        rowRect,
        portY: rowRect.top + Math.min(18, rowRect.height * 0.5),
        isLatestForRun: lastRowByRun.get(runId) === eventKey,
      });
    }

    const layout = computeDialogueBridgeLinks({
      bodyRect,
      telemetryGridRect,
      streamViewportRect,
      sources,
      targets,
    });

    if (!layout.active) {
      setAttrIfChanged(svgEl, 'data-active', 'false');
      syncElementChildren(linksGroup, []);
      applyBridgeHoverState(bodyEl);
      return;
    }

    setAttrIfChanged(svgEl, 'data-active', 'true');
    setAttrIfChanged(svgEl, 'viewBox', `0 0 ${Math.round(layout.width)} ${Math.round(layout.height)}`);
    const clipRectEl = svgEl.querySelector('.flow-bridge-clip-rect');
    if (clipRectEl) {
      setAttrIfChanged(clipRectEl, 'x', String(layout.clipRect.x));
      setAttrIfChanged(clipRectEl, 'y', String(layout.clipRect.y));
      setAttrIfChanged(clipRectEl, 'width', String(layout.clipRect.width));
      setAttrIfChanged(clipRectEl, 'height', String(layout.clipRect.height));
    }

    const slots = assignAvatarSlots(state.bots);
    const slotOf = (id: string) => slots.get(id) ?? slotForUnknown(id);
    const existingGroups = new Map<string, Element>();
    for (const child of Array.from(linksGroup.children)) {
      const k = child.getAttribute('data-link-key');
      if (k) existingGroups.set(k, child);
    }

    const wasInitialBatch = seenBridgeLinkKeys.size === 0;
    let newIdx = 0;
    let linkIdx = 0;
    const desiredGroups: Element[] = [];
    const makeSvg = createSvgElement.bind(null, doc);

    for (const link of layout.links) {
      const currentLinkIdx = linkIdx++;
      const { light, dark } = avatarSpec(slotOf(link.botId)).palette;
      const isRunning = link.status === 'running';
      const existing = existingGroups.get(link.eventKey);
      const isNewLink = !seenBridgeLinkKeys.has(link.eventKey);
      if (isNewLink) {
        const delayMs = wasInitialBatch ? Math.min(newIdx * 55, 385) : 0;
        seenBridgeLinkKeys.add(link.eventKey);
        enteringBridgeLinks.set(link.eventKey, delayMs);
        newIdx += 1;
        if (!wasInitialBatch) {
          triggerDialogueCardArrival(rowElByEventKey.get(link.eventKey), link.eventKey);
        }
        const prevEnter = bridgeEnterTimers.get(link.eventKey);
        if (prevEnter) clearTimeout(prevEnter);
        const enterDurationMs = delayMs + 1020;
        bridgeEnterTimers.set(link.eventKey, setTimeout(() => {
          bridgeEnterTimers.delete(link.eventKey);
          enteringBridgeLinks.delete(link.eventKey);
          if (tornDown) return;
          const activeLinks = livePanel?.querySelector('.flow-link-bridge')?.querySelector('.flow-bridge-links');
          if (!activeLinks) return;
          for (const g of Array.from(activeLinks.children)) {
            if (g.getAttribute('data-link-key') === link.eventKey) {
              const cls = g.getAttribute('class') ?? '';
              if (cls.includes('is-entering')) {
                setAttrIfChanged(g, 'class', cls.replace(/\bis-entering\b/g, '').trim().replace(/\s+/g, ' '));
              }
              break;
            }
          }
        }, enterDurationMs));
      }
      const isEntering = enteringBridgeLinks.has(link.eventKey);
      const delayMs = enteringBridgeLinks.get(link.eventKey) ?? 0;
      const streamDelayMs = -((currentLinkIdx * 370) % 2400);
      const stateClasses = [
        'flow-bridge-link',
        `flow-status-${link.status}`,
        isRunning ? 'is-running' : '',
        link.isLatestForRun ? 'is-latest' : '',
        link.clampedSource ? 'is-clamped' : '',
        isEntering ? 'is-entering' : '',
      ].filter(Boolean).join(' ');

      if (existing) {
        setAttrIfChanged(existing, 'class', stateClasses);
        setAttrIfChanged(existing, 'data-run-id', link.runId);
        for (const child of Array.from(existing.children)) {
          const cls = child.getAttribute('class') ?? '';
          if (cls.includes('flow-bridge-glow') || cls.includes('flow-bridge-path')
            || cls.includes('flow-bridge-flow') || cls.includes('flow-bridge-tracer')
            || cls.includes('flow-bridge-core') || cls.includes('flow-bridge-spark')) {
            setAttrIfChanged(child, 'd', link.pathD);
          } else if (cls.includes('flow-bridge-node-src')) {
            setAttrIfChanged(child, 'cx', String(link.sx));
            setAttrIfChanged(child, 'cy', String(link.sy));
          } else if (cls.includes('flow-bridge-node-dst') || cls.includes('flow-bridge-ripple')) {
            setAttrIfChanged(child, 'cx', String(link.tx));
            setAttrIfChanged(child, 'cy', String(link.ty));
          }
        }
        desiredGroups.push(existing);
      } else {
        const linkStyle = `--link-light:${light.body};--link-dark:${dark.body};--link-delay:${delayMs}ms;--stream-delay:${streamDelayMs}ms`;
        const group = makeSvg('g', {
          class: stateClasses,
          'data-link-key': link.eventKey,
          'data-run-id': link.runId,
          style: linkStyle,
        });
        for (const child of [
          makeSvg('path', { class: 'flow-bridge-glow', d: link.pathD, pathLength: '1' }),
          makeSvg('path', { class: 'flow-bridge-path', d: link.pathD, pathLength: '1' }),
          makeSvg('path', { class: 'flow-bridge-flow', d: link.pathD }),
          makeSvg('path', { class: 'flow-bridge-tracer', d: link.pathD, pathLength: '1' }),
          makeSvg('path', { class: 'flow-bridge-core', d: link.pathD, pathLength: '1' }),
          makeSvg('path', { class: 'flow-bridge-spark', d: link.pathD, pathLength: '1' }),
          makeSvg('circle', { class: 'flow-bridge-node-src', cx: String(link.sx), cy: String(link.sy), r: '2.4' }),
          makeSvg('circle', { class: 'flow-bridge-ripple', cx: String(link.tx), cy: String(link.ty), r: '3.2' }),
          makeSvg('circle', { class: 'flow-bridge-node-dst', cx: String(link.tx), cy: String(link.ty), r: '2.6' }),
        ]) {
          group.appendChild(child);
        }
        desiredGroups.push(group);
      }
    }

    syncElementChildren(linksGroup, desiredGroups);
    applyBridgeHoverState(bodyEl);
  }

  function scheduleDialogueBridgeSync(): void {
    if (tornDown || state.view !== 'live') return;
    if (typeof requestAnimationFrame !== 'function') {
      syncDialogueBridge();
      return;
    }
    if (bridgeRafId !== null) return;
    let invokedSync = false;
    const id = requestAnimationFrame(() => {
      invokedSync = true;
      bridgeRafId = null;
      syncDialogueBridge();
    });
    if (!invokedSync) bridgeRafId = id;
  }

  function syncFlowUsageSummary(elWrap: HTMLElement, t: UiMessages, tree: RunTree): void {
    const agg = aggregateTreeTelemetry(tree.runs);
    const hasTokens = agg.hasUsage && agg.totalTokens > 0;
    const tokStr = agg.hasUsage ? formatTokenCount(agg.totalTokens) : '0';
    const next = el('div', { className: 'flow-usage-summary' }, [
      el('span', { className: 'flow-usage-label' }, [t.live.totalTokensTitle]),
      el('span', {
        className: 'flow-usage-val',
        'data-zero': hasTokens ? 'false' : 'true',
      }, [
        tokStr,
        el('span', { className: 'flow-usage-unit' }, ['tok']),
      ]),
    ]);
    if (!elWrap.isEqualNode(next)) {
      elWrap.replaceChildren(...Array.from(next.children));
    }
  }

  function syncFlowStats(statsEl: HTMLElement, t: UiMessages, tree: RunTree): void {
    const statuses = t.runStatusLabels;
    const entries: Array<[string, number, string]> = [
      [t.live.botCount, tree.botIds.length, 'total'],
      [statuses.running, tree.runningCount, 'running'],
      [statuses.completed, tree.completedCount, 'completed'],
      [t.live.abnormal, tree.abnormalCount, 'failed'],
    ];
    const current = Array.from(statsEl.children) as HTMLElement[];
    if (current.length !== entries.length) {
      statsEl.replaceChildren(...entries.map(([label, count, status], idx) => el('div', {
        className: `flow-stat flow-status-${status}`,
        'data-zero': count === 0 ? 'true' : 'false',
        style: `--stagger-i:${idx}`,
      }, [
        el('dt', {}, [label]),
        el('dd', {}, [String(count)]),
      ])));
      return;
    }
    entries.forEach(([label, count, status], idx) => {
      const item = current[idx];
      const nextClass = `flow-stat flow-status-${status}`;
      if (item.className !== nextClass) item.className = nextClass;
      setAttrIfChanged(item, 'data-zero', count === 0 ? 'true' : 'false');
      const dt = item.querySelector('dt');
      const dd = item.querySelector('dd');
      if (dt) setTextIfChanged(dt, label);
      if (dd) setTextIfChanged(dd, String(count));
    });
  }

  function projectLabel(projectId: string, t: UiMessages): string {
    if (projectId === ALL_PROJECTS) return t.live.allProjects;
    if (projectId === UNATTRIBUTED_PROJECT) return t.live.unattributed;
    return state.projects.find((project) => project.projectId === projectId)?.label ?? projectId.split('/').filter(Boolean).at(-1) ?? projectId;
  }

  function renderProjectSelector(t: UiMessages): HTMLElement {
    const scope = state.focus.projectScope ?? ALL_PROJECTS;
    const options = [
      { value: ALL_PROJECTS, label: t.live.allProjects },
      ...state.projects.map((project) => {
        const name = projectLabel(project.projectId, t);
        return {
          value: project.projectId,
          title: project.projectId,
          label: project.activeTreeCount ? `${name} · ${t.live.activeProject}` : name,
        };
      }),
      ...(scope !== ALL_PROJECTS && !state.projects.some((project) => project.projectId === scope)
        ? [{ value: scope, title: scope, label: projectLabel(scope, t) }]
        : []),
    ];
    const select = createCustomSelect({
      doc,
      registry: dropdownRegistry,
      name: 'projectScope',
      id: 'project-scope',
      className: 'zg-select-project',
      value: scope,
      options,
      onChange: (nextVal) => selectProject(nextVal),
    });
    return el('div', { className: 'flow-selector' }, [
      el('label', { for: 'project-scope' }, [t.live.projectScope]), select,
    ]);
  }

  const shortTreeId = (id: string) => `#${stripGroupPrefix(id).slice(0, 8)}`;

  function renderLiveControls(t: UiMessages): HTMLElement {
    const scope = state.focus.projectScope ?? ALL_PROJECTS;
    const projects = [...state.projects].sort((a, b) => a.label.localeCompare(b.label, state.locale));
    const ids = projects.map((project) => project.projectId);
    if (scope !== ALL_PROJECTS && !ids.includes(scope)) ids.push(scope);
    ids.push(ALL_PROJECTS);
    const buttons = ids.map((id) => {
      const project = projects.find((entry) => entry.projectId === id);
      const running = project?.runningCount ?? 0;
      const abnormal = project?.abnormalCount ?? 0;
      const label = projectLabel(id, t);
      const button = el('button', {
        type: 'button', className: 'btn btn-sm flow-project-pill',
        'data-live-focus': id, 'aria-pressed': String(id === scope),
        'aria-label': [label, running ? t.live.activeProject : '', abnormal ? t.live.abnormalBadge(abnormal) : '']
          .filter(Boolean).join(' · '),
        title: id === ALL_PROJECTS || id === UNATTRIBUTED_PROJECT ? undefined : id,
      }, [
        running ? el('span', { className: 'flow-live-dot', 'aria-hidden': 'true' }) : null,
        label,
        running ? el('span', { className: 'flow-project-running' }, [t.live.activeProject]) : null,
        abnormal ? el('span', { className: 'flow-project-abnormal' }, [String(abnormal)]) : null,
      ]);
      button.addEventListener('click', () => selectProject(id));
      return button;
    });
    const list = el('div', { className: 'flow-project-pills', role: 'group', 'aria-label': t.live.projectScope }, buttons);
    list.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      const index = buttons.findIndex((button) => button === event.target);
      if (index < 0) return;
      event.preventDefault();
      const step = event.key === 'ArrowLeft' ? -1 : 1;
      buttons[(index + step + buttons.length) % buttons.length].focus();
    });

    const others = projects.filter((project) => project.projectId !== scope);
    const running = others.reduce((total, project) => total + project.runningCount, 0);
    const abnormal = others.reduce((total, project) => total + project.abnormalCount, 0);
    const scopedTreesAll = scope !== ALL_PROJECTS
      ? state.trees.filter((tree) => tree.projectId === scope)
      : [];
    const scopedTrees = scopedTreesAll.slice(0, 12);
    if (
      state.focus.activeRootRunId &&
      scopedTreesAll.length > 0 &&
      !scopedTrees.some((tree) => tree.rootRunId === state.focus.activeRootRunId)
    ) {
      const selectedTree = scopedTreesAll.find((tree) => tree.rootRunId === state.focus.activeRootRunId);
      if (selectedTree) scopedTrees[scopedTrees.length - 1] = selectedTree;
    }
    const activeTree = scope !== ALL_PROJECTS
      ? scopedTreesAll.find((tree) => tree.rootRunId === state.focus.activeRootRunId) ?? buildRunTrees(state.liveRuns)[0]
      : undefined;
    const totalRunning = totalRunningRuns();
    const activeTreePending = Boolean(activeTree && (state.runActionPending[activeTree.rootRunId] || cancelAllPending));
    const stopActiveTreeBtn = scope !== ALL_PROJECTS && activeTree && activeTree.runningCount > 0
      ? el('button', {
          type: 'button',
          className: 'btn btn-xs btn-danger flow-cancel-btn',
          'data-action': 'cancel-active-tree',
          'data-live-focus': 'cancel-active-tree',
          disabled: !state.connected || activeTreePending,
        }, [activeTreePending ? t.cancellingRunButton : t.live.cancelActiveTreeButton])
      : null;
    if (stopActiveTreeBtn && activeTree) {
      stopActiveTreeBtn.addEventListener('click', () => {
        void handleCancelActiveTree(activeTree);
      });
    }
    const showCancelAllBtn = totalRunning > 0 && (
      scope === ALL_PROJECTS ||
      !activeTree ||
      activeTree.runningCount === 0 ||
      totalRunning > activeTree.runningCount
    );
    const stopAllBtn = showCancelAllBtn
      ? el('button', {
          type: 'button',
          className: 'btn btn-xs btn-danger flow-cancel-btn',
          'data-action': 'cancel-all-runs',
          'data-live-focus': 'cancel-all-runs',
          disabled: !state.connected || cancelAllPending,
        }, [cancelAllPending ? t.cancellingRunButton : t.live.cancelAllRunsButton(totalRunning)])
      : null;
    if (stopAllBtn) {
      stopAllBtn.addEventListener('click', () => {
        void handleCancelAllRuns();
      });
    }

    const isExpanded = flowNodeMode === 'expanded';
    const modeToggleBtn = isWideFlowViewport() && scope !== ALL_PROJECTS
      ? el('button', {
          type: 'button',
          className: 'btn btn-xs flow-mode-toggle',
          'data-action': 'toggle-flow-node-mode',
          'data-live-focus': 'flow-node-mode',
          'aria-pressed': String(isExpanded),
          'aria-label': t.live.nodeModeToggleAria,
        }, [isExpanded ? t.live.nodeModeToCapsule : t.live.nodeModeToExpanded])
      : null;
    if (modeToggleBtn) {
      modeToggleBtn.addEventListener('click', () => {
        flowNodeMode = flowNodeMode === 'expanded' ? 'capsule' : 'expanded';
        resetFlowViewport(true);
        repaintLive(0, false, false, false);
      });
    }

    let treeStrip: HTMLElement | null = null;
    if (scope !== ALL_PROJECTS && scopedTrees.length > 1) {
      const treeButtons = scopedTrees.map((tree) => {
        const isSelected = tree.rootRunId === (activeTree?.rootRunId ?? state.focus.activeRootRunId);
        const displayTitle = tree.conversationTitle?.trim() || shortTreeId(tree.rootRunId);
        const treeBtn = el('button', {
          type: 'button',
          className: 'btn btn-xs flow-tree-pill',
          'data-root-run-id': tree.rootRunId,
          'data-live-focus': `tree-pill:${tree.rootRunId}`,
          'aria-pressed': String(isSelected),
          title: displayTitle,
        }, [
          el('span', { className: 'flow-tree-title' }, [displayTitle]),
        ]);
        treeBtn.addEventListener('click', () => {
          selectLiveFocus({ projectScope: tree.projectId, activeRootRunId: null, overviewRootRunId: tree.rootRunId });
        });
        return treeBtn;
      });
      const treePills = el('div', {
        className: 'flow-tree-pills',
        role: 'group',
        'aria-label': t.live.treeStripLabel,
      }, treeButtons);
      treePills.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        const index = treeButtons.findIndex((button) => button === event.target);
        if (index < 0) return;
        event.preventDefault();
        const step = event.key === 'ArrowLeft' ? -1 : 1;
        treeButtons[(index + step + treeButtons.length) % treeButtons.length].focus();
      });
      treeStrip = el('div', { className: 'flow-tree-strip', 'data-role': 'project-tree-strip' }, [
        el('span', { className: 'flow-tree-strip-label' }, [t.live.treeStripLabel]),
        treePills,
      ]);
    }

    return el('div', { className: 'flow-project-bar' }, [
      list,
      el('div', { className: 'flow-project-meta' }, [
        scope !== ALL_PROJECTS && others.length ? el('span', { className: 'flow-other-projects' }, [
          running || abnormal ? t.live.otherProjects(running, abnormal) : t.live.otherProjectsIdle,
        ]) : null,
        stopActiveTreeBtn,
        stopAllBtn,
        modeToggleBtn,
        state.connected && liveError === undefined ? el('span', { className: 'flow-live' }, [
          el('span', { className: 'flow-live-dot', 'aria-hidden': 'true' }), t.live.autoRefresh,
        ]) : null,
      ]),
      treeStrip,
    ]);
  }

  function renderProjectOverview(t: UiMessages): HTMLElement {
    const time = new Intl.DateTimeFormat(state.locale === 'zh' ? 'zh-CN' : 'en', { dateStyle: 'short', timeStyle: 'short' });
    return el('div', { className: 'view-section flow-project-overview' }, state.projects.map((project) => {
      const label = projectLabel(project.projectId, t);
      const trees = state.trees.filter((tree) => tree.projectId === project.projectId);
      return el('section', { className: 'panel flow-project-group', 'data-project-id': project.projectId }, [
        el('h2', { className: 'panel-title', title: project.projectId }, [label]),
        project.projectId === UNATTRIBUTED_PROJECT ? null : el('code', { className: 'flow-project-path', title: project.projectId }, [project.projectId]),
        el('ul', { className: 'flow-project-trees' }, trees.map((tree) => {
          const displayTitle = tree.conversationTitle?.trim() || `${shortTreeId(tree.rootRunId)} · ${tree.botName}`;
          const treeButton = el('button', {
            type: 'button', className: 'btn flow-project-tree', 'data-root-run-id': tree.rootRunId,
            'data-live-focus': `tree:${tree.rootRunId}`, title: displayTitle,
          }, [
            el('strong', {}, [displayTitle]),
            el('span', {}, [`${t.runStatusLabels.running} ${tree.runningCount} · ${t.runStatusLabels.completed} ${tree.completedCount} · ${t.live.abnormal} ${tree.abnormalCount}${tree.cancelledCount ? ` · ${t.runStatusLabels.cancelled} ${tree.cancelledCount}` : ''}`]),
            el('time', { datetime: tree.lastActivityAt }, [
              Number.isFinite(Date.parse(tree.lastActivityAt)) ? time.format(new Date(tree.lastActivityAt)) : tree.lastActivityAt,
            ]),
          ]);
          treeButton.addEventListener('click', () => {
            selectLiveFocus({ projectScope: tree.projectId, activeRootRunId: null, overviewRootRunId: tree.rootRunId });
            livePanel?.querySelector<HTMLElement>('[aria-pressed="true"]')?.focus();
          });
          return el('li', {}, [treeButton]);
        })),
      ]);
    }));
  }

  function renderLiveView(t: UiMessages, minRowHeight = 0, animateEnter = false): HTMLElement {
    const summary = el('div', { className: 'view-section' });
    const graph = el('div', { className: 'view-section' });
    const panel = el('section', {
      className: animateEnter ? 'view-section live-view anim-enter' : 'view-section live-view',
      'aria-label': t.tabs.live,
    }, [renderLiveControls(t), summary, graph]);
    if (liveError !== undefined) {
      summary.appendChild(el('div', { className: 'banner banner-warn', role: 'status' }, [t.live.fetchError(liveError)]));
    }
    if (state.focus.projectScope === ALL_PROJECTS && state.trees.length > 0) {
      selectedLiveRunId = null;
      summary.appendChild(renderProjectOverview(t));
      return panel;
    }
    const tree = buildRunTrees(state.liveRuns)[0];
    if (!tree) {
      selectedLiveRunId = null;
      if (liveError === undefined) {
        const loading = state.connected && !state.liveLoaded;
        summary.appendChild(el('div', { className: loading ? 'panel loading-state' : 'panel empty-state' }, [
          loading ? t.loadingLabel : t.live.empty,
        ]));
      }
      return panel;
    }

    summary.className = 'view-section flow-workbench-head';
    graph.className = 'view-section flow-workbench-body';

    const slots = assignAvatarSlots(state.bots);
    const slotOf = (id: string) => slots.get(id) ?? slotForUnknown(id);
    const statsEl = el('dl', { className: 'flow-stats' });
    syncFlowStats(statsEl, t, tree);
    const usageEl = el('div', { className: 'flow-usage-summary' });
    syncFlowUsageSummary(usageEl, t, tree);
    summary.appendChild(el('div', { className: 'flow-kpi-deck' }, [statsEl, usageEl]));

    graph.appendChild(renderFlowStage(t, tree, slotOf, minRowHeight));
    graph.appendChild(renderTelemetrySection(t, tree, slotOf));
    graph.appendChild(renderFlowTerminal(t, tree, slotOf));
    const bridgeOverlay = createBridgeOverlay();
    if (bridgeOverlay) graph.appendChild(bridgeOverlay as unknown as Node);
    bindWorkbenchBridgeEvents(graph);
    return panel;
  }

  function fitMountedFlow(checkWidth = true, preserveEnter = false): void {
    if (state.view !== 'live') return;
    const isWide = isWideFlowViewport();
    const wideChanged = lastIsWideFlow !== undefined && lastIsWideFlow !== isWide;
    lastIsWideFlow = isWide;
    if (!state.liveRuns.length) {
      if (wideChanged) repaintLive(0, false, true, preserveEnter);
      return;
    }
    const width = measureFlowWidth();
    const height = measureFlowHeight();
    const widthChanged = width !== undefined && Math.abs(width - (lastFlowContainerWidth ?? 0)) >= 2;
    const heightChanged = height !== undefined && Math.abs(height - (lastFlowContainerHeight ?? 0)) >= 4;
    if (wideChanged || (checkWidth && (widthChanged || heightChanged))) {
      repaintLive(0, false, false, preserveEnter, true);
      return;
    }

    const canvas = livePanel?.querySelector?.<HTMLElement>('.flow-canvas-compact')
      ?? livePanel?.querySelector?.<HTMLElement>('.flow-canvas-expanded')
      ?? livePanel?.querySelector?.<HTMLElement>('.flow-canvas');
    if (!canvas) return;
    let maxAbove = 0;
    let maxBelow = 0;
    const nextHeightSigParts: string[] = [];
    for (const node of canvas.querySelectorAll<HTMLElement>('.flow-node')) {
      const nid = node.getAttribute('data-node-id');
      const cardEl = node.querySelector<HTMLElement>('.flow-node-card');
      const cardHalf = (cardEl?.offsetHeight || node.offsetHeight) / 2;
      if (nid && cardHalf > 0) {
        measuredNodeHalfHeights.set(nid, cardHalf);
        nextHeightSigParts.push(`${nid}:${Math.round(cardHalf * 10)}`);
      }
      const halfHeight = node.offsetHeight / 2;
      const noticeHeight = node.querySelector<HTMLElement>('.flow-stalled')?.offsetHeight ?? 0;
      maxAbove = Math.max(maxAbove, halfHeight);
      maxBelow = Math.max(maxBelow, halfHeight + noticeHeight);
    }
    const minRowHeight = Math.ceil(maxAbove + maxBelow + 8);
    const nextHeightsSig = nextHeightSigParts.join(',');
    const heightsChanged = nextHeightsSig !== '' && nextHeightsSig !== lastMeasuredHeightsSig;
    lastMeasuredHeightsSig = nextHeightsSig;
    if (minRowHeight > lastFlowRowHeight || heightsChanged) {
      repaintLive(Math.max(minRowHeight, lastFlowRowHeight), true, false, preserveEnter, true);
      return;
    }
    scheduleDialogueBridgeSync();
  }

  function restoreLiveControlFocus(key: string): void {
    if (!livePanel) return;
    const candidates = [
      ...livePanel.querySelectorAll<HTMLElement>('button'),
      ...livePanel.querySelectorAll<HTMLElement>('.flow-node-card'),
      ...livePanel.querySelectorAll<HTMLElement>('.flow-telemetry-card'),
    ];
    candidates.find((node) => node.getAttribute('data-live-focus') === key)
      ?.focus({ preventScroll: true });
  }

  function repaintLive(minRowHeight = 0, checkWidth = true, projectBarOnly = false, preserveEnter = false, stageOnly = false): void {
    if (!livePanel) return;
    const hadFlowCanvas = Boolean(livePanel.querySelector?.('.flow-canvas'));
    if (!preserveEnter && !projectBarOnly && hadFlowCanvas) {
      livePanel.className = 'view-section live-view';
    }
    const scroller = livePanel.querySelector?.<HTMLElement>('.flow-scroll');
    const active = doc.activeElement;
    const focusKey = active?.getAttribute('data-live-focus');
    const scrollLeft = scroller?.scrollLeft;
    const projectScroll = livePanel.querySelector<HTMLElement>('.flow-project-pills')?.scrollLeft;
    const treeStripScroll = livePanel.querySelector<HTMLElement>('.flow-tree-pills')?.scrollLeft;
    const messages = getMessages(state.locale);
    const sections = Array.from(livePanel.children) as HTMLElement[];

    const nextControls = renderLiveControls(messages);
    if (!sections[0].isEqualNode(nextControls)) {
      sections[0].replaceChildren(...Array.from(nextControls.children));
    }

    if (!projectBarOnly) {
      const isAllProjects = state.focus.projectScope === ALL_PROJECTS && state.trees.length > 0;
      const tree = !isAllProjects ? buildRunTrees(state.liveRuns)[0] : undefined;
      if (liveError === undefined && tree) {
        if (sections[1].className !== 'view-section flow-workbench-head') {
          sections[1].className = 'view-section flow-workbench-head';
        }
        if (sections[2].className !== 'view-section flow-workbench-body') {
          sections[2].className = 'view-section flow-workbench-body';
        }
        const slots = assignAvatarSlots(state.bots);
        const slotOf = (id: string) => slots.get(id) ?? slotForUnknown(id);
        const existingDeck = sections[1].querySelector<HTMLElement>('.flow-kpi-deck');
        const existingStats = existingDeck?.querySelector<HTMLElement>('.flow-stats') ?? null;
        const existingUsage = existingDeck?.querySelector<HTMLElement>('.flow-usage-summary') ?? null;
        if (existingDeck && existingStats && existingUsage && sections[1].children.length === 1) {
          syncFlowStats(existingStats, messages, tree);
          syncFlowUsageSummary(existingUsage, messages, tree);
        } else {
          const statsEl = el('dl', { className: 'flow-stats' });
          syncFlowStats(statsEl, messages, tree);
          const usageEl = el('div', { className: 'flow-usage-summary' });
          syncFlowUsageSummary(usageEl, messages, tree);
          sections[1].replaceChildren(el('div', { className: 'flow-kpi-deck' }, [statsEl, usageEl]));
        }
        if (selectedLiveRunId && !tree.runs.some((run) => run.runId === selectedLiveRunId)) {
          selectedLiveRunId = null;
        }
        if (streamFilterRunId && !tree.runs.some((run) => run.runId === streamFilterRunId)) {
          streamFilterRunId = null;
        }
        const existingStage = sections[2].querySelector<HTMLElement>('.flow-stage');
        const existingScroll = existingStage?.querySelector<HTMLElement>('.flow-scroll') ?? null;
        const existingTelemetry = sections[2].querySelector<HTMLElement>('.flow-telemetry-section');
        const existingTerm = sections[2].querySelector<HTMLElement>('.flow-terminal');
        const existingBridge = sections[2].querySelector<Element>('.flow-link-bridge');
        const canRenderBridge = typeof doc.createElementNS === 'function';
        const expectedWorkbenchChildren = canRenderBridge ? 4 : 3;
        if (existingStage && existingScroll && existingTelemetry && existingTerm
          && (!canRenderBridge || existingBridge) && sections[2].children.length === expectedWorkbenchChildren) {
          syncFlowGraph(existingScroll, messages, tree, slotOf, minRowHeight);
          syncFlowNodePopover(existingStage, messages, tree, slotOf);
          if (!stageOnly) {
            syncTelemetrySection(existingTelemetry, messages, tree, slotOf);
            syncFlowTerminal(existingTerm, messages, tree, slotOf, true);
          }
        } else {
          dropdownRegistry.closeInside(sections[2], false);
          const nextChildren: Array<HTMLElement | Node> = [
            renderFlowStage(messages, tree, slotOf, minRowHeight),
            renderTelemetrySection(messages, tree, slotOf),
            renderFlowTerminal(messages, tree, slotOf),
          ];
          const bridgeOverlay = createBridgeOverlay();
          if (bridgeOverlay) nextChildren.push(bridgeOverlay as unknown as Node);
          sections[2].replaceChildren(...nextChildren);
        }
        bindWorkbenchBridgeEvents(sections[2]);
        scheduleDialogueBridgeSync();
      } else {
        dropdownRegistry.closeInside(sections[2], false);
        selectedLiveRunId = null;
        streamFilterRunId = null;
        if (sections[1].className !== 'view-section') sections[1].className = 'view-section';
        if (sections[2].className !== 'view-section') sections[2].className = 'view-section';
        const nextView = renderLiveView(messages, minRowHeight);
        const nextSections = Array.from(nextView.children);
        if (!sections[1].isEqualNode(nextSections[1])) {
          sections[1].replaceChildren(...Array.from(nextSections[1].children));
        }
        if (!sections[2].isEqualNode(nextSections[2])) {
          sections[2].replaceChildren(...Array.from(nextSections[2].children));
        }
      }
    }

    if (projectScroll !== undefined) {
      const pills = livePanel.querySelector<HTMLElement>('.flow-project-pills');
      if (pills) pills.scrollLeft = projectScroll;
    }
    if (treeStripScroll !== undefined) {
      const treePillsEl = livePanel.querySelector<HTMLElement>('.flow-tree-pills');
      if (treePillsEl) treePillsEl.scrollLeft = treeStripScroll;
    }
    if (focusKey && doc.activeElement !== active) restoreLiveControlFocus(focusKey);
    const nextScroller = livePanel.querySelector?.<HTMLElement>('.flow-scroll');
    if (nextScroller && nextScroller !== scroller && scrollLeft !== undefined) {
      nextScroller.scrollLeft = scrollLeft;
      if (active === scroller) nextScroller.focus({ preventScroll: true });
    }
    if (!minRowHeight && !projectBarOnly) {
      fitMountedFlow(checkWidth, preserveEnter || (!hadFlowCanvas && livePanel.className.includes('anim-enter')));
    }
  }

  function renderRunsView(t: UiMessages): HTMLElement {
    const container = el('div', { className: animFlags.enterView ? 'view-section anim-enter' : 'view-section' });
    const toolbar = el('div', { className: 'toolbar' }, [
      el('h2', { className: 'panel-title' }, [t.runsTitle]),
    ]);

    const filterSelect = createCustomSelect({
      doc,
      registry: dropdownRegistry,
      name: 'runsBotFilter',
      className: 'zg-select-toolbar',
      triggerClassName: 'zg-select-trigger-sm',
      minMenuWidth: 180,
      ariaLabel: t.runsAllBotsOption,
      value: state.runsBotFilter,
      options: [
        { value: '', label: t.runsAllBotsOption },
        ...state.bots.map((bot) => ({ value: bot.id, label: bot.name })),
      ],
      onChange: (nextVal) => {
        state.runsBotFilter = nextVal;
        void loadRuns().then(render).catch((err) => {
          state.banner = { kind: 'error', text: err instanceof Error ? err.message : String(err) };
          render();
        });
      },
    });

    const refreshRunsBtn = el(
      'button',
      { type: 'button', className: 'btn btn-sm', 'data-action': 'refresh-runs' },
      [t.runsRefreshButton],
    );
    refreshRunsBtn.addEventListener('click', () => {
      void loadRuns().then(render).catch((err) => {
        state.banner = { kind: 'error', text: err instanceof Error ? err.message : String(err) };
        render();
      });
    });

    const controls = el('div', { className: 'toolbar-controls' }, [filterSelect, refreshRunsBtn]);
    toolbar.appendChild(controls);
    container.appendChild(toolbar);
    container.appendChild(renderProjectSelector(t));

    if (state.runs.length === 0) {
      container.appendChild(el('div', { className: 'panel empty-state' }, [el('p', {}, [t.runsEmpty])]));
      return container;
    }

    const avatarSlots = assignAvatarSlots(state.bots);
    const list = el('div', { className: 'card-list' });
    let runIndex = 0;
    for (const run of state.runs) {
      const runSlot = avatarSlots.get(run.botId) ?? slotForUnknown(run.botId);
      const { light, dark } = avatarSpec(runSlot).palette;
      const card = el('article', {
        className: 'card run-card',
        'data-run-id': run.runId,
        style: `--stagger-i:${Math.min(runIndex++, 7)};--bot-hue-l:${light.body};--bot-hue-d:${dark.body}`,
      });
      card.appendChild(
        el('div', { className: 'card-top' }, [
          el('div', { className: 'card-title-group' }, [
            el('div', { className: 'card-avatar-title' }, [
              createBotAvatar(doc, runSlot, 24),
              el('h3', { className: 'card-title' }, [run.botName]),
            ]),
            el('code', { className: 'bot-id' }, [run.botId]),
          ]),
          el('div', { className: 'badge-row' }, [
            el('span', { className: 'badge badge-info run-project-badge', title: run.projectId }, [
              projectLabel(run.projectId ?? UNATTRIBUTED_PROJECT, t),
            ]),
            ...(run.callerBotId ? [badge(t.runCallerBadge(run.callerBotId), 'info')] : []),
            ...(run.retriedFromRunId ? [badge(t.runRetriedFromBadge(run.retriedFromRunId.slice(0, 8)), 'neutral')] : []),
            badge(run.agent, 'agent'),
            badge(run.permissionMode, 'mode'),
            badge(t.runStatusLabels[run.status] ?? run.status, `status-${run.status}`),
            badge(run.durationMs !== undefined ? `${run.durationMs}ms` : t.durationNa, 'neutral'),
          ]),
        ]),
      );

      const note = run.enforcementNote ?? `${run.agent}:${run.permissionMode}`;
      card.appendChild(
        el('div', { className: 'meta-line' }, [
          t.runsMetaLine(note, run.exitCode, run.startedAt),
        ]),
      );
      const liveText = formatLiveStatusLine(run);
      if (liveText) {
        card.appendChild(el('div', { className: 'meta-line' }, [liveText]));
      }
      card.appendChild(el('code', { className: 'cmd-preview' }, [run.commandPreview]));

      const displayOutput =
        state.fullOutputByRun[run.runId] ??
        (run.handoff ? `[${run.handoff.status}] ${run.handoff.summary}` : run.output);
      const bodyText = run.error ? `${displayOutput ? `${displayOutput}\n\n` : ''}${t.runsErrorPrefix}${run.error}` : displayOutput;
      if (bodyText) {
        card.appendChild(el('pre', { className: 'output-pre' }, [bodyText]));
      }

      const pendingRunAct = state.runActionPending[run.runId];
      const canLoadFull = Boolean(
        run.outputRef &&
          (run.outputRef.truncated || Boolean(run.handoff) || Boolean(run.failureReport)) &&
          state.fullOutputByRun[run.runId] === undefined,
      );
      if (run.status === 'running' || run.task.trim() || canLoadFull) {
        const runActions = el('div', { className: 'run-actions-row' });
        if (run.status === 'running') {
          const cancelBtn = el('button', {
            type: 'button',
            className: 'btn btn-sm btn-danger-outline',
            'data-action': 'cancel-run',
            'data-run-id': run.runId,
            disabled: !state.connected || Boolean(pendingRunAct),
          }, [pendingRunAct === 'cancel' ? t.cancellingRunButton : t.cancelRunButton]);
          cancelBtn.addEventListener('click', () => {
            void handleCancelRun(run.runId, false);
          });
          runActions.appendChild(cancelBtn);
        } else if (run.task.trim()) {
          const retryBtn = el('button', {
            type: 'button',
            className: 'btn btn-sm',
            'data-action': 'retry-run',
            'data-run-id': run.runId,
            disabled: !state.connected || Boolean(pendingRunAct),
          }, [pendingRunAct === 'retry' ? t.retryingRunButton : t.retryRunButton]);
          retryBtn.addEventListener('click', () => {
            void handleRetryRun(run.runId);
          });
          runActions.appendChild(retryBtn);
        }
        if (canLoadFull && run.outputRef) {
          const kbLabel = `${Math.max(1, Math.round(run.outputRef.bytes / 1024))} KB`;
          const fullBtn = el('button', {
            type: 'button',
            className: 'btn btn-sm btn-ghost',
            'data-action': 'load-full-output',
            'data-run-id': run.runId,
            disabled: !state.connected || Boolean(state.fullOutputLoading[run.runId]),
          }, [state.fullOutputLoading[run.runId] ? t.loadingFullOutputButton : t.loadFullOutputButton(kbLabel)]);
          fullBtn.addEventListener('click', () => {
            void handleLoadFullOutput(run.runId);
          });
          runActions.appendChild(fullBtn);
        }
        if (runActions.children.length > 0) card.appendChild(runActions);
      }
      list.appendChild(card);
    }
    container.appendChild(list);
    return container;
  }

  function createBotFormDialog(): HTMLDialogElement {
    const dialog = el('dialog', {
      className: 'bot-modal',
      'data-role': 'bot-form-dialog',
      closedby: 'any',
      'aria-labelledby': 'bot-form-title',
    }) as HTMLDialogElement;

    dialog.addEventListener('compositionstart', () => {
      formComposing = true;
    });
    dialog.addEventListener('compositionend', () => {
      formComposing = false;
      flushPendingFormSync();
    });

    dialog.addEventListener('cancel', (ev) => {
      if (tornDown) return;
      if (modelSearchComposing || formComposing || state.form?.submitting) {
        ev.preventDefault();
        return;
      }
      if (dropdownRegistry.hasOpen()) {
        ev.preventDefault();
        dropdownRegistry.close(true);
        return;
      }
      if (state.form?.modelPickerOpen) {
        ev.preventDefault();
        state.form.modelPickerOpen = false;
        state.form.modelSearchQuery = '';
        modelSearchComposing = false;
        render();
      }
    });

    dialog.addEventListener('close', () => {
      try {
        dialog.returnValue = '';
      } catch {
        // Ignore under minimal test DOM shims
      }
      if (!tornDown && state.form && !state.form.submitting) {
        state.agentCatalogRefreshErrors = {};
        state.form = null;
        render();
      }
    });

    attachDialogOutsideDismiss(dialog, () => {
      if (tornDown || !state.form || state.form.submitting) return;
      if (dropdownRegistry.hasOpen()) {
        dropdownRegistry.close(false);
        return;
      }
      if (state.form.modelPickerOpen) {
        state.form.modelPickerOpen = false;
        state.form.modelSearchQuery = '';
        modelSearchComposing = false;
        render();
        return;
      }
      closeBotForm();
    });

    return dialog;
  }

  function attachDialogOutsideDismiss(dialog: HTMLDialogElement, onOutsideClick: () => void): void {
    const canNativeClosedBy = typeof HTMLDialogElement !== 'undefined' && 'closedBy' in HTMLDialogElement.prototype;
    if (canNativeClosedBy || typeof dialog.getBoundingClientRect !== 'function') return;
    const outside = (e: PointerEvent): boolean => {
      const r = dialog.getBoundingClientRect();
      return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
    };
    let pressedOutside = false;
    dialog.addEventListener('pointerdown', (e) => {
      pressedOutside = outside(e as PointerEvent);
    });
    dialog.addEventListener('pointerup', (e) => {
      const wasPressedOutside = pressedOutside;
      pressedOutside = false;
      if (wasPressedOutside && outside(e as PointerEvent)) onOutsideClick();
    });
  }

  function findFocusSelectorInDialog(dialog: HTMLDialogElement): string | null {
    const active = doc.activeElement;
    if (!active) return null;
    const dlgWithFind = dialog as HTMLDialogElement & {
      findOne?: (predicate: (elNode: unknown) => boolean) => unknown;
    };
    const isInside = typeof dialog.contains === 'function'
      ? dialog.contains(active)
      : Boolean(dlgWithFind.findOne?.((elNode) => elNode === active));
    if (!isInside) return null;
    const nameAttr = active.getAttribute('name');
    if (nameAttr && /^[a-z0-9_-]+$/i.test(nameAttr)) return `[name="${nameAttr}"]`;
    const actionAttr = active.getAttribute('data-action');
    if (actionAttr && /^[a-z0-9-]+$/i.test(actionAttr)) {
      const indexAttr = active.getAttribute('data-index');
      if (indexAttr && /^\d+$/.test(indexAttr)) {
        return `[data-action="${actionAttr}"][data-index="${indexAttr}"]`;
      }
      return `[data-action="${actionAttr}"]`;
    }
    const roleAttr = active.getAttribute('data-role');
    if (roleAttr && /^[a-z0-9-]+$/i.test(roleAttr)) return `[data-role="${roleAttr}"]`;
    return null;
  }

  function getFormRenderSignature(t: UiMessages): string {
    const form = state.form;
    if (!form) return '';
    if (form !== activeFormObj) {
      activeFormObj = form;
      activeFormInstanceId = ++formInstanceSeq;
    }
    const cat = state.agentCatalogs[form.agent];
    const catKey = cat
      ? `${cat.source}|${cat.error ?? ''}|${cat.models.length}|${cat.models.map((m) => m.id).join(',')}`
      : 'none';
    const errText = form.error ? resolveText(form.error, t) : '';
    return JSON.stringify([
      activeFormInstanceId,
      state.locale,
      state.connected,
      form.mode,
      form.originalId ?? '',
      form.agent,
      form.modelPickerOpen,
      form.submitting,
      errText,
      formStructureRev,
      Boolean(state.agentCatalogLoading[form.agent]),
      state.agentCatalogRefreshErrors[form.agent] ?? '',
      catKey,
    ]);
  }

  function flushPendingFormSync(): void {
    if (!pendingFormSync || tornDown || formComposing || modelSearchComposing) return;
    pendingFormSync = false;
    const t = getMessages(state.locale);
    syncBotFormDialog(t, getAgentSummaries(state.locale), getPermissionDescriptions(state.locale), false, undefined);
  }

  function syncBotFormDialog(
    t: UiMessages,
    agentSummaries: Record<AgentType, AgentSummaryInfo>,
    permDescriptions: Record<PermissionMode, { label: string; summary: string }>,
    retainControlFocus: boolean,
    liveFocusKey: string | null | undefined,
  ): void {
    const shouldShow = state.view === 'bots' && Boolean(state.form);
    if (shouldShow && state.form) {
      const closedByValue = state.form.submitting
        ? 'none'
        : state.form.modelPickerOpen || dropdownRegistry.hasOpen()
          ? 'closerequest'
          : 'any';
      const nextSig = getFormRenderSignature(t);
      if (!botFormDialog) {
        botFormDialog = createBotFormDialog();
        botFormDialog.className = animFlags.formEnter ? 'bot-modal anim-modal-enter' : 'bot-modal';
        botFormDialog.setAttribute('closedby', closedByValue);
        botFormDialog.replaceChildren(renderForm(t, agentSummaries, permDescriptions));
        modalHost.replaceChildren(botFormDialog);
        if (typeof botFormDialog.showModal === 'function' && !botFormDialog.open) {
          botFormDialog.showModal();
        }
        renderedFormSignature = nextSig;
        lastRenderedFormLocale = state.locale;
        modelSearchComposing = false;
        formComposing = false;
        pendingFormSync = false;
      } else {
        botFormDialog.setAttribute('closedby', closedByValue);
        if (nextSig === renderedFormSignature) {
          if (!state.form.enabledTouched) {
            const persisted = state.form.mode === 'edit' && state.form.originalId
              ? state.bots.find((b) => b.id === state.form!.originalId)
              : undefined;
            const enabledInput = botFormDialog.querySelector?.('[name="enabled"]') as HTMLInputElement | null | undefined;
            if (enabledInput) enabledInput.checked = persisted?.enabled ?? state.form.enabled;
          }
          lastFormError = state.form.error;
          return;
        }
        if ((formComposing || modelSearchComposing) && state.locale === lastRenderedFormLocale) {
          pendingFormSync = true;
          return;
        }
        const prevBody = botFormDialog.querySelector?.('.modal-body') as HTMLElement | null | undefined;
        const prevBodyScrollTop = typeof prevBody?.scrollTop === 'number' ? prevBody.scrollTop : 0;
        const focusSelector = animFlags.popoverEnter ? null : findFocusSelectorInDialog(botFormDialog);
        const activeText = doc.activeElement as (HTMLElement & {
          selectionStart?: number | null;
          selectionEnd?: number | null;
          selectionDirection?: 'forward' | 'backward' | 'none' | null;
        }) | null;
        const savedSel = focusSelector && activeText && typeof activeText.selectionStart === 'number' && typeof activeText.selectionEnd === 'number'
          ? { start: activeText.selectionStart, end: activeText.selectionEnd, dir: activeText.selectionDirection ?? 'none' }
          : null;
        botFormDialog.className = 'bot-modal';
        cleanupModelPickerWindowListeners?.();
        cleanupModelPickerWindowListeners = null;
        if (modelPickerExternalController) {
          const ctrl = modelPickerExternalController;
          modelPickerExternalController = null;
          dropdownRegistry.clearExternalOpen(ctrl);
        }
        dropdownRegistry.closeInside(botFormDialog, false);
        botFormDialog.replaceChildren(renderForm(t, agentSummaries, permDescriptions));
        renderedFormSignature = nextSig;
        lastRenderedFormLocale = state.locale;
        modelSearchComposing = false;
        formComposing = false;
        pendingFormSync = false;
        const nextBody = botFormDialog.querySelector?.('.modal-body') as HTMLElement | null | undefined;
        if (nextBody && typeof nextBody.scrollTop === 'number') {
          nextBody.scrollTop = state.form.error && state.form.error !== lastFormError ? 0 : prevBodyScrollTop;
        }
        if (focusSelector) {
          const target = botFormDialog.querySelector?.(focusSelector) as (HTMLElement & {
            disabled?: boolean;
            setSelectionRange?: (start: number, end: number, dir?: 'forward' | 'backward' | 'none') => void;
          }) | null | undefined;
          if (target && !target.disabled) {
            target.focus?.({ preventScroll: true });
            if (savedSel && typeof target.setSelectionRange === 'function') {
              try {
                target.setSelectionRange(savedSel.start, savedSel.end, savedSel.dir);
              } catch {
                // Ignore unsupported input types (e.g. number)
              }
            }
          }
        }
      }
      lastFormError = state.form.error;
      return;
    }

    if (botFormDialog) {
      const dlg = botFormDialog;
      botFormDialog = null;
      cleanupModelPickerWindowListeners?.();
      cleanupModelPickerWindowListeners = null;
      if (modelPickerExternalController) {
        const ctrl = modelPickerExternalController;
        modelPickerExternalController = null;
        dropdownRegistry.clearExternalOpen(ctrl);
      }
      dropdownRegistry.closeInside(dlg, false);
      lastFormError = undefined;
      renderedFormSignature = '';
      lastRenderedFormLocale = null;
      activeFormObj = null;
      modelSearchComposing = false;
      formComposing = false;
      pendingFormSync = false;
      if (typeof dlg.close === 'function' && dlg.open) {
        dlg.close();
      }
      if (!state.settingsOpen) {
        modalHost.replaceChildren();
      }
      if (!retainControlFocus && !liveFocusKey && formReturnFocus) {
        const { action: retAction, botId: retBotId } = formReturnFocus;
        const botSel = retBotId && BOT_ID_PATTERN.test(retBotId) ? `[data-bot-id="${retBotId}"]` : '';
        const invoker = shellHost.querySelector?.<HTMLElement>(`[data-action="${retAction}"]${botSel}`);
        invoker?.focus?.({ preventScroll: true });
      }
      formReturnFocus = null;
    }
  }

  function createSettingsDialog(): HTMLDialogElement {
    const dialog = el('dialog', {
      className: 'settings-drawer',
      'data-role': 'settings-drawer',
      closedby: 'any',
      'aria-labelledby': 'settings-drawer-title',
    }) as HTMLDialogElement;

    dialog.addEventListener('close', () => {
      try {
        dialog.returnValue = '';
      } catch {
        // Ignore under minimal test DOM shims
      }
      if (!tornDown && state.settingsOpen) {
        state.settingsOpen = false;
        state.settingsFeedback = undefined;
        render();
      }
    });

    attachDialogOutsideDismiss(dialog, () => {
      if (!tornDown && state.settingsOpen) closeSettingsDrawer();
    });

    return dialog;
  }

  function renderSettingsDrawerContent(t: UiMessages): HTMLElement {
    const s = t.settings;
    const resolvedSettings = state.pluginSettings;
    const autoUpdateEnabled = resolvedSettings?.autoUpdate ?? state.updateStatus?.autoUpdate ?? false;
    const updateStatus = state.updateStatus;
    const phase = updateStatus?.phase ?? 'idle';

    const header = el('div', { className: 'modal-header' }, [
      el('h2', { id: 'settings-drawer-title', className: 'modal-title' }, [s.title]),
      (() => {
        const closeBtn = el('button', {
          type: 'button',
          className: 'btn btn-sm modal-close',
          'data-action': 'close-settings',
          'aria-label': s.closeAriaLabel,
        }, ['✕']);
        closeBtn.addEventListener('click', closeSettingsDrawer);
        return closeBtn;
      })(),
    ]);

    const body = el('div', { className: 'settings-drawer-body' });

    if (state.settingsFeedback) {
      body.appendChild(el('div', {
        className: state.settingsFeedback.kind === 'error' ? 'banner banner-error' : 'banner banner-info',
        'data-role': 'settings-feedback',
        role: state.settingsFeedback.kind === 'error' ? 'alert' : 'status',
      }, [resolveText(state.settingsFeedback.text, t)]));
    }

    // 1. Appearance & Language
    const themeControl = el('div', { className: 'segmented-control', role: 'group', 'aria-label': s.themeLabel });
    for (const [val, label] of [
      ['system', s.themeSystem],
      ['light', s.themeLight],
      ['dark', s.themeDark],
    ] as const) {
      const btn = el('button', {
        type: 'button',
        className: state.theme === val ? 'segmented-btn active' : 'segmented-btn',
        'data-action': 'set-theme',
        'data-theme-value': val,
        'aria-pressed': String(state.theme === val),
      }, [label]);
      btn.addEventListener('click', () => { void handleSetTheme(val); });
      themeControl.appendChild(btn);
    }

    const localeControl = el('div', { className: 'segmented-control', role: 'group', 'aria-label': s.languageLabel });
    for (const [val, label] of [
      ['zh', t.langLabelZh],
      ['en', t.langLabelEn],
    ] as const) {
      const btn = el('button', {
        type: 'button',
        className: state.locale === val ? 'segmented-btn active' : 'segmented-btn',
        'data-action': 'settings-set-locale',
        'data-locale': val,
        'aria-pressed': String(state.locale === val),
      }, [label]);
      btn.addEventListener('click', () => { void setLocale(val); });
      localeControl.appendChild(btn);
    }

    body.appendChild(el('section', { className: 'settings-section' }, [
      el('h3', { className: 'settings-section-title' }, [s.appearanceTitle]),
      el('div', { className: 'settings-row' }, [
        el('div', { className: 'settings-row-label' }, [
          el('span', { className: 'settings-label-main' }, [s.themeLabel]),
          el('span', { className: 'settings-label-hint' }, [s.themeHint]),
        ]),
        themeControl,
      ]),
      el('div', { className: 'settings-row' }, [
        el('div', { className: 'settings-row-label' }, [
          el('span', { className: 'settings-label-main' }, [s.languageLabel]),
          el('span', { className: 'settings-label-hint' }, [s.languageHint]),
        ]),
        localeControl,
      ]),
    ]));

    // 2. npm Auto-Update
    const autoUpdateBtn = el('button', {
      type: 'button',
      role: 'switch',
      className: 'btn toggle-switch',
      'data-action': 'toggle-auto-update',
      'aria-label': s.autoUpdateLabel,
      'aria-checked': String(autoUpdateEnabled),
      disabled: !state.connected || state.legacyMcpServer || state.settingsSaving,
    }, [el('span', { className: 'toggle-track', 'aria-hidden': 'true' })]);
    autoUpdateBtn.addEventListener('click', () => { void handleToggleAutoUpdate(); });

    const checkBtn = el('button', {
      type: 'button',
      className: 'btn btn-sm',
      'data-action': 'check-update',
      disabled: !state.connected || state.legacyMcpServer || state.updateBusy,
    }, [state.updateBusy && phase === 'checking' ? s.checkingButton : s.checkNowButton]);
    checkBtn.addEventListener('click', () => { void handleCheckUpdate(); });

    const updateActions: Array<HTMLElement> = [checkBtn];
    if (updateStatus?.updateAvailable) {
      const isStaged = phase === 'staged' && (updateStatus.activeRunsBlocking ?? 0) > 0;
      const installBtn = el('button', {
        type: 'button',
        className: isStaged ? 'btn btn-sm btn-danger' : 'btn btn-sm btn-primary',
        'data-action': isStaged ? 'force-install-update' : 'install-update',
        disabled: !state.connected || state.legacyMcpServer || state.updateBusy,
      }, [
        state.updateBusy && (phase === 'downloading' || phase === 'applying')
          ? s.installingButton
          : isStaged
            ? s.forceInstallButton
            : s.installNowButton,
      ]);
      installBtn.addEventListener('click', () => { void handleInstallUpdate(isStaged); });
      updateActions.push(installBtn);
    } else if (updateStatus?.reloadRequired) {
      const reloadUpdateBtn = el('button', {
        type: 'button',
        className: 'btn btn-sm btn-primary',
        'data-action': 'reload-after-update',
        disabled: !state.connected || state.legacyMcpServer || controlsBusy(),
      }, [controlsPending === 'reload' ? t.reloadingButton : t.reloadButton]);
      reloadUpdateBtn.addEventListener('click', () => {
        state.settingsOpen = false;
        void handleReload();
      });
      updateActions.push(reloadUpdateBtn);
    }

    const statusCard = el('div', { className: 'update-status-card', 'data-role': 'update-status-card' }, [
      el('div', { className: 'update-meta-line' }, [
        el('span', {}, [s.packageLabel]),
        el('strong', {}, [updateStatus?.packageName ?? 'zerogrok']),
      ]),
      el('div', { className: 'update-meta-line' }, [
        el('span', {}, [s.currentVersionLabel]),
        el('strong', {}, [(() => {
          const currentVersion = resolvePluginVersion();
          return currentVersion ? `v${currentVersion}` : '—';
        })()]),
      ]),
      updateStatus?.latestVersion
        ? el('div', { className: 'update-meta-line' }, [
            el('span', {}, [s.latestVersionLabel]),
            el('strong', {}, [`v${updateStatus.latestVersion}`]),
          ])
        : null,
      el('div', { className: 'update-meta-line' }, [
        el('span', {}, [s.lastCheckedLabel]),
        el('strong', {}, [updateStatus?.checkedAt ? formatLocalTimestamp(updateStatus.checkedAt) : s.neverChecked]),
      ]),
      el('div', { className: 'update-meta-line' }, [
        el('span', {}, [s.phaseLabels[phase] ?? phase]),
        updateStatus?.message ? el('span', { className: 'settings-label-hint' }, [updateStatus.message]) : null,
      ]),
      updateStatus?.error
        ? el('div', { className: 'settings-label-hint', style: 'color: var(--danger-color)' }, [updateStatus.error])
        : null,
      updateStatus?.activeRunsBlocking
        ? el('div', { className: 'settings-label-hint' }, [s.activeBlockingHint(updateStatus.activeRunsBlocking)])
        : null,
      updateStatus?.restartRequired
        ? el('div', { className: 'settings-label-hint' }, [s.restartRequiredHint])
        : null,
      el('div', { className: 'update-actions-row' }, updateActions),
    ]);

    body.appendChild(el('section', { className: 'settings-section' }, [
      el('h3', { className: 'settings-section-title' }, [s.updateTitle]),
      el('div', { className: 'settings-row' }, [
        el('div', { className: 'settings-row-label' }, [
          el('span', { className: 'settings-label-main' }, [s.autoUpdateLabel]),
          el('span', { className: 'settings-label-hint' }, [s.autoUpdateHint]),
        ]),
        autoUpdateBtn,
      ]),
      statusCard,
    ]));

    // 3. Concurrency Limits & 4. History Retention + Cache
    const makeLimitField = (
      key: keyof SettingsLimitsDraft,
      label: string,
      min: number,
      max: number,
      envOverridden: boolean,
    ) => {
      const input = el('input', {
        type: 'number',
        className: 'settings-input',
        name: `settings-${key}`,
        min: String(min),
        max: String(max),
        value: state.settingsDraft[key],
        disabled: envOverridden || !state.connected || state.legacyMcpServer || state.settingsSaving,
      }) as HTMLInputElement;
      input.addEventListener('input', () => {
        state.settingsDraft[key] = input.value;
      });
      return el('label', { className: 'settings-field' }, [
        el('span', { className: 'settings-field-label' }, [
          el('span', {}, [label]),
          envOverridden ? badge(s.envOverrideBadge, 'warn') : null,
        ]),
        input,
      ]);
    };

    const saveLimitsBtn = el('button', {
      type: 'button',
      className: 'btn btn-sm btn-primary',
      'data-action': 'save-settings-limits',
      disabled: !state.connected || state.legacyMcpServer || state.settingsSaving,
    }, [state.settingsSaving ? s.savingLimitsButton : s.saveLimitsButton]);
    saveLimitsBtn.addEventListener('click', () => { void handleSaveLimits(); });

    const env = resolvedSettings?.envOverrides;
    body.appendChild(el('section', { className: 'settings-section' }, [
      el('h3', { className: 'settings-section-title' }, [s.concurrencyTitle]),
      el('div', { className: 'settings-grid' }, [
        makeLimitField('maxConcurrentPerBot', s.maxPerBotLabel, 1, MAX_CONCURRENT_PER_BOT_LIMIT, Boolean(env?.maxConcurrentPerBot)),
        makeLimitField('maxConcurrentGlobal', s.maxGlobalLabel, 1, MAX_CONCURRENT_GLOBAL_LIMIT, Boolean(env?.maxConcurrentGlobal)),
        makeLimitField('maxConcurrentPerEngine', s.maxPerEngineLabel, 1, MAX_CONCURRENT_ENGINE_LIMIT, Boolean(env?.maxConcurrentPerEngine)),
        makeLimitField('maxRunsRetained', s.maxRunsLabel, MIN_RUNS_RETAINED, MAX_RUNS_RETAINED, false),
      ]),
      el('div', { className: 'update-actions-row' }, [saveLimitsBtn]),
    ]));

    const gc = state.diagnostics?.gc;
    const orphanCount = gc ? gc.removedOutputs + gc.removedEvents + gc.removedHookStates : 0;
    const cacheText = gc
      ? s.cacheSummary(orphanCount, formatByteSize(gc.freedBytes), formatByteSize(gc.remainingBytes))
      : s.cacheLoading;

    const cleanBtn = el('button', {
      type: 'button',
      className: 'btn btn-sm',
      'data-action': 'clean-cache',
      disabled: !state.connected || state.legacyMcpServer || state.gcRunning || state.diagnosing,
    }, [state.gcRunning ? s.cleaningCacheButton : s.cleanCacheButton]);
    cleanBtn.addEventListener('click', () => { void handleCleanCacheFromSettings(); });

    body.appendChild(el('section', { className: 'settings-section' }, [
      el('h3', { className: 'settings-section-title' }, [s.historyTitle]),
      el('div', { className: 'cache-row' }, [
        el('div', { className: 'settings-row-label' }, [
          el('span', { className: 'settings-label-main' }, [s.cacheLabel]),
          el('span', { className: 'settings-label-hint', 'data-role': 'settings-cache-summary' }, [cacheText]),
        ]),
        cleanBtn,
      ]),
    ]));

    const wrap = el('div', { className: 'bot-modal-form' }, [header, body]);
    return wrap;
  }

  function syncSettingsDialog(t: UiMessages, retainControlFocus: boolean, liveFocusKey: string | null | undefined): void {
    if (state.settingsOpen) {
      if (!settingsDialog) {
        settingsDialog = createSettingsDialog();
        settingsDialog.className = animFlags.settingsEnter ? 'settings-drawer anim-drawer-enter' : 'settings-drawer';
        settingsDialog.replaceChildren(renderSettingsDrawerContent(t));
        modalHost.replaceChildren(settingsDialog);
        if (typeof settingsDialog.showModal === 'function' && !settingsDialog.open) {
          settingsDialog.showModal();
        }
      } else {
        const focusSel = findFocusSelectorInDialog(settingsDialog);
        settingsDialog.className = 'settings-drawer';
        settingsDialog.replaceChildren(renderSettingsDrawerContent(t));
        if (focusSel) {
          const target = settingsDialog.querySelector?.(focusSel) as HTMLElement | null | undefined;
          target?.focus?.({ preventScroll: true });
        }
      }
      return;
    }

    if (settingsDialog) {
      const dlg = settingsDialog;
      settingsDialog = null;
      if (typeof dlg.close === 'function' && dlg.open) {
        dlg.close();
      }
      if (!state.form) {
        modalHost.replaceChildren();
      }
      if (!retainControlFocus && !liveFocusKey && settingsReturnFocus) {
        shellHost.querySelector?.<HTMLElement>('[data-action="open-settings"]')?.focus?.({ preventScroll: true });
      }
      settingsReturnFocus = false;
    }
  }

  function render(): void {
    if (tornDown) return;
    const active = doc.activeElement;
    const action = active?.getAttribute('data-action');
    const activeBotId = active?.getAttribute('data-bot-id');
    const activeTool = active?.getAttribute('data-tool');
    const liveFocusKey = active?.getAttribute('data-live-focus');
    const retainControlFocus = active &&
      (typeof root.contains !== 'function' || root.contains(active)) &&
      (action === 'toggle-bot' ||
        action === 'toggle-all-bots' ||
        action === 'toggle-plugin' ||
        action === 'reload' ||
        action === 'onboarding-toggle-tool' ||
        action === 'onboarding-select-all');
    const prevTabRect = lastView !== null && state.view !== lastView ? captureActiveRect('.tab-btn.active') : null;
    const prevLangRect = lastLocale !== null && state.locale !== lastLocale ? captureActiveRect('.lang-btn.active') : null;
    const viewDataReady =
      state.view === 'bots'
        ? state.bots.length > 0
        : state.view === 'health'
          ? state.health.length > 0
          : state.view === 'runs'
            ? state.runs.length > 0
            : state.liveRuns.length > 0;
    animFlags = {
      enterView: state.view !== lastView || (!lastViewDataReady && viewDataReady),
      formEnter: !lastFormOpen && Boolean(state.form),
      settingsEnter: !lastSettingsOpen && state.settingsOpen,
      testEnter: !lastTestOpen && Boolean(state.test),
      popoverEnter: !lastModelPickerOpen && Boolean(state.form?.modelPickerOpen),
      confirmDeleteId:
        state.confirmDeleteId && state.confirmDeleteId !== lastConfirmDeleteId ? state.confirmDeleteId : null,
      bannerEnter: Boolean(state.banner) && state.banner !== lastBannerRef,
    };
    if (state.banner !== lastBannerRef || !state.banner) {
      bannerPaused = false;
    }
    lastView = state.view;
    lastLocale = state.locale;
    lastViewDataReady = viewDataReady;
    lastFormOpen = Boolean(state.form);
    lastSettingsOpen = state.settingsOpen;
    lastTestOpen = Boolean(state.test);
    lastModelPickerOpen = Boolean(state.form?.modelPickerOpen);
    lastConfirmDeleteId = state.confirmDeleteId;
    lastBannerRef = state.banner;
    syncBannerTimer();
    if (pendingAutoHotSwapBuildId) {
      scheduleAutoUiHotSwap(pendingAutoHotSwapBuildId);
    }

    const t = getMessages(state.locale);
    const agentSummaries = getAgentSummaries(state.locale);
    const permDescriptions = getPermissionDescriptions(state.locale);
    syncDocumentLocale(t);

    const shell = el('div', { className: 'app-shell' });

    const enabledCount = state.bots.filter((b) => b.enabled).length;
    const langSwitch = el('div', { className: 'lang-switch', role: 'group', 'aria-label': t.langSwitchAriaLabel });
    for (const loc of ['en', 'zh'] as const) {
      const label = loc === 'en' ? t.langLabelEn : t.langLabelZh;
      const langBtn = el(
        'button',
        {
          type: 'button',
          className: state.locale === loc ? 'lang-btn active' : 'lang-btn',
          'data-action': 'set-locale',
          'data-locale': loc,
          'aria-pressed': state.locale === loc ? 'true' : 'false',
        },
        [label],
      );
      langBtn.addEventListener('click', () => {
        void setLocale(loc);
      });
      langSwitch.appendChild(langBtn);
    }

    const displayVersion = resolvePluginVersion();
    const brandTitleWrap = el('div', { className: 'brand-title-wrap' }, [
      createBrandIcon(doc),
      el('h1', { className: 'app-title' }, [t.appTitle]),
      displayVersion
        ? el('span', { className: 'app-version', 'data-role': 'app-version', title: `ZeroGrok v${displayVersion}` }, [`v${displayVersion}`])
        : null,
    ]);

    const header = el('header', { className: 'topbar' }, [
      el('div', { className: 'brand-row' }, [
        brandTitleWrap,
        el('div', { className: 'brand-meta' }, [
          badge(pluginPaused()
            ? t.pluginPausedSummary(0, state.bots.length)
            : t.enabledSummary(enabledCount, state.bots.length), 'neutral'),
          langSwitch,
        ]),
      ]),
    ]);

    const nav = el('nav', { className: 'tab-nav', role: 'tablist' });
    for (const tab of UI_VIEWS) {
      const label = t.tabs[tab];
      const btn = el(
        'button',
        {
          type: 'button',
          className: state.view === tab ? 'tab-btn active' : 'tab-btn',
          'data-tab': tab,
          'aria-selected': state.view === tab ? 'true' : 'false',
        },
        [label],
      );
      btn.addEventListener('click', () => setView(tab));
      nav.appendChild(btn);
    }

    const refreshBtn = el(
      'button',
      {
        type: 'button',
        className: 'btn btn-sm',
        'data-action': 'refresh',
        'aria-busy': state.loading ? 'true' : undefined,
        disabled: !state.connected || state.loading,
      },
      [state.loading ? t.refreshingButton : t.refreshButton],
    );
    refreshBtn.addEventListener('click', () => {
      void refreshAll(true);
    });

    const pluginSwitch = renderSwitch('toggle-plugin', t.pluginSwitchLabel, !pluginPaused());
    pluginSwitch.addEventListener('click', () => { void handleTogglePlugin(); });
    const reloadBtn = el('button', {
      type: 'button',
      className: 'btn btn-sm',
      'data-action': 'reload',
      'aria-disabled': controlsBusy() ? 'true' : undefined,
      'aria-busy': controlsPending === 'reload' ? 'true' : undefined,
      disabled: !state.connected || state.legacyMcpServer,
    }, [controlsPending === 'reload' ? t.reloadingButton : t.reloadButton]);
    reloadBtn.addEventListener('click', () => { void handleReload(); });

    const settingsBtnChildren: Array<Element | string> = [];
    const gearIcon = createGearSvg(doc);
    if (gearIcon) settingsBtnChildren.push(gearIcon);
    else settingsBtnChildren.push('⚙');
    if (state.updateStatus?.updateAvailable) {
      settingsBtnChildren.push(el('span', { className: 'settings-update-dot', 'aria-hidden': 'true' }));
    }
    const settingsBtn = el('button', {
      type: 'button',
      className: 'btn btn-sm settings-btn',
      'data-action': 'open-settings',
      'aria-label': t.settings.openAriaLabel,
      title: t.settings.openAriaLabel,
    }, settingsBtnChildren);
    settingsBtn.addEventListener('click', openSettingsDrawer);

    header.appendChild(el('div', { className: 'topbar-controls' }, [
      nav,
      el('div', { className: 'header-actions plugin-actions' }, [pluginSwitch, reloadBtn, refreshBtn, settingsBtn]),
    ]));
    shell.appendChild(header);

    if (state.legacyMcpServer) {
      shell.appendChild(el('div', { className: 'banner banner-warn', 'data-role': 'legacy-mcp-status', role: 'status' }, [
        t.legacyMcpStatusBanner,
      ]));
    }
    if (state.settingsError) {
      shell.appendChild(el('div', {
        className: 'banner banner-error',
        'data-role': 'plugin-status',
        role: 'alert',
      }, [t.settingsErrorBanner(state.settingsError)]));
    }
    if (frameUiBuildId && state.uiBuildId && frameUiBuildId !== state.uiBuildId && dismissedUiUpdateBuildId !== state.uiBuildId) {
      const uiUpdateEl = el('div', { className: 'banner banner-info', 'data-role': 'ui-update', role: 'status' }, [
        el('span', {}, [t.uiBuildMismatchBanner(state.uiBuildId)]),
      ]);
      const dismissUiBtn = el('button', { type: 'button', className: 'btn-dismiss', 'aria-label': t.dismissAriaLabel }, ['x']);
      dismissUiBtn.addEventListener('click', () => {
        dismissedUiUpdateBuildId = state.uiBuildId;
        render();
      });
      uiUpdateEl.appendChild(dismissUiBtn);
      shell.appendChild(uiUpdateEl);
    }

    if (confirmDisablePending && !pluginPaused()) {
      const runningCount = totalRunningRuns();
      if (runningCount > 0) {
        const stopAndDisableBtn = el('button', {
          type: 'button',
          className: 'btn btn-xs btn-danger',
          'data-action': 'confirm-disable-cancel-runs',
          disabled: controlsBusy(),
        }, [t.confirmDisableAndCancelButton(runningCount)]);
        stopAndDisableBtn.addEventListener('click', () => {
          void executePluginToggle(false, true);
        });
        const keepRunsBtn = el('button', {
          type: 'button',
          className: 'btn btn-xs',
          'data-action': 'confirm-disable-keep-runs',
          disabled: controlsBusy(),
        }, [t.confirmDisableKeepRunsButton]);
        keepRunsBtn.addEventListener('click', () => {
          void executePluginToggle(false, false);
        });
        const abortBtn = el('button', {
          type: 'button',
          className: 'btn btn-xs',
          'data-action': 'cancel-disable-confirm',
        }, [t.cancelButton]);
        abortBtn.addEventListener('click', () => {
          confirmDisablePending = false;
          render();
        });
        shell.appendChild(el('div', {
          className: 'banner banner-warn confirm-disable-bar',
          'data-role': 'confirm-disable-plugin',
          role: 'alertdialog',
        }, [
          el('span', {}, [t.confirmDisableTitle(runningCount)]),
          el('div', { className: 'confirm-disable-actions' }, [
            stopAndDisableBtn,
            keepRunsBtn,
            abortBtn,
          ]),
        ]));
      } else {
        confirmDisablePending = false;
      }
    }

    if (state.onboarding && state.onboarding.activeInstalls > 0) {
      const activeTools = state.onboarding.tools.filter(
        (item) => item.installPhase === 'installing' || item.installPhase === 'verifying',
      );
      const queuedCount = state.onboarding.tools.filter((item) => item.installPhase === 'queued').length;
      const shownTools = activeTools.length > 0
        ? activeTools
        : state.onboarding.tools.filter((item) => item.installPhase === 'queued').slice(0, 1);
      const toolsText = shownTools
        .map((item) => `${item.label} (${t.onboarding.phaseLabels[item.installPhase]})`)
        .join(' · ');
      const remaining = activeTools.length > 0 ? queuedCount : Math.max(0, queuedCount - 1);
      shell.appendChild(
        el(
          'div',
          {
            className: 'banner banner-info onboarding-progress-bar',
            'data-role': 'onboarding-progress-bar',
            role: 'status',
          },
          [
            el('span', { className: 'onboarding-progress-text' }, [
              t.onboarding.progressBarText(toolsText, remaining),
            ]),
          ],
        ),
      );
    }

    if (state.banner) {
      const bannerRoleAttr = state.banner.dataRole && !state.settingsError ? state.banner.dataRole : 'toast-banner';
      const bannerEl = el('div', {
        className: `banner banner-${state.banner.kind}${animFlags.bannerEnter ? ' anim-banner-enter' : ''}`,
        'data-role': bannerRoleAttr,
        role: state.banner.kind === 'error' ? 'alert' : 'status',
      }, [
        el('span', {}, [resolveText(state.banner.text, t)]),
      ]);
      const pauseBanner = (): void => {
        bannerPaused = true;
        clearBannerTimer();
      };
      const resumeBanner = (): void => {
        bannerPaused = false;
        bannerTimerTarget = undefined;
        syncBannerTimer();
      };
      bannerEl.addEventListener('pointerenter', pauseBanner);
      bannerEl.addEventListener('pointerleave', resumeBanner);
      bannerEl.addEventListener('focusin', pauseBanner);
      bannerEl.addEventListener('focusout', resumeBanner);
      const dismissBtn = el('button', { type: 'button', className: 'btn-dismiss', 'aria-label': t.dismissAriaLabel }, ['x']);
      dismissBtn.addEventListener('click', () => {
        bannerPaused = false;
        clearBannerTimer();
        bannerTimerTarget = undefined;
        state.banner = undefined;
        render();
      });
      bannerEl.appendChild(dismissBtn);
      shell.appendChild(bannerEl);
    }

    cancelActiveFlowDrag();
    livePanel = undefined;
    if (state.view === 'live') {
      livePanel = renderLiveView(t, 0, animFlags.enterView);
      shell.appendChild(livePanel);
    } else if (state.loading && state.bots.length === 0) {
      shell.appendChild(el('div', { className: 'panel loading-state' }, [t.loadingLabel]));
    } else if (state.view === 'bots') {
      shell.appendChild(renderBotsView(t));
    } else if (state.view === 'health') {
      shell.appendChild(renderHealthView(t, agentSummaries));
    } else {
      shell.appendChild(renderRunsView(t));
    }

    dropdownRegistry.closeInside(shellHost, false);
    shellHost.replaceChildren(shell);
    syncBotFormDialog(t, agentSummaries, permDescriptions, Boolean(retainControlFocus), liveFocusKey);
    syncSettingsDialog(t, Boolean(retainControlFocus), liveFocusKey);
    if (retainControlFocus) {
      const botSelector = activeBotId && BOT_ID_PATTERN.test(activeBotId) ? `[data-bot-id="${activeBotId}"]` : '';
      const toolSelector = activeTool && /^[a-z0-9-]+$/.test(activeTool) ? `[data-tool="${activeTool}"]` : '';
      root.querySelector<HTMLElement>(`[data-action="${action}"]${botSelector}${toolSelector}`)?.focus?.({ preventScroll: true });
    }
    if (liveFocusKey) restoreLiveControlFocus(liveFocusKey);
    fitMountedFlow(true, animFlags.enterView);
    playActivePillSlide('.tab-btn.active', prevTabRect);
    playActivePillSlide('.lang-btn.active', prevLangRect);
  }

  // Register MCP App handlers strictly BEFORE calling bridge.connect().
  bridge.ontoolinput = (params) => {
    const viewArg = params.arguments?.view;
    if (isUiView(viewArg)) {
      setView(viewArg, true);
    }
  };

  bridge.ontoolresult = (params) => {
    if (params.isError) {
      const errMsg = extractTextFromResult(params);
      state.banner = { kind: 'error', text: errMsg || ((t) => t.toolFailedBanner) };
      render();
      return;
    }
    const sc = params.structuredContent as (ManagerSnapshot & { view?: unknown }) | undefined;
    if (sc) {
      if (!controlsBusy()) applyManagerSnapshot(sc);
      if (isUiView(sc.view)) {
        const shouldRefresh =
          (sc.view === 'health' && !state.healthLoaded) ||
          (sc.view === 'runs' && !state.runsLoaded) ||
          state.view !== sc.view;
        setView(sc.view, shouldRefresh);
        return;
      }
      render();
    }
  };

  bridge.ontoolcancelled = (params) => {
    const reason = params.reason;
    state.banner = {
      kind: 'warn',
      text: (t) => t.toolCancelledBanner(reason),
    };
    render();
  };

  const flowResizeObserver = typeof ResizeObserver === 'function'
    ? new ResizeObserver(() => fitMountedFlow()) : undefined;
  flowResizeObserver?.observe(root);

  const onDocClick = (ev: Event): void => {
    if (tornDown) return;
    if (Date.now() < suppressFlowClickUntil) {
      suppressFlowClickUntil = 0;
      return;
    }
    const target = ev.target as { closest?: (sel: string) => unknown } | null;
    if (dropdownRegistry.hasOpen()) {
      if (!dropdownRegistry.isEventInsideOpen(ev)) {
        dropdownRegistry.close(false);
        return;
      }
    } else if (state.form?.modelPickerOpen) {
      if (!(target && typeof target.closest === 'function' && target.closest('[data-role="model-picker"]'))) {
        state.form.modelPickerOpen = false;
        state.form.modelSearchQuery = '';
        render();
        return;
      }
    }
    if (state.view === 'live') {
      const insideTelemetryCard = Boolean(target && typeof target.closest === 'function' && target.closest('.flow-telemetry-card'));
      const insideNodeCard = Boolean(target && typeof target.closest === 'function' && target.closest('.flow-node-card'));
      const insidePopover = Boolean(target && typeof target.closest === 'function' && target.closest('.flow-node-popover'));
      const insideStreamControls = Boolean(target && typeof target.closest === 'function' && target.closest('.flow-stream-controls'));
      const insideTerminal = Boolean(target && typeof target.closest === 'function' && target.closest('.flow-terminal'));
      if (selectedLiveRunId || streamFilterRunId) {
        if (!insideTelemetryCard && !insideNodeCard && !insidePopover && !insideStreamControls) {
          clearLiveRunPin(false);
        }
      } else if (!streamAutoFollow && !insideTelemetryCard && !insideNodeCard && !insidePopover && !insideTerminal) {
        clearLiveRunPin(false);
      }
    }
  };

  const onDocPointerMove = (ev: Event): void => {
    if (tornDown) return;
    if (activePopoverDrag) {
      if ((activePopoverDrag.popover as { isConnected?: boolean }).isConnected === false) {
        cancelActivePopoverDrag();
        return;
      }
      const ptrEv = ev as PointerEvent;
      if ((ptrEv.pointerId ?? 1) !== activePopoverDrag.pointerId) return;
      const dx = (ptrEv.clientX ?? 0) - activePopoverDrag.startClientX;
      const dy = (ptrEv.clientY ?? 0) - activePopoverDrag.startClientY;
      if (!activePopoverDrag.hasMoved) {
        if (Math.hypot(dx, dy) < FLOW_DRAG_THRESHOLD_PX) return;
        activePopoverDrag.hasMoved = true;
        if (typeof activePopoverDrag.popover.setPointerCapture === 'function') {
          try {
            activePopoverDrag.popover.setPointerCapture(activePopoverDrag.pointerId);
            activePopoverDrag.captureEl = activePopoverDrag.popover;
          } catch {
            // Ignore under synthetic tests
          }
        }
        setFlowClassFlag(activePopoverDrag.popover, 'is-dragging', true);
      }
      const m = measurePopoverStageAndNode(activePopoverDrag.stage, activePopoverDrag.popover, activePopoverDrag.runId);
      const clamped = clampPopoverPosition(
        { left: activePopoverDrag.origLeft + dx, top: activePopoverDrag.origTop + dy },
        { stageWidth: m.stageWidth, maxBottom: m.maxBottom, popoverWidth: m.popoverWidth, popoverHeight: m.popoverHeight },
      );
      popoverManualPos = { runId: activePopoverDrag.runId, left: clamped.left, top: clamped.top };
      const slotOf = lastFlowSlotOf ?? (() => 0);
      applyPopoverStyle(activePopoverDrag.popover, activePopoverDrag.botId, slotOf, { ...clamped, side: 'dragged' });
      return;
    }
    if (!activeFlowDrag) return;
    if ((activeFlowDrag.scroller as { isConnected?: boolean }).isConnected === false) {
      cancelActiveFlowDrag();
      return;
    }
    const ptrEv = ev as PointerEvent;
    if ((ptrEv.pointerId ?? 1) !== activeFlowDrag.pointerId) return;
    const dx = (ptrEv.clientX ?? 0) - activeFlowDrag.startClientX;
    const dy = (ptrEv.clientY ?? 0) - activeFlowDrag.startClientY;
    if (!activeFlowDrag.hasMoved) {
      if (Math.hypot(dx, dy) < FLOW_DRAG_THRESHOLD_PX) return;
      activeFlowDrag.hasMoved = true;
      const captureTarget = activeFlowDrag.nodeEl ?? activeFlowDrag.scroller;
      if (typeof captureTarget.setPointerCapture === 'function') {
        try {
          captureTarget.setPointerCapture(activeFlowDrag.pointerId);
          activeFlowDrag.captureEl = captureTarget;
        } catch {
          // Ignore under synthetic tests
        }
      }
      if (activeFlowDrag.kind === 'node') {
        setFlowClassFlag(activeFlowDrag.nodeEl, 'is-dragging', true);
        setFlowClassFlag(activeFlowDrag.scroller, 'is-node-dragging', true);
      } else {
        setFlowClassFlag(activeFlowDrag.scroller, 'is-panning', true);
      }
    }
    if (activeFlowDrag.kind === 'pan') {
      flowPanX = activeFlowDrag.origX + dx;
      flowPanY = activeFlowDrag.origY + dy;
      applyFlowViewportToDom(activeFlowDrag.scroller, activeFlowDrag.canvas);
      return;
    }
    const { nodeId, nodeEl, scroller, canvas } = activeFlowDrag;
    if (!nodeId || !nodeEl) return;
    let baseX = activeFlowDrag.baseX;
    let baseY = activeFlowDrag.baseY;
    let nodeIdx = 1;
    if (lastFlowLayout) {
      if (nodeId === COORDINATOR_ID) {
        baseX = lastFlowLayout.coordinator.x;
        baseY = lastFlowLayout.coordinator.y;
      } else if (nodeId === SINK_ID) {
        baseX = lastFlowLayout.sink.x;
        baseY = lastFlowLayout.sink.y;
      } else {
        const currentNode = lastFlowLayout.nodes.find((n) => n.run.runId === nodeId);
        if (currentNode) {
          baseX = currentNode.x;
          baseY = currentNode.y;
          nodeIdx = currentNode.index;
        }
      }
    }
    if (baseX === undefined || baseY === undefined) return;
    const effScale = lastFlowEffectiveScale || 1;
    const nextDx = Math.round((activeFlowDrag.origX + dx / effScale) * 10) / 10;
    const nextDy = Math.round((activeFlowDrag.origY + dy / effScale) * 10) / 10;
    flowNodeOffsets.set(nodeId, { dx: nextDx, dy: nextDy });
    if (nodeId === COORDINATOR_ID || nodeId === SINK_ID) {
      setAttrIfChanged(nodeEl, 'style', `left:${roundEdgeCoord(baseX + nextDx)}px;top:${roundEdgeCoord(baseY + nextDy)}px`);
    } else {
      setAttrIfChanged(
        nodeEl,
        'style',
        `left:${roundEdgeCoord(baseX + nextDx)}px;top:${roundEdgeCoord(baseY + nextDy)}px;--stagger-i:${Math.min(nodeIdx - 1, 7)}`,
      );
    }
    if (lastFlowLayout && lastFlowSlotOf) {
      syncFlowEdges(canvas, lastFlowLayout, buildFlowPoints(lastFlowLayout), lastFlowSlotOf);
    }
    applyFlowViewportToDom(scroller, canvas);
  };

  const onDocPointerUp = (ev: Event): void => {
    const ptrEv = ev as PointerEvent;
    if (activePopoverDrag) {
      if ((ptrEv.pointerId ?? 1) !== activePopoverDrag.pointerId) return;
      if (activePopoverDrag.hasMoved) {
        suppressFlowClickUntil = Date.now() + 180;
      }
      cancelActivePopoverDrag();
      return;
    }
    if (!activeFlowDrag) return;
    if ((ptrEv.pointerId ?? 1) !== activeFlowDrag.pointerId) return;
    if (activeFlowDrag.hasMoved) {
      suppressFlowClickUntil = Date.now() + 180;
    }
    cancelActiveFlowDrag();
  };

  const onDocPointerCancel = (ev: Event): void => {
    const ptrEv = ev as PointerEvent;
    if (activePopoverDrag) {
      if ((ptrEv.pointerId ?? 1) !== activePopoverDrag.pointerId) return;
      cancelActivePopoverDrag();
      return;
    }
    if (!activeFlowDrag) return;
    if ((ptrEv.pointerId ?? 1) !== activeFlowDrag.pointerId) return;
    cancelActiveFlowDrag();
  };

  const onDocKeydown = (ev: Event): void => {
    if (tornDown || isImeComposingKeyEvent(ev, modelSearchComposing)) return;
    if ((ev as KeyboardEvent).key === 'Escape') {
      if (dropdownRegistry.hasOpen()) {
        ev.preventDefault();
        dropdownRegistry.close(true);
        return;
      }
      if (state.form?.modelPickerOpen) {
        state.form.modelPickerOpen = false;
        state.form.modelSearchQuery = '';
        render();
        return;
      }
      if (settingsDialog && typeof settingsDialog.showModal !== 'function' && state.settingsOpen) {
        closeSettingsDrawer();
        return;
      }
      if (botFormDialog && typeof botFormDialog.showModal !== 'function' && state.view === 'bots' && state.form && !state.form.submitting) {
        closeBotForm();
        return;
      }
      if (confirmDisablePending) {
        confirmDisablePending = false;
        render();
        return;
      }
      if ((selectedLiveRunId || streamFilterRunId) && state.view === 'live') {
        ev.preventDefault();
        clearLiveRunPin(true);
      }
    }
  };

  const onDocVisibilityChange = (): void => {
    if (tornDown) return;
    if ((doc as { hidden?: boolean }).hidden) {
      stopHostConversationWatch();
      return;
    }
    if (state.connected && state.view === 'live') {
      void refreshLive();
    }
    void syncRosterOnForeground();
  };

  const onWindowFocus = (): void => {
    if (tornDown || (doc as { hidden?: boolean }).hidden) return;
    void syncRosterOnForeground();
  };

  const onWindowBlur = (): void => {
    if (tornDown || state.view !== 'live' || hotSwapOpenForRunId) return;
    if (selectedLiveRunId || streamFilterRunId || !streamAutoFollow) {
      clearLiveRunPin(false);
    }
  };

  const isViewportZeroSized = (): boolean =>
    typeof window !== 'undefined' &&
    typeof window.innerWidth === 'number' &&
    typeof window.innerHeight === 'number' &&
    (window.innerWidth === 0 || window.innerHeight === 0);
  let wasViewportZeroSized = isViewportZeroSized();
  let wasIntersectionHidden = false;
  let viewportVisibilityObserver: IntersectionObserver | null = null;

  const triggerViewportReveal = (refit: boolean): void => {
    if ((doc as { hidden?: boolean }).hidden) return;
    if (refit) fitMountedFlow();
    if (state.connected && state.view === 'live') {
      void refreshLive();
    }
    void syncRosterOnForeground();
  };

  const onWindowResize = (): void => {
    if (tornDown) return;
    fitMountedFlow();
    const nowZeroSized = isViewportZeroSized();
    const wasHidden = wasViewportZeroSized || wasIntersectionHidden;
    wasViewportZeroSized = nowZeroSized;
    if (wasHidden && !nowZeroSized && !wasIntersectionHidden) {
      triggerViewportReveal(false);
    }
  };

  function attachDocListeners(): void {
    if (typeof doc.addEventListener === 'function') {
      doc.addEventListener('click', onDocClick);
      doc.addEventListener('pointermove', onDocPointerMove);
      doc.addEventListener('pointerup', onDocPointerUp);
      doc.addEventListener('pointercancel', onDocPointerCancel);
      doc.addEventListener('keydown', onDocKeydown);
      doc.addEventListener('visibilitychange', onDocVisibilityChange);
    }
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('resize', onWindowResize);
      window.addEventListener('focus', onWindowFocus);
      window.addEventListener('blur', onWindowBlur);
    }
    if (typeof IntersectionObserver === 'function') {
      viewportVisibilityObserver?.disconnect();
      const target = (doc as { documentElement?: Element | null }).documentElement ?? root;
      if (target) {
        viewportVisibilityObserver = new IntersectionObserver((entries) => {
          if (tornDown || !entries.length) return;
          let sawHidden = wasViewportZeroSized || wasIntersectionHidden;
          for (const entry of entries) {
            if (!entry.isIntersecting) sawHidden = true;
          }
          const nowIntersectionHidden = !entries[entries.length - 1].isIntersecting;
          const nowZeroSized = isViewportZeroSized();
          wasIntersectionHidden = nowIntersectionHidden;
          wasViewportZeroSized = nowZeroSized;
          if (sawHidden && !nowIntersectionHidden && !nowZeroSized) {
            triggerViewportReveal(true);
          }
        });
        viewportVisibilityObserver.observe(target);
      }
    }
  }

  function detachDocListeners(): void {
    if (typeof doc.removeEventListener === 'function') {
      doc.removeEventListener('click', onDocClick);
      doc.removeEventListener('pointermove', onDocPointerMove);
      doc.removeEventListener('pointerup', onDocPointerUp);
      doc.removeEventListener('pointercancel', onDocPointerCancel);
      doc.removeEventListener('keydown', onDocKeydown);
      doc.removeEventListener('visibilitychange', onDocVisibilityChange);
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('resize', onWindowResize);
      window.removeEventListener('focus', onWindowFocus);
      window.removeEventListener('blur', onWindowBlur);
    }
    viewportVisibilityObserver?.disconnect();
    viewportVisibilityObserver = null;
  }

  function disposeInstance(): void {
    tornDown = true;
    cleanupModelPickerWindowListeners?.();
    cleanupModelPickerWindowListeners = null;
    modelPickerExternalController = null;
    dropdownRegistry.close(false);
    foregroundSyncPending = undefined;
    lastForegroundSyncAt = -Infinity;
    cancelTestPolling();
    stopOnboardingPolling();
    pollSeq++;
    stopLivePolling();
    stopHostConversationWatch();
    clearBannerTimer();
    if (flowAnnounceTimer !== undefined) {
      clearTimeout(flowAnnounceTimer);
      flowAnnounceTimer = undefined;
    }
    if (pendingStreamAutoScrollRafId !== null && typeof cancelAnimationFrame === 'function') {
      cancelAnimationFrame(pendingStreamAutoScrollRafId);
      pendingStreamAutoScrollRafId = null;
    }
    resetPopoverPositionState();
    resetFlowViewport(true);
    expandedToolsRunIds.clear();
    telemetrySpotlight = createTelemetrySpotlightState();
    pendingPromoteLockedRunId = null;
    resetBridgeState();
    bannerTimerTarget = undefined;
    bannerPaused = false;
    modelSearchComposing = false;
    formComposing = false;
    pendingFormSync = false;
    renderedFormSignature = '';
    lastRenderedFormLocale = null;
    activeFormObj = null;
    flowResizeObserver?.disconnect();
    detachDocListeners();
    if (botFormDialog) {
      const dlg = botFormDialog;
      botFormDialog = null;
      if (typeof dlg.close === 'function' && dlg.open) dlg.close();
      modalHost.replaceChildren();
    }
    if (settingsDialog) {
      const dlg = settingsDialog;
      settingsDialog = null;
      if (typeof dlg.close === 'function' && dlg.open) dlg.close();
      modalHost.replaceChildren();
    }
  }

  bridge.onteardown = () => {
    state.connected = false;
    disposeInstance();
    return {};
  };

  bridge.onhostcontextchanged = (ctx) => {
    lastHostContext = ctx;
    applyHostContextSafe(doc, state.theme, ctx);
    const nextDisplayMode = readHostDisplayMode(ctx);
    const displayModeChanged = nextDisplayMode !== undefined && nextDisplayMode !== hostDisplayMode;
    if (nextDisplayMode !== undefined) hostDisplayMode = nextDisplayMode;
    const nextInlineCapped = readInlineCapped(ctx);
    if (nextInlineCapped !== undefined) {
      hostInlineCapped = nextInlineCapped;
    } else if (nextDisplayMode !== undefined && nextDisplayMode !== 'inline') {
      hostInlineCapped = false;
    }
    syncHostDisplayModeAttr();
    if (applyHostLocale(ctx)) {
      render();
    } else if (displayModeChanged && state.view === 'live') {
      repaintLive();
    }
  };

  attachDocListeners();

  applyThemePreference(doc, state.theme, undefined);
  render();

  if (!standalone) {
    try {
      if (!options.alreadyConnected) {
        await bridge.connect();
      }
      state.connected = true;
      const hostCtx = bridge.getHostContext();
      lastHostContext = hostCtx;
      const nextDisplayMode = readHostDisplayMode(hostCtx);
      if (nextDisplayMode !== undefined) hostDisplayMode = nextDisplayMode;
      const nextInlineCapped = readInlineCapped(hostCtx);
      if (nextInlineCapped !== undefined) {
        hostInlineCapped = nextInlineCapped;
      } else if (nextDisplayMode !== undefined && nextDisplayMode !== 'inline') {
        hostInlineCapped = false;
      }
      syncHostDisplayModeAttr();
      applyHostContextSafe(doc, state.theme, hostCtx);
      applyHostLocale(hostCtx);
      await refreshAll();
    } catch (err) {
      state.connected = false;
      state.loading = false;
      const detail = err instanceof Error ? err.message : String(err);
      state.banner = {
        kind: 'warn',
        text: (t) => t.standaloneErrorBanner(detail),
      };
      render();
    }
  }

  return { setView, refreshAll: () => refreshAll(false), setLocale, getLocale: () => state.locale };
}

function autoBoot(): void {
  const g = globalThis as { __AGENT_BOTS_NO_AUTO_MOUNT__?: boolean; __ZEROGROK_HOT_SWAP__?: HotSwapPayload };
  if (typeof window === 'undefined' || typeof document === 'undefined' || g.__AGENT_BOTS_NO_AUTO_MOUNT__) {
    return;
  }
  const root = document.getElementById('app');
  if (!root) return;

  const hotSwap = g.__ZEROGROK_HOT_SWAP__;
  if (hotSwap) {
    delete g.__ZEROGROK_HOT_SWAP__;
    void mountManagerApp(root, hotSwap.bridge, {
      initialView: hotSwap.view,
      initialLocale: hotSwap.locale,
      initialTheme: hotSwap.theme,
      alreadyConnected: true,
      initialBanner: hotSwap.banner,
    });
    return;
  }

  const isStandaloneWindow = typeof window.parent !== 'undefined' && window.parent === window;
  const app = new App({ name: 'ZeroGrok', version: getBuildAppVersion() ?? '0.1.8' }, {});
  void mountManagerApp(root, app, { standalone: isStandaloneWindow });
}

autoBoot();
