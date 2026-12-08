import { readFileSync } from 'node:fs';
import path from 'node:path';
import { formatHandoffForPeer, MAX_PEER_CONTEXT_CHARS } from '../shared/text.ts';
import type { BotRunRecord, BotRunStatus, FailureReport, HandoffEnvelope, RunOutputRef } from '../shared/types.ts';

export interface ParsedFlags {
  flags: Map<string, string>;
  multiFlags: Map<string, string[]>;
  bools: Set<string>;
}

export interface BatchSpecItem {
  bot: string;
  task: string;
  cwd: string;
  context?: string;
  fromRunIds?: string[];
  timeoutMs?: number;
  multiModel?: boolean;
  models?: string[];
}

export interface PeerMultiModelSubItem {
  runId: string;
  agent: string;
  model?: string;
  modelProfileKey?: string;
  status: BotRunStatus | string;
  durationMs?: number;
  handoff?: HandoffEnvelope;
  failureReport?: FailureReport;
  outputRef?: RunOutputRef;
  mergeStatus?: BotRunRecord['mergeStatus'];
  diffPatchPath?: string;
  changedFiles?: string[];
  error?: string;
}

export interface PeerBatchResultItem {
  botId: string;
  runId?: string;
  status: BotRunStatus | string;
  durationMs?: number;
  recoveredFromRunId?: string;
  handoff?: HandoffEnvelope;
  failureReport?: FailureReport;
  outputRef?: RunOutputRef;
  error?: string;
  code?: string;
  multiModel?: true;
  multiModelGroupId?: string;
  runIds?: string[];
  runs?: PeerMultiModelSubItem[];
}

export function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

export function statusExitCode(status: string): number {
  if (status === 'completed') return 0;
  if (status === 'denied') return 2;
  return 1;
}

export function aggregateMultiModelStatus(statuses: readonly string[]): BotRunStatus {
  if (statuses.every((s) => s === 'completed')) return 'completed';
  if (statuses.every((s) => s === 'denied')) return 'denied';
  if (statuses.every((s) => s === 'timeout')) return 'timeout';
  if (statuses.every((s) => s === 'cancelled')) return 'cancelled';
  return 'failed';
}

export function parseIntArg(raw: string, flag: string): number {
  const num = Number(raw);
  if (!Number.isInteger(num)) throw new Error(`${flag} must be an integer, got "${raw}"`);
  return num;
}

export function parseBoolArg(raw: string, flag: string): boolean {
  const lower = raw.trim().toLowerCase();
  if (lower === 'true' || lower === '1' || lower === 'yes') return true;
  if (lower === 'false' || lower === '0' || lower === 'no') return false;
  throw new Error(`${flag} must be true or false, got "${raw}"`);
}

export function parseFlags(args: readonly string[]): ParsedFlags {
  const flags = new Map<string, string>();
  const multiFlags = new Map<string, string[]>();
  const bools = new Set<string>();
  const valueFlags = new Set([
    '--bot', '--task', '--task-file', '--cwd', '--context', '--from-run', '--model',
    '--spec-file', '--spec-json', '--concurrency', '--offset', '--limit',
    '--timeout-ms', '--idle-timeout-ms', '--data-dir', '--run-id', '--slot-id',
    '--progress-summary', '--inherit-sandbox', '--reason', '--wait-ms', '--mode',
  ]);
  const repeatableFlags = new Set(['--from-run', '--run-id', '--model']);

  const recordFlag = (key: string, val: string) => {
    flags.set(key, val);
    if (!repeatableFlags.has(key)) return;
    const prev = multiFlags.get(key) ?? [];
    if (key === '--model') {
      const trimmed = val.trim();
      if (trimmed) prev.push(trimmed);
    } else {
      for (const part of val.split(',').map((s) => s.trim()).filter(Boolean)) prev.push(part);
    }
    multiFlags.set(key, prev);
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--json' || arg === '--multi-model' || arg === '-h' || arg === '--help') {
      bools.add(arg);
      continue;
    }
    const eqIdx = arg.indexOf('=');
    if (eqIdx > 0 && valueFlags.has(arg.slice(0, eqIdx))) {
      recordFlag(arg.slice(0, eqIdx), arg.slice(eqIdx + 1));
      continue;
    }
    if (valueFlags.has(arg)) {
      if (i + 1 >= args.length) throw new Error(`Missing value for ${arg}`);
      recordFlag(arg, args[++i]);
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }
  return { flags, multiFlags, bools };
}

export function formatHumanError(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  const message = err instanceof Error ? err.message : String(err);
  if (code === 'EPERM' || code === 'EROFS' || code === 'EACCES') {
    return `${message}\n[ZeroGrok Peer Hint] Current bot sandbox blocked write access to ZeroGrok state/lock files. Configure the caller bot with permissionMode="full" when it needs to invoke peer bots.`;
  }
  if (err instanceof Error && err.name === 'BotRouterError' && typeof code === 'string') {
    return `[${code}] ${message}`;
  }
  return message;
}

export function readTaskFromFlags(flags: Map<string, string>, required = true): string | undefined {
  const inlineTask = flags.get('--task');
  const taskFile = flags.get('--task-file');
  if (inlineTask !== undefined && taskFile !== undefined) {
    throw new Error('Specify either --task or --task-file, not both');
  }
  const task = taskFile !== undefined ? readFileSync(path.resolve(taskFile), 'utf8') : inlineTask;
  if (required && (!task || !task.trim())) {
    throw new Error('Task must be non-empty (--task or --task-file)');
  }
  return task?.trim() ? task : undefined;
}

export function validateContextLength(rawContext: string | undefined, hint = ''): string | undefined {
  if (rawContext && rawContext.length > MAX_PEER_CONTEXT_CHARS) {
    throw new Error(`--context length ${rawContext.length} exceeds ${MAX_PEER_CONTEXT_CHARS} chars${hint}`);
  }
  return rawContext?.trim() || undefined;
}

export function parseBatchSpec(flags: Map<string, string>): { items: BatchSpecItem[]; concurrency: number | undefined } {
  const specFile = flags.get('--spec-file');
  const specJson = flags.get('--spec-json');
  if ((specFile === undefined) === (specJson === undefined)) {
    throw new Error('Specify either --spec-file <path> or --spec-json <json>');
  }
  const rawSpec = specFile !== undefined ? readFileSync(path.resolve(specFile), 'utf8') : specJson!;
  let parsedSpec: unknown;
  try {
    parsedSpec = JSON.parse(rawSpec);
  } catch (err) {
    throw new Error(`Invalid batch spec JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
  const itemsRaw = Array.isArray(parsedSpec)
    ? parsedSpec
    : parsedSpec && typeof parsedSpec === 'object' && Array.isArray((parsedSpec as { calls?: unknown }).calls)
      ? (parsedSpec as { calls: unknown[] }).calls
      : null;
  if (!itemsRaw || itemsRaw.length === 0 || itemsRaw.length > 5) {
    throw new Error('Batch spec must be a non-empty array (1..5 items)');
  }
  const defaultCwd = flags.get('--cwd')?.trim() || process.cwd();
  const concurrencyRaw = flags.get('--concurrency');
  const concurrency = concurrencyRaw !== undefined
    ? Math.max(1, Math.min(5, parseIntArg(concurrencyRaw, '--concurrency')))
    : undefined;

  const items: BatchSpecItem[] = itemsRaw.map((raw, idx) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`Batch item #${idx} must be an object`);
    }
    const obj = raw as Record<string, unknown>;
    const bot = typeof obj.bot === 'string' ? obj.bot.trim() : typeof obj.botId === 'string' ? obj.botId.trim() : '';
    const task = typeof obj.task === 'string' ? obj.task.trim() : '';
    if (!bot || !task) throw new Error(`Batch item #${idx} requires non-empty bot and task`);
    const context = typeof obj.context === 'string' ? obj.context : undefined;
    if (context && context.length > MAX_PEER_CONTEXT_CHARS) {
      throw new Error(`Batch item #${idx} context exceeds ${MAX_PEER_CONTEXT_CHARS} chars`);
    }
    return {
      bot,
      task,
      cwd: typeof obj.cwd === 'string' && obj.cwd.trim() ? obj.cwd.trim() : defaultCwd,
      ...(context?.trim() ? { context: context.trim() } : {}),
      ...(Array.isArray(obj.fromRunIds)
        ? { fromRunIds: obj.fromRunIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0) }
        : {}),
      ...(typeof obj.timeoutMs === 'number' && Number.isInteger(obj.timeoutMs) ? { timeoutMs: obj.timeoutMs } : {}),
      ...(typeof obj.multiModel === 'boolean' ? { multiModel: obj.multiModel } : {}),
      ...(Array.isArray(obj.models)
        ? { models: obj.models.filter((v): v is string => typeof v === 'string' && v.trim().length > 0) }
        : {}),
    };
  });
  return { items, concurrency };
}

export function renderPeerHandoff(params: {
  botId: string;
  runId: string;
  status: BotRunStatus | string;
  durationMs?: number;
  handoff: HandoffEnvelope;
  failureReport?: FailureReport;
  outputRef?: RunOutputRef;
}): string {
  return formatHandoffForPeer({
    botId: params.botId,
    runId: params.runId,
    status: params.status as BotRunStatus,
    durationMs: params.durationMs ?? 0,
    handoff: params.handoff,
    ...(params.failureReport ? { failureReport: params.failureReport } : {}),
    outputRef: params.outputRef,
    readHint: `peer read --run-id ${params.runId} --offset 0 --limit 4000`,
  });
}

export function printMultiModelRuns(botId: string, runs: readonly PeerMultiModelSubItem[]): void {
  for (const sub of runs) {
    const label = sub.modelProfileKey ?? sub.agent;
    if (sub.handoff) {
      process.stdout.write(
        `\n[${label}]${sub.diffPatchPath ? ` patch=${sub.diffPatchPath}` : ''}\n${renderPeerHandoff({
          botId,
          runId: sub.runId,
          status: sub.status,
          durationMs: sub.durationMs,
          handoff: sub.handoff,
          failureReport: sub.failureReport,
          outputRef: sub.outputRef,
        })}\n`,
      );
    } else {
      process.stdout.write(
        `- [${label}] runId=${sub.runId} status=${sub.status}${sub.error ? ` error=${sub.error}` : ''}\n`,
      );
    }
  }
}

export function printBatchResults(
  summary: { total: number; completed: number; failed: number },
  results: readonly PeerBatchResultItem[],
): void {
  process.stdout.write(`[ZeroGrok Batch Result] total=${summary.total} completed=${summary.completed} failed=${summary.failed}\n`);
  for (const r of results) {
    if (r.multiModel && r.runs?.length) {
      process.stdout.write(
        `\n[ZeroGrok Peer Multi-Model Batch Item] bot=${r.botId} group=${r.multiModelGroupId ?? ''} status=${r.status} count=${r.runs.length}\n`,
      );
      printMultiModelRuns(r.botId, r.runs);
    } else if (r.handoff && r.runId) {
      process.stdout.write(
        `\n${renderPeerHandoff({
          botId: r.botId,
          runId: r.runId,
          status: r.status,
          durationMs: r.durationMs,
          handoff: r.handoff,
          failureReport: r.failureReport,
          outputRef: r.outputRef,
        })}\n`,
      );
    } else {
      process.stdout.write(`- bot=${r.botId} status=${r.status} error=${r.error ?? 'none'}\n`);
    }
  }
}

export function printReadSlice(slice: {
  runId: string;
  offset: number;
  nextOffset: number | null;
  totalChars: number;
  text: string;
}, asJson: boolean): void {
  if (asJson) {
    writeJson(slice);
  } else {
    process.stdout.write(
      `[ZeroGrok Output Slice] runId=${slice.runId} offset=${slice.offset} nextOffset=${slice.nextOffset ?? 'eof'} totalChars=${slice.totalChars}\n\n${slice.text}\n`,
    );
  }
}
