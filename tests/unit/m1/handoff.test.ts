import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  buildFallbackHandoff,
  capPeerWaitPayload,
  compactRunForSummary,
  formatHandoffForPeer,
  normalizeSubmittedHandoff,
  parseStructuredHandoffText,
  persistRunOutput,
  readRunOutputSlice,
} from '../../../src/mcp/handoff.ts';
import type { BotRunRecord } from '../../../src/shared/types.ts';

describe('Handoff envelope & output spillover', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agb-handoff-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('parses fenced zerogrok-handoff JSON block and picks the last valid block', () => {
    const raw = [
      'Initial analysis...',
      '```zerogrok-handoff',
      '{"status":"partial","summary":"draft","artifacts":[],"evidence":[]}',
      '```',
      'More logs...',
      '```zerogrok-handoff',
      JSON.stringify({
        status: 'done',
        summary: 'Implemented auth middleware and verified login flow.',
        artifacts: [{ path: 'src/auth.ts', kind: 'file', note: 'JWT guard' }],
        evidence: ['npm test passed (12/12)'],
        openIssues: ['None'],
      }),
      '```',
    ].join('\n');

    const parsed = parseStructuredHandoffText(raw);
    assert.ok(parsed);
    assert.equal(parsed.status, 'done');
    assert.equal(parsed.source, 'structured_text');
    assert.equal(parsed.summary, 'Implemented auth middleware and verified login flow.');
    assert.equal(parsed.artifacts[0]?.path, 'src/auth.ts');
    assert.deepEqual(parsed.evidence, ['npm test passed (12/12)']);
  });

  it('requires non-empty unblock when blocked via MCP submit and falls back cleanly on oversized raw text', () => {
    const missingUnblock = normalizeSubmittedHandoff(
      { status: 'blocked', summary: 'Cannot reach API', artifacts: [], evidence: [] },
      'mcp_tool',
      true,
    );
    assert.equal(missingUnblock.ok, false);

    const validBlocked = normalizeSubmittedHandoff(
      {
        status: 'blocked',
        summary: 'Login required',
        artifacts: [],
        evidence: ['HTTP 401'],
        unblock: 'Sign in on browser tab',
      },
      'mcp_tool',
      true,
    );
    assert.equal(validBlocked.ok, true);

    const huge = `${'HEAD_'.repeat(300)}${'M'.repeat(4_000)}${'_TAIL'.repeat(300)}`;
    const fallback = buildFallbackHandoff(huge, 'completed');
    assert.equal(fallback.source, 'fallback_excerpt');
    assert.equal(fallback.status, 'done');
    assert.ok(Buffer.byteLength(fallback.summary, 'utf8') <= 6_144);
    assert.ok(fallback.summary.includes('omitted'));

    const cjk = buildFallbackHandoff('测'.repeat(5_000), 'completed');
    assert.ok(Buffer.byteLength(cjk.summary, 'utf8') <= 6_144);
    assert.ok(cjk.summary.includes('omitted'));
  });

  it('accepts a ~2000-char CJK summary by bytes and rejects one over 6 KB', () => {
    const ok = normalizeSubmittedHandoff(
      { status: 'done', summary: '中'.repeat(2_000), artifacts: [], evidence: [] },
      'mcp_tool',
    );
    assert.equal(ok.ok, true);
    const tooBig = normalizeSubmittedHandoff(
      { status: 'done', summary: '中'.repeat(2_100), artifacts: [], evidence: [] },
      'mcp_tool',
    );
    assert.equal(tooBig.ok, false);
  });

  it('keeps status and full summary, drops evidence from the tail, and adds a peer_read hint when over 8 KB', () => {
    const summary = '要'.repeat(2_000);
    const evidence = Array.from({ length: 8 }, (_, i) => `E${i}-${'证'.repeat(230)}`);
    const formatted = formatHandoffForPeer({
      botId: 'qa-bot',
      runId: 'run-big',
      status: 'completed',
      durationMs: 1,
      handoff: { status: 'done', summary, artifacts: [], evidence, source: 'mcp_tool' },
      readHint: 'peer_read runId=run-big',
    });
    assert.ok(Buffer.byteLength(formatted, 'utf8') <= 8_192);
    assert.ok(formatted.includes('handoff_status=done'));
    assert.ok(formatted.includes(`Summary: ${summary}`));
    assert.ok(formatted.includes('E0-'));
    assert.ok(!formatted.includes('E7-'));
    assert.match(formatted, /EvidenceOmitted: \d+ trailing item\(s\); call peer_read with runId=run-big/);
    assert.ok(!formatted.includes('[truncated'));
  });

  it('persists full output atomically, slices deterministically, and formats <= 8KB peer summary', async () => {
    const fullText = Array.from({ length: 500 }, (_, i) => `line-${i}: payload-data`).join('\n');
    const ref = await persistRunOutput(tmpDir, 'run-123', fullText);
    assert.equal(ref.truncated, true);
    assert.equal(ref.bytes, Buffer.byteLength(fullText, 'utf8'));

    const page1 = await readRunOutputSlice(tmpDir, 'run-123', 0, 500);
    assert.equal(page1.offset, 0);
    assert.equal(page1.text.length, 500);
    assert.equal(page1.nextOffset, 500);

    const pageRest = await readRunOutputSlice(tmpDir, 'run-123', page1.nextOffset!, 8_000);
    assert.ok(pageRest.text.startsWith(fullText.slice(500, 520)));

    const run: BotRunRecord = {
      runId: 'run-123',
      botId: 'qa-bot',
      botName: 'QA',
      agent: 'pi',
      permissionMode: 'plan',
      cwd: tmpDir,
      task: 'Run suite',
      status: 'completed',
      exitCode: 0,
      output: fullText,
      commandPreview: 'pi',
      startedAt: new Date().toISOString(),
      handoff: {
        status: 'done',
        summary: 'All 12 checks passed.',
        artifacts: [{ path: 'report.png', kind: 'screenshot' }],
        evidence: ['npm test -> 0'],
        source: 'mcp_tool',
      },
      outputRef: ref,
    };

    const compacted = compactRunForSummary(run);
    assert.ok(Buffer.byteLength(compacted.output, 'utf8') <= 8_192);
    assert.ok(compacted.output.includes('All 12 checks passed.'));

    const formatted = formatHandoffForPeer({
      botId: 'qa-bot',
      runId: 'run-123',
      status: 'completed',
      durationMs: 1200,
      handoff: run.handoff!,
      outputRef: ref,
      readHint: 'peer read --run-id run-123',
    });
    assert.ok(Buffer.byteLength(formatted, 'utf8') <= 8_192);
    assert.ok(formatted.includes('DetailRef: runId=run-123'));
    assert.ok(!formatted.includes('EvidenceOmitted'));
  });

  it('parses OpenBot-style 3-line Status/Result/Evidence replies and auto-fills unblock when blocked', () => {
    const threeLineDone = [
      'Checked target files.',
      'Status: done',
      'Result: Verified reverse git apply and all 3 README links.',
      'Evidence: git apply --check -> 0 | tests/unit/m1 passed',
    ].join('\n');
    const parsedDone = parseStructuredHandoffText(threeLineDone);
    assert.ok(parsedDone);
    assert.equal(parsedDone.source, 'structured_text');
    assert.equal(parsedDone.status, 'done');
    assert.equal(parsedDone.summary, 'Verified reverse git apply and all 3 README links.');
    assert.deepEqual(parsedDone.evidence, ['git apply --check -> 0', 'tests/unit/m1 passed']);

    const threeLineBlockedNoUnblock = [
      'Earlier draft Status: partial',
      'Result: Ignore earlier draft',
      '',
      'Status: blocked',
      'Result: Waiting for user login in browser profile 21 before continuing.',
      'Evidence: none',
    ].join('\n');
    const parsedBlocked = parseStructuredHandoffText(threeLineBlockedNoUnblock);
    assert.ok(parsedBlocked);
    assert.equal(parsedBlocked.status, 'blocked');
    assert.equal(parsedBlocked.summary, 'Waiting for user login in browser profile 21 before continuing.');
    assert.equal(parsedBlocked.unblock, 'Waiting for user login in browser profile 21 before continuing.');
    assert.deepEqual(parsedBlocked.evidence, []);
  });

  it('caps peer_wait multi-run payloads <= 8 KB while preserving status + summary and trimming trailing evidence', () => {
    const s1 = '甲'.repeat(900);
    const s2 = '乙'.repeat(900);
    const makeEvidence = (prefix: string) =>
      Array.from({ length: 8 }, (_, idx) => `${prefix}-${idx}-${'证'.repeat(70)}`);

    const capped = capPeerWaitPayload({
      settled: true,
      summary: { total: 2, running: 0, completed: 2, failed: 0, blocked: 0 },
      results: [
        {
          runId: 'wait-run-1',
          botId: 'code-reviewer',
          status: 'completed',
          durationMs: 1200,
          handoff: {
            status: 'done',
            summary: s1,
            artifacts: [],
            evidence: makeEvidence('R1'),
            source: 'mcp_tool',
          },
        },
        {
          runId: 'wait-run-2',
          botId: 'adversary-verifier',
          status: 'completed',
          durationMs: 950,
          handoff: {
            status: 'done',
            summary: s2,
            artifacts: [],
            evidence: makeEvidence('R2'),
            source: 'mcp_tool',
          },
        },
      ],
    });

    assert.ok(Buffer.byteLength(JSON.stringify(capped), 'utf8') <= 8_192);
    assert.equal(capped.results[0].handoff?.summary, s1);
    assert.equal(capped.results[1].handoff?.summary, s2);
    assert.ok(
      capped.results.some((r) => r.evidenceOmitted?.includes('call peer_read with runId=')),
      'Expected trailing evidence omission hint referencing peer_read',
    );

    // Heavy artifacts + 10-node outputRef/error/unblock case stays strictly <= 8,192 bytes
    const heavyArtifacts = Array.from({ length: 16 }, (_, i) => ({
      path: `/workspace/packages/module-${i}/reports/verification-artifact-${'x'.repeat(120)}.json`,
      kind: 'report' as const,
      note: 'n'.repeat(200),
    }));
    const tenNodes = capPeerWaitPayload({
      settled: true,
      summary: { total: 10, running: 0, completed: 5, failed: 5, blocked: 0 },
      results: Array.from({ length: 10 }, (_, i) => ({
        runId: `node-run-${i}-00000000`,
        botId: `worker-${i}`,
        status: i < 5 ? ('completed' as const) : ('failed' as const),
        durationMs: 2500,
        outputRef: {
          runId: `node-run-${i}-00000000`,
          path: `/Users/test/plugin_data/run-outputs/node-run-${i}-00000000.txt`,
          bytes: 32_000,
          truncated: true,
        },
        ...(i >= 5 ? { error: 'E'.repeat(580) } : {}),
        handoff: {
          status: i < 5 ? ('done' as const) : ('blocked' as const),
          summary: '摘'.repeat(1_200),
          artifacts: heavyArtifacts,
          evidence: makeEvidence(`N${i}`),
          openIssues: ['issue-1-' + 'q'.repeat(180), 'issue-2-' + 'q'.repeat(180)],
          unblock: 'U'.repeat(380),
          source: 'mcp_tool' as const,
        },
      })),
    });
    assert.ok(
      Buffer.byteLength(JSON.stringify(tenNodes), 'utf8') <= 8_192,
      `Expected <= 8192 bytes, got ${Buffer.byteLength(JSON.stringify(tenNodes), 'utf8')}`,
    );

    // 18-node full-UUID multi-wave case (omitted runIds) also stays strictly <= 8,192 bytes without broken UUID suffixes
    const eighteenUuidNodes = capPeerWaitPayload({
      settled: true,
      summary: { total: 18, running: 0, completed: 9, failed: 9, blocked: 0 },
      results: Array.from({ length: 18 }, (_, i) => {
        const uuid = `550e8400-e29b-41d4-a716-4466554400${String(i).padStart(2, '0')}`;
        return {
          runId: uuid,
          botId: `multi-wave-worker-${i}`,
          status: i < 9 ? ('completed' as const) : ('failed' as const),
          durationMs: 3100,
          outputRef: {
            runId: uuid,
            path: `/Users/test/plugin_data/run-outputs/${uuid}.txt`,
            bytes: 48_000,
            truncated: true,
          },
          ...(i >= 9 ? { error: 'E'.repeat(580) } : {}),
          handoff: {
            status: i < 9 ? ('done' as const) : ('blocked' as const),
            summary: `节点摘要-${i}-` + '要'.repeat(800),
            artifacts: heavyArtifacts.slice(0, 4),
            evidence: makeEvidence(`W${i}`),
            unblock: 'U'.repeat(380),
            source: 'mcp_tool' as const,
          },
        };
      }),
    });
    const eighteenSerialized = JSON.stringify(eighteenUuidNodes);
    assert.ok(
      Buffer.byteLength(eighteenSerialized, 'utf8') <= 8_192,
      `Expected <= 8192 bytes for 18 UUID nodes, got ${Buffer.byteLength(eighteenSerialized, 'utf8')}`,
    );
    assert.ok(eighteenUuidNodes.results.every((r) => r.handoff?.summary.startsWith('节点摘要-')));
  });

  it('builds non-interactive child scope prompt and renders TaskContract guardrails only when present', async () => {
    const { buildChildExecutionScopePrompt, buildTaskContractPrompt } = await import(
      '../../../src/mcp/handoff.ts'
    );
    const childScope = buildChildExecutionScopePrompt();
    assert.ok(childScope.startsWith('[ZeroGrok Child Execution]\n'));
    assert.match(childScope, /never invoke user-question tools \(such as ask_question\)/);
    assert.match(childScope, /Report pre-existing unrelated base failures in openIssues/);
    assert.match(childScope, /never run git commit, git push, branch switches, or deployments/);

    assert.equal(buildTaskContractPrompt({ isolationMode: 'cow' }), undefined);
    assert.equal(
      buildTaskContractPrompt({ writeScopeGlobs: ['  '], forbiddenPatterns: [], objectiveGates: [] }),
      undefined,
    );

    const rendered = buildTaskContractPrompt({
      isolationMode: 'cow',
      writeScopeGlobs: ['src/mcp/**', 'tests/unit/**'],
      forbiddenPatterns: ['console\\.log'],
      requireMcpHandoff: true,
      objectiveGates: [
        { kind: 'shell_command', id: 'typecheck', cmd: 'npm', args: ['run', 'typecheck'], expect_exit_code: 0 },
        { kind: 'file_exists', id: 'manifest', path: 'dist/build-manifest.json', min_bytes: 10 },
        { kind: 'file_contains_regex', id: 'hdr', path: 'README.md', pattern: '^# ZeroGrok' },
        { kind: 'diff_non_empty', id: 'touched', path_globs: ['src/**'] },
        { kind: 'no_forbidden_changes', id: 'clean' },
      ],
    });
    assert.ok(rendered);
    assert.ok(rendered.startsWith('[Task Contract]\n'));
    assert.match(rendered, /Isolation mode: cow\./);
    assert.match(rendered, /src\/mcp\/\*\*, tests\/unit\/\*\*/);
    assert.match(rendered, /Forbidden diff\/content patterns: console\\\.log/);
    assert.match(rendered, /typecheck \(shell: `npm run typecheck` -> exit 0\)/);
    assert.match(rendered, /manifest \(file_exists: dist\/build-manifest\.json, >=10B\)/);
    assert.match(rendered, /hdr \(file_contains_regex: README\.md ~ \/\^# ZeroGrok\/\)/);
    assert.match(rendered, /touched \(diff_non_empty in src\/\*\*\)/);
    assert.match(rendered, /clean \(no_forbidden_changes\)/);
    assert.match(rendered, /submit_handoff/);
  });

  it('builds compact FailureReport, strips/deduplicates recovery blocks, and caps 18-node peer_wait with failureReports <= 8KB', async () => {
    const {
      buildFailureReport,
      buildPriorAttemptRecoveryContext,
      stripPriorAttemptRecoveryContext,
    } = await import('../../../src/mcp/handoff.ts');

    const report = buildFailureReport({
      status: 'failed',
      errorText: 'guardrail tripped: SemanticStall { stall_ms: 300111 }',
      stderr: 'root agent idle',
      telemetry: {
        steps: { value: 12, unit: 'turn' },
        tools: [
          { name: 'read_file', count: 19, running: 0, errors: 0 },
          { name: 'edit_file', count: 5, running: 0, errors: 0 },
        ],
        totalToolCalls: 24,
        throughSeq: 40,
      },
      events: [
        {
          seq: 1,
          at: '2026-12-03T01:33:00.000Z',
          runId: 'run-fail-1',
          botId: 'bot-680f2e1e',
          botName: '后端开发',
          kind: 'tool_end',
          toolName: 'edit_file',
          text: '/Users/libo/projects/app/src/router.ts (L10-L20)',
        },
        {
          seq: 2,
          at: '2026-12-03T01:34:00.000Z',
          runId: 'run-fail-1',
          botId: 'bot-680f2e1e',
          botName: '后端开发',
          kind: 'tool_start',
          toolName: 'run_command',
          text: 'npm test',
        },
      ],
      attemptEpoch: 1,
      maxEpochs: 4,
    });

    assert.equal(report.category, 'semantic_stall');
    assert.equal(report.recoverable, true);
    assert.equal(report.recommendedAction, 'hot_swap_same_bot');
    assert.equal(report.stepsCompleted, 12);
    assert.equal(report.toolCallsTotal, 24);
    assert.deepEqual(report.touchedFiles, ['/Users/libo/projects/app/src/router.ts']);
    assert.equal(report.recentActions.length, 2);

    const quotaReport = buildFailureReport({
      status: 'failed',
      stderr: "You've hit your usage limit. Try again later.",
    });
    assert.equal(quotaReport.category, 'quota_or_rate_limit');
    assert.equal(quotaReport.recoverable, false);
    assert.equal(quotaReport.recommendedAction, 'hot_swap_fallback_bot');

    const gateReport = buildFailureReport({
      status: 'failed',
      errorText: 'OBJECTIVE_GATE_FAILED: typecheck exited 1',
      attemptEpoch: 1,
      maxEpochs: 4,
    });
    assert.equal(gateReport.category, 'contract_gate_failed');
    assert.equal(gateReport.recommendedAction, 'revise_task_or_scope');

    const recovery = buildPriorAttemptRecoveryContext({
      sourceRunId: 'run-fail-1',
      sourceBotId: 'bot-680f2e1e',
      sourceEpoch: 1,
      isolationMode: 'cow',
      report,
    });
    const combined = `BASE_CONTEXT\n\n${recovery}`;
    assert.equal(stripPriorAttemptRecoveryContext(combined), 'BASE_CONTEXT');

    // 18 failed nodes carrying FailureReports must still fit strictly <= 8,192 bytes in capPeerWaitPayload.
    const cappedFailed = capPeerWaitPayload({
      settled: true,
      summary: { total: 18, running: 0, completed: 0, failed: 18, blocked: 0 },
      results: Array.from({ length: 18 }, (_, i) => ({
        runId: `550e8400-e29b-41d4-a716-4466554401${String(i).padStart(2, '0')}`,
        botId: `worker-${i}`,
        status: 'failed' as const,
        durationMs: 300_000,
        failureReport: {
          ...report,
          reason: `SemanticStall reason ${i}: ` + '错'.repeat(120),
          touchedFiles: ['/a/b/c.ts', '/d/e/f.ts'],
        },
        handoff: {
          status: 'failed' as const,
          summary: `failed node ${i}: ` + '异'.repeat(300),
          artifacts: [],
          evidence: [],
          source: 'fallback_excerpt' as const,
        },
      })),
    });
    assert.ok(Buffer.byteLength(JSON.stringify(cappedFailed), 'utf8') <= 8_192);
  });

  it('renders progressSummary, inherited sandbox edits, and re-linked child runs in recovery context', async () => {
    const { buildPriorAttemptRecoveryContext, stripPriorAttemptRecoveryContext } = await import(
      '../../../src/mcp/handoff.ts'
    );
    const ctx = buildPriorAttemptRecoveryContext({
      sourceRunId: 'run-be-1',
      sourceBotId: 'bot-680f2e1e',
      sourceEpoch: 1,
      isolationMode: 'cow',
      progressSummary: 'Already created DB migration and UserService; only unit tests remain.',
      inheritedSandbox: true,
      inheritedChangedFiles: ['+ src/user.ts', '~ src/routes.ts'],
      linkedChildren: [
        {
          runId: 'run-test-1',
          slotId: 'slot-test-1',
          botId: 'bot-d02da751',
          botName: '测试用例编写专家',
          status: 'completed',
          summary: 'Generated 4 API test cases',
        },
      ],
    });
    assert.match(ctx, /Coordinator \/ Parent Progress Summary: Already created DB migration/);
    assert.match(ctx, /Inherited sandbox changes from prior attempt: \+ src\/user\.ts, ~ src\/routes\.ts/);
    assert.match(ctx, /ALREADY INHERITS uncommitted edits/);
    assert.match(ctx, /Re-linked downstream child runs/);
    assert.match(ctx, /runId=run-test-1 slotId=slot-test-1 bot=bot-d02da751/);
    assert.equal(stripPriorAttemptRecoveryContext(`HEADER\n\n${ctx}`), 'HEADER');
  });

  it('recovers variant handoff fences, trailing commas, comments, unfenced trailing JSON, synonyms, and transient transport classification', async () => {
    const { classifyFailureCategory } = await import('../../../src/mcp/handoff.ts');

    // 1. Variant fence (```zerogrok_handoff) + trailing comma + // comment + status synonym + string evidence
    const noisyFence = [
      'Done working.',
      '```zerogrok_handoff',
      '{',
      '  // LLM comment inside JSON',
      '  "status": "COMPLETED",',
      '  "result": "Refactored cache safely.",',
      '  "artifacts": [{"path": "src/store/bot-store.ts", "kind": "file",}],',
      '  "evidence": "bot-store.test.ts 20/20 passed",',
      '  "openIssues": "none",',
      '}',
      '```',
    ].join('\n');
    const p1 = parseStructuredHandoffText(noisyFence);
    assert.ok(p1);
    assert.equal(p1.status, 'done');
    assert.equal(p1.summary, 'Refactored cache safely.');
    assert.deepEqual(p1.evidence, ['bot-store.test.ts 20/20 passed']);
    assert.equal(p1.openIssues, undefined);

    // 2. Malformed last fence falls back to earlier valid fence
    const brokenLast = [
      '```handoff',
      '{"status":"done","summary":"Earlier valid handoff","artifacts":[],"evidence":["ok"]}',
      '```',
      '```zerogrok-handoff',
      '{"status":"done","summary":"truncated...',
      '```',
    ].join('\n');
    const p2 = parseStructuredHandoffText(brokenLast);
    assert.equal(p2?.summary, 'Earlier valid handoff');

    // 3. Generic ```json fence matching handoff shape
    const genericJson = 'Summary:\n```json\n{"status":"partial","summary":"2 of 3 modules updated","evidence":["m1 ok"]}\n```';
    const p3 = parseStructuredHandoffText(genericJson);
    assert.equal(p3?.status, 'partial');
    assert.equal(p3?.summary, '2 of 3 modules updated');

    // 4. Unfenced trailing JSON handoff object
    const unfenced = 'All checks finished.\n{"status":"success","summary":"Unfenced handoff recovered","artifacts":[]}';
    const p4 = parseStructuredHandoffText(unfenced);
    assert.equal(p4?.status, 'done');
    assert.equal(p4?.summary, 'Unfenced handoff recovered');

    // 5. Transient network/gateway failures classify as recoverable transport_timeout
    for (const msg of ['Error: read ECONNRESET', 'HTTP 503 Service Unavailable', 'upstream socket hang up']) {
      const c = classifyFailureCategory({ status: 'failed', stderr: msg, attemptEpoch: 1, maxEpochs: 4 });
      assert.equal(c.category, 'transport_timeout', msg);
      assert.equal(c.recoverable, true, msg);
      assert.equal(c.recommendedAction, 'hot_swap_same_bot', msg);
    }

    // 6. compactRunForSummary avoids duplicating large structured handoff summaries into output
    const longSummary = 'S'.repeat(2_000);
    const compacted = compactRunForSummary({
      runId: 'r-compact',
      botId: 'b1',
      botName: 'B1',
      agent: 'codex',
      permissionMode: 'plan',
      cwd: tmpDir,
      task: 't',
      status: 'completed',
      exitCode: 0,
      output: longSummary,
      commandPreview: 'codex',
      startedAt: new Date().toISOString(),
      handoff: {
        status: 'done',
        summary: longSummary,
        artifacts: [{ path: 'a.ts', kind: 'file' }],
        evidence: ['ev-1'],
        source: 'mcp_tool',
      },
    });
    assert.ok(Buffer.byteLength(compacted.output, 'utf8') <= 280);
    assert.equal(compacted.handoff?.summary, longSummary);

    // 7. Trailing comma & comment repair must NOT corrupt string literals containing `, ]`, `, }`, or `//` URLs.
    const literalFence = [
      '```zerogrok-handoff',
      '{',
      '  "status": "done",',
      '  "summary": "Fixed [a, ] and {k: v, } at https://example.com/a//b",',
      '  "artifacts": [],',
      '}',
      '```',
    ].join('\n');
    const pLiteral = parseStructuredHandoffText(literalFence);
    assert.equal(pLiteral?.summary, 'Fixed [a, ] and {k: v, } at https://example.com/a//b');

    // 8. Non-handoff generic ```json / trailing API responses must NOT cause false positives or override 3-line handoffs.
    const apiWithThreeLine = [
      'Checked health endpoint:',
      '```json',
      '{"status":"ok","result":"pong"}',
      '```',
      'Status: done',
      'Result: Real 3-line handoff summary',
    ].join('\n');
    assert.equal(parseStructuredHandoffText(apiWithThreeLine)?.summary, 'Real 3-line handoff summary');

    const apiOnlyFence = 'Health:\n```json\n{"status":"ok","result":"pong"}\n```\nAll systems nominal.';
    assert.equal(parseStructuredHandoffText(apiOnlyFence), undefined);

    const apiOnlyTrailing = 'Health check:\n{"status":"ok","result":"pong"}';
    assert.equal(parseStructuredHandoffText(apiOnlyTrailing), undefined);

    // 9. Bare numbers 502/503/504 in worker stdout must NOT be misclassified as transport_timeout.
    const bareNumberCrash = classifyFailureCategory({
      status: 'failed',
      errorText: 'Process exited with code 1',
      rawOutput: 'AssertionError at line 502: 504 tests failed',
      attemptEpoch: 1,
      maxEpochs: 4,
    });
    assert.equal(bareNumberCrash.category, 'worker_crash');

    // 10. Prose mentioning ```handoff mid-line must NOT eat subsequent real fenced handoff,
    // and inline ``` inside JSON string values must NOT truncate the fence.
    const proseBeforeReal = [
      'Format as ```handoff',
      'and return:',
      '```handoff',
      '{"status":"done","summary":"Real handoff after prose","artifacts":[],"evidence":[]}',
      '```',
    ].join('\n');
    assert.equal(parseStructuredHandoffText(proseBeforeReal)?.summary, 'Real handoff after prose');

    const backticksInsideJson = [
      '```zerogrok-handoff',
      '{"status":"done","summary":"Fixed ```ts\\ncode\\n``` block","artifacts":[],"evidence":[]}',
      '```',
    ].join('\n');
    assert.equal(parseStructuredHandoffText(backticksInsideJson)?.summary, 'Fixed ```ts\ncode\n``` block');

    // 11. Words ending in "code"/"error" (e.g. "decode 502") must NOT match TRANSIENT_TRANSPORT_RE.
    const decodeCrash = classifyFailureCategory({
      status: 'failed',
      errorText: 'Process exited with code 1',
      rawOutput: 'Failed to decode 502 records in batch',
      attemptEpoch: 1,
      maxEpochs: 4,
    });
    assert.equal(decodeCrash.category, 'worker_crash');

    // 12. High fan-out (40 children with >=60-byte handoff summaries) must strictly cap <= 8192 bytes.
    const fortyResults = Array.from({ length: 40 }, (_, idx) => ({
      runId: `run-wave-${idx}-0000-0000-000000000000`,
      botId: `worker-${idx}`,
      status: 'completed' as const,
      durationMs: 100 + idx,
      handoff: {
        status: 'done' as const,
        summary: `Detailed verification summary for worker wave item #${idx} exceeding 48 bytes threshold.`,
        artifacts: [],
        evidence: [],
        source: 'mcp_tool' as const,
      },
    }));
    const cappedWave = capPeerWaitPayload({
      settled: true,
      summary: { total: 40, running: 0, completed: 40, failed: 0, blocked: 0 },
      results: fortyResults,
    });
    assert.ok(
      Buffer.byteLength(JSON.stringify(cappedWave), 'utf8') <= 8_192,
      `capPeerWaitPayload exceeded 8192B: ${Buffer.byteLength(JSON.stringify(cappedWave), 'utf8')}`,
    );
  });
});
