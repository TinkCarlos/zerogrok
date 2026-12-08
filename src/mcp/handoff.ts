import crypto from 'node:crypto';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  HANDOFF_ARTIFACT_KINDS,
  HANDOFF_STATUSES,
  type AgentType,
  type BotRunRecord,
  type BotRunStatus,
  type FailureCategory,
  type FailureRecommendedAction,
  type FailureReport,
  type HandoffArtifact,
  type HandoffEnvelope,
  type HandoffStatus,
  type IsolationMode,
  type MergeStatus,
  type RunOutputRef,
  type RunStreamEvent,
  type RunTelemetry,
} from '../shared/types.ts';
import {
  DEFAULT_SUMMARY_INLINE_BYTES,
  HandoffSummarySchema,
  MAX_HANDOFF_ARTIFACT_ITEMS,
  MAX_HANDOFF_EVIDENCE_ITEM_CHARS,
  MAX_HANDOFF_EVIDENCE_ITEMS,
  MAX_HANDOFF_SUMMARY_BYTES,
  truncateUtf8,
} from '../shared/validation.ts';

import { formatHandoffForPeer, PEER_RESULT_MAX_BYTES } from '../shared/text.ts';
export { formatHandoffForPeer, PEER_RESULT_MAX_BYTES };

const SAFE_RUN_ID_REGEX = /^[a-zA-Z0-9._-]+$/;
const RUN_OUTPUTS_DIR = 'run-outputs';
const DEFAULT_READ_LIMIT = 4_000;
const MAX_READ_LIMIT = 8_000;

export const HandoffSubmitInputSchema = z.object({
  status: z.enum(HANDOFF_STATUSES),
  summary: HandoffSummarySchema,
  artifacts: z
    .array(
      z.object({
        path: z.string().trim().min(1).max(512),
        kind: z.enum(HANDOFF_ARTIFACT_KINDS),
        note: z.string().trim().min(1).max(240).optional(),
      }),
    )
    .max(MAX_HANDOFF_ARTIFACT_ITEMS)
    .default([]),
  evidence: z
    .array(z.string().trim().min(1).max(MAX_HANDOFF_EVIDENCE_ITEM_CHARS))
    .max(MAX_HANDOFF_EVIDENCE_ITEMS)
    .default([]),
  openIssues: z.array(z.string().trim().min(1).max(240)).max(8).optional(),
  unblock: z.string().trim().min(1).max(400).optional(),
});

export type HandoffSubmitInput = z.infer<typeof HandoffSubmitInputSchema>;

function clampText(raw: string, maxChars: number): string {
  const trimmed = raw.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return maxChars <= 3 ? trimmed.slice(0, maxChars) : `${trimmed.slice(0, maxChars - 3)}...`;
}

export interface TaskContractPromptInput {
  isolationMode?: IsolationMode;
  writeScopeGlobs?: readonly string[];
  forbiddenPatterns?: readonly string[];
  objectiveGates?: readonly unknown[];
  requireMcpHandoff?: boolean;
}

function formatObjectiveGateSummary(gate: unknown, index: number): string {
  if (!gate || typeof gate !== 'object' || Array.isArray(gate)) {
    return `gate#${index + 1}`;
  }
  const g = gate as Record<string, unknown>;
  const id = typeof g.id === 'string' && g.id.trim() ? g.id.trim() : `gate#${index + 1}`;
  const kind = typeof g.kind === 'string' ? g.kind : '';
  switch (kind) {
    case 'shell_command': {
      const cmd = typeof g.cmd === 'string' ? g.cmd : '';
      const args = Array.isArray(g.args)
        ? g.args.filter((a): a is string => typeof a === 'string')
        : [];
      const fullCmd = [cmd, ...args].filter(Boolean).join(' ');
      const exitCode = typeof g.expect_exit_code === 'number' ? g.expect_exit_code : 0;
      return `${id} (shell: \`${fullCmd}\` -> exit ${exitCode})`;
    }
    case 'file_exists': {
      const p = typeof g.path === 'string' ? g.path : '';
      const minBytes = typeof g.min_bytes === 'number' && g.min_bytes > 0 ? `, >=${g.min_bytes}B` : '';
      return `${id} (file_exists: ${p}${minBytes})`;
    }
    case 'file_contains_regex': {
      const p = typeof g.path === 'string' ? g.path : '';
      const pat = typeof g.pattern === 'string' ? g.pattern : '';
      return `${id} (file_contains_regex: ${p} ~ /${pat}/)`;
    }
    case 'diff_non_empty': {
      const globs = Array.isArray(g.path_globs)
        ? g.path_globs.filter((s): s is string => typeof s === 'string' && s.length > 0)
        : [];
      return globs.length > 0
        ? `${id} (diff_non_empty in ${globs.join(', ')})`
        : `${id} (diff_non_empty)`;
    }
    case 'no_forbidden_changes':
      return `${id} (no_forbidden_changes)`;
    default:
      return `${id}${kind ? ` (${kind})` : ''}`;
  }
}

/**
 * Builds the non-interactive child execution scope prompt for headless external CLI sessions,
 * enforcing autonomous reversible choices, base-failure scoping, and explicit git/deploy authorization.
 */
export function buildChildExecutionScopePrompt(): string {
  return [
    '[ZeroGrok Child Execution]',
    'ZEROGROK_CHILD_RUN=1: execute only your assigned role and targeted verification; skip startup Lmemory lookups, develop-closed-loop gating/dual-review, and automatic /code-review unless [Task] asks. Batch independent reads/searches.',
    'Peer-capable bots: collaborate with permitted peers (MCP or $ZEROGROK_PEER_CLI) and recover failed children via peer_hot_swap / `$ZEROGROK_PEER_CLI hot-swap` with a concise progressSummary before escalating.',
    'Non-interactive: never invoke user-question tools (such as ask_question); make reversible choices autonomously, and return status="blocked" with unblock only for missing product decisions or unauthorized irreversible ops.',
    'Report pre-existing unrelated base failures in openIssues (1 line); never run git commit, git push, branch switches, or deployments unless explicitly authorized in [Task].',
  ].join('\n');
}

/**
 * Renders zerogrokd TaskContract guardrails and objective verification gates into prompt context
 * so workers see hard write boundaries and acceptance checks upfront; returns undefined when no guardrails apply.
 */
export function buildTaskContractPrompt(input: TaskContractPromptInput): string | undefined {
  const writeGlobs = (input.writeScopeGlobs ?? []).map((g) => g.trim()).filter(Boolean);
  const forbidden = (input.forbiddenPatterns ?? []).map((p) => p.trim()).filter(Boolean);
  const gates = input.objectiveGates ?? [];
  const requireMcp = input.requireMcpHandoff === true;

  if (writeGlobs.length === 0 && forbidden.length === 0 && gates.length === 0 && !requireMcp) {
    return undefined;
  }

  const lines = ['[Task Contract]'];
  if (input.isolationMode) {
    lines.push(`Isolation mode: ${input.isolationMode}.`);
  }
  if (writeGlobs.length > 0) {
    lines.push(
      `Allowed write paths (writes outside these globs are rejected at verification): ${writeGlobs.join(', ')}`,
    );
  }
  if (forbidden.length > 0) {
    lines.push(`Forbidden diff/content patterns: ${forbidden.join(', ')}`);
  }
  if (gates.length > 0) {
    lines.push(
      `Objective verification gates (must pass before completion): ${gates.map((g, i) => formatObjectiveGateSummary(g, i)).join('; ')}`,
    );
  }
  if (requireMcp) {
    lines.push(
      'Strict handoff gate: must submit terminal handoff via MCP tool submit_handoff (text fallback rejected).',
    );
  }
  return lines.join('\n');
}

export function buildHandoffContractPrompt(mode: 'mcp' | 'text', hasPeerTools: boolean): string {
  const peerLine = hasPeerTools
    ? 'Delegate subtasks via peer tools; never paste raw logs.'
    : 'Focus only on your assigned task.';
  if (mode === 'mcp') {
    return [
      '[ZeroGrok Handoff Contract]',
      peerLine,
      'Before finishing, call submit_handoff({ status: "done"|"partial"|"blocked"|"failed", summary (<=6 KB UTF-8, concise outcomes/decisions, put long deliverables in artifacts), artifacts, evidence, openIssues?, unblock? (required when blocked) }). Once submit_handoff returns accepted=true, end in one short sentence without repeating summary.',
    ].join('\n');
  }
  return [
    '[ZeroGrok Handoff Contract]',
    peerLine,
    'End with a ```zerogrok-handoff JSON block: {"status":"done"|"partial"|"blocked"|"failed","summary":"<=6 KB UTF-8","artifacts":[{"path":"...","kind":"file|screenshot|report|diff|other"}],"evidence":["..."],"openIssues":[],"unblock":"when blocked"}.',
  ].join('\n');
}

export function normalizeSubmittedHandoff(
  input: unknown,
  source: HandoffEnvelope['source'],
  requireUnblockOnBlocked = false,
): { ok: true; handoff: HandoffEnvelope } | { ok: false; error: string } {
  const parsed = HandoffSubmitInputSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues.map((i) => `${i.path.join('.') || 'root'}: ${i.message}`).join('; '),
    };
  }
  const data = parsed.data;
  if (requireUnblockOnBlocked && data.status === 'blocked' && !data.unblock?.trim()) {
    return {
      ok: false,
      error: 'unblock is required when status is "blocked"',
    };
  }
  return {
    ok: true,
    handoff: {
      status: data.status,
      summary: data.summary,
      artifacts: data.artifacts,
      evidence: data.evidence,
      ...(data.openIssues && data.openIssues.length > 0 ? { openIssues: data.openIssues } : {}),
      ...(data.unblock ? { unblock: data.unblock } : {}),
      source,
    },
  };
}

// Fallback parser for structured text handoffs: prefers fenced ```zerogrok-handoff JSON blocks,
// then falls back to OpenBot-style 3-line text (`Status: ...` + `Result: ...` + optional `Evidence:` / `Unblock:`).
function parseThreeLineHandoffText(rawOutput: string): HandoffEnvelope | undefined {
  const statusLineRegex = /(?:^|\r?\n)[ \t]*(?:[-*][ \t]+)?(?:\*\*?)?Status(?:\*\*?)?[ \t]*:[ \t]*(done|partial|blocked|failed)\b[^\r\n]*/gi;
  const matches = Array.from(rawOutput.matchAll(statusLineRegex));
  for (let idx = matches.length - 1; idx >= 0; idx -= 1) {
    const match = matches[idx];
    const rawStatus = match[1]?.toLowerCase() as HandoffStatus | undefined;
    if (!rawStatus || match.index === undefined) continue;
    const tail = rawOutput.slice(match.index + match[0].length);
    const lines = tail.split(/\r?\n/);

    let activeField: 'result' | 'evidence' | 'unblock' | 'openIssues' | null = null;
    const resultLines: string[] = [];
    const evidenceItems: string[] = [];
    const openIssueItems: string[] = [];
    const unblockLines: string[] = [];

    for (const rawLine of lines) {
      const trimmed = rawLine.trim();
      if (/^\[(?:timeout|failed|cancelled|denied)\]\s/i.test(trimmed)) break;
      const labelMatch = /^(?:[-*]\s+)?(?:\*\*?)?(Result|Summary|Evidence|Unblock|OpenIssues)(?:\*\*?)?\s*:\s*(.*)$/i.exec(trimmed);
      if (labelMatch) {
        const key = labelMatch[1].toLowerCase();
        const val = labelMatch[2].trim();
        if (key === 'result' || key === 'summary') {
          activeField = 'result';
          if (val) resultLines.push(val);
        } else if (key === 'evidence') {
          activeField = 'evidence';
          if (val && !/^none$/i.test(val)) {
            for (const part of val.split(/\s*\|\s*/).map((s) => s.trim()).filter(Boolean)) {
              evidenceItems.push(part);
            }
          }
        } else if (key === 'unblock') {
          activeField = 'unblock';
          if (val) unblockLines.push(val);
        } else if (key === 'openissues') {
          activeField = 'openIssues';
          if (val && !/^none$/i.test(val)) {
            for (const part of val.split(/\s*\|\s*/).map((s) => s.trim()).filter(Boolean)) {
              openIssueItems.push(part);
            }
          }
        }
        continue;
      }

      if (!trimmed) {
        if (activeField === 'evidence' || activeField === 'openIssues') activeField = null;
        continue;
      }
      if (activeField === 'result') {
        resultLines.push(trimmed);
      } else if (activeField === 'unblock') {
        unblockLines.push(trimmed);
      } else if (activeField === 'evidence' && /^[-*]\s+/.test(trimmed)) {
        const item = trimmed.replace(/^[-*]\s+/, '').trim();
        if (item) evidenceItems.push(item);
      }
    }

    const rawSummary = resultLines.join('\n').trim();
    if (!rawSummary) continue;

    const evidence = evidenceItems
      .slice(0, MAX_HANDOFF_EVIDENCE_ITEMS)
      .map((item) => clampText(item, MAX_HANDOFF_EVIDENCE_ITEM_CHARS));
    const openIssues = openIssueItems.slice(0, 8).map((item) => clampText(item, 240));
    const explicitUnblock = unblockLines.join(' ').trim();
    // Auto-fill unblock when Status: blocked omits an explicit Unblock: line in 3-line replies.
    const effectiveUnblock = explicitUnblock
      ? clampText(explicitUnblock, 400)
      : rawStatus === 'blocked'
        ? clampText(rawSummary, 400)
        : undefined;

    const normalized = normalizeSubmittedHandoff(
      {
        status: rawStatus,
        summary: truncateUtf8(rawSummary, MAX_HANDOFF_SUMMARY_BYTES, '...'),
        artifacts: [],
        evidence,
        ...(openIssues.length > 0 ? { openIssues } : {}),
        ...(effectiveUnblock ? { unblock: effectiveUnblock } : {}),
      },
      'structured_text',
      true,
    );
    if (normalized.ok) return normalized.handoff;
  }
  return undefined;
}

const HANDOFF_STATUS_ALIASES: Readonly<Record<string, HandoffStatus>> = {
  done: 'done',
  completed: 'done',
  complete: 'done',
  success: 'done',
  succeeded: 'done',
  ok: 'done',
  partial: 'partial',
  blocked: 'blocked',
  failed: 'failed',
  fail: 'failed',
  error: 'failed',
};

function repairJsonOutsideStrings(raw: string): string {
  let out = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === '/' && raw[i + 1] === '/') {
      while (i < raw.length && raw[i] !== '\n') i += 1;
      if (i < raw.length) out += '\n';
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < raw.length) {
        if (/\s/.test(raw[j])) {
          j += 1;
        } else if (raw[j] === '/' && raw[j + 1] === '/') {
          while (j < raw.length && raw[j] !== '\n') j += 1;
        } else {
          break;
        }
      }
      if (raw[j] === '}' || raw[j] === ']') continue;
    }
    out += ch;
  }
  return out;
}

function tryParseJsonRelaxed(raw: string): unknown {
  const cleaned = raw.replace(/^\uFEFF/, '').trim();
  if (!cleaned) return undefined;
  try {
    return JSON.parse(cleaned);
  } catch {
    // Recover common LLM JSON blemishes (// comments, trailing commas) outside string literals.
    const repaired = repairJsonOutsideStrings(cleaned);
    try {
      return JSON.parse(repaired);
    } catch {
      return undefined;
    }
  }
}

function coerceStringList(val: unknown, maxItems: number, maxChars: number): string[] {
  const items = Array.isArray(val)
    ? val.filter((item): item is string => typeof item === 'string')
    : typeof val === 'string'
      ? [val]
      : [];
  return items
    .map((item) => item.trim())
    .filter((item) => item.length > 0 && !/^(?:none|n\/a)$/i.test(item))
    .slice(0, maxItems)
    .map((item) => clampText(item, maxChars));
}

function extractHandoffFromObject(parsedJson: unknown, strict = false): HandoffEnvelope | undefined {
  if (!parsedJson || typeof parsedJson !== 'object' || Array.isArray(parsedJson)) return undefined;
  const raw = parsedJson as Record<string, unknown>;
  const statusKey = typeof raw.status === 'string' ? raw.status.trim().toLowerCase() : '';
  const mappedStatus = HANDOFF_STATUS_ALIASES[statusKey];
  if (!mappedStatus) return undefined;
  const hasHandoffSpecificKey =
    'artifacts' in raw || 'evidence' in raw || 'openIssues' in raw || 'unblock' in raw;
  const isCanonicalStatus = (HANDOFF_STATUSES as readonly string[]).includes(statusKey);
  if (strict && !isCanonicalStatus && !hasHandoffSpecificKey) return undefined;
  const rawSummary =
    typeof raw.summary === 'string' && raw.summary.trim()
      ? raw.summary.trim()
      : !strict && typeof raw.result === 'string' && raw.result.trim()
        ? raw.result.trim()
        : '';
  if (!rawSummary) return undefined;

  const rawArtifacts = Array.isArray(raw.artifacts) ? raw.artifacts : [];
  const artifacts: HandoffArtifact[] = [];
  for (const item of rawArtifacts.slice(0, MAX_HANDOFF_ARTIFACT_ITEMS)) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    const p = typeof obj.path === 'string' ? obj.path.trim() : '';
    const k = typeof obj.kind === 'string' ? obj.kind.trim().toLowerCase() : 'other';
    if (!p) continue;
    const kind = (HANDOFF_ARTIFACT_KINDS as readonly string[]).includes(k)
      ? (k as HandoffArtifact['kind'])
      : 'other';
    const note = typeof obj.note === 'string' && obj.note.trim() ? clampText(obj.note, 240) : undefined;
    artifacts.push({ path: clampText(p, 512), kind, ...(note ? { note } : {}) });
  }

  const evidence = coerceStringList(raw.evidence, MAX_HANDOFF_EVIDENCE_ITEMS, MAX_HANDOFF_EVIDENCE_ITEM_CHARS);
  const openIssues = coerceStringList(raw.openIssues, 8, 240);
  const unblockRaw =
    typeof raw.unblock === 'string' && raw.unblock.trim()
      ? clampText(raw.unblock, 400)
      : mappedStatus === 'blocked'
        ? clampText(rawSummary, 400)
        : undefined;

  const normalized = normalizeSubmittedHandoff(
    {
      status: mappedStatus,
      summary: truncateUtf8(rawSummary, MAX_HANDOFF_SUMMARY_BYTES, '...'),
      artifacts,
      evidence,
      ...(openIssues.length > 0 ? { openIssues } : {}),
      ...(unblockRaw ? { unblock: unblockRaw } : {}),
    },
    'structured_text',
  );
  return normalized.ok ? normalized.handoff : undefined;
}

function parseTrailingUnfencedJsonHandoff(rawOutput: string): HandoffEnvelope | undefined {
  const trimmed = rawOutput.trimEnd();
  if (!trimmed.endsWith('}')) return undefined;
  const searchStart = Math.max(0, trimmed.length - 12_288);
  let depth = 0;
  let inString = false;
  for (let i = trimmed.length - 1; i >= searchStart; i -= 1) {
    const ch = trimmed[i];
    if (ch === '"') {
      let backslashes = 0;
      while (i - 1 - backslashes >= searchStart && trimmed[i - 1 - backslashes] === '\\') {
        backslashes += 1;
      }
      if (backslashes % 2 === 0) inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === '}') {
      depth += 1;
    } else if (ch === '{') {
      depth -= 1;
      if (depth === 0) {
        return extractHandoffFromObject(tryParseJsonRelaxed(trimmed.slice(i)), true);
      }
    }
  }
  return undefined;
}

export function parseStructuredHandoffText(rawOutput: string): HandoffEnvelope | undefined {
  const tryFenceMatches = (regex: RegExp, strict: boolean): HandoffEnvelope | undefined => {
    const matches = Array.from(rawOutput.matchAll(regex));
    for (let idx = matches.length - 1; idx >= 0; idx -= 1) {
      const body = matches[idx]?.[2]?.trim();
      if (!body) continue;
      const extracted = extractHandoffFromObject(tryParseJsonRelaxed(body), strict);
      if (extracted) return extracted;
    }
    return undefined;
  };

  // 1. Explicit handoff fences (supports ``` or ~~~, zerogrok-handoff / zerogrok_handoff / handoff).
  const explicit = tryFenceMatches(
    /^[ \t]*(`{3,}|~{3,})[ \t]*(?:zerogrok[-_]handoff|handoff)\b[^\r\n]*\r?\n([\s\S]*?)\r?\n[ \t]*\1[ \t]*\r?$/gim,
    false,
  );
  if (explicit) return explicit;

  // 2. OpenBot 3-line text (`Status:` + `Result:` + optional `Evidence:` / `Unblock:`).
  const threeLine = parseThreeLineHandoffText(rawOutput);
  if (threeLine) return threeLine;

  // 3. Generic ```json / ~~~json fences strictly matching the handoff shape.
  const genericJson = tryFenceMatches(
    /^[ \t]*(`{3,}|~{3,})[ \t]*json\b[^\r\n]*\r?\n([\s\S]*?)\r?\n[ \t]*\1[ \t]*\r?$/gim,
    true,
  );
  if (genericJson) return genericJson;

  // 4. Unfenced trailing JSON object strictly matching the handoff shape.
  return parseTrailingUnfencedJsonHandoff(rawOutput);
}

export function mapRunStatusToHandoffStatus(runStatus: BotRunStatus): HandoffStatus {
  switch (runStatus) {
    case 'completed':
      return 'done';
    case 'denied':
      return 'blocked';
    case 'running':
      return 'partial';
    case 'failed':
    case 'timeout':
    case 'cancelled':
      return 'failed';
  }
}

export function buildFallbackHandoff(
  rawOutput: string,
  runStatus: BotRunStatus,
  errorText?: string,
): HandoffEnvelope {
  const status = mapRunStatusToHandoffStatus(runStatus);
  const clean = rawOutput.trim() || errorText?.trim() || `(no output, status=${runStatus})`;
  let summary: string;
  if (Buffer.byteLength(clean, 'utf8') <= MAX_HANDOFF_SUMMARY_BYTES) {
    summary = clean;
  } else {
    // Char budget sized so 3-byte CJK text stays under the byte cap; truncateUtf8 below is the hard guard.
    const marker = '\n...[omitted; use peer_read / includeFullOutput]...\n';
    summary = `${clean.slice(0, 1_200)}${marker}${clean.slice(-700)}`;
  }
  const unblock =
    (status === 'blocked' || status === 'failed') && errorText?.trim()
      ? clampText(errorText, 240)
      : undefined;
  return {
    status,
    summary: truncateUtf8(summary, MAX_HANDOFF_SUMMARY_BYTES, '...'),
    artifacts: [],
    evidence: [],
    ...(unblock ? { unblock } : {}),
    source: 'fallback_excerpt',
  };
}

export function recoverEmptyParentHandoff(children: readonly BotRunRecord[]): HandoffEnvelope | undefined {
  if (!children.length || !children.every((run) => run.status === 'completed')) return undefined;
  const summaryBudget = Math.floor(MAX_HANDOFF_SUMMARY_BYTES / children.length);
  const summary = children.map((run) => {
    const label = `${run.botId} (${run.runId})`;
    const detail = run.handoff?.summary || run.output.trim() || '(no child handoff)';
    return `${label}: ${truncateUtf8(detail, Math.max(0, summaryBudget - Buffer.byteLength(label) - 3), '')}`;
  }).join('\n');
  return {
    status: 'partial',
    source: 'fallback_excerpt',
    summary: truncateUtf8(summary, MAX_HANDOFF_SUMMARY_BYTES, '\n… see direct child runs for the remaining summaries'),
    artifacts: children.flatMap((run) => run.handoff?.artifacts ?? []).slice(0, MAX_HANDOFF_ARTIFACT_ITEMS),
    evidence: children.flatMap((run) => run.handoff?.evidence ?? []).slice(0, MAX_HANDOFF_EVIDENCE_ITEMS),
    openIssues: ['Parent adapter ended with [EMPTY_NATIVE_RESPONSE]; this partial handoff was recovered from completed direct children.'],
  };
}

export interface PeerWaitResultItemForCap {
  runId: string;
  botId: string;
  agent?: AgentType;
  modelProfileKey?: string;
  status: BotRunStatus;
  durationMs: number;
  alive?: boolean;
  idleMs?: number;
  lastProgress?: string;
  handoff?: HandoffEnvelope;
  failureReport?: FailureReport;
  outputRef?: RunOutputRef;
  evidenceOmitted?: string;
  error?: string;
  recoveredFromRunId?: string;
  slotId?: string;
  slotEpoch?: number;
  mergeStatus?: MergeStatus;
  diffPatchPath?: string;
  changedFiles?: string[];
}

export interface PeerWaitPayloadForCap {
  settled: boolean;
  summary: { total: number; running: number; completed: number; failed: number; blocked: number };
  results: PeerWaitResultItemForCap[];
}

// Keep peer_wait responses <= 8 KB UTF-8: preserve every node's status + summary first by trimming
// trailing evidence items with a peer_read hint, and only clamp summaries if summaries alone exceed budget.
export function capPeerWaitPayload(
  payload: PeerWaitPayloadForCap,
  maxBytes = PEER_RESULT_MAX_BYTES,
): PeerWaitPayloadForCap {
  const clonedResults: PeerWaitResultItemForCap[] = payload.results.map((item) => ({
    ...item,
    ...(item.handoff
      ? {
          handoff: {
            ...item.handoff,
            artifacts: [...item.handoff.artifacts],
            evidence: [...item.handoff.evidence],
            ...(item.handoff.openIssues ? { openIssues: [...item.handoff.openIssues] } : {}),
          },
        }
      : {}),
    ...(item.failureReport
      ? {
          failureReport: {
            ...item.failureReport,
            touchedFiles: [...item.failureReport.touchedFiles],
            recentActions: [...item.failureReport.recentActions],
          },
        }
      : {}),
    ...(item.changedFiles ? { changedFiles: [...item.changedFiles] } : {}),
  }));
  const candidate: PeerWaitPayloadForCap = { ...payload, results: clonedResults };
  const origEvidenceCounts = payload.results.map((r) => r.handoff?.evidence.length ?? 0);
  const measure = () => Buffer.byteLength(JSON.stringify(candidate), 'utf8');

  if (measure() <= maxBytes) return candidate;

  // Phase 1: Drop trailing evidence items round-robin across results with longest evidence lists first.
  while (measure() > maxBytes) {
    let targetIdx = -1;
    let maxLen = 0;
    for (let i = 0; i < clonedResults.length; i += 1) {
      const len = clonedResults[i].handoff?.evidence.length ?? 0;
      if (len > maxLen) {
        maxLen = len;
        targetIdx = i;
      }
    }
    if (targetIdx === -1) break;
    const item = clonedResults[targetIdx];
    item.handoff!.evidence.pop();
    const omittedCount = origEvidenceCounts[targetIdx] - item.handoff!.evidence.length;
    item.evidenceOmitted = `${omittedCount} trailing item(s) omitted; call peer_read with runId=${item.runId} for details`;
  }

  if (measure() <= maxBytes) return candidate;

  // Phase 2: Strip optional openIssues, artifact notes, failureReport verbose arrays, and trailing artifacts before touching summaries.
  for (const item of clonedResults) {
    if (measure() <= maxBytes) break;
    if (item.failureReport) {
      if (item.failureReport.tailExcerpt) delete item.failureReport.tailExcerpt;
      if (item.failureReport.recentActions.length > 0) item.failureReport.recentActions = [];
      if (item.failureReport.touchedFiles.length > 0) item.failureReport.touchedFiles = [];
    }
  }
  for (const item of clonedResults) {
    if (measure() <= maxBytes) break;
    if (item.changedFiles?.length) delete item.changedFiles;
    if (item.handoff?.openIssues) delete item.handoff.openIssues;
  }
  for (const item of clonedResults) {
    if (measure() <= maxBytes) break;
    if (item.handoff?.artifacts.length) {
      item.handoff.artifacts = item.handoff.artifacts.map(({ path: p, kind }) => ({ path: p, kind }));
    }
  }
  const origArtifactCounts = clonedResults.map((r) => r.handoff?.artifacts.length ?? 0);
  while (measure() > maxBytes) {
    let targetIdx = -1;
    let maxArts = 0;
    for (let i = 0; i < clonedResults.length; i += 1) {
      const len = clonedResults[i].handoff?.artifacts.length ?? 0;
      if (len > maxArts) {
        maxArts = len;
        targetIdx = i;
      }
    }
    if (targetIdx === -1) break;
    const item = clonedResults[targetIdx];
    item.handoff!.artifacts.pop();
    const omittedArts = origArtifactCounts[targetIdx] - item.handoff!.artifacts.length;
    const omittedEv = origEvidenceCounts[targetIdx] - (item.handoff!.evidence.length ?? 0);
    const parts: string[] = [];
    if (omittedEv > 0) parts.push(`${omittedEv} evidence item(s)`);
    if (omittedArts > 0) parts.push(`${omittedArts} artifact(s)`);
    item.evidenceOmitted = `${parts.join(' and ')} omitted; call peer_read with runId=${item.runId} for details`;
  }

  // Phase 3: Iteratively shrink the longest text fields until the serialized payload strictly fits <= maxBytes.
  type ShrinkableField = 'summary' | 'error' | 'unblock' | 'lastProgress' | 'evidenceOmitted' | 'frReason' | 'frTools';
  let guard = 0;
  while (measure() > maxBytes && guard < 512) {
    guard += 1;
    let bestIdx = -1;
    let bestField: ShrinkableField | null = null;
    let bestBytes = 0;

    for (let i = 0; i < clonedResults.length; i += 1) {
      const item = clonedResults[i];
      const candidates: Array<[ShrinkableField, string | undefined, number]> = [
        ['summary', item.handoff?.summary, 48],
        ['error', item.error, 32],
        ['unblock', item.handoff?.unblock, 32],
        ['lastProgress', item.lastProgress, 24],
        ['evidenceOmitted', item.evidenceOmitted, 24],
        ['frReason', item.failureReport?.reason, 32],
        ['frTools', item.failureReport?.toolSummary, 24],
      ];
      for (const [field, val, minKeep] of candidates) {
        if (!val) continue;
        const b = Buffer.byteLength(val, 'utf8');
        if (b > minKeep && b > bestBytes) {
          bestBytes = b;
          bestIdx = i;
          bestField = field;
        }
      }
    }
    if (bestIdx === -1 || !bestField) break;

    const target = clonedResults[bestIdx];
    const nextBudget = Math.max(24, Math.floor(bestBytes * 0.55));
    if (bestField === 'summary' && target.handoff) {
      target.handoff.summary = truncateUtf8(
        target.handoff.summary,
        nextBudget,
        ' ...[peer_read]',
      );
    } else if (bestField === 'unblock' && target.handoff?.unblock) {
      target.handoff.unblock = truncateUtf8(target.handoff.unblock, nextBudget, '...');
    } else if (bestField === 'error' && target.error) {
      target.error = truncateUtf8(target.error, nextBudget, '...');
    } else if (bestField === 'lastProgress' && target.lastProgress) {
      target.lastProgress = truncateUtf8(target.lastProgress, nextBudget, '...');
    } else if (bestField === 'evidenceOmitted' && target.evidenceOmitted) {
      delete target.evidenceOmitted;
    } else if (bestField === 'frReason' && target.failureReport) {
      target.failureReport.reason = truncateUtf8(target.failureReport.reason, nextBudget, '...');
    } else if (bestField === 'frTools' && target.failureReport?.toolSummary) {
      target.failureReport.toolSummary = truncateUtf8(target.failureReport.toolSummary, nextBudget, '...');
    }
  }

  // Phase 4: For multi-wave omitted-runIds calls (>=16 direct children), drop optional outputRef/error/unblock/failureReport metadata if needed; item.runId remains available for peer_read.
  for (const item of clonedResults) {
    if (measure() <= maxBytes) break;
    if (item.outputRef) delete item.outputRef;
    if (measure() <= maxBytes) break;
    if (item.error) item.error = truncateUtf8(item.error, 24, '...');
    if (item.handoff?.unblock) item.handoff.unblock = truncateUtf8(item.handoff.unblock, 24, '...');
    if (measure() <= maxBytes) break;
    if (item.failureReport) delete item.failureReport;
  }

  // Phase 5: Hard wire-cap enforcement for high fan-out waves (>=32 direct children).
  if (measure() > maxBytes) {
    for (const item of clonedResults) {
      if (measure() <= maxBytes) break;
      if (item.evidenceOmitted) delete item.evidenceOmitted;
      if (item.lastProgress) delete item.lastProgress;
      if (item.error) delete item.error;
      if (item.handoff) {
        if (item.handoff.unblock) delete item.handoff.unblock;
        if (item.handoff.summary && Buffer.byteLength(item.handoff.summary, 'utf8') > 16) {
          item.handoff.summary = truncateUtf8(item.handoff.summary, 16, '...');
        }
      }
    }
  }
  if (measure() > maxBytes) {
    for (let i = clonedResults.length - 1; i >= 0 && measure() > maxBytes; i -= 1) {
      if (clonedResults[i].handoff) {
        delete clonedResults[i].handoff;
      }
    }
  }
  while (measure() > maxBytes && clonedResults.length > 1) {
    clonedResults.pop();
  }
  return candidate;
}

const COMPACT_OUTPUT_PREVIEW_BYTES = 280;

export function compactRunForSummary(run: BotRunRecord): BotRunRecord {
  if (!run.handoff && !run.failureReport) return run;
  const outputBytes = Buffer.byteLength(run.output, 'utf8');
  if (!run.failureReport && run.handoff && outputBytes <= DEFAULT_SUMMARY_INLINE_BYTES && run.handoff.source === 'fallback_excerpt') {
    return run;
  }
  // Structured handoff / failureReport / outputRef are already attached on `run`; avoid duplicating them into `output`.
  const preview = run.handoff
    ? `[${run.handoff.status}] ${run.handoff.summary}`
    : run.output.trim() || (run.failureReport ? `[${run.failureReport.category}] ${run.failureReport.reason}` : '');
  return {
    ...run,
    output: truncateUtf8(preview, COMPACT_OUTPUT_PREVIEW_BYTES),
  };
}

const WRITE_TOOL_RE = /(?:write|edit|replace|apply_edits|apply_patch|file_change|notebook_edit)/i;
const QUOTA_ERROR_RE = /usage limit|quota|insufficient_quota|billing|rate limit|too many requests|\b429\b/i;
const AUTH_ERROR_RE = /not logged in|unauthenticated|login required|authentication required|run .*login|invalid api key|\bunauthorized\b|auth failed/i;
const PERM_DENIAL_RE = /permission check failed|user denied permission|was auto-denied|headless mode cannot prompt|permission denied|approval required|action (?:blocked|denied|rejected)/i;
const TRANSIENT_TRANSPORT_RE =
  /\b(?:econnreset|etimedout|eai_again|enotfound|econnrefused|epipe)\b|\b(?:http(?:\/\d(?:\.\d)?)?|status(?:\s*code)?|error|code|returned|response)\s*[:=]?\s*(?:502|503|504)\b|\b(?:502|503|504)\s+(?:bad gateway|service unavailable|gateway timeout)\b|socket hang up|stream disconnected|connection reset|overloaded_error|service unavailable|bad gateway|gateway timeout|unexpected eof/i;

export function isSameBotRecoverableCategory(category: FailureCategory): boolean {
  return (
    category === 'semantic_stall' ||
    category === 'transport_timeout' ||
    category === 'wall_timeout' ||
    category === 'thrash_detected' ||
    category === 'contract_gate_failed' ||
    category === 'worker_crash'
  );
}

export function classifyFailureCategory(input: {
  status: Exclude<BotRunStatus, 'running' | 'completed'>;
  errorText?: string;
  rawOutput?: string;
  stderr?: string;
  attemptEpoch?: number;
  maxEpochs?: number;
}): {
  category: FailureCategory;
  reason: string;
  recoverable: boolean;
  recommendedAction: FailureRecommendedAction;
} {
  const combined = [input.errorText, input.stderr, input.rawOutput]
    .filter((s): s is string => typeof s === 'string' && s.trim().length > 0)
    .join('\n');
  const stderrSnippet = input.stderr?.trim() ? clampText(input.stderr.trim(), 220) : '';
  const primaryErr = input.errorText?.trim() || '';
  const preferredReason =
    primaryErr && /^worker exited\b/i.test(primaryErr) && stderrSnippet && !primaryErr.includes(stderrSnippet)
      ? `${primaryErr} (${stderrSnippet})`
      : primaryErr || input.stderr?.trim() || input.rawOutput?.trim() || `Execution ended with status=${input.status}`;
  const rawReason = clampText(preferredReason, 400) || `Execution ended with status=${input.status}`;
  const lower = combined.toLowerCase();
  const epoch = input.attemptEpoch ?? 1;
  const maxEp = input.maxEpochs ?? 4;
  const hasEpochsLeft = epoch < maxEp;

  if (input.status === 'cancelled') {
    return {
      category: 'cancelled',
      reason: rawReason,
      recoverable: false,
      recommendedAction: 'escalate_to_user',
    };
  }
  if (lower.includes('scopeviolation') || lower.includes('scope_violation')) {
    return {
      category: 'scope_violation',
      reason: rawReason,
      recoverable: false,
      recommendedAction: 'revise_task_or_scope',
    };
  }
  if (lower.includes('forbiddenpattern') || lower.includes('forbidden_pattern')) {
    return {
      category: 'forbidden_pattern',
      reason: rawReason,
      recoverable: false,
      recommendedAction: 'revise_task_or_scope',
    };
  }
  if (
    lower.includes('tokenbudgetexceeded') ||
    lower.includes('token_budget_exceeded') ||
    lower.includes('token budget exceeded')
  ) {
    return {
      category: 'quota_or_rate_limit',
      reason: rawReason,
      recoverable: false,
      recommendedAction: 'escalate_to_user',
    };
  }
  if (
    lower.includes('contractgatefailed') ||
    lower.includes('contract_gate_failed') ||
    lower.includes('objective_gate_failed') ||
    lower.includes('objective gate')
  ) {
    return {
      category: 'contract_gate_failed',
      reason: rawReason,
      recoverable: hasEpochsLeft,
      recommendedAction: hasEpochsLeft ? 'revise_task_or_scope' : 'escalate_to_user',
    };
  }
  if (lower.includes('thrashdetected') || lower.includes('thrash_detected')) {
    return {
      category: 'thrash_detected',
      reason: rawReason,
      recoverable: hasEpochsLeft,
      recommendedAction: hasEpochsLeft ? 'revise_task_or_scope' : 'escalate_to_user',
    };
  }
  if (lower.includes('semanticstall') || lower.includes('semantic_stall')) {
    return {
      category: 'semantic_stall',
      reason: rawReason,
      recoverable: hasEpochsLeft,
      recommendedAction: hasEpochsLeft ? 'hot_swap_same_bot' : 'escalate_to_user',
    };
  }
  if (
    lower.includes('transporttimeout') ||
    lower.includes('transport_timeout') ||
    lower.includes('stalled with no stdout')
  ) {
    return {
      category: 'transport_timeout',
      reason: rawReason,
      recoverable: hasEpochsLeft,
      recommendedAction: hasEpochsLeft ? 'hot_swap_same_bot' : 'escalate_to_user',
    };
  }
  if (QUOTA_ERROR_RE.test(combined)) {
    return {
      category: 'quota_or_rate_limit',
      reason: rawReason,
      recoverable: false,
      recommendedAction: 'hot_swap_fallback_bot',
    };
  }
  if (AUTH_ERROR_RE.test(combined)) {
    return {
      category: 'auth_error',
      reason: rawReason,
      recoverable: false,
      recommendedAction: 'hot_swap_fallback_bot',
    };
  }
  if (input.status === 'denied' || PERM_DENIAL_RE.test(combined)) {
    return {
      category: 'permission_denied',
      reason: rawReason,
      recoverable: false,
      recommendedAction: 'escalate_to_user',
    };
  }
  if (lower.includes('escalation') || lower.includes('stale_fencing_token') || lower.includes('exhausted maxepochs')) {
    return {
      category: 'unknown',
      reason: rawReason,
      recoverable: false,
      recommendedAction: 'escalate_to_user',
    };
  }
  if (input.status === 'timeout' || lower.includes('timed out')) {
    return {
      category: 'wall_timeout',
      reason: rawReason,
      recoverable: hasEpochsLeft,
      recommendedAction: hasEpochsLeft ? 'hot_swap_same_bot' : 'escalate_to_user',
    };
  }
  if (TRANSIENT_TRANSPORT_RE.test(combined)) {
    return {
      category: 'transport_timeout',
      reason: rawReason,
      recoverable: hasEpochsLeft,
      recommendedAction: hasEpochsLeft ? 'hot_swap_same_bot' : 'escalate_to_user',
    };
  }
  return {
    category: 'worker_crash',
    reason: rawReason,
    recoverable: hasEpochsLeft,
    recommendedAction: hasEpochsLeft ? (epoch >= 2 ? 'revise_task_or_scope' : 'hot_swap_same_bot') : 'escalate_to_user',
  };
}

function extractTouchedFilePathsFromEvents(events: readonly RunStreamEvent[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const ev of events) {
    if ((ev.kind !== 'tool_start' && ev.kind !== 'tool_end') || !ev.toolName || !WRITE_TOOL_RE.test(ev.toolName)) {
      continue;
    }
    const text = ev.text || '';
    const matches = text.match(/(?:[A-Za-z]:)?(?:\/|\.{1,2}\/)?[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.[A-Za-z0-9]{1,12}/g);
    if (!matches) continue;
    for (const candidate of matches) {
      const clean = candidate.replace(/[.,;:]+$/, '');
      if (!clean || clean.length > 512 || seen.has(clean)) continue;
      seen.add(clean);
      out.push(clean);
      if (out.length >= 12) return out;
    }
  }
  return out;
}

function extractRecentActionsFromEvents(events: readonly RunStreamEvent[], fallbackProgress?: string): string[] {
  const actions: string[] = [];
  for (let i = events.length - 1; i >= 0 && actions.length < 5; i -= 1) {
    const ev = events[i];
    if (ev.kind !== 'tool_end' && ev.kind !== 'tool_start' && ev.kind !== 'error' && ev.kind !== 'handoff') {
      continue;
    }
    const prefix = ev.toolName ? `${ev.kind}:${ev.toolName}` : ev.kind;
    const item = clampText(`${prefix}: ${ev.text || ''}`, 240);
    if (item && !actions.includes(item)) {
      actions.unshift(item);
    }
  }
  if (actions.length === 0 && fallbackProgress?.trim()) {
    actions.push(clampText(fallbackProgress.trim(), 240));
  }
  return actions.slice(0, 5);
}

export function buildFailureReport(input: {
  status: Exclude<BotRunStatus, 'running' | 'completed'>;
  errorText?: string;
  rawOutput?: string;
  stderr?: string;
  telemetry?: RunTelemetry;
  events?: readonly RunStreamEvent[];
  lastProgress?: string;
  attemptEpoch?: number;
  maxEpochs?: number;
}): FailureReport {
  const classified = classifyFailureCategory(input);
  const stepsCompleted = input.telemetry?.steps?.value ?? 0;
  const tools = input.telemetry?.tools ?? [];
  const toolCallsTotal = input.telemetry?.totalToolCalls ?? 0;
  const topTools = [...tools]
    .sort((a, b) => b.count - a.count)
    .slice(0, 5)
    .map((t) => `${t.name}x${t.count}${t.errors > 0 ? `(${t.errors}err)` : ''}`)
    .join(', ');
  const toolSummary = topTools ? clampText(topTools, 240) : undefined;
  const touchedFiles = extractTouchedFilePathsFromEvents(input.events ?? []);
  const recentActions = extractRecentActionsFromEvents(input.events ?? [], input.lastProgress);
  const tailSource = (input.stderr?.trim() || input.rawOutput?.trim() || '').trim();
  const tailExcerpt = tailSource
    ? clampText(tailSource.length > 400 ? tailSource.slice(-400) : tailSource, 400)
    : undefined;

  return {
    category: classified.category,
    reason: classified.reason,
    recoverable: classified.recoverable,
    ...(input.attemptEpoch !== undefined ? { attemptEpoch: input.attemptEpoch } : {}),
    ...(input.maxEpochs !== undefined ? { maxEpochs: input.maxEpochs } : {}),
    stepsCompleted,
    toolCallsTotal,
    ...(toolSummary ? { toolSummary } : {}),
    touchedFiles,
    recentActions,
    ...(tailExcerpt ? { tailExcerpt } : {}),
    recommendedAction: classified.recommendedAction,
  };
}

const PRIOR_RECOVERY_BLOCK_RE =
  /\n*\[Prior Attempt Recovery Context\][\s\S]*?\[\/Prior Attempt Recovery Context\]\n*/g;

export function stripPriorAttemptRecoveryContext(context?: string): string | undefined {
  if (!context) return undefined;
  const cleaned = context.replace(PRIOR_RECOVERY_BLOCK_RE, '\n\n').replace(/\n{3,}/g, '\n\n').trim();
  return cleaned || undefined;
}

export interface RecoveryLinkedChildSummary {
  runId: string;
  slotId?: string;
  botId: string;
  botName?: string;
  status: string;
  summary?: string;
}

export function buildPriorAttemptRecoveryContext(input: {
  sourceRunId: string;
  sourceBotId: string;
  sourceEpoch?: number;
  isolationMode?: IsolationMode;
  report?: FailureReport;
  progressSummary?: string;
  inheritedSandbox?: boolean;
  inheritedChangedFiles?: readonly string[];
  linkedChildren?: readonly RecoveryLinkedChildSummary[];
}): string {
  const r = input.report;
  const lines = [
    '[Prior Attempt Recovery Context]',
    `Previous attempt: runId=${input.sourceRunId} bot=${input.sourceBotId} epoch=${input.sourceEpoch ?? r?.attemptEpoch ?? 1}`,
  ];
  if (r) {
    lines.push(`Failure category=${r.category} | recommended=${r.recommendedAction} | reason=${r.reason}`);
    lines.push(
      `Completed progress: ${r.stepsCompleted} step(s), ${r.toolCallsTotal} tool call(s)${r.toolSummary ? ` (${r.toolSummary})` : ''}.`,
    );
  }
  if (input.progressSummary?.trim()) {
    lines.push(`Coordinator / Parent Progress Summary: ${clampText(input.progressSummary, 1_500)}`);
  }
  const changed = input.inheritedChangedFiles?.length
    ? input.inheritedChangedFiles
    : (r?.touchedFiles ?? []);
  if (changed.length > 0) {
    lines.push(
      input.inheritedSandbox
        ? `Inherited sandbox changes from prior attempt: ${changed.slice(0, 30).join(', ')}`
        : `Touched files in prior attempt: ${changed.slice(0, 30).join(', ')}`,
    );
  }
  if (r && r.recentActions.length > 0) {
    lines.push(`Recent actions before failure: ${r.recentActions.join(' -> ')}`);
  }
  if (r?.tailExcerpt && !r.reason.includes(r.tailExcerpt)) {
    lines.push(`Last stderr/output tail: ${clampText(r.tailExcerpt, 240)}`);
  }
  if (input.linkedChildren && input.linkedChildren.length > 0) {
    lines.push(
      'Re-linked downstream child runs (now owned by this resumed run; inspect/wait/hot-swap via peer tools or $ZEROGROK_PEER_CLI wait/read/hot-swap):',
    );
    for (const child of input.linkedChildren.slice(0, 10)) {
      const slotPart = child.slotId ? ` slotId=${child.slotId}` : '';
      const namePart = child.botName ? ` (${child.botName})` : '';
      const summaryPart = child.summary ? ` | ${clampText(child.summary, 200)}` : '';
      lines.push(`- runId=${child.runId}${slotPart} bot=${child.botId}${namePart} status=${child.status}${summaryPart}`);
    }
  }
  if (input.inheritedSandbox) {
    lines.push('Note: CoW sandbox ALREADY INHERITS uncommitted edits from the prior attempt; inspect cwd diff and continue.');
  } else if (input.isolationMode === 'cow') {
    lines.push('Note: Prior CoW edits were not carried over; inspect cwd first and avoid repeating the failing step.');
  } else {
    lines.push('Note: Inspect cwd first to reuse existing progress and avoid repeating the failing step.');
  }
  lines.push('[/Prior Attempt Recovery Context]');
  return truncateUtf8(lines.join('\n'), 4_000);
}

export function resolveRunOutputPath(dataDir: string, runId: string): string {
  const trimmed = runId.trim();
  if (!SAFE_RUN_ID_REGEX.test(trimmed)) {
    throw new Error(`Invalid runId "${runId}"`);
  }
  return path.join(dataDir, RUN_OUTPUTS_DIR, `${trimmed}.txt`);
}

export async function persistRunOutput(
  dataDir: string,
  runId: string,
  rawOutput: string,
): Promise<RunOutputRef> {
  const dir = path.join(dataDir, RUN_OUTPUTS_DIR);
  await mkdir(dir, { recursive: true });
  const targetPath = resolveRunOutputPath(dataDir, runId);
  const tmpPath = path.join(dir, `.${runId}.${process.pid}.${crypto.randomUUID().slice(0, 8)}.tmp`);
  try {
    await writeFile(tmpPath, rawOutput, { encoding: 'utf8', mode: 0o600 });
    await rename(tmpPath, targetPath);
  } catch (err) {
    await unlink(tmpPath).catch(() => {});
    throw err;
  }
  const bytes = Buffer.byteLength(rawOutput, 'utf8');
  return {
    runId,
    path: targetPath,
    bytes,
    truncated: bytes > DEFAULT_SUMMARY_INLINE_BYTES,
  };
}

export async function readFullRunOutput(dataDir: string, runId: string): Promise<string | undefined> {
  try {
    const targetPath = resolveRunOutputPath(dataDir, runId);
    return await readFile(targetPath, 'utf8');
  } catch {
    return undefined;
  }
}

export async function readRunOutputSlice(
  dataDir: string,
  runId: string,
  offset = 0,
  limit = DEFAULT_READ_LIMIT,
  fallbackText?: string,
): Promise<{
  runId: string;
  offset: number;
  nextOffset: number | null;
  totalChars: number;
  totalBytes: number;
  text: string;
}> {
  const safeOffset = Number.isInteger(offset) && offset >= 0 ? offset : 0;
  const safeLimit = Number.isInteger(limit)
    ? Math.max(1, Math.min(MAX_READ_LIMIT, limit))
    : DEFAULT_READ_LIMIT;

  let content: string | undefined;
  let totalBytes = 0;
  try {
    const targetPath = resolveRunOutputPath(dataDir, runId);
    const info = await stat(targetPath);
    totalBytes = info.size;
    content = await readFile(targetPath, 'utf8');
  } catch {
    if (fallbackText !== undefined) {
      content = fallbackText;
      totalBytes = Buffer.byteLength(fallbackText, 'utf8');
    }
  }

  if (content === undefined) {
    throw new Error(`Output for run "${runId}" was not found`);
  }

  const totalChars = content.length;
  const start = Math.min(safeOffset, totalChars);
  const end = Math.min(totalChars, start + safeLimit);
  const text = content.slice(start, end);
  const nextOffset = end < totalChars ? end : null;

  return {
    runId,
    offset: start,
    nextOffset,
    totalChars,
    totalBytes,
    text,
  };
}
