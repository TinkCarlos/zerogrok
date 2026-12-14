import { appendFile, mkdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { stripAnsi } from '../adapters/interface.ts';
import type {
  AgentType,
  BotRunStatus,
  HandoffEnvelope,
  RunStepCount,
  RunStreamEvent,
  RunStreamEventKind,
  RunTelemetry,
  RunTokenUsage,
  RunToolUsage,
} from '../shared/types.ts';
import { truncateUtf8 } from '../shared/validation.ts';

const SAFE_RUN_ID_REGEX = /^[a-zA-Z0-9._-]+$/;
const RUN_EVENTS_DIR = 'run-events';
const MAX_RING_EVENTS = 400;
const MAX_EVENT_TEXT_CHARS = 1_400;
const MAX_TASK_TEXT_CHARS = 600;
const MAX_TOOL_COUNT = 24;
const MAX_RUN_EVENTS_FILE_BYTES = 512 * 1024;
const DELTA_EMIT_INTERVAL_MS = 350;
const DELTA_EMIT_MIN_CHARS = 64;

function isRecord(val: unknown): val is Record<string, unknown> {
  return val !== null && typeof val === 'object' && !Array.isArray(val);
}

function asNonNegNumber(val: unknown): number | undefined {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : undefined;
}

function clipText(raw: string, maxChars = MAX_EVENT_TEXT_CHARS): string {
  const clean = stripAnsi(raw).replace(/\r\n/g, '\n').trim();
  if (!clean) return '';
  return clean.length <= maxChars ? clean : `${clean.slice(0, maxChars - 3)}...`;
}

// Do not scan past a second '[' for a diagnostic code: repeated open brackets would rescan the line.
const TOOL_ERROR_LINE_REGEX = /(?:^|\b)(?:error(?:\[E\d+\])?:|\w*error(?:\s*\[[^\[\]]+\])?:|fatal:|panic(?:ked)?|failed|failure|exception|traceback|assertion\b|exit(?:ed)?(?:\s+with)?\s+code\s+[1-9]\d*|command\s+exited\s+with\s+code|no\s+such\s+file|enoent|eacces|eperm|cannot\s+find|could\s+not\s+find|not\s+found|permission\s+denied|denied|timed?\s*out)/i;

function maskZeroErrorCounts(line: string): string {
  return line.replace(/\b(?:0\s+(?:failed|errors?|failures?)|(?:failed|fail|errors?)\s*(?:[:=]\s*)?0)\b/gi,
    (match) => ' '.repeat(match.length));
}

function isToolErrorLine(line: string): boolean {
  return TOOL_ERROR_LINE_REGEX.test(maskZeroErrorCounts(line));
}

function clipToolErrorText(raw: string, maxChars = 200): string {
  const clean = stripAnsi(raw).replace(/\r\n/g, '\n').trim();
  if (!clean || clean.length <= maxChars) return clean;
  if (maxChars <= 6) return clean.slice(0, maxChars);

  if (!clean.includes('\n')) {
    const matchIndex = maskZeroErrorCounts(clean).search(TOOL_ERROR_LINE_REGEX);
    if (matchIndex >= 0 && matchIndex <= 40) return `${clean.slice(0, maxChars - 3)}...`;
    if (matchIndex > 40) {
      const start = matchIndex - 20;
      const end = start + maxChars - 3;
      return end >= clean.length ? `...${clean.slice(start)}` : `...${clean.slice(start, end - 3)}...`;
    }
  } else {
    const lines = clean.split('\n').map((line) => line.trim()).filter(Boolean);
    const matched: string[] = [];
    let firstMatchIdx = -1;
    for (const [idx, line] of lines.entries()) {
      if (line === matched.at(-1) || !isToolErrorLine(line)) continue;
      if (firstMatchIdx === -1) firstMatchIdx = idx;
      matched.push(line);
    }

    if (matched.length > 0) {
      const prefix = firstMatchIdx > 0 ? '... ' : '';
      const budget = maxChars - prefix.length;
      const joined = matched.join('\n');
      if (joined.length <= budget) return `${prefix}${joined}`;
      if (matched.length === 1) return `${prefix}${joined.slice(0, budget)}`;

      const lastLine = matched[matched.length - 1];
      const headBudget = budget - Math.min(lastLine.length, Math.floor(budget * 0.45)) - 1;
      let head = matched[0].slice(0, headBudget);
      for (let i = 1; i < matched.length - 1; i++) {
        if (head.length + 1 + matched[i].length > headBudget) break;
        head += `\n${matched[i]}`;
      }
      return `${prefix}${head}\n${lastLine.slice(0, budget - head.length - 1)}`;
    }
  }

  return `...${clean.slice(-(maxChars - 3)).trimStart()}`;
}

function singleLineText(raw: string): string {
  return stripAnsi(raw).replace(/\s+/g, ' ').trim();
}

function compactPath(raw: string): string {
  const trimmed = raw.trim();
  const isAbs = trimmed.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(trimmed);
  if (!isAbs || trimmed.length <= 84) return trimmed;
  const parts = trimmed.split(/[\\/]+/).filter(Boolean);
  return parts.length > 3 ? `…/${parts.slice(-3).join('/')}` : trimmed;
}

function firstNonEmptyString(obj: Record<string, unknown>, keys: readonly string[]): string | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'string') {
      const clean = singleLineText(val);
      if (clean) return clean;
    }
  }
  return undefined;
}

function firstFiniteNumber(obj: Record<string, unknown>, keys: readonly string[]): number | undefined {
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === 'number' && Number.isFinite(val)) return val;
  }
  return undefined;
}

function finalizeToolSummary(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const collapsed = singleLineText(raw);
  if (!collapsed) return undefined;
  return clipText(collapsed, 260) || undefined;
}

export function summarizeToolAction(
  toolName: string,
  input: unknown,
  extra?: { title?: string },
): string | undefined {
  const rawTitle = extra?.title ? singleLineText(extra.title) : '';
  const distinctTitle =
    rawTitle && rawTitle.toLowerCase() !== singleLineText(toolName).toLowerCase() ? rawTitle : undefined;

  let obj: Record<string, unknown> | undefined;
  if (typeof input === 'string') {
    const clean = singleLineText(input);
    if (!clean) return finalizeToolSummary(distinctTitle);
    if (clean.startsWith('{')) {
      try {
        const parsed = JSON.parse(clean) as unknown;
        if (isRecord(parsed)) obj = parsed;
      } catch {
        return finalizeToolSummary(clipText(clean, 220));
      }
    }
    if (!obj) {
      return finalizeToolSummary(clipText(clean, 220));
    }
  } else if (isRecord(input)) {
    obj = input;
  } else {
    return finalizeToolSummary(distinctTitle);
  }

  const summaryHint = firstNonEmptyString(obj, ['toolSummary', 'summary', 'description', 'intent']);

  // 1. Command execution
  const rawCmd = firstNonEmptyString(obj, ['CommandLine', 'command', 'cmd']);
  if (rawCmd) {
    const cmd = clipText(rawCmd, 200);
    if (summaryHint && summaryHint.toLowerCase() !== cmd.toLowerCase()) {
      return finalizeToolSummary(clipText(`${summaryHint}: ${cmd}`, 240));
    }
    return finalizeToolSummary(cmd);
  }

  // 2. Peer / subagent delegation
  const delegateTarget = firstNonEmptyString(obj, ['botId', 'Role', 'role']);
  const delegateTask = firstNonEmptyString(obj, ['task', 'Prompt', 'prompt']);
  if (delegateTarget && delegateTask) {
    return finalizeToolSummary(`[${delegateTarget}] ${clipText(delegateTask, 180)}`);
  }

  // 3. Batch / search queries
  if (Array.isArray(obj.queries)) {
    const patterns: string[] = [];
    for (const q of obj.queries) {
      if (typeof q === 'string') {
        const clean = singleLineText(q);
        if (clean) patterns.push(clean);
      } else if (isRecord(q)) {
        const pat = firstNonEmptyString(q, ['pattern', 'query', 'Query']);
        if (pat) patterns.push(pat);
      }
    }
    if (patterns.length > 0) {
      const shown = patterns.slice(0, 3).map((p) => clipText(p, 60)).join(', ');
      const more = patterns.length > 3 ? ` +${patterns.length - 3}` : '';
      const combined = summaryHint && summaryHint.toLowerCase() !== shown.toLowerCase()
        ? `${summaryHint}: ${shown}${more}`
        : `${shown}${more}`;
      return finalizeToolSummary(combined);
    }
  }

  const queryPattern = firstNonEmptyString(obj, ['pattern', 'query', 'Query']);
  if (queryPattern) {
    const searchLoc = firstNonEmptyString(obj, ['path', 'SearchPath']);
    const searchGlob = firstNonEmptyString(obj, ['glob']);
    const clippedQuery = clipText(queryPattern, 120);
    if (searchLoc && searchGlob) {
      return finalizeToolSummary(`${clippedQuery} in ${compactPath(searchLoc)} (${searchGlob})`);
    }
    if (searchLoc || searchGlob) {
      return finalizeToolSummary(`${clippedQuery} in ${compactPath((searchLoc ?? searchGlob)!)}`);
    }
    return finalizeToolSummary(clippedQuery);
  }

  // 4. File changes array
  if (Array.isArray(obj.changes)) {
    const changedPaths: string[] = [];
    for (const c of obj.changes) {
      if (!isRecord(c)) continue;
      const p = firstNonEmptyString(c, ['path', 'Path', 'filePath', 'file_path']);
      if (p) changedPaths.push(compactPath(p));
    }
    if (changedPaths.length > 0) {
      const shown = changedPaths.slice(0, 3).join(', ');
      const more = changedPaths.length > 3 ? ` +${changedPaths.length - 3}` : '';
      return finalizeToolSummary(`${shown}${more}`);
    }
  }

  // 5. File operations
  const filePath = firstNonEmptyString(obj, ['Path', 'path', 'file_path', 'filePath', 'TargetFile', 'AbsolutePath']);
  if (filePath) {
    const compact = compactPath(filePath);
    const startLine = firstFiniteNumber(obj, ['StartLine', 'startLine', 'start_line']);
    const endLine = firstFiniteNumber(obj, ['EndLine', 'endLine', 'end_line']);
    if (startLine !== undefined && endLine !== undefined) {
      return finalizeToolSummary(`${compact} (L${startLine}-L${endLine})`);
    }
    if (startLine !== undefined) {
      return finalizeToolSummary(`${compact} (L${startLine}+)`);
    }
    const offset = firstFiniteNumber(obj, ['offset']);
    const limit = firstFiniteNumber(obj, ['limit']);
    if (offset !== undefined && limit !== undefined) {
      return finalizeToolSummary(`${compact} (offset ${offset}, limit ${limit})`);
    }
    if (offset !== undefined) {
      return finalizeToolSummary(`${compact} (offset ${offset})`);
    }
    if (limit !== undefined) {
      return finalizeToolSummary(`${compact} (limit ${limit})`);
    }
    return finalizeToolSummary(compact);
  }

  // 6. Summary hint or title fallback before generic key=val pairs
  if (summaryHint) {
    return finalizeToolSummary(summaryHint);
  }
  if (distinctTitle) {
    return finalizeToolSummary(distinctTitle);
  }

  // 7. Generic fallback: up to 3 scalar key=val pairs
  const pairs: string[] = [];
  for (const [k, v] of Object.entries(obj)) {
    if (pairs.length >= 3) break;
    if (typeof v === 'string') {
      const clean = singleLineText(v);
      if (clean) pairs.push(`${k}=${clipText(clean, 60)}`);
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      pairs.push(`${k}=${v}`);
    } else if (typeof v === 'boolean') {
      pairs.push(`${k}=${v}`);
    }
  }
  return pairs.length > 0 ? finalizeToolSummary(pairs.join(' ')) : undefined;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (!isRecord(item)) continue;
    const type = typeof item.type === 'string' ? item.type : '';
    if ((type === 'text' || type === 'output_text' || type === '') && typeof item.text === 'string' && item.text.trim()) {
      parts.push(item.text.trim());
    }
  }
  return parts.join('\n').trim();
}

function extractThinkingFromContent(content: unknown): string {
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (!isRecord(item)) continue;
    const type = typeof item.type === 'string' ? item.type : '';
    if (type === 'thinking' && typeof item.thinking === 'string' && item.thinking.trim()) {
      parts.push(item.thinking.trim());
    }
  }
  return parts.join('\n').trim();
}

function extractCursorToolName(event: Record<string, unknown>): string {
  if (isRecord(event.tool_call)) {
    const keys = Object.keys(event.tool_call);
    const callKey = keys.find((k) => k.endsWith('ToolCall') || k.endsWith('_tool_call')) ?? keys[0];
    if (callKey) {
      return callKey.replace(/ToolCall$/, '');
    }
  }
  if (typeof event.toolName === 'string' && event.toolName.trim()) return event.toolName.trim();
  if (typeof event.name === 'string' && event.name.trim()) return event.name.trim();
  return 'tool';
}

function extractCursorToolError(event: Record<string, unknown>): boolean {
  if (event.is_error === true || event.isError === true) return true;
  if (isRecord(event.tool_call)) {
    if (typeof event.tool_call.error === 'string' && event.tool_call.error.trim().length > 0) {
      return true;
    }
    for (const val of Object.values(event.tool_call)) {
      if (isRecord(val) && isRecord(val.result) && val.result.error !== undefined) return true;
    }
  }
  return false;
}

function extractCursorToolArgs(event: Record<string, unknown>): unknown {
  if (isRecord(event.tool_call)) {
    const keys = Object.keys(event.tool_call);
    const callKey = keys.find((k) => k.endsWith('ToolCall') || k.endsWith('_tool_call')) ?? keys[0];
    if (callKey && isRecord(event.tool_call[callKey]) && event.tool_call[callKey].args !== undefined) {
      return event.tool_call[callKey].args;
    }
    if (event.tool_call.args !== undefined) return event.tool_call.args;
  }
  return event.args ?? event.arguments ?? event.input;
}

function extractCursorToolErrorText(event: Record<string, unknown>): string | undefined {
  if (isRecord(event.tool_call)) {
    if (typeof event.tool_call.error === 'string' && event.tool_call.error.trim()) {
      return event.tool_call.error.trim();
    }
    for (const val of Object.values(event.tool_call)) {
      if (isRecord(val) && isRecord(val.result) && val.result.error !== undefined) {
        if (typeof val.result.error === 'string' && val.result.error.trim()) return val.result.error.trim();
        if (isRecord(val.result.error) && typeof val.result.error.message === 'string' && val.result.error.message.trim()) {
          return val.result.error.message.trim();
        }
        if (val.result.error !== null && val.result.error !== undefined) {
          return typeof val.result.error === 'object' ? JSON.stringify(val.result.error) : String(val.result.error);
        }
      }
    }
  }
  if (typeof event.error === 'string' && event.error.trim()) return event.error.trim();
  if (isRecord(event.error) && typeof event.error.message === 'string' && event.error.message.trim()) {
    return event.error.message.trim();
  }
  return undefined;
}

function extractPiToolError(result: unknown): string | undefined {
  if (typeof result === 'string') return result.trim() || undefined;
  if (Array.isArray(result)) return extractTextFromContent(result) || undefined;
  if (!isRecord(result)) return undefined;
  if (typeof result.error === 'string' && result.error.trim()) return result.error.trim();
  if (isRecord(result.error) && typeof result.error.message === 'string' && result.error.message.trim()) {
    return result.error.message.trim();
  }
  if (typeof result.message === 'string' && result.message.trim()) return result.message.trim();
  let text = extractTextFromContent(result.content);
  const stderr = typeof result.stderr === 'string' ? result.stderr.trim() : '';
  if (stderr && !text.includes(stderr)) text = text ? `${text}\n${stderr}` : stderr;

  const details = isRecord(result.details) ? result.details : undefined;
  const exitCode = [details?.exitCode, result.exitCode].find(
    (code) => typeof code === 'number' && Number.isFinite(code) && code !== 0,
  );
  if (exitCode === undefined) return text || undefined;
  for (const match of stripAnsi(text).matchAll(/\b(?:exit(?:\s+code)?|exited\s+with\s+code)\s+([+-]?\d+(?:\.\d+)?(?:e[+-]?\d+)?)(?!\w|\.\d)/gi)) {
    if (Number(match[1]) === exitCode) return text;
  }
  return text ? `${text}\nexit code ${exitCode}` : `exit code ${exitCode}`;
}

function extractCodexToolDetail(toolName: string, item: Record<string, unknown>): string | undefined {
  const queryInput =
    item.query !== undefined
      ? typeof item.query === 'string'
        ? { query: item.query, ...(typeof item.path === 'string' ? { path: item.path } : {}) }
        : item.query
      : undefined;
  const pathInput = typeof item.path === 'string' ? { path: item.path } : item.path;
  const raw =
    item.command ??
    item.arguments ??
    item.input ??
    (item.changes ? { changes: item.changes } : undefined) ??
    queryInput ??
    pathInput;
  return summarizeToolAction(toolName, raw);
}

function addUsage(target: RunTokenUsage | undefined, delta: RunTokenUsage): RunTokenUsage {
  const prev = target ?? { inputTokens: 0, outputTokens: 0, totalTokens: 0 };
  const thinking = (prev.thinkingTokens ?? 0) + (delta.thinkingTokens ?? 0);
  const cacheRead = (prev.cacheReadTokens ?? 0) + (delta.cacheReadTokens ?? 0);
  const cacheWrite = (prev.cacheWriteTokens ?? 0) + (delta.cacheWriteTokens ?? 0);
  return {
    inputTokens: prev.inputTokens + delta.inputTokens,
    outputTokens: prev.outputTokens + delta.outputTokens,
    ...(thinking > 0 ? { thinkingTokens: thinking } : {}),
    ...(cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite > 0 ? { cacheWriteTokens: cacheWrite } : {}),
    totalTokens: prev.totalTokens + delta.totalTokens,
  };
}

function hasMeasuredUsage(u: RunTokenUsage): boolean {
  return (
    u.inputTokens > 0 ||
    u.outputTokens > 0 ||
    (u.thinkingTokens ?? 0) > 0 ||
    (u.cacheReadTokens ?? 0) > 0 ||
    (u.cacheWriteTokens ?? 0) > 0 ||
    u.totalTokens > 0
  );
}

export interface RunTelemetryInit {
  runId: string;
  botId: string;
  botName: string;
  agent: AgentType;
  requestedModel?: string;
  requestedReasoningEffort?: string;
  task: string;
  startedAt: string;
}

interface PhysicalToolCall {
  name: string;
  running: boolean;
  isError: boolean;
  detail?: string;
}

interface ActiveTextBuffer {
  messageId: string;
  kind: 'thinking' | 'message';
  text: string;
  lastEmitAtMs: number;
  lastEmitLen: number;
  step?: number;
}

export class RunTelemetryAccumulator {
  private readonly runId: string;
  private readonly botId: string;
  private readonly botName: string;
  private readonly agent: AgentType;
  private readonly requestedModel?: string;
  private readonly requestedReasoningEffort?: string;

  private reportedModel?: string;
  private reportedReasoningEffort?: string;
  private usage?: RunTokenUsage;
  private usageAuthoritative = false;
  private steps?: RunStepCount;
  private completedTurns = 0;
  private codexWaveCount = 0;
  private codexHasWaveInCurrentTurn = false;
  private piTurnEnds = 0;
  private piAssistantEnds = 0;
  private seq = 0;

  private readonly seenUsageKeys = new Set<string>();
  private readonly seenStepKeys = new Set<string>();
  private readonly codexActiveToolIds = new Set<string>();
  private readonly toolCalls = new Map<string, PhysicalToolCall>();
  private readonly textBuffers = new Map<string, ActiveTextBuffer>();
  private readonly events: RunStreamEvent[] = [];
  private readonly indexByMessageKey = new Map<string, number>();

  private hasDialogueOrHandoff = false;
  private anonCounter = 0;

  constructor(init: RunTelemetryInit) {
    this.runId = init.runId;
    this.botId = init.botId;
    this.botName = init.botName;
    this.agent = init.agent;
    this.requestedModel = init.requestedModel?.trim() || undefined;
    this.requestedReasoningEffort = init.requestedReasoningEffort?.trim() || undefined;

    const clippedTask = clipText(init.task, MAX_TASK_TEXT_CHARS);
    if (clippedTask) {
      this.pushEvent('task', clippedTask, init.startedAt);
    }
  }

  getInitialEvents(): RunStreamEvent[] {
    return this.events.map((ev) => ({ ...ev }));
  }

  get turnCompletedCount(): number {
    return this.completedTurns;
  }

  private pushEvent(
    kind: RunStreamEventKind,
    text: string,
    at: string,
    extra: Partial<Omit<RunStreamEvent, 'seq' | 'at' | 'runId' | 'botId' | 'botName' | 'kind' | 'text'>> = {},
  ): RunStreamEvent {
    const cleanText = clipText(text);
    const dedupKey = extra.messageId ? `${kind}:${extra.messageId}` : undefined;
    if (dedupKey !== undefined) {
      const existingIdx = this.indexByMessageKey.get(dedupKey);
      if (existingIdx !== undefined && this.events[existingIdx]) {
        const prev = this.events[existingIdx];
        const updated: RunStreamEvent = {
          ...prev,
          seq: ++this.seq,
          at,
          text: cleanText,
          ...(extra.step !== undefined ? { step: extra.step } : {}),
          ...(extra.deltaTokens !== undefined ? { deltaTokens: extra.deltaTokens } : {}),
        };
        this.events.splice(existingIdx, 1);
        this.events.push(updated);
        this.indexByMessageKey.clear();
        this.events.forEach((item, idx) => {
          if (item.messageId) {
            this.indexByMessageKey.set(`${item.kind}:${item.messageId}`, idx);
          }
        });
        if (kind === 'message' || kind === 'handoff') this.hasDialogueOrHandoff = true;
        return updated;
      }
    }

    const ev: RunStreamEvent = {
      seq: ++this.seq,
      at,
      runId: this.runId,
      botId: this.botId,
      botName: this.botName,
      kind,
      text: cleanText,
      ...extra,
    };
    this.events.push(ev);
    if (dedupKey !== undefined) {
      this.indexByMessageKey.set(dedupKey, this.events.length - 1);
    }
    if (this.events.length > MAX_RING_EVENTS) {
      const dropCount = this.events.length - MAX_RING_EVENTS;
      this.events.splice(0, dropCount);
      this.indexByMessageKey.clear();
      this.events.forEach((item, idx) => {
        if (item.messageId) {
          this.indexByMessageKey.set(`${item.kind}:${item.messageId}`, idx);
        }
      });
    }
    if (kind === 'message' || kind === 'handoff') this.hasDialogueOrHandoff = true;
    return ev;
  }

  private recordToolStart(callId: string, name: string, at: string, emitted: RunStreamEvent[], detail?: string): void {
    const cleanName = clipText(name, 80) || 'tool';
    const cleanDetail = detail ? clipText(detail, 260) || undefined : undefined;
    const existing = this.toolCalls.get(callId);
    if (!existing) {
      this.toolCalls.set(callId, {
        name: cleanName,
        running: true,
        isError: false,
        ...(cleanDetail ? { detail: cleanDetail } : {}),
      });
      const text = cleanDetail ? `${cleanName}: ${cleanDetail}` : cleanName;
      emitted.push(
        this.pushEvent('tool_start', text, at, {
          toolName: cleanName,
          callId,
          step: this.currentStepNumber(),
        }),
      );
    } else {
      existing.running = true;
      if (cleanDetail && !existing.detail) existing.detail = cleanDetail;
    }
  }

  private recordToolEnd(
    callId: string,
    name: string,
    isError: boolean,
    at: string,
    emitted: RunStreamEvent[],
    detail?: string,
    errorDetail?: string,
  ): void {
    const cleanName = clipText(name, 80) || 'tool';
    const existing = this.toolCalls.get(callId);
    const actionDetail = (detail ? clipText(detail, 260) || undefined : undefined) ?? existing?.detail;
    const errText = errorDetail ? clipToolErrorText(errorDetail, 200) || undefined : undefined;
    if (!existing) {
      this.toolCalls.set(callId, {
        name: cleanName,
        running: false,
        isError,
        ...(actionDetail ? { detail: actionDetail } : {}),
      });
    } else {
      existing.running = false;
      if (isError) existing.isError = true;
      if (actionDetail && !existing.detail) existing.detail = actionDetail;
    }
    const combined = actionDetail && errText ? `${actionDetail} — ${errText}` : (errText ?? actionDetail);
    const text = combined ? `${cleanName}: ${combined}` : cleanName;
    emitted.push(
      this.pushEvent('tool_end', text, at, {
        toolName: cleanName,
        callId,
        isError,
        step: this.currentStepNumber(),
      }),
    );
  }

  private currentStepNumber(): number | undefined {
    if (this.agent === 'codex') {
      return this.codexWaveCount > 0 ? this.codexWaveCount : 1;
    }
    const v = this.steps?.value;
    return v !== undefined && v > 0 ? v + 1 : 1;
  }

  private bumpCodexStep(): void {
    this.codexWaveCount += 1;
    this.codexHasWaveInCurrentTurn = true;
    this.steps = { value: this.codexWaveCount, unit: 'step' };
  }

  private bumpStep(unit: RunStepCount['unit'], uniqueKey?: string): void {
    if (uniqueKey) {
      if (this.seenStepKeys.has(uniqueKey)) return;
      this.seenStepKeys.add(uniqueKey);
    }
    const prev = this.steps?.unit === unit ? this.steps.value : 0;
    this.steps = { value: prev + 1, unit };
  }

  private updateModelFromObject(obj: Record<string, unknown>): void {
    const modelCandidates = [obj.responseModel, obj.model, obj.modelId, obj.modelID];
    for (const cand of modelCandidates) {
      if (typeof cand === 'string' && cand.trim()) {
        this.reportedModel = cand.trim();
        break;
      }
    }
    const effortCandidates = [obj.providerThinkingLevel, obj.reasoningEffort, obj.thinkingLevel];
    for (const cand of effortCandidates) {
      if (typeof cand === 'string' && cand.trim()) {
        this.reportedReasoningEffort = cand.trim();
        break;
      }
    }
  }

  private appendStreamDelta(
    bufferKey: string,
    kind: 'thinking' | 'message',
    delta: string,
    at: string,
    emitted: RunStreamEvent[],
    isFullReplacement = false,
  ): void {
    if (!delta) return;
    let buf = this.textBuffers.get(bufferKey);
    if (!buf) {
      buf = {
        messageId: bufferKey,
        kind,
        text: '',
        lastEmitAtMs: 0,
        lastEmitLen: 0,
        step: this.currentStepNumber(),
      };
      this.textBuffers.set(bufferKey, buf);
    }
    buf.text = isFullReplacement ? delta : buf.text + delta;
    const nowMs = Date.parse(at) || Date.now();
    const grown = buf.text.length - buf.lastEmitLen;
    if (buf.lastEmitLen === 0 || grown >= DELTA_EMIT_MIN_CHARS || nowMs - buf.lastEmitAtMs >= DELTA_EMIT_INTERVAL_MS) {
      buf.lastEmitAtMs = nowMs;
      buf.lastEmitLen = buf.text.length;
      const clipped = clipText(buf.text);
      if (clipped) {
        emitted.push(
          this.pushEvent(kind, clipped, at, {
            messageId: buf.messageId,
            step: buf.step,
          }),
        );
      }
    }
  }

  ingestLine(rawLine: string, nowIso = new Date().toISOString()): RunStreamEvent[] {
    const clean = stripAnsi(rawLine).trim();
    if (!clean) return [];
    const emitted: RunStreamEvent[] = [];

    if (!clean.startsWith('{')) {
      const clipped = clipText(clean);
      if (clipped) {
        emitted.push(this.pushEvent('message', clipped, nowIso));
      }
      return emitted;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(clean);
    } catch {
      return [];
    }
    if (!isRecord(parsed)) return [];
    if (parsed.isReplay === true || parsed.replay === true) return [];

    this.updateModelFromObject(parsed);
    const type = typeof parsed.type === 'string' ? parsed.type : '';

    // 1. Error events (allow tool-end events with isError: true to reach physical tool-end handlers)
    if (
      type === 'error' ||
      type === 'turn.failed' ||
      parsed.event === 'error' ||
      (parsed.isError === true &&
        type !== 'tool_execution_end' &&
        type !== 'tool_call' &&
        type !== 'tool_use' &&
        type !== 'acp_tool_end')
    ) {
      const errObj = isRecord(parsed.error) ? parsed.error : undefined;
      const msg =
        (typeof parsed.message === 'string' && parsed.message) ||
        (errObj && typeof errObj.message === 'string' && errObj.message) ||
        (typeof parsed.error === 'string' && parsed.error) ||
        '';
      if (msg.trim()) {
        emitted.push(this.pushEvent('error', msg, nowIso, { isError: true }));
      }
      return emitted;
    }

    // 2. Codex JSONL events
    if (type === 'item.started' && isRecord(parsed.item)) {
      const item = parsed.item;
      const itemType = typeof item.type === 'string' ? item.type : '';
      if (itemType === 'command_execution' || itemType === 'tool_call' || itemType === 'mcp_tool_call' || itemType === 'file_change') {
        const callId = typeof item.id === 'string' && item.id ? item.id : `codex-${++this.anonCounter}`;
        const toolName =
          (typeof item.tool === 'string' && item.tool) ||
          (typeof item.name === 'string' && item.name) ||
          (itemType === 'command_execution' ? 'bash' : itemType);
        if (this.codexActiveToolIds.size === 0) {
          this.bumpCodexStep();
        }
        this.codexActiveToolIds.add(callId);
        const detail = extractCodexToolDetail(toolName, item);
        this.recordToolStart(callId, toolName, nowIso, emitted, detail);
      }
      return emitted;
    }

    if (type === 'item.completed' && isRecord(parsed.item)) {
      const item = parsed.item;
      const itemType = typeof item.type === 'string' ? item.type : '';
      const itemId = typeof item.id === 'string' && item.id ? item.id : undefined;
      if (itemType === 'command_execution' || itemType === 'tool_call' || itemType === 'mcp_tool_call' || itemType === 'file_change') {
        const callId = itemId ?? `codex-${++this.anonCounter}`;
        const toolName =
          (typeof item.tool === 'string' && item.tool) ||
          (typeof item.name === 'string' && item.name) ||
          (itemType === 'command_execution' ? 'bash' : itemType);
        const itemStatus = typeof item.status === 'string' ? item.status : '';
        const exitCode = typeof item.exit_code === 'number' ? item.exit_code : 0;
        const failed = itemStatus === 'failed' || itemStatus === 'declined' || exitCode !== 0;
        const detail = extractCodexToolDetail(toolName, item);
        const errorDetail = failed
          ? (typeof item.error === 'string' && item.error.trim()) ||
            (isRecord(item.error) && typeof item.error.message === 'string' && item.error.message.trim()) ||
            (exitCode !== 0 ? `exit ${exitCode}` : itemStatus || undefined)
          : undefined;
        if (!this.codexActiveToolIds.has(callId) && this.codexActiveToolIds.size === 0) {
          this.bumpCodexStep();
        }
        this.recordToolEnd(callId, toolName, failed, nowIso, emitted, detail, errorDetail);
        this.codexActiveToolIds.delete(callId);
      } else if (itemType === 'reasoning' && typeof item.text === 'string' && item.text.trim()) {
        emitted.push(
          this.pushEvent('thinking', item.text, nowIso, {
            ...(itemId ? { messageId: itemId } : {}),
            step: this.codexWaveCount + 1,
          }),
        );
      } else if (itemType === 'agent_message' && typeof item.text === 'string' && item.text.trim()) {
        this.bumpCodexStep();
        emitted.push(
          this.pushEvent('message', item.text, nowIso, {
            ...(itemId ? { messageId: itemId } : {}),
            step: this.currentStepNumber(),
          }),
        );
      }
      return emitted;
    }

    if (type === 'turn.completed') {
      this.completedTurns += 1;
      if (!this.codexHasWaveInCurrentTurn) {
        this.bumpCodexStep();
      }
      this.codexHasWaveInCurrentTurn = false;
      if (isRecord(parsed.usage) && !this.usageAuthoritative) {
        const input = asNonNegNumber(parsed.usage.input_tokens);
        const output = asNonNegNumber(parsed.usage.output_tokens);
        if (input === undefined || output === undefined) return emitted;
        const cached = asNonNegNumber(parsed.usage.cached_input_tokens);
        const cacheWrite = asNonNegNumber(parsed.usage.cache_write_input_tokens);
        // OpenAI input_tokens already includes cached_input_tokens.
        const total = asNonNegNumber(parsed.usage.total_tokens) ?? (input + output);
        this.usage = addUsage(this.usage, {
          inputTokens: input,
          outputTokens: output,
          ...(cached !== undefined ? { cacheReadTokens: cached } : {}),
          ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
          totalTokens: total,
        });
      }
      return emitted;
    }

    // 3. Pi JSONL events
    if (type === 'turn_end') {
      this.piTurnEnds += 1;
      this.steps = { value: Math.max(this.piTurnEnds, this.piAssistantEnds), unit: 'turn' };
      return emitted;
    }

    if (type === 'tool_execution_start') {
      const callId = typeof parsed.toolCallId === 'string' && parsed.toolCallId ? parsed.toolCallId : `pi-${++this.anonCounter}`;
      const toolName =
        (typeof parsed.toolName === 'string' && parsed.toolName) ||
        (typeof parsed.name === 'string' && parsed.name) ||
        'tool';
      const detail = summarizeToolAction(toolName, parsed.args ?? parsed.arguments ?? parsed.input);
      this.recordToolStart(callId, toolName, nowIso, emitted, detail);
      return emitted;
    }

    if (type === 'tool_execution_end') {
      const callId = typeof parsed.toolCallId === 'string' && parsed.toolCallId ? parsed.toolCallId : `pi-${++this.anonCounter}`;
      const toolName =
        (typeof parsed.toolName === 'string' && parsed.toolName) ||
        (typeof parsed.name === 'string' && parsed.name) ||
        'tool';
      const isErr = parsed.isError === true;
      const detail = summarizeToolAction(toolName, parsed.args ?? parsed.arguments ?? parsed.input);
      const errDetail = isErr ? extractPiToolError(parsed.result ?? parsed.error) : undefined;
      this.recordToolEnd(callId, toolName, isErr, nowIso, emitted, detail, errDetail);
      return emitted;
    }

    if (type === 'message_update' && isRecord(parsed.assistantMessageEvent)) {
      const ame = parsed.assistantMessageEvent;
      const ameType = typeof ame.type === 'string' ? ame.type : '';
      const msgObj = isRecord(parsed.message) ? parsed.message : undefined;
      if (msgObj) this.updateModelFromObject(msgObj);
      const rawId =
        (msgObj && typeof msgObj.id === 'string' && msgObj.id) ||
        (typeof parsed.messageId === 'string' && parsed.messageId) ||
        `pi-turn-${this.piTurnEnds + 1}`;
      if (ameType === 'thinking_delta' && typeof ame.delta === 'string') {
        this.appendStreamDelta(`think:${rawId}`, 'thinking', ame.delta, nowIso, emitted);
      } else if (ameType === 'text_delta' && typeof ame.delta === 'string') {
        this.appendStreamDelta(`msg:${rawId}`, 'message', ame.delta, nowIso, emitted);
      } else if (ameType === 'text_end' && typeof ame.content === 'string') {
        this.appendStreamDelta(`msg:${rawId}`, 'message', ame.content, nowIso, emitted, true);
      }
      return emitted;
    }

    if (type === 'message_end' && isRecord(parsed.message)) {
      const msg = parsed.message;
      this.updateModelFromObject(msg);
      if (msg.role === 'assistant') {
        const fallbackTurnId = `pi-turn-${this.piTurnEnds + 1}`;
        this.piAssistantEnds += 1;
        this.steps = { value: Math.max(this.piTurnEnds, this.piAssistantEnds), unit: 'turn' };
        const msgId = typeof msg.id === 'string' && msg.id ? msg.id : `pi-turn-${this.piAssistantEnds}`;
        this.textBuffers.delete(`think:${msgId}`);
        this.textBuffers.delete(`msg:${msgId}`);
        if (fallbackTurnId !== msgId) {
          this.textBuffers.delete(`think:${fallbackTurnId}`);
          this.textBuffers.delete(`msg:${fallbackTurnId}`);
        }
        let deltaTokens: number | undefined;
        if (isRecord(msg.usage) && !this.usageAuthoritative) {
          const usageKey = `pi:${msgId}`;
          if (!this.seenUsageKeys.has(usageKey)) {
            this.seenUsageKeys.add(usageKey);
            const input = asNonNegNumber(msg.usage.input) ?? asNonNegNumber(msg.usage.inputTokens) ?? 0;
            const output = asNonNegNumber(msg.usage.output) ?? asNonNegNumber(msg.usage.outputTokens) ?? 0;
            const cacheRead = asNonNegNumber(msg.usage.cacheRead) ?? asNonNegNumber(msg.usage.cacheReadTokens);
            const cacheWrite = asNonNegNumber(msg.usage.cacheWrite) ?? asNonNegNumber(msg.usage.cacheWriteTokens);
            const nativeTotal = asNonNegNumber(msg.usage.totalTokens);
            const total = nativeTotal ?? (input + output + (cacheRead ?? 0) + (cacheWrite ?? 0));
            deltaTokens = total;
            this.usage = addUsage(this.usage, {
              inputTokens: input,
              outputTokens: output,
              ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
              ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
              totalTokens: total,
            });
          }
        }
        const thinkText = extractThinkingFromContent(msg.content);
        if (thinkText) {
          emitted.push(
            this.pushEvent('thinking', thinkText, nowIso, {
              messageId: `think:${msgId}`,
              step: this.piAssistantEnds,
            }),
          );
        }
        if (msg.stopReason === 'error' && typeof msg.errorMessage === 'string' && msg.errorMessage.trim()) {
          emitted.push(this.pushEvent('error', msg.errorMessage, nowIso, { isError: true }));
        } else {
          const bodyText = extractTextFromContent(msg.content);
          if (bodyText) {
            emitted.push(
              this.pushEvent('message', bodyText, nowIso, {
                messageId: `msg:${msgId}`,
                step: this.piAssistantEnds,
                ...(deltaTokens !== undefined ? { deltaTokens } : {}),
              }),
            );
          }
        }
      }
      return emitted;
    }

    // 4. Cursor stream-json events
    if (type === 'system' && parsed.subtype === 'init') {
      this.updateModelFromObject(parsed);
      return emitted;
    }

    if (type === 'tool_call') {
      const callId = typeof parsed.call_id === 'string' && parsed.call_id ? parsed.call_id : `cursor-${++this.anonCounter}`;
      const toolName = extractCursorToolName(parsed);
      const detail = summarizeToolAction(toolName, extractCursorToolArgs(parsed));
      if (parsed.subtype === 'completed') {
        const isErr = extractCursorToolError(parsed);
        const errDetail = isErr ? extractCursorToolErrorText(parsed) : undefined;
        this.recordToolEnd(callId, toolName, isErr, nowIso, emitted, detail, errDetail);
      } else {
        this.recordToolStart(callId, toolName, nowIso, emitted, detail);
      }
      return emitted;
    }

    if (type === 'assistant' && isRecord(parsed.message)) {
      this.updateModelFromObject(parsed.message);
      const callId = typeof parsed.model_call_id === 'string' && parsed.model_call_id ? parsed.model_call_id : undefined;
      const msgId =
        (typeof parsed.message.id === 'string' && parsed.message.id) ||
        callId;
      if (callId) this.bumpStep('call', `cursor-call:${callId}`);
      else if (msgId) this.bumpStep('turn', `claude-msg:${msgId}`);

      if (Array.isArray(parsed.message.content)) {
        for (const item of parsed.message.content) {
          if (!isRecord(item)) continue;
          if (item.type === 'tool_use' && typeof item.name === 'string' && item.name.trim()) {
            const toolUseId = typeof item.id === 'string' && item.id ? item.id : `claude-${++this.anonCounter}`;
            const detail = summarizeToolAction(item.name, item.input);
            this.recordToolStart(toolUseId, item.name, nowIso, emitted, detail);
          }
        }
      }

      const thinkText = extractThinkingFromContent(parsed.message.content);
      if (thinkText) {
        emitted.push(
          this.pushEvent('thinking', thinkText, nowIso, {
            ...(msgId ? { messageId: `think:${msgId}` } : {}),
            step: this.steps?.value,
          }),
        );
      }

      if (isRecord(parsed.message.usage) && !this.usageAuthoritative) {
        const usageKey = msgId ? `claude-msg-usage:${msgId}` : `claude-msg-usage-${++this.anonCounter}`;
        if (!this.seenUsageKeys.has(usageKey)) {
          this.seenUsageKeys.add(usageKey);
          const u = parsed.message.usage;
          const input = asNonNegNumber(u.input_tokens ?? u.inputTokens) ?? 0;
          const output = asNonNegNumber(u.output_tokens ?? u.outputTokens) ?? 0;
          const cacheRead = asNonNegNumber(u.cache_read_input_tokens ?? u.cache_read_tokens ?? u.cacheReadTokens);
          const cacheWrite = asNonNegNumber(u.cache_creation_input_tokens ?? u.cache_write_tokens ?? u.cacheWriteTokens);
          const total = asNonNegNumber(u.total_tokens ?? u.totalTokens) ?? (input + output + (cacheRead ?? 0) + (cacheWrite ?? 0));
          this.usage = addUsage(this.usage, {
            inputTokens: input,
            outputTokens: output,
            ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
            ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
            totalTokens: total,
          });
        }
      }

      const text = extractTextFromContent(parsed.message.content);
      if (text) {
        emitted.push(
          this.pushEvent('message', text, nowIso, {
            ...(msgId ? { messageId: msgId } : {}),
            step: this.steps?.value,
          }),
        );
      }
      return emitted;
    }

    if (type === 'user' && isRecord(parsed.message) && Array.isArray(parsed.message.content)) {
      for (const item of parsed.message.content) {
        if (!isRecord(item) || item.type !== 'tool_result') continue;
        const toolUseId = typeof item.tool_use_id === 'string' && item.tool_use_id ? item.tool_use_id : `claude-${++this.anonCounter}`;
        const isErr = item.is_error === true;
        const errText = isErr ? extractTextFromContent(item.content) || 'tool_result error' : undefined;
        this.recordToolEnd(toolUseId, this.toolCalls.get(toolUseId)?.name ?? 'tool', isErr, nowIso, emitted, undefined, errText);
      }
      return emitted;
    }

    if (type !== 'result' && isRecord(parsed.usage) && !this.usageAuthoritative && (type === 'usage' || type === 'model_call' || this.agent === 'cursor')) {
      const callId =
        (typeof parsed.model_call_id === 'string' && parsed.model_call_id) ||
        `cursor-usage-${++this.anonCounter}`;
      if (!this.seenUsageKeys.has(callId)) {
        this.seenUsageKeys.add(callId);
        if (typeof parsed.model_call_id === 'string' && parsed.model_call_id) {
          this.bumpStep('call', `cursor-call:${parsed.model_call_id}`);
        }
        const input = asNonNegNumber(parsed.usage.input_tokens ?? parsed.usage.inputTokens) ?? 0;
        const output = asNonNegNumber(parsed.usage.output_tokens ?? parsed.usage.outputTokens) ?? 0;
        const cacheRead = asNonNegNumber(parsed.usage.cache_read_tokens ?? parsed.usage.cached_input_tokens ?? parsed.usage.cacheReadTokens);
        const cacheWrite = asNonNegNumber(parsed.usage.cache_write_tokens ?? parsed.usage.cacheWriteTokens);
        const total = asNonNegNumber(parsed.usage.total_tokens ?? parsed.usage.totalTokens) ?? (input + output);
        this.usage = addUsage(this.usage, {
          inputTokens: input,
          outputTokens: output,
          ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
          ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
          totalTokens: total,
        });
      }
      return emitted;
    }

    if (type === 'result') {
      const numTurns = asNonNegNumber(parsed.num_turns);
      if (numTurns !== undefined && numTurns > (this.steps?.value ?? 0)) {
        this.steps = { value: numTurns, unit: 'turn' };
      }
      if (isRecord(parsed.usage)) {
        const input = asNonNegNumber(parsed.usage.input_tokens ?? parsed.usage.inputTokens) ?? 0;
        const output = asNonNegNumber(parsed.usage.output_tokens ?? parsed.usage.outputTokens) ?? 0;
        const cacheRead = asNonNegNumber(parsed.usage.cache_read_tokens ?? parsed.usage.cached_input_tokens ?? parsed.usage.cache_read_input_tokens ?? parsed.usage.cacheReadTokens);
        const cacheWrite = asNonNegNumber(parsed.usage.cache_write_tokens ?? parsed.usage.cache_creation_input_tokens ?? parsed.usage.cacheWriteTokens);
        const total = asNonNegNumber(parsed.usage.total_tokens ?? parsed.usage.totalTokens) ?? (input + output + (cacheRead ?? 0) + (cacheWrite ?? 0));
        const nextUsage: RunTokenUsage = {
          inputTokens: input,
          outputTokens: output,
          ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
          ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
          totalTokens: total,
        };
        if (hasMeasuredUsage(nextUsage) || !this.usage) {
          this.usageAuthoritative = true;
          this.usage = nextUsage;
        }
      }
      if (typeof parsed.result === 'string' && parsed.result.trim() && !this.hasDialogueOrHandoff) {
        emitted.push(this.pushEvent('message', parsed.result, nowIso));
      }
      return emitted;
    }

    // 5. OpenCode events
    if (type === 'tool_use' && isRecord(parsed.part)) {
      const part = parsed.part;
      const callId =
        (typeof part.id === 'string' && part.id) ||
        (typeof part.callID === 'string' && part.callID) ||
        `oc-${++this.anonCounter}`;
      const toolName =
        (typeof part.tool === 'string' && part.tool) ||
        (typeof part.name === 'string' && part.name) ||
        'tool';
      const state = isRecord(part.state) ? part.state : undefined;
      const status = typeof state?.status === 'string' ? state.status : 'completed';
      const title = typeof state?.title === 'string' ? state.title : undefined;
      const detail = summarizeToolAction(toolName, state?.input, title ? { title } : undefined);
      if (status === 'pending' || status === 'running') {
        this.recordToolStart(callId, toolName, nowIso, emitted, detail);
      } else {
        const err = status === 'error'
          ? (typeof state?.error === 'string' ? state.error : 'tool_use error')
          : undefined;
        this.recordToolEnd(callId, toolName, status === 'error', nowIso, emitted, detail, err);
      }
      return emitted;
    }

    if ((type === 'text' || type === 'reasoning') && (isRecord(parsed.part) || typeof parsed.text === 'string')) {
      const part = isRecord(parsed.part) ? parsed.part : undefined;
      if (part) this.updateModelFromObject(part);
      const delta =
        (part && typeof part.text === 'string' && part.text) ||
        (typeof parsed.text === 'string' ? parsed.text : '');
      const msgKey =
        (part && typeof part.messageID === 'string' && part.messageID) ||
        (typeof parsed.sessionID === 'string' ? parsed.sessionID : 'opencode-default');
      const kind = type === 'reasoning' ? 'thinking' : 'message';
      this.appendStreamDelta(`oc:${kind}:${msgKey}`, kind, delta, nowIso, emitted);
      return emitted;
    }

    if (type === 'step_finish') {
      const part = isRecord(parsed.part) ? parsed.part : undefined;
      if (part) this.updateModelFromObject(part);
      const stepKey = part && typeof part.id === 'string' ? `oc-step:${part.id}` : undefined;
      this.bumpStep('step', stepKey);
      const tokens = part && isRecord(part.tokens) ? part.tokens : isRecord(parsed.tokens) ? parsed.tokens : undefined;
      if (tokens && !this.usageAuthoritative) {
        const usageKey = stepKey ?? `oc-usage-${++this.anonCounter}`;
        if (!this.seenUsageKeys.has(usageKey)) {
          this.seenUsageKeys.add(usageKey);
          const input = asNonNegNumber(tokens.input) ?? 0;
          const output = asNonNegNumber(tokens.output) ?? 0;
          const reasoning = asNonNegNumber(tokens.reasoning) ?? 0;
          const cache = isRecord(tokens.cache) ? tokens.cache : undefined;
          const cacheRead = asNonNegNumber(cache?.read);
          const cacheWrite = asNonNegNumber(cache?.write);
          const nativeTotal = asNonNegNumber(tokens.total);
          const total = nativeTotal ?? (input + output + reasoning + (cacheRead ?? 0) + (cacheWrite ?? 0));
          this.usage = addUsage(this.usage, {
            inputTokens: input,
            outputTokens: output + reasoning,
            ...(reasoning > 0 ? { thinkingTokens: reasoning } : {}),
            ...(cacheRead !== undefined ? { cacheReadTokens: cacheRead } : {}),
            ...(cacheWrite !== undefined ? { cacheWriteTokens: cacheWrite } : {}),
            totalTokens: total,
          });
        }
      }
      return emitted;
    }

    // 6. Antigravity (agy) stream-json events
    const agyEvent = typeof parsed.event === 'string' ? parsed.event : undefined;
    if (agyEvent === 'init' && isRecord(parsed.init)) {
      this.updateModelFromObject(parsed.init);
      return emitted;
    }

    if (agyEvent === 'step_update' && isRecord(parsed.step_update)) {
      const su = parsed.step_update;
      const stepType = typeof su.step_type === 'string' ? su.step_type : '';
      const stepIdx = typeof su.step_index === 'number' ? su.step_index : undefined;
      if (stepType === 'agent_response') {
        if (typeof su.text_delta === 'string' && su.text_delta) {
          this.appendStreamDelta(`agy:msg:${stepIdx ?? 0}`, 'message', su.text_delta, nowIso, emitted);
        }
        if (su.state === 'DONE' && stepIdx !== undefined) {
          this.bumpStep('turn', `agy-turn:${stepIdx}`);
        }
        if (isRecord(su.usage) && !this.usageAuthoritative) {
          const usageKey = stepIdx !== undefined ? `agy-step:${stepIdx}` : `agy-usage-${++this.anonCounter}`;
          if (!this.seenUsageKeys.has(usageKey)) {
            this.seenUsageKeys.add(usageKey);
            const input = asNonNegNumber(su.usage.input_tokens) ?? 0;
            const output = asNonNegNumber(su.usage.output_tokens) ?? 0;
            const thinking = asNonNegNumber(su.usage.thinking_tokens) ?? 0;
            const cacheRead = asNonNegNumber(su.usage.cache_read_tokens);
            const total = asNonNegNumber(su.usage.total_tokens) ?? (input + output + thinking);
            this.usage = addUsage(this.usage, {
              inputTokens: input,
              outputTokens: output + thinking,
              ...(thinking > 0 ? { thinkingTokens: thinking } : {}),
              ...(cacheRead !== undefined && cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
              totalTokens: total,
            });
          }
        }
      } else if (stepType === 'tool') {
        const callId = stepIdx !== undefined ? `agy-tool-${stepIdx}` : `agy-tool-${++this.anonCounter}`;
        const toolName =
          (typeof su.tool_name === 'string' && su.tool_name.trim()) ||
          (isRecord(su.tool_info) && typeof su.tool_info.name === 'string' && su.tool_info.name.trim()) ||
          'tool';
        const toolInfo = isRecord(su.tool_info) ? su.tool_info : undefined;
        const params = toolInfo ? (toolInfo.parameters ?? toolInfo.arguments ?? toolInfo.input) : undefined;
        const title = toolInfo && typeof toolInfo.title === 'string' ? toolInfo.title : undefined;
        const detail = summarizeToolAction(toolName, params, title ? { title } : undefined);
        if (su.state === 'ACTIVE') {
          this.recordToolStart(callId, toolName, nowIso, emitted, detail);
        } else if (su.state === 'DONE' || su.state === 'ERROR') {
          const errMsg =
            toolInfo && isRecord(toolInfo.error) && typeof toolInfo.error.message === 'string'
              ? toolInfo.error.message
              : undefined;
          this.recordToolEnd(callId, toolName, su.state === 'ERROR' || Boolean(errMsg), nowIso, emitted, detail, errMsg);
        }
      }
      return emitted;
    }

    if (agyEvent === 'result' && isRecord(parsed.result)) {
      const res = parsed.result;
      if (isRecord(res.usage)) {
        const input = asNonNegNumber(res.usage.input_tokens) ?? 0;
        const output = asNonNegNumber(res.usage.output_tokens) ?? 0;
        const thinking = asNonNegNumber(res.usage.thinking_tokens) ?? 0;
        const cacheRead = asNonNegNumber(res.usage.cache_read_tokens);
        const total = asNonNegNumber(res.usage.total_tokens) ?? (input + output + thinking);
        const nextUsage: RunTokenUsage = {
          inputTokens: input,
          outputTokens: output + thinking,
          ...(thinking > 0 ? { thinkingTokens: thinking } : {}),
          ...(cacheRead !== undefined && cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
          totalTokens: total,
        };
        if (hasMeasuredUsage(nextUsage) || !this.usage) {
          this.usageAuthoritative = true;
          this.usage = nextUsage;
        }
      }
      if (typeof res.response === 'string' && res.response.trim() && !this.hasDialogueOrHandoff) {
        emitted.push(this.pushEvent('message', res.response, nowIso));
      }
      return emitted;
    }

    // 7. Normalized ZeroGrok ACP runner events
    if (type === 'acp_session') {
      if (typeof parsed.model === 'string' && parsed.model.trim()) {
        this.reportedModel = parsed.model.trim();
      }
      return emitted;
    }

    if (type === 'acp_thought' && typeof parsed.text === 'string') {
      this.appendStreamDelta('acp:thought', 'thinking', parsed.text, nowIso, emitted);
      return emitted;
    }

    if (type === 'acp_text' && typeof parsed.text === 'string') {
      this.appendStreamDelta('acp:msg', 'message', parsed.text, nowIso, emitted);
      return emitted;
    }

    if (type === 'acp_tool_start') {
      const callId = typeof parsed.callId === 'string' ? parsed.callId : `acp-tool-${++this.anonCounter}`;
      const name = typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : 'tool';
      this.recordToolStart(callId, name, nowIso, emitted, typeof parsed.kind === 'string' ? parsed.kind : undefined);
      return emitted;
    }

    if (type === 'acp_tool_end') {
      const callId = typeof parsed.callId === 'string' ? parsed.callId : `acp-tool-${++this.anonCounter}`;
      const name = typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : 'tool';
      const isErr = parsed.isError === true;
      this.recordToolEnd(callId, name, isErr, nowIso, emitted);
      return emitted;
    }

    if (type === 'acp_usage' && isRecord(parsed.usage)) {
      const u = parsed.usage;
      const input = asNonNegNumber(u.inputTokens) ?? 0;
      const output = asNonNegNumber(u.outputTokens) ?? 0;
      const thinking = asNonNegNumber(u.thinkingTokens) ?? 0;
      const cacheRead = asNonNegNumber(u.cacheReadTokens);
      const total = asNonNegNumber(u.totalTokens) ?? (input + output);
      const nextUsage: RunTokenUsage = {
        inputTokens: input,
        outputTokens: output,
        ...(thinking > 0 ? { thinkingTokens: thinking } : {}),
        ...(cacheRead !== undefined && cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
        totalTokens: total,
      };
      if (hasMeasuredUsage(nextUsage) && !this.usageAuthoritative) {
        this.usage = nextUsage;
      }
      return emitted;
    }

    if (type === 'acp_result') {
      this.bumpStep('turn', typeof parsed.sessionId === 'string' ? `acp-turn:${parsed.sessionId}` : undefined);
      if (isRecord(parsed.usage)) {
        const u = parsed.usage;
        const input = asNonNegNumber(u.inputTokens) ?? 0;
        const output = asNonNegNumber(u.outputTokens) ?? 0;
        const thinking = asNonNegNumber(u.thinkingTokens) ?? 0;
        const cacheRead = asNonNegNumber(u.cacheReadTokens);
        const total = asNonNegNumber(u.totalTokens) ?? (input + output);
        const nextUsage: RunTokenUsage = {
          inputTokens: input,
          outputTokens: output,
          ...(thinking > 0 ? { thinkingTokens: thinking } : {}),
          ...(cacheRead !== undefined && cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
          totalTokens: total,
        };
        if (hasMeasuredUsage(nextUsage) || !this.usage) {
          this.usageAuthoritative = true;
          this.usage = nextUsage;
        }
      }
      if (typeof parsed.error === 'string' && parsed.error.trim()) {
        emitted.push(this.pushEvent('error', parsed.error, nowIso, { isError: true }));
      } else if (typeof parsed.text === 'string' && parsed.text.trim() && !this.hasDialogueOrHandoff) {
        emitted.push(this.pushEvent('message', parsed.text, nowIso));
      }
      return emitted;
    }

    return emitted;
  }

  recordHandoff(handoff: HandoffEnvelope, nowIso = new Date().toISOString()): RunStreamEvent {
    const label = `[${handoff.status}] ${handoff.summary}`;
    return this.pushEvent('handoff', label, nowIso, {
      isError: handoff.status === 'failed',
      step: this.steps?.value,
    });
  }

  recordExternalEvent(
    kind: RunStreamEventKind,
    text: string,
    at = new Date().toISOString(),
    isError = false,
  ): RunStreamEvent {
    return this.pushEvent(kind, text, at, isError ? { isError: true } : {});
  }

  finalize(
    status: Exclude<BotRunStatus, 'running'>,
    rawOutput: string,
    errorText?: string,
    nowIso = new Date().toISOString(),
  ): RunStreamEvent[] {
    const emitted: RunStreamEvent[] = [];
    // Flush any throttled in-memory text buffers before settling.
    for (const buf of this.textBuffers.values()) {
      if (buf.text.length > buf.lastEmitLen) {
        const clipped = clipText(buf.text);
        if (clipped) {
          emitted.push(
            this.pushEvent(buf.kind, clipped, nowIso, {
              messageId: buf.messageId,
              step: buf.step ?? this.currentStepNumber(),
            }),
          );
        }
        buf.lastEmitLen = buf.text.length;
      }
    }
    this.textBuffers.clear();

    for (const call of this.toolCalls.values()) {
      call.running = false;
    }

    if (this.steps && status !== 'completed') {
      this.steps = { ...this.steps, partial: true };
    }

    if (status !== 'completed' && errorText?.trim()) {
      const last = this.events[this.events.length - 1];
      if (!last || last.kind !== 'error') {
        emitted.push(this.pushEvent('error', errorText, nowIso, { isError: true }));
      }
    } else if (!this.hasDialogueOrHandoff && rawOutput.trim()) {
      emitted.push(this.pushEvent('message', rawOutput, nowIso));
    }
    return emitted;
  }

  snapshot(): RunTelemetry {
    const aggregated = new Map<string, RunToolUsage>();
    for (const call of this.toolCalls.values()) {
      const existing = aggregated.get(call.name);
      if (existing) {
        existing.count += 1;
        if (call.running) existing.running += 1;
        if (call.isError) existing.errors += 1;
      } else {
        aggregated.set(call.name, {
          name: call.name,
          count: 1,
          running: call.running ? 1 : 0,
          errors: call.isError ? 1 : 0,
        });
      }
    }
    const sortedTools = Array.from(aggregated.values()).sort(
      (a, b) => b.count - a.count || a.name.localeCompare(b.name),
    );
    return {
      ...(this.requestedModel ? { requestedModel: this.requestedModel } : {}),
      ...(this.reportedModel ? { reportedModel: this.reportedModel } : {}),
      ...(this.requestedReasoningEffort ? { requestedReasoningEffort: this.requestedReasoningEffort } : {}),
      ...(this.reportedReasoningEffort ? { reportedReasoningEffort: this.reportedReasoningEffort } : {}),
      ...(this.usage ? { usage: { ...this.usage } } : {}),
      ...(this.steps ? { steps: { ...this.steps } } : {}),
      tools: sortedTools.slice(0, MAX_TOOL_COUNT),
      totalToolCalls: this.toolCalls.size,
      throughSeq: this.seq,
    };
  }

  getEvents(afterSeq = 0, limit = 120): {
    runId: string;
    events: RunStreamEvent[];
    nextSeq: number;
    earliestSeq: number;
    hasMore: boolean;
  } {
    const safeLimit = Math.max(1, Math.min(300, limit));
    const filtered = this.events.filter((ev) => ev.seq > afterSeq);
    const sliced = filtered.slice(0, safeLimit);
    const earliestSeq = this.events[0]?.seq ?? 0;
    const nextSeq = sliced.length > 0 ? sliced[sliced.length - 1].seq : Math.max(afterSeq, this.seq);
    return {
      runId: this.runId,
      events: sliced,
      nextSeq,
      earliestSeq,
      hasMore: filtered.length > sliced.length,
    };
  }
}

export function resolveRunEventsPath(dataDir: string, runId: string): string {
  const trimmed = runId.trim();
  if (!SAFE_RUN_ID_REGEX.test(trimmed) || trimmed === '.' || trimmed === '..') {
    throw new Error(`Invalid runId "${runId}"`);
  }
  return path.join(dataDir, RUN_EVENTS_DIR, `${trimmed}.jsonl`);
}

export async function appendRunEvents(
  dataDir: string,
  runId: string,
  events: readonly RunStreamEvent[],
): Promise<void> {
  if (events.length === 0) return;
  const dir = path.join(dataDir, RUN_EVENTS_DIR);
  await mkdir(dir, { recursive: true });
  const filePath = resolveRunEventsPath(dataDir, runId);

  let currentSize = 0;
  try {
    currentSize = (await stat(filePath)).size;
  } catch {
    currentSize = 0;
  }
  if (currentSize >= MAX_RUN_EVENTS_FILE_BYTES) return;

  // Reserve 32 KiB headroom for terminal handoff/error events on delta-heavy runs.
  const softCap = MAX_RUN_EVENTS_FILE_BYTES - 32 * 1024;
  const lines: string[] = [];
  let pendingBytes = 0;
  for (const ev of events) {
    const isTerminalMarker = ev.kind === 'handoff' || ev.kind === 'error';
    const budget = isTerminalMarker ? MAX_RUN_EVENTS_FILE_BYTES : softCap;
    const serialized = `${JSON.stringify(ev)}\n`;
    const byteLen = Buffer.byteLength(serialized, 'utf8');
    if (currentSize + pendingBytes + byteLen > budget) {
      if (!isTerminalMarker) continue;
      break;
    }
    lines.push(serialized);
    pendingBytes += byteLen;
  }
  if (lines.length === 0) return;

  await appendFile(filePath, lines.join(''), { encoding: 'utf8', mode: 0o600 });
}

export async function readRunEvents(
  dataDir: string,
  runId: string,
  opts: { afterSeq?: number; limit?: number } = {},
): Promise<{
  runId: string;
  events: RunStreamEvent[];
  nextSeq: number;
  earliestSeq: number;
  hasMore: boolean;
}> {
  const afterSeq = opts.afterSeq ?? 0;
  const limit = Math.max(1, Math.min(300, opts.limit ?? 120));
  const filePath = resolveRunEventsPath(dataDir, runId);

  let raw = '';
  try {
    raw = await readFile(filePath, 'utf8');
  } catch {
    return { runId, events: [], nextSeq: afterSeq, earliestSeq: 0, hasMore: false };
  }

  const parsed: RunStreamEvent[] = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed) as unknown;
      if (isRecord(obj) && typeof obj.seq === 'number' && typeof obj.kind === 'string' && typeof obj.text === 'string') {
        parsed.push(obj as unknown as RunStreamEvent);
      }
    } catch {
      // Skip corrupt/partial line safely.
    }
  }

  const earliestSeq = parsed[0]?.seq ?? 0;
  const filtered = parsed.filter((ev) => ev.seq > afterSeq);
  const sliced = filtered.slice(0, limit);
  const lastStoredSeq = parsed[parsed.length - 1]?.seq ?? afterSeq;
  const nextSeq = sliced.length > 0 ? sliced[sliced.length - 1].seq : Math.max(afterSeq, lastStoredSeq);
  return {
    runId,
    events: sliced,
    nextSeq,
    earliestSeq,
    hasMore: filtered.length > sliced.length,
  };
}

export function sanitizeTelemetry(raw: RunTelemetry | undefined): RunTelemetry | undefined {
  if (!raw) return undefined;
  return {
    ...(raw.requestedModel ? { requestedModel: truncateUtf8(raw.requestedModel, 160) } : {}),
    ...(raw.reportedModel ? { reportedModel: truncateUtf8(raw.reportedModel, 160) } : {}),
    ...(raw.requestedReasoningEffort ? { requestedReasoningEffort: truncateUtf8(raw.requestedReasoningEffort, 64) } : {}),
    ...(raw.reportedReasoningEffort ? { reportedReasoningEffort: truncateUtf8(raw.reportedReasoningEffort, 64) } : {}),
    ...(raw.usage ? { usage: { ...raw.usage } } : {}),
    ...(raw.steps ? { steps: { ...raw.steps } } : {}),
    tools: Array.isArray(raw.tools) ? raw.tools.slice(0, MAX_TOOL_COUNT) : [],
    totalToolCalls: typeof raw.totalToolCalls === 'number' ? raw.totalToolCalls : 0,
    throughSeq: typeof raw.throughSeq === 'number' ? raw.throughSeq : 0,
  };
}
