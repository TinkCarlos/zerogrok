import type { BotDispatchResult, BotRunRecord, MultiModelDispatchResult } from '../shared/types.ts';
import { truncateUtf8 } from '../shared/validation.ts';

function runsWireByteLength(runs: BotRunRecord[]): number {
  return Buffer.byteLength(JSON.stringify(jsonToolResult({ runs }, false, true)), 'utf8');
}

export function capRunsForMcpResult(
  runs: BotRunRecord[],
  maxWireBytes = 900 * 1024,
  preserveNodes = false,
): BotRunRecord[] {
  if (runs.length === 0) return runs;
  if (runsWireByteLength(runs) <= maxWireBytes) {
    return runs;
  }

  let current = runs;
  let perRunBudget = Math.max(512, Math.floor(maxWireBytes / (2 * current.length)) - 384);

  for (let attempt = 0; attempt < 12; attempt += 1) {
    const outBudget = Math.max(64, Math.floor(perRunBudget * 0.6));
    const errBudget = Math.max(64, Math.floor(perRunBudget * 0.2));
    const taskBudget = Math.max(64, Math.floor(perRunBudget * 0.15));
    const cmdBudget = Math.max(64, Math.floor(perRunBudget * 0.05));

    const capped = current.map((run) => ({
      ...run,
      output: truncateUtf8(run.output, outBudget),
      ...(run.error !== undefined ? { error: truncateUtf8(run.error, errBudget) } : {}),
      ...(run.lastProgress !== undefined ? { lastProgress: truncateUtf8(run.lastProgress, 256) } : {}),
      ...(run.recentStderr !== undefined ? { recentStderr: truncateUtf8(run.recentStderr, 512) } : {}),
      task: truncateUtf8(run.task, taskBudget),
      commandPreview: truncateUtf8(run.commandPreview, cmdBudget),
    }));

    if (runsWireByteLength(capped) <= maxWireBytes) {
      return capped;
    }

    perRunBudget = Math.max(128, Math.floor(perRunBudget * 0.5));
    if (attempt === 3 && preserveNodes) {
      current = capped.map(({ handoff, recentStderr, telemetry, failureReport, ...run }) => ({
        ...run,
        ...(handoff ? { handoff: { ...handoff, summary: truncateUtf8(handoff.summary, 256), artifacts: [], evidence: [], openIssues: undefined, unblock: undefined } } : {}),
        ...(failureReport ? { failureReport: { ...failureReport, tailExcerpt: undefined, recentActions: [], touchedFiles: [] } } : {}),
        ...(telemetry ? { telemetry: { ...telemetry, tools: telemetry.tools.slice(0, 8) } } : {}),
      }));
    } else if (preserveNodes) {
      current = capped;
    }
    if (!preserveNodes && attempt >= 3 && current.length > 1) {
      current = current.slice(0, Math.max(1, Math.floor(current.length / 2)));
    }
  }

  if (preserveNodes) {
    if (runsWireByteLength(current) <= maxWireBytes) return current;
    const trimmedNodes = current.map(({ recentStderr, lastProgress, changedFiles, failureReport, telemetry, handoff, ...run }) => {
      const cleanFailure = failureReport
        ? (() => {
            const { tailExcerpt: _te, ...restFr } = failureReport;
            return { ...restFr, reason: truncateUtf8(restFr.reason, 64), recentActions: [], touchedFiles: [] };
          })()
        : undefined;
      return {
        ...run,
        ...(handoff ? { handoff: { status: handoff.status, summary: truncateUtf8(handoff.summary, 64), artifacts: [], evidence: [], source: handoff.source } } : {}),
        ...(cleanFailure ? { failureReport: cleanFailure } : {}),
      };
    });
    if (runsWireByteLength(trimmedNodes) <= maxWireBytes) return trimmedNodes;
    const minimalNodes = trimmedNodes.map(({ handoff: _h, failureReport: _f, outputRef: _o, ...run }) => ({
      ...run,
      cwd: truncateUtf8(run.cwd, 128),
      botName: truncateUtf8(run.botName, 64),
      output: truncateUtf8(run.output, 64),
      ...(run.error !== undefined ? { error: truncateUtf8(run.error, 64) } : {}),
      task: truncateUtf8(run.task, 64),
      commandPreview: truncateUtf8(run.commandPreview, 64),
    }));
    return minimalNodes;
  }

  const fallback = current.slice(0, 1).map((run) => ({
    ...run,
    output: truncateUtf8(run.output, 256),
    ...(run.error !== undefined ? { error: truncateUtf8(run.error, 128) } : {}),
    ...(run.lastProgress !== undefined ? { lastProgress: truncateUtf8(run.lastProgress, 128) } : {}),
    ...(run.recentStderr !== undefined ? { recentStderr: truncateUtf8(run.recentStderr, 256) } : {}),
    task: truncateUtf8(run.task, 128),
    commandPreview: truncateUtf8(run.commandPreview, 128),
  }));
  if (runsWireByteLength(fallback) <= maxWireBytes) {
    return fallback;
  }

  return fallback.map((run) => ({
    ...run,
    cwd: truncateUtf8(run.cwd, 256),
    botName: truncateUtf8(run.botName, 100),
    output: truncateUtf8(run.output, 64),
    ...(run.error !== undefined ? { error: truncateUtf8(run.error, 64) } : {}),
    ...(run.lastProgress !== undefined ? { lastProgress: truncateUtf8(run.lastProgress, 64) } : {}),
    ...(run.recentStderr !== undefined ? { recentStderr: truncateUtf8(run.recentStderr, 64) } : {}),
    task: truncateUtf8(run.task, 64),
    commandPreview: truncateUtf8(run.commandPreview, 64),
  }));
}

function dispatchWireByteLength(result: BotDispatchResult, isError: boolean): number {
  return Buffer.byteLength(
    JSON.stringify(jsonToolResult(result as unknown as Record<string, unknown>, isError, true)),
    'utf8',
  );
}

export function capDispatchResultForMcp(
  result: BotDispatchResult,
  isError = false,
  maxWireBytes = 900 * 1024,
): BotDispatchResult {
  if (dispatchWireByteLength(result, isError) <= maxWireBytes) {
    return result;
  }

  let candidate: BotDispatchResult = result;
  if (dispatchWireByteLength({ ...candidate, output: '' }, isError) > maxWireBytes) {
    candidate = {
      ...candidate,
      output: '',
      ...(candidate.error !== undefined ? { error: truncateUtf8(candidate.error, 4096) } : {}),
      enforcementNote: truncateUtf8(candidate.enforcementNote, 256),
      botId: truncateUtf8(candidate.botId, 64),
      ...(candidate.lastProgress !== undefined ? { lastProgress: truncateUtf8(candidate.lastProgress, 256) } : {}),
      ...(candidate.recentStderr !== undefined ? { recentStderr: truncateUtf8(candidate.recentStderr, 512) } : {}),
    };
  }

  let lo = 0;
  let hi = Math.min(Buffer.byteLength(result.output, 'utf8'), maxWireBytes);
  let best: BotDispatchResult = { ...candidate, output: '' };

  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const next: BotDispatchResult = {
      ...candidate,
      output: mid === 0 ? '' : truncateUtf8(result.output, mid),
    };
    if (dispatchWireByteLength(next, isError) <= maxWireBytes) {
      best = next;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }

  return best;
}

export function capMultiModelDispatchResultForMcp(
  result: MultiModelDispatchResult,
  isError = false,
  maxWireBytes = 900 * 1024,
): MultiModelDispatchResult {
  const wireLen = (candidate: MultiModelDispatchResult) =>
    Buffer.byteLength(JSON.stringify(jsonToolResult(candidate as unknown as Record<string, unknown>, isError, true)), 'utf8');
  if (wireLen(result) <= maxWireBytes) return result;

  let current: MultiModelDispatchResult = {
    ...result,
    output: truncateUtf8(result.output, 32 * 1024),
    runs: result.runs.map((item) => ({
      ...item,
      output: truncateUtf8(item.output, 32 * 1024),
      ...(item.error ? { error: truncateUtf8(item.error, 2048) } : {}),
    })),
  };
  if (wireLen(current) <= maxWireBytes) return current;

  let perItemBudget = Math.max(512, Math.floor(maxWireBytes / Math.max(1, current.runs.length)) - 512);
  for (let i = 0; i < 6; i += 1) {
    current = {
      ...current,
      output: truncateUtf8(current.output, Math.max(512, perItemBudget)),
      runs: current.runs.map((item) => ({
        ...item,
        output: truncateUtf8(item.output, perItemBudget),
        ...(item.error ? { error: truncateUtf8(item.error, Math.min(1024, perItemBudget)) } : {}),
      })),
    };
    if (wireLen(current) <= maxWireBytes) return current;
    perItemBudget = Math.max(128, Math.floor(perItemBudget * 0.5));
  }

  // Strip optional multi-model metadata and clamp handoff/failureReport summaries if combined fields still exceed maxWireBytes.
  current = {
    ...current,
    output: truncateUtf8(current.output, 256),
    runs: current.runs.map(({ changedFiles: _cf, ...item }) => {
      const cleanFailure = item.failureReport
        ? (() => {
            const { tailExcerpt: _te, ...restFr } = item.failureReport;
            return { ...restFr, reason: truncateUtf8(restFr.reason, 128), recentActions: [], touchedFiles: [] };
          })()
        : undefined;
      return {
        ...item,
        output: truncateUtf8(item.output, 128),
        ...(item.error ? { error: truncateUtf8(item.error, 128) } : {}),
        ...(item.handoff
          ? { handoff: { status: item.handoff.status, summary: truncateUtf8(item.handoff.summary, 256), artifacts: [], evidence: [], source: item.handoff.source } }
          : {}),
        ...(cleanFailure ? { failureReport: cleanFailure } : {}),
        ...(item.telemetry ? { telemetry: { ...item.telemetry, tools: item.telemetry.tools.slice(0, 8) } } : {}),
      };
    }),
  };
  if (wireLen(current) <= maxWireBytes) return current;

  current = {
    ...current,
    output: truncateUtf8(current.output, 64),
    runs: current.runs.map(({ failureReport: _fr, telemetry: _tel, outputRef: _ref, ...item }) => ({
      ...item,
      output: truncateUtf8(item.output, 64),
      ...(item.error ? { error: truncateUtf8(item.error, 64) } : {}),
      ...(item.handoff
        ? { handoff: { status: item.handoff.status, summary: truncateUtf8(item.handoff.summary, 64), artifacts: [], evidence: [], source: item.handoff.source } }
        : {}),
    })),
  };
  if (wireLen(current) <= maxWireBytes) return current;

  return {
    ...current,
    output: truncateUtf8(current.output, 64),
    runs: current.runs.map(({ handoff: _h, ...item }) => ({
      ...item,
      output: truncateUtf8(item.output, 64),
      ...(item.error ? { error: truncateUtf8(item.error, 64) } : {}),
    })),
  };
}

export function jsonToolResult(payload: Record<string, unknown>, isError = false, compact = true) {
  return {
    ...(isError ? { isError: true } : {}),
    content: [{ type: 'text' as const, text: compact ? JSON.stringify(payload) : JSON.stringify(payload, null, 2) }],
    structuredContent: payload,
  };
}

