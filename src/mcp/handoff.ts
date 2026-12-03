import crypto from 'node:crypto';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import {
  HANDOFF_ARTIFACT_KINDS,
  HANDOFF_STATUSES,
  type BotRunRecord,
  type BotRunStatus,
  type HandoffArtifact,
  type HandoffEnvelope,
  type HandoffStatus,
  type IsolationMode,
  type RunOutputRef,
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

const SAFE_RUN_ID_REGEX = /^[a-zA-Z0-9._-]+$/;
const RUN_OUTPUTS_DIR = 'run-outputs';
export const PEER_RESULT_MAX_BYTES = 8_192;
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
    'Running inside ZeroGrok child session (ZEROGROK_CHILD_RUN=1). Execute only your assigned role and targeted verification; unless [Task] explicitly asks for them, skip global startup Lmemory lookups (lmemory_status / lmemory_ask), develop-closed-loop requirements gating / dual-reader review, and automatic multi-round self /code-review. Batch independent read/search calls to minimize round-trips.',
    'Run non-interactively: never invoke user-question tools (such as ask_question); make reversible engineering choices autonomously and state them in summary, and submit status="blocked" with a concrete unblock action only for missing product decisions or unauthorized irreversible operations.',
    'Report pre-existing unrelated base failures in openIssues in one line without widening scope, and never run git commit, git push, branch switches, or deployments unless explicitly authorized in [Task].',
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
    ? 'Delegate subtasks directly via peer tools without passing full raw logs.'
    : 'Focus only on your assigned task.';
  if (mode === 'mcp') {
    return [
      '[ZeroGrok Handoff Contract]',
      peerLine,
      'Before your final reply, call submit_handoff with { status: "done"|"partial"|"blocked"|"failed", summary (<=6 KB UTF-8, about 2000 Chinese chars; concise outcomes/decisions, no raw logs; put long deliverables in files and list them as artifacts), artifacts, evidence, openIssues?, unblock? (required when blocked) }. Once submit_handoff returns accepted=true, end your turn immediately with one short sentence without repeating the summary.',
    ].join('\n');
  }
  return [
    '[ZeroGrok Handoff Contract]',
    peerLine,
    'End your final reply with a ```zerogrok-handoff JSON block: {"status":"done"|"partial"|"blocked"|"failed","summary":"<=6 KB UTF-8","artifacts":[{"path":"...","kind":"file|screenshot|report|diff|other"}],"evidence":["..."],"openIssues":[],"unblock":"required when blocked"}.',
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

export function parseStructuredHandoffText(rawOutput: string): HandoffEnvelope | undefined {
  const matches = Array.from(rawOutput.matchAll(/```zerogrok-handoff\s*\r?\n([\s\S]*?)\r?\n```/gi));
  if (matches.length > 0) {
    const lastBody = matches[matches.length - 1]?.[1]?.trim();
    if (lastBody) {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(lastBody);
      } catch {
        parsedJson = undefined;
      }
      if (parsedJson && typeof parsedJson === 'object' && !Array.isArray(parsedJson)) {
        const raw = parsedJson as Record<string, unknown>;
        const rawSummary = typeof raw.summary === 'string' ? raw.summary.trim() : '';
        if (rawSummary) {
          const rawArtifacts = Array.isArray(raw.artifacts) ? raw.artifacts : [];
          const artifacts: HandoffArtifact[] = [];
          for (const item of rawArtifacts.slice(0, 16)) {
            if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
            const obj = item as Record<string, unknown>;
            const p = typeof obj.path === 'string' ? obj.path.trim() : '';
            const k = typeof obj.kind === 'string' ? obj.kind.trim() : 'other';
            if (!p) continue;
            const kind = (HANDOFF_ARTIFACT_KINDS as readonly string[]).includes(k)
              ? (k as HandoffArtifact['kind'])
              : 'other';
            const note = typeof obj.note === 'string' && obj.note.trim() ? clampText(obj.note, 240) : undefined;
            artifacts.push({ path: clampText(p, 512), kind, ...(note ? { note } : {}) });
          }

          const rawEvidence = Array.isArray(raw.evidence) ? raw.evidence : [];
          const evidence = rawEvidence
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            .slice(0, MAX_HANDOFF_EVIDENCE_ITEMS)
            .map((item) => clampText(item, MAX_HANDOFF_EVIDENCE_ITEM_CHARS));

          const rawOpenIssues = Array.isArray(raw.openIssues) ? raw.openIssues : [];
          const openIssues = rawOpenIssues
            .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            .slice(0, 8)
            .map((item) => clampText(item, 240));

          const rawStatus = typeof raw.status === 'string' ? raw.status.trim() : '';
          const unblockRaw =
            typeof raw.unblock === 'string' && raw.unblock.trim()
              ? clampText(raw.unblock, 400)
              : rawStatus === 'blocked'
                ? clampText(rawSummary, 400)
                : undefined;

          const normalized = normalizeSubmittedHandoff(
            {
              status: raw.status,
              summary: truncateUtf8(rawSummary, MAX_HANDOFF_SUMMARY_BYTES, '...'),
              artifacts,
              evidence,
              ...(openIssues.length > 0 ? { openIssues } : {}),
              ...(unblockRaw ? { unblock: unblockRaw } : {}),
            },
            'structured_text',
          );
          if (normalized.ok) return normalized.handoff;
        }
      }
    }
  }
  return parseThreeLineHandoffText(rawOutput);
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

export function formatHandoffForPeer(params: {
  botId: string;
  runId: string;
  status: BotRunStatus;
  durationMs: number;
  handoff: HandoffEnvelope;
  outputRef?: RunOutputRef;
  readHint: string;
}): string {
  const { handoff, runId } = params;
  const evidence = handoff.evidence;
  const render = (kept: number): string => {
    const lines: string[] = [
      `[ZeroGrok Peer Result] bot=${params.botId} status=${params.status} handoff_status=${handoff.status} runId=${runId} durationMs=${params.durationMs}`,
      `Summary: ${handoff.summary}`,
    ];
    if (handoff.artifacts.length > 0) {
      lines.push(
        `Artifacts: ${handoff.artifacts
          .map((a) => `${a.kind}:${a.path}${a.note ? ` (${a.note})` : ''}`)
          .join('; ')}`,
      );
    }
    if (kept > 0) {
      lines.push(`Evidence: ${evidence.slice(0, kept).join(' | ')}`);
    }
    if (kept < evidence.length) {
      lines.push(`EvidenceOmitted: ${evidence.length - kept} trailing item(s); call peer_read with runId=${runId} for details`);
    }
    if (handoff.openIssues && handoff.openIssues.length > 0) {
      lines.push(`OpenIssues: ${handoff.openIssues.join(' | ')}`);
    }
    if (handoff.unblock) {
      lines.push(`Unblock: ${handoff.unblock}`);
    }
    if (params.outputRef) {
      lines.push(`DetailRef: runId=${runId} bytes=${params.outputRef.bytes} | ${params.readHint}`);
    }
    return lines.join('\n');
  };
  // Status + summary are kept whole; evidence is dropped from the tail first.
  let kept = evidence.length;
  let text = render(kept);
  while (kept > 0 && Buffer.byteLength(text, 'utf8') > PEER_RESULT_MAX_BYTES) {
    text = render(--kept);
  }
  return truncateUtf8(text, PEER_RESULT_MAX_BYTES, `\n...[truncated; call peer_read with runId=${runId}]`);
}

export interface PeerWaitResultItemForCap {
  runId: string;
  botId: string;
  status: BotRunStatus;
  durationMs: number;
  alive?: boolean;
  idleMs?: number;
  lastProgress?: string;
  handoff?: HandoffEnvelope;
  outputRef?: RunOutputRef;
  evidenceOmitted?: string;
  error?: string;
  recoveredFromRunId?: string;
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

  // Phase 2: Strip optional openIssues, artifact notes, and trailing artifacts before touching summaries.
  for (const item of clonedResults) {
    if (measure() <= maxBytes) break;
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
  type ShrinkableField = 'summary' | 'error' | 'unblock' | 'lastProgress' | 'evidenceOmitted';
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
    }
  }

  // Phase 4: For multi-wave omitted-runIds calls (>=16 direct children), drop optional outputRef/error/unblock metadata if needed; item.runId remains available for peer_read.
  for (const item of clonedResults) {
    if (measure() <= maxBytes) break;
    if (item.outputRef) delete item.outputRef;
    if (measure() <= maxBytes) break;
    if (item.error) item.error = truncateUtf8(item.error, 24, '...');
    if (item.handoff?.unblock) item.handoff.unblock = truncateUtf8(item.handoff.unblock, 24, '...');
  }
  return candidate;
}

export function compactRunForSummary(run: BotRunRecord): BotRunRecord {
  if (!run.handoff) return run;
  const outputBytes = Buffer.byteLength(run.output, 'utf8');
  if (outputBytes <= DEFAULT_SUMMARY_INLINE_BYTES && run.handoff.source === 'fallback_excerpt') {
    return run;
  }
  const parts = [`[${run.handoff.status}] ${run.handoff.summary}`];
  if (run.handoff.artifacts.length > 0) {
    parts.push(
      `Artifacts: ${run.handoff.artifacts.map((a) => `${a.kind}:${a.path}`).join(', ')}`,
    );
  }
  if (run.handoff.evidence.length > 0) {
    parts.push(`Evidence: ${run.handoff.evidence.join(' | ')}`);
  }
  if (run.handoff.unblock) {
    parts.push(`Unblock: ${run.handoff.unblock}`);
  }
  if (run.outputRef) {
    parts.push(
      `(Full output: ${run.outputRef.bytes} bytes; pass includeFullOutput=true or call peer_read/peer read for runId=${run.runId})`,
    );
  }
  return {
    ...run,
    output: truncateUtf8(parts.join('\n'), DEFAULT_SUMMARY_INLINE_BYTES),
  };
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
