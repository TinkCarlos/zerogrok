import type { BotRunStatus, FailureReport, HandoffEnvelope, RunOutputRef } from './types.ts';

export const MAX_PEER_CONTEXT_CHARS = 8_000;
export const PEER_RESULT_MAX_BYTES = 8_192;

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

export function formatHandoffForPeer(params: {
  botId: string;
  runId: string;
  status: BotRunStatus;
  durationMs: number;
  handoff: HandoffEnvelope;
  failureReport?: FailureReport;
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
    if (params.failureReport) {
      const fr = params.failureReport;
      lines.push(
        `FailureReport: [${fr.category}] steps=${fr.stepsCompleted} tools=${fr.toolCallsTotal}${fr.toolSummary ? ` (${fr.toolSummary})` : ''} action=${fr.recommendedAction} | ${fr.reason}`,
      );
      if (fr.touchedFiles.length > 0) {
        lines.push(`TouchedFiles: ${fr.touchedFiles.join(', ')}`);
      }
      if (fr.recentActions.length > 0) {
        lines.push(`RecentActions: ${fr.recentActions.join(' -> ')}`);
      }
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
