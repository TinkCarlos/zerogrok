import crypto from 'node:crypto';
import { z } from 'zod';
import {
  AGENT_TYPES,
  BOT_RUN_STATUSES,
  FAILURE_CATEGORIES,
  FAILURE_RECOMMENDED_ACTIONS,
  HANDOFF_ARTIFACT_KINDS,
  HANDOFF_STATUSES,
  ISOLATION_MODES,
  MAX_EXTRA_MODELS_PER_BOT,
  MERGE_STATUSES,
  PERMISSION_MODES,
  SEATBELT_PROFILES,
  modelProfileKey,
  type BotConfig,
  type BotCreateInput,
  type BotModelProfile,
  type BotRunRecord,
  type BotUpdateInput,
  type FailureReport,
  type HandoffArtifact,
  type HandoffEnvelope,
  type RunOutputRef,
} from './types.ts';

export const BOT_ID_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
// Default to unlimited wall-clock time; DEFAULT_IDLE_TIMEOUT_MS guards silent stalls while allowing long active runs.
export const DEFAULT_TIMEOUT_MS = 0;
export const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
export const MIN_TIMEOUT_MS = 1_000;
export const MAX_TIMEOUT_MS = 3_600_000;
export const MAX_BRIDGE_TIMEOUT_SEC = 3_600;
export const POST_HANDOFF_EXIT_GRACE_MS = 15_000;
export const CODEX_POST_HANDOFF_TELEMETRY_GRACE_MS = 90_000;
export const DEFAULT_SYNC_WAIT_MS = 60_000;
export const MIN_SYNC_WAIT_MS = 0;
export const MAX_SYNC_WAIT_MS = 150_000;
export const DEFAULT_MAX_PEER_CALL_DEPTH = 3;
export const MAX_ALLOWED_PEER_CALL_DEPTH = 5;
export const MAX_PEER_CONTEXT_CHARS = 8_000;
export const MAX_HANDOFF_SUMMARY_BYTES = 6_144;
export const MAX_HANDOFF_ARTIFACT_ITEMS = 16;
export const MAX_HANDOFF_EVIDENCE_ITEMS = 8;
export const MAX_HANDOFF_EVIDENCE_ITEM_CHARS = 240;
export const DEFAULT_SUMMARY_INLINE_BYTES = 8_192;

export const HandoffSummarySchema = z
  .string()
  .trim()
  .min(1)
  .refine((s) => Buffer.byteLength(s, 'utf8') <= MAX_HANDOFF_SUMMARY_BYTES, {
    message: `summary must be <= ${MAX_HANDOFF_SUMMARY_BYTES} UTF-8 bytes`,
  });

export function isValidTimeoutMs(value: number): boolean {
  return Number.isInteger(value) && (value === 0 || (value >= MIN_TIMEOUT_MS && value <= MAX_TIMEOUT_MS));
}

export { resolveDataDir } from './plugin-data.ts';

export function slugifyBotId(name: string): string {
  const base = name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64)
    .replace(/-+$/g, '');
  return base || `bot-${crypto.randomUUID().slice(0, 8)}`;
}

export function truncateUtf8(
  text: string,
  maxBytes: number,
  suffix = '\n...[truncated]',
): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const suffixBytes = Buffer.byteLength(suffix, 'utf8');
  const budget = Math.max(0, maxBytes - suffixBytes);
  const buf = Buffer.from(text, 'utf8').subarray(0, budget);
  let sliced = buf.toString('utf8');
  // Strip any incomplete trailing replacement char caused by slicing mid-codepoint.
  while (sliced.endsWith('\uFFFD')) {
    sliced = sliced.slice(0, -1);
  }
  return budget === 0 ? suffix.slice(0, maxBytes) : sliced + suffix;
}

const AgentTypeSchema = z.enum(AGENT_TYPES);
const PermissionModeSchema = z.enum(PERMISSION_MODES);
const SeatbeltProfileSchema = z.enum(SEATBELT_PROFILES);
const TokenBudgetSchema = z.number().int().positive().max(1_000_000_000);
const CliCommandSchema = z.string().trim().min(1).max(512);
const BotIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(BOT_ID_REGEX, 'Bot id must be lowercase kebab-case (a-z, 0-9, hyphens)');
export const TimeoutSchema = z
  .number()
  .int()
  .refine(isValidTimeoutMs, {
    message: `Timeout must be 0 (unlimited) or an integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`,
  });
const ExtraArgsSchema = z.array(z.string().trim().min(1)).max(64);
const AllowedPeerIdsSchema = z
  .array(BotIdSchema)
  .max(64)
  .transform((ids) => Array.from(new Set(ids)));
const FallbackBotIdsSchema = AllowedPeerIdsSchema;

export const HandoffArtifactSchema: z.ZodType<HandoffArtifact> = z.object({
  path: z.string().trim().min(1).max(512),
  kind: z.enum(HANDOFF_ARTIFACT_KINDS),
  note: z.string().trim().min(1).max(240).optional(),
});

export const HandoffEnvelopeSchema: z.ZodType<HandoffEnvelope> = z.object({
  status: z.enum(HANDOFF_STATUSES),
  summary: HandoffSummarySchema,
  artifacts: z.array(HandoffArtifactSchema).max(MAX_HANDOFF_ARTIFACT_ITEMS),
  evidence: z.array(z.string().trim().min(1).max(MAX_HANDOFF_EVIDENCE_ITEM_CHARS)).max(MAX_HANDOFF_EVIDENCE_ITEMS),
  openIssues: z.array(z.string().trim().min(1).max(240)).max(8).optional(),
  unblock: z.string().trim().min(1).max(400).optional(),
  source: z.enum(['mcp_tool', 'structured_text', 'fallback_excerpt']),
});

export const RunOutputRefSchema: z.ZodType<RunOutputRef> = z.object({
  runId: z.string().min(1),
  path: z.string().min(1),
  bytes: z.number().int().nonnegative(),
  truncated: z.boolean(),
});

export const FailureReportSchema: z.ZodType<FailureReport> = z.object({
  category: z.enum(FAILURE_CATEGORIES),
  reason: z.string().trim().min(1).max(400),
  recoverable: z.boolean(),
  attemptEpoch: z.number().int().positive().optional(),
  maxEpochs: z.number().int().positive().optional(),
  stepsCompleted: z.number().int().nonnegative(),
  toolCallsTotal: z.number().int().nonnegative(),
  toolSummary: z.string().trim().min(1).max(240).optional(),
  touchedFiles: z.array(z.string().trim().min(1).max(512)).max(12),
  recentActions: z.array(z.string().trim().min(1).max(240)).max(5),
  tailExcerpt: z.string().trim().min(1).max(400).optional(),
  recommendedAction: z.enum(FAILURE_RECOMMENDED_ACTIONS),
});
const OptionValueRegex = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,31}$/;
const OptionValueSchema = z
  .string()
  .trim()
  .regex(OptionValueRegex, 'Option value must be alphanumeric/dot/hyphen/underscore (max 32 chars)');
const OptionalOptionValueCreateSchema = z
  .string()
  .trim()
  .optional()
  .transform((v) => (v ? v : undefined))
  .refine((v) => v === undefined || OptionValueRegex.test(v), {
    message: 'Option value must be alphanumeric/dot/hyphen/underscore (max 32 chars)',
  });
const OptionalOptionValueUpdateSchema = z
  .union([
    z
      .string()
      .trim()
      .refine((v) => v === '' || OptionValueRegex.test(v), {
        message: 'Option value must be alphanumeric/dot/hyphen/underscore (max 32 chars)',
      }),
    z.null(),
  ])
  .optional();

export const BotModelProfileSchema: z.ZodType<BotModelProfile> = z.object({
  agent: AgentTypeSchema,
  model: z.string().trim().optional().transform((v) => (v ? v : undefined)),
  contextWindow: OptionalOptionValueCreateSchema,
  reasoningEffort: OptionalOptionValueCreateSchema,
  speedMode: OptionalOptionValueCreateSchema,
});

export const ExtraModelsSchema = z
  .array(BotModelProfileSchema)
  .max(MAX_EXTRA_MODELS_PER_BOT, `A bot supports at most ${MAX_EXTRA_MODELS_PER_BOT} extra models (5 total including primary)`)
  .superRefine((items, ctx) => {
    const seen = new Set<string>();
    items.forEach((item, index) => {
      const key = modelProfileKey(item);
      if (seen.has(key)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [index],
          message: `Duplicate extra model profile "${key}"`,
        });
      }
      seen.add(key);
    });
  });

function validateUniqueExtraModelsAgainstPrimary(
  data: {
    agent: (typeof AGENT_TYPES)[number];
    model?: string;
    contextWindow?: string;
    reasoningEffort?: string;
    speedMode?: string;
    extraModels?: BotModelProfile[];
  },
  ctx: z.RefinementCtx,
): void {
  if (!data.extraModels?.length) return;
  const primaryKey = modelProfileKey(data);
  data.extraModels.forEach((item, index) => {
    if (modelProfileKey(item) === primaryKey) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['extraModels', index],
        message: `Extra model profile "${primaryKey}" duplicates the bot primary model`,
      });
    }
  });
}

export const BotCreateSchema: z.ZodType<BotCreateInput> = z.object({
  id: BotIdSchema.optional(),
  name: z.string().trim().min(1, 'Bot name is required').max(100),
  agent: AgentTypeSchema,
  model: z.string().trim().optional().transform((v) => (v ? v : undefined)),
  contextWindow: OptionalOptionValueCreateSchema,
  reasoningEffort: OptionalOptionValueCreateSchema,
  speedMode: OptionalOptionValueCreateSchema,
  extraModels: ExtraModelsSchema.optional().transform((v) => (v && v.length > 0 ? v : undefined)),
  routingPrompt: z.string().trim().min(1, 'Routing prompt is required').max(10_000),
  systemPrompt: z.string().trim().optional().transform((v) => (v ? v : undefined)),
  permissionMode: PermissionModeSchema,
  allowedPeerIds: AllowedPeerIdsSchema.optional(),
  fallbackBotIds: FallbackBotIdsSchema.optional(),
  enabled: z.boolean().optional(),
  timeoutMs: TimeoutSchema.optional(),
  idleTimeoutMs: TimeoutSchema.optional(),
  extraArgs: ExtraArgsSchema.optional().transform((v) => (v && v.length > 0 ? v : undefined)),
  cliCommand: z.string().trim().optional().transform((v) => (v ? v : undefined)),
  useAcp: z.boolean().optional(),
  maxTotalTokens: TokenBudgetSchema.optional(),
  tokenWarningThreshold: TokenBudgetSchema.optional(),
  sessionPersistence: z.boolean().optional(),
  warmPool: z.boolean().optional(),
  seatbeltProfile: SeatbeltProfileSchema.optional(),
}).superRefine(validateUniqueExtraModelsAgainstPrimary);

export const BotUpdateSchema: z.ZodType<BotUpdateInput> = z.object({
  id: BotIdSchema,
  name: z.string().trim().min(1).max(100).optional(),
  agent: AgentTypeSchema.optional(),
  model: z.union([z.string().trim(), z.null()]).optional(),
  contextWindow: OptionalOptionValueUpdateSchema,
  reasoningEffort: OptionalOptionValueUpdateSchema,
  speedMode: OptionalOptionValueUpdateSchema,
  extraModels: z.union([ExtraModelsSchema, z.null()]).optional(),
  routingPrompt: z.string().trim().min(1).max(10_000).optional(),
  systemPrompt: z.union([z.string().trim(), z.null()]).optional(),
  permissionMode: PermissionModeSchema.optional(),
  allowedPeerIds: z.union([AllowedPeerIdsSchema, z.null()]).optional(),
  fallbackBotIds: z.union([FallbackBotIdsSchema, z.null()]).optional(),
  enabled: z.boolean().optional(),
  timeoutMs: z.union([TimeoutSchema, z.null()]).optional(),
  idleTimeoutMs: z.union([TimeoutSchema, z.null()]).optional(),
  extraArgs: z.union([ExtraArgsSchema, z.null()]).optional(),
  cliCommand: z.union([z.string().trim(), z.null()]).optional(),
  useAcp: z.union([z.boolean(), z.null()]).optional(),
  maxTotalTokens: z.union([TokenBudgetSchema, z.null()]).optional(),
  tokenWarningThreshold: z.union([TokenBudgetSchema, z.null()]).optional(),
  sessionPersistence: z.union([z.boolean(), z.null()]).optional(),
  warmPool: z.union([z.boolean(), z.null()]).optional(),
  seatbeltProfile: z.union([SeatbeltProfileSchema, z.null()]).optional(),
});

export const BotConfigSchema: z.ZodType<BotConfig> = z.object({
  id: BotIdSchema,
  name: z.string().trim().min(1).max(100),
  agent: AgentTypeSchema,
  model: z.string().trim().min(1).optional(),
  contextWindow: OptionValueSchema.optional(),
  reasoningEffort: OptionValueSchema.optional(),
  speedMode: OptionValueSchema.optional(),
  extraModels: ExtraModelsSchema.optional(),
  routingPrompt: z.string().trim().min(1).max(10_000),
  systemPrompt: z.string().trim().min(1).optional(),
  permissionMode: PermissionModeSchema,
  allowedPeerIds: AllowedPeerIdsSchema.optional(),
  fallbackBotIds: FallbackBotIdsSchema.optional(),
  enabled: z.boolean(),
  timeoutMs: TimeoutSchema.optional(),
  idleTimeoutMs: TimeoutSchema.optional(),
  extraArgs: ExtraArgsSchema.optional(),
  cliCommand: CliCommandSchema.optional(),
  useAcp: z.boolean().optional(),
  maxTotalTokens: TokenBudgetSchema.optional(),
  tokenWarningThreshold: TokenBudgetSchema.optional(),
  sessionPersistence: z.boolean().optional(),
  warmPool: z.boolean().optional(),
  seatbeltProfile: SeatbeltProfileSchema.optional(),
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
}).superRefine(validateUniqueExtraModelsAgainstPrimary);

export const RunTokenUsageSchema = z.object({
  inputTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  thinkingTokens: z.number().nonnegative().optional(),
  cacheReadTokens: z.number().nonnegative().optional(),
  cacheWriteTokens: z.number().nonnegative().optional(),
  totalTokens: z.number().nonnegative(),
});

export const RunStepCountSchema = z.object({
  value: z.number().int().nonnegative(),
  unit: z.enum(['turn', 'step', 'call']),
  partial: z.boolean().optional(),
});

export const RunToolUsageSchema = z.object({
  name: z.string().min(1),
  count: z.number().int().nonnegative(),
  running: z.number().int().nonnegative(),
  errors: z.number().int().nonnegative(),
});

export const ObjectiveGateSchema = z.discriminatedUnion('kind', [
  z
    .object({
      kind: z.literal('shell_command'),
      id: z.string().min(1),
      cmd: z.string().min(1),
      args: z.array(z.string()).optional(),
      expect_exit_code: z.number().int().min(-2_147_483_648).max(2_147_483_647).optional(),
      timeout_ms: z.number().int().positive().max(MAX_TIMEOUT_MS).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('file_exists'),
      id: z.string().min(1),
      path: z.string().min(1),
      min_bytes: z.number().int().nonnegative().optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('file_contains_regex'),
      id: z.string().min(1),
      path: z.string().min(1),
      pattern: z.string().min(1),
    })
    .strict(),
  z
    .object({
      kind: z.literal('diff_non_empty'),
      id: z.string().min(1),
      path_globs: z.array(z.string().min(1)).optional(),
    })
    .strict(),
  z
    .object({
      kind: z.literal('no_forbidden_changes'),
      id: z.string().min(1),
    })
    .strict(),
]);

export const RunTelemetrySchema = z.object({
  requestedModel: z.string().optional(),
  reportedModel: z.string().optional(),
  requestedReasoningEffort: z.string().optional(),
  reportedReasoningEffort: z.string().optional(),
  usage: RunTokenUsageSchema.optional(),
  steps: RunStepCountSchema.optional(),
  tools: z.array(RunToolUsageSchema),
  totalToolCalls: z.number().int().nonnegative(),
  throughSeq: z.number().int().nonnegative(),
});

export const BotRunRecordSchema: z.ZodType<BotRunRecord> = z.object({
  runId: z.string().min(1),
  conversationId: z.string().min(1).max(128).optional(),
  botId: z.string().min(1),
  botName: z.string().min(1),
  agent: AgentTypeSchema,
  permissionMode: PermissionModeSchema,
  cwd: z.string().default(''),
  canonicalCwd: z.string().min(1).optional(),
  cwdIdentity: z.string().min(1).optional(),
  projectId: z.string().min(1).optional(),
  projectUnattributed: z.literal(true).optional(),
  task: z.string(),
  status: z.enum(BOT_RUN_STATUSES),
  exitCode: z.number().int().nullable(),
  output: z.string(),
  error: z.string().optional(),
  commandPreview: z.string(),
  enforcementNote: z.string().optional(),
  startedAt: z.string().min(1),
  finishedAt: z.string().optional(),
  durationMs: z.number().nonnegative().optional(),
  pid: z.number().int().positive().optional(),
  ownerPid: z.number().int().positive().optional(),
  alive: z.boolean().optional(),
  lastActivityAt: z.string().min(1).optional(),
  idleMs: z.number().nonnegative().optional(),
  lastProgress: z.string().optional(),
  recentStderr: z.string().optional(),
  parentRunId: z.string().min(1).optional(),
  syncPeerCall: z.literal(true).optional(),
  rootRunId: z.string().min(1).optional(),
  callerBotId: z.string().min(1).optional(),
  callDepth: z.number().int().min(0).max(MAX_ALLOWED_PEER_CALL_DEPTH).optional(),
  fromRunIds: z.array(z.string().min(1)).max(6).optional(),
  peerReadRunIds: z.array(z.string().min(1)).max(16).optional(),
  handoff: HandoffEnvelopeSchema.optional(),
  failureReport: FailureReportSchema.optional(),
  outputRef: RunOutputRefSchema.optional(),
  telemetry: RunTelemetrySchema.optional(),
  retriedFromRunId: z.string().min(1).optional(),
  slotId: z.string().min(1).optional(),
  slotEpoch: z.number().int().positive().optional(),
  daemonRunId: z.string().min(1).optional(),
  isolationMode: z.enum(ISOLATION_MODES).optional(),
  mergeStatus: z.enum(MERGE_STATUSES).optional(),
  supersededByRunId: z.string().min(1).optional(),
  multiModelGroupId: z.string().min(1).optional(),
  multiModelTaskHash: z.string().min(1).optional(),
  modelProfileKey: z.string().min(1).optional(),
  diffPatchPath: z.string().min(1).optional(),
  changedFiles: z.array(z.string().min(1)).max(512).optional(),
});

export function normalizeBotRecord(raw: unknown): BotConfig | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = { ...(raw as Record<string, unknown>) };
  if (typeof candidate.model === 'string' && !candidate.model.trim()) delete candidate.model;
  if (typeof candidate.contextWindow === 'string' && !candidate.contextWindow.trim()) {
    delete candidate.contextWindow;
  }
  if (typeof candidate.reasoningEffort === 'string' && !candidate.reasoningEffort.trim()) {
    delete candidate.reasoningEffort;
  }
  if (typeof candidate.speedMode === 'string' && !candidate.speedMode.trim()) {
    delete candidate.speedMode;
  }
  if (Array.isArray(candidate.extraModels)) {
    const cleaned = candidate.extraModels
      .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
      .map((item) => {
        const copy = { ...item };
        for (const key of ['model', 'contextWindow', 'reasoningEffort', 'speedMode'] as const) {
          if (typeof copy[key] === 'string' && !(copy[key] as string).trim()) {
            delete copy[key];
          }
        }
        return copy;
      });
    if (cleaned.length === 0) delete candidate.extraModels;
    else candidate.extraModels = cleaned;
  }
  if (typeof candidate.systemPrompt === 'string' && !candidate.systemPrompt.trim()) {
    delete candidate.systemPrompt;
  }
  if (Array.isArray(candidate.extraArgs) && candidate.extraArgs.length === 0) {
    delete candidate.extraArgs;
  }
  const parsed = BotConfigSchema.safeParse(candidate);
  return parsed.success ? parsed.data : null;
}

export function normalizeRunRecord(raw: unknown): BotRunRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const parsed = BotRunRecordSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}
