import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  RunTelemetryAccumulator,
  appendRunEvents,
  readRunEvents,
  resolveRunEventsPath,
  summarizeToolAction,
} from '../../../src/mcp/telemetry.ts';
import { defaultCommandRunner } from '../../../src/adapters/interface.ts';

describe('RunTelemetryAccumulator & JSONL stream log', () => {
  it('captures codex model, reasoning, turns, deduplicated tool calls, and token usage without double-counting cache', () => {
    const acc = new RunTelemetryAccumulator({
      runId: 'run-codex-1',
      botId: 'architect',
      botName: '架构师',
      agent: 'codex',
      requestedModel: 'gpt-6.2-astra',
      requestedReasoningEffort: 'high',
      task: '检查运行数据模型',
      startedAt: '2026-11-30T02:00:00.000Z',
    });

    acc.ingestLine(JSON.stringify({ type: 'item.started', item: { id: 'cmd-1', type: 'command_execution', command: 'rg -n foo' } }));
    acc.ingestLine(JSON.stringify({ type: 'item.completed', item: { id: 'cmd-1', type: 'command_execution', command: 'rg -n foo', status: 'completed', exit_code: 0 } }));
    acc.ingestLine(JSON.stringify({ type: 'item.completed', item: { id: 'rs-1', type: 'reasoning', text: '先检查 router 链路' } }));
    acc.ingestLine(JSON.stringify({ type: 'item.completed', item: { id: 'msg-1', type: 'agent_message', text: '已完成字段核查' } }));
    acc.ingestLine(JSON.stringify({
      type: 'turn.completed',
      usage: { input_tokens: 12000, cached_input_tokens: 5000, output_tokens: 1800 },
    }));

    const snap = acc.snapshot();
    assert.equal(snap.requestedModel, 'gpt-6.2-astra');
    assert.equal(snap.requestedReasoningEffort, 'high');
    assert.equal(snap.steps?.value, 2);
    assert.equal(snap.steps?.unit, 'step');
    assert.deepEqual(snap.usage, {
      inputTokens: 12000,
      outputTokens: 1800,
      cacheReadTokens: 5000,
      totalTokens: 13800,
    });
    assert.equal(snap.totalToolCalls, 1);
    assert.deepEqual(snap.tools, [{ name: 'bash', count: 1, running: 0, errors: 0 }]);

    const { events } = acc.getEvents(0, 50);
    assert.deepEqual(
      events.map((e) => e.kind),
      ['task', 'tool_start', 'tool_end', 'thinking', 'message'],
    );
  });

  it('coalesces pi delta chunks into final message_end without duplication and extracts reported model/thinking', () => {
    const acc = new RunTelemetryAccumulator({
      runId: 'run-pi-1',
      botId: 'web',
      botName: 'web端开发',
      agent: 'pi',
      requestedModel: 'gemini-neon',
      requestedReasoningEffort: 'xhigh',
      task: '实现一体化面板',
      startedAt: '2026-11-30T02:00:00.000Z',
    });

    acc.ingestLine(JSON.stringify({
      type: 'message_update',
      message: { id: 'm1' },
      assistantMessageEvent: { type: 'text_delta', delta: '正在重构 ' },
    }));
    acc.ingestLine(JSON.stringify({
      type: 'message_update',
      message: { id: 'm1' },
      assistantMessageEvent: { type: 'text_delta', delta: 'UI 布局' },
    }));
    acc.ingestLine(JSON.stringify({ type: 'tool_execution_start', toolCallId: 'tc-1', toolName: 'read_file' }));
    acc.ingestLine(JSON.stringify({ type: 'tool_execution_end', toolCallId: 'tc-1', toolName: 'read_file', isError: false }));
    acc.ingestLine(JSON.stringify({
      type: 'message_end',
      message: {
        id: 'm1',
        role: 'assistant',
        model: 'gemini-neon',
        providerThinkingLevel: '2',
        usage: { input: 2000, output: 500, cacheRead: 1000, totalTokens: 3500 },
        content: [{ type: 'text', text: '正在重构 UI 布局并补充样式。' }],
      },
    }));
    acc.ingestLine(JSON.stringify({ type: 'turn_end' }));

    const snap = acc.snapshot();
    assert.equal(snap.reportedModel, 'gemini-neon');
    assert.equal(snap.reportedReasoningEffort, '2');
    assert.equal(snap.steps?.value, 1);
    assert.equal(snap.usage?.totalTokens, 3500);
    assert.equal(snap.totalToolCalls, 1);

    const messages = acc.getEvents(0, 50).events.filter((e) => e.kind === 'message');
    assert.equal(messages.length, 1);
    assert.equal(messages[0].text, '正在重构 UI 布局并补充样式。');
  });

  it('handles cursor authoritative result.usage and opencode step_finish + tool_use deduplication', () => {
    const cursor = new RunTelemetryAccumulator({
      runId: 'run-cursor-1',
      botId: 'ui-designer',
      botName: 'UI 设计师',
      agent: 'cursor',
      task: '设计布局',
      startedAt: '2026-11-30T02:00:00.000Z',
    });
    cursor.ingestLine(JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-4-sonnet' }));
    cursor.ingestLine(JSON.stringify({ type: 'tool_call', subtype: 'started', call_id: 'c1', tool_call: { readToolCall: {} } }));
    cursor.ingestLine(JSON.stringify({ type: 'tool_call', subtype: 'completed', call_id: 'c1', tool_call: { readToolCall: { result: {} } } }));
    cursor.ingestLine(JSON.stringify({ type: 'usage', model_call_id: 'mc1', usage: { input_tokens: 100, output_tokens: 50 } }));
    cursor.ingestLine(JSON.stringify({ type: 'result', result: 'Done', usage: { input_tokens: 120, output_tokens: 60, total_tokens: 180 } }));

    const cSnap = cursor.snapshot();
    assert.equal(cSnap.reportedModel, 'claude-4-sonnet');
    assert.equal(cSnap.steps?.value, 1);
    assert.equal(cSnap.steps?.unit, 'call');
    assert.equal(cSnap.usage?.totalTokens, 180);
    assert.deepEqual(cSnap.tools, [{ name: 'read', count: 1, running: 0, errors: 0 }]);

    const oc = new RunTelemetryAccumulator({
      runId: 'run-oc-1',
      botId: 'researcher',
      botName: '调研',
      agent: 'opencode',
      task: '核查文档',
      startedAt: '2026-11-30T02:00:00.000Z',
    });
    oc.ingestLine(JSON.stringify({ type: 'tool_use', part: { id: 'p1', tool: 'grep', state: { status: 'running' } } }));
    oc.ingestLine(JSON.stringify({ type: 'tool_use', part: { id: 'p1', tool: 'grep', state: { status: 'error', error: 'timeout' } } }));
    oc.ingestLine(JSON.stringify({ type: 'step_finish', part: { id: 's1', tokens: { input: 300, output: 100, reasoning: 50, cache: { read: 20 } } } }));
    oc.finalize('failed', '', 'aborted');

    const oSnap = oc.snapshot();
    assert.equal(oSnap.steps?.value, 1);
    assert.equal(oSnap.steps?.unit, 'step');
    assert.equal(oSnap.steps?.partial, true);
    assert.equal(oSnap.usage?.totalTokens, 470);
    assert.deepEqual(oSnap.tools, [{ name: 'grep', count: 1, running: 0, errors: 1 }]);
  });

  it('persists and queries per-run JSONL events incrementally', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'zg-telemetry-'));
    try {
      const acc = new RunTelemetryAccumulator({
        runId: 'run-disk-1',
        botId: 'web',
        botName: 'web端开发',
        agent: 'pi',
        task: '任务指令',
        startedAt: '2026-11-30T02:00:00.000Z',
      });
      await appendRunEvents(dir, 'run-disk-1', acc.getInitialEvents());
      const evs = acc.ingestLine(JSON.stringify({ type: 'tool_execution_start', toolCallId: 't1', toolName: 'edit' }));
      await appendRunEvents(dir, 'run-disk-1', evs);

      const page1 = await readRunEvents(dir, 'run-disk-1', { afterSeq: 0, limit: 1 });
      assert.equal(page1.events.length, 1);
      assert.equal(page1.events[0].kind, 'task');
      assert.equal(page1.hasMore, true);

      const page2 = await readRunEvents(dir, 'run-disk-1', { afterSeq: page1.nextSeq, limit: 10 });
      assert.equal(page2.events.length, 1);
      assert.equal(page2.events[0].kind, 'tool_start');
      assert.equal(page2.hasMore, false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('decodes multi-byte UTF-8 CJK characters split across stdout chunks without U+FFFD', async () => {
    // Verify via a real node child process emitting split UTF-8 bytes of "中文"
    const res = await defaultCommandRunner({
      cmd: process.execPath,
      args: [
        '-e',
        'const b = Buffer.from("中文测试\\n", "utf8"); process.stdout.write(b.subarray(0, 2)); setTimeout(() => process.stdout.write(b.subarray(2)), 20);',
      ],
      cwd: process.cwd(),
      onStdout: (chunk) => {
        assert.equal(chunk.includes('\uFFFD'), false);
      },
    });
    assert.equal(res.exitCode, 0);
    assert.equal(res.stdout, '中文测试\n');
  });

  it('tracks pi failed tool_execution_end, preserves ascending seq on messageId updates, and validates cursor errors/paths', () => {
    const acc = new RunTelemetryAccumulator({
      runId: 'run-pi-err',
      botId: 'web',
      botName: 'web端开发',
      agent: 'pi',
      task: '检查失败工具与乱序分页',
      startedAt: '2026-11-30T02:00:00.000Z',
    });

    acc.ingestLine(JSON.stringify({
      type: 'message_update',
      message: { id: 'm1' },
      assistantMessageEvent: { type: 'text_delta', delta: '开始分析问题' },
    }));
    acc.ingestLine(JSON.stringify({ type: 'tool_execution_start', toolCallId: 'tc-err', toolName: 'bash' }));
    acc.ingestLine(JSON.stringify({ type: 'tool_execution_end', toolCallId: 'tc-err', toolName: 'bash', isError: true }));
    acc.ingestLine(JSON.stringify({
      type: 'message_end',
      message: {
        id: 'm1',
        role: 'assistant',
        content: [{ type: 'text', text: '完整回复内容' }],
      },
    }));

    const snap = acc.snapshot();
    assert.deepEqual(snap.tools, [{ name: 'bash', count: 1, running: 0, errors: 1 }]);

    const page1 = acc.getEvents(0, 2);
    const page2 = acc.getEvents(page1.nextSeq, 10);
    const allSeqs = [...page1.events, ...page2.events].map((e) => e.seq);
    assert.deepEqual(
      allSeqs,
      [...allSeqs].sort((a, b) => a - b),
      'Paginated events must remain strictly ascending by seq after messageId coalescing',
    );
    assert.ok(allSeqs.length === 4, 'All 4 events (task, tool_start, tool_end, message) must be reachable without skipping');

    const cursorAcc = new RunTelemetryAccumulator({
      runId: 'run-cur-err',
      botId: 'ui',
      botName: 'UI',
      agent: 'cursor',
      task: 'test',
      startedAt: '2026-11-30T02:00:00.000Z',
    });
    cursorAcc.ingestLine(JSON.stringify({ type: 'tool_call', subtype: 'completed', call_id: 'c1', tool_call: { error: 'boom' } }));
    assert.equal(cursorAcc.snapshot().tools[0]?.errors, 1);

    assert.throws(() => resolveRunEventsPath('/tmp/data', '.'), /Invalid runId/);
    assert.throws(() => resolveRunEventsPath('/tmp/data', '..'), /Invalid runId/);
  });

  describe('tool error summaries', () => {
    function piToolError(result: unknown, command = 'cargo test --offline --locked --test review_contracts'): string {
      const acc = new RunTelemetryAccumulator({
        runId: 'run-pi-tool-error', botId: 'pi', botName: 'Pi', agent: 'pi', task: '',
        startedAt: '2026-12-08T10:00:00.000Z',
      });
      const tool = { toolCallId: 'call-1', toolName: 'bash' };
      acc.ingestLine(JSON.stringify({ type: 'tool_execution_start', ...tool, args: { command } }));
      const [event] = acc.ingestLine(JSON.stringify({ type: 'tool_execution_end', ...tool, isError: true, result }));
      assert.equal(event?.kind, 'tool_end');
      assert.equal(event.isError, true);
      assert.equal(acc.snapshot().tools[0]?.errors, 1);
      const prefix = `bash: ${command} — `;
      assert.ok(event.text.startsWith(prefix));
      const summary = event.text.slice(prefix.length);
      assert.ok(summary.length <= 200);
      return summary;
    }

    it('keeps the concrete cargo test failure and exit code, not the earlier passing suite', () => {
      const text = [
        `Compiling ${'dependency v1.0.0 '.repeat(16)}`,
        'Finished test profile [unoptimized + debuginfo]',
        'Running tests/review_contracts.rs',
        'test result: ok. 12 passed; 0 failed',
        'test limit_check ... FAILED',
        "thread 'limit_check' panicked at tests/review_contracts.rs:42:9:",
        'assertion `left == right` failed',
        `error: ${'additional test output '.repeat(8)}`,
        'Command exited with code 101',
      ].join('\n');
      const summary = piToolError({ content: [{ type: 'text', text }] });
      assert.doesNotMatch(summary, /^Compiling|0 failed/);
      assert.match(summary, /test limit_check \.\.\. FAILED/);
      assert.match(summary, /Command exited with code 101$/);
    });

    it('strips ANSI and keeps the first clippy error even when the line exceeds its budget', () => {
      const text = [
        `Checking ${'dependency v1.0.0 '.repeat(13)}`,
        `\x1b[31merror:\x1b[0m very complex type used. ${'Consider simplifying the type. '.repeat(8)}`,
        'help: factor the type into a definition',
        'error: could not compile `zerogrok-core`',
      ].join('\r\n');
      const summary = piToolError({ content: [{ type: 'text', text }] }, 'cargo clippy');
      assert.doesNotMatch(summary, /\x1b/);
      assert.match(summary, /error: very complex type used/);
      assert.match(summary, /error: could not compile `zerogrok-core`$/);
    });

    it('surfaces a structured exit code or falls back to the tail of neutral output', () => {
      const text = `Locking 89 packages ${'from the lockfile '.repeat(16)}\nResolved package versions`;
      const content = [{ type: 'text', text }];
      assert.match(piToolError({ content, details: { exitCode: 1 } }, 'cargo fetch'), /exit code 1$/);
      const summary = piToolError({ content }, 'cargo fetch');
      assert.match(summary, /^\.\.\..*\nResolved package versions$/);
      assert.doesNotMatch(summary, /Locking 89 packages/);
    });

    it('keeps short errors and selects the relevant part of long single-line Pi and Claude errors', () => {
      assert.equal(piToolError({ error: 'ENOENT' }), 'ENOENT');
      assert.match(piToolError({ error: { message: `Could not find edits[20] ${'expected text '.repeat(20)}` } }),
        /^Could not find edits\[20\].*\.\.\.$/);
      const progress = 'Processing input '.repeat(16);
      assert.match(piToolError(`12 passed; 0 failed; ${progress}error: boom`), /^\.\.\..*error: boom$/);

      const acc = new RunTelemetryAccumulator({
        runId: 'run-claude-tool-error', botId: 'claude', botName: 'Claude', agent: 'claude', task: '',
        startedAt: '2026-12-08T10:00:00.000Z',
      });
      acc.ingestLine(JSON.stringify({ type: 'assistant', message: { content: [
        { type: 'tool_use', id: 'call-1', name: 'Bash', input: { command: 'node index.js' } },
      ] } }));
      const [event] = acc.ingestLine(JSON.stringify({ type: 'user', message: { content: [
        { type: 'tool_result', tool_use_id: 'call-1', is_error: true, content: `${progress}TypeError: invalid input` },
      ] } }));
      assert.equal(event?.kind, 'tool_end');
      assert.equal(event.isError, true);
      assert.match(event.text, /^Bash: node index\.js — \.\.\..*TypeError: invalid input$/);
      assert.ok(event.text.slice('Bash: node index.js — '.length).length <= 200);
    });

    it('adds missing stderr and a finite nonzero exit code without duplicating either', () => {
      assert.equal(piToolError({ content: 'output', stderr: ' error: boom ', details: { exitCode: 0 }, exitCode: 7 }),
        'output\nerror: boom\nexit code 7');
      for (const exitMessage of ['exit code 7', 'Command exited with code 7', 'exit 7']) {
        const stderr = `error: boom (${exitMessage})`;
        const content = `output\n${stderr}`;
        assert.equal(piToolError({ content, stderr, details: { exitCode: 7 } }), content);
      }
      assert.equal(piToolError({ content: 'exit code 70', exitCode: 7 }), 'exit code 70\nexit code 7');
    });
  });

  it('counts codex execution waves live per parallel tool batch and agent_message without resetting on turn.completed', () => {
    const acc = new RunTelemetryAccumulator({
      runId: 'run-codex-waves',
      botId: 'bot-680f2e1e',
      botName: '后端开发',
      agent: 'codex',
      task: '执行多波次工具与消息',
      startedAt: '2026-11-30T07:00:00.000Z',
    });

    // Wave 1: two parallel tools overlap -> counts as 1 step live
    acc.ingestLine(JSON.stringify({ type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'ls' } }));
    acc.ingestLine(JSON.stringify({ type: 'item.started', item: { id: 'c2', type: 'mcp_tool_call', name: 'lmemory_ask' } }));
    assert.deepEqual(acc.snapshot().steps, { value: 1, unit: 'step' });

    acc.ingestLine(JSON.stringify({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'ls', status: 'completed', exit_code: 0 } }));
    acc.ingestLine(JSON.stringify({ type: 'item.completed', item: { id: 'c2', type: 'mcp_tool_call', name: 'lmemory_ask', status: 'completed' } }));
    assert.deepEqual(acc.snapshot().steps, { value: 1, unit: 'step' });

    // Wave 2: sequential tool after prior wave finished -> increments to 2
    acc.ingestLine(JSON.stringify({ type: 'item.started', item: { id: 'c3', type: 'command_execution', command: 'npm run build' } }));
    assert.deepEqual(acc.snapshot().steps, { value: 2, unit: 'step' });
    acc.ingestLine(JSON.stringify({ type: 'item.completed', item: { id: 'c3', type: 'command_execution', command: 'npm run build', status: 'completed', exit_code: 0 } }));

    // Wave 3: assistant message -> increments to 3, and turn.completed preserves 3
    acc.ingestLine(JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: '已完成构建验证' } }));
    acc.ingestLine(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 5000, output_tokens: 300 } }));
    assert.deepEqual(acc.snapshot().steps, { value: 3, unit: 'step' });
    assert.equal(acc.snapshot().totalToolCalls, 3);
    assert.deepEqual(
      acc.getEvents(0, 20).events.filter((e) => e.step !== undefined).map((e) => [e.kind, e.step]),
      [
        ['tool_start', 1],
        ['tool_start', 1],
        ['tool_end', 1],
        ['tool_end', 1],
        ['tool_start', 2],
        ['tool_end', 2],
        ['message', 3],
      ],
    );

    // Fallback: a turn with zero tool/message items still counts 1 step on turn.completed
    const emptyAcc = new RunTelemetryAccumulator({
      runId: 'run-codex-empty',
      botId: 'architect',
      botName: '架构师',
      agent: 'codex',
      task: '空轮次',
      startedAt: '2026-11-30T07:00:00.000Z',
    });
    emptyAcc.ingestLine(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 100, output_tokens: 10 } }));
    assert.deepEqual(emptyAcc.snapshot().steps, { value: 1, unit: 'step' });
  });

  it('does not overwrite settled Pi message_end events or inflate step on finalize()', () => {
    const acc = new RunTelemetryAccumulator({
      runId: 'run-pi-finalize',
      botId: 'researcher',
      botName: 'Researcher',
      agent: 'pi',
      task: 'Stream and finish',
      startedAt: '2026-11-30T08:00:00.000Z',
    });

    acc.ingestLine(JSON.stringify({
      type: 'message_update',
      message: { id: 'm1' },
      assistantMessageEvent: { type: 'thinking_delta', delta: 'First thought ' },
    }), '2026-11-30T08:00:01.000Z');
    acc.ingestLine(JSON.stringify({
      type: 'message_update',
      message: { id: 'm1' },
      assistantMessageEvent: { type: 'thinking_delta', delta: 'tail' },
    }), '2026-11-30T08:00:01.050Z');

    acc.ingestLine(JSON.stringify({
      type: 'message_update',
      message: { id: 'm1' },
      assistantMessageEvent: { type: 'text_delta', delta: 'Hello ' },
    }), '2026-11-30T08:00:01.100Z');
    acc.ingestLine(JSON.stringify({
      type: 'message_update',
      message: { id: 'm1' },
      assistantMessageEvent: { type: 'text_delta', delta: 'world' },
    }), '2026-11-30T08:00:01.150Z');

    acc.ingestLine(JSON.stringify({
      type: 'message_end',
      message: {
        id: 'm1',
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'First thought tail' },
          { type: 'text', text: 'Hello world' },
        ],
        usage: { input: 10, output: 5, totalTokens: 15 },
      },
    }), '2026-11-30T08:00:02.000Z');
    acc.ingestLine(JSON.stringify({ type: 'turn_end' }), '2026-11-30T08:00:02.100Z');

    const finalized = acc.finalize('completed', 'Hello world', undefined, '2026-11-30T08:00:02.200Z');
    assert.deepEqual(finalized, []);

    const allEvents = acc.getEvents(0, 20).events;
    const finalThink = allEvents.find((e) => e.messageId === 'think:m1');
    const finalMsg = allEvents.find((e) => e.messageId === 'msg:m1');
    assert.equal(finalThink?.text, 'First thought tail');
    assert.equal(finalThink?.step, 1);
    assert.equal(finalMsg?.text, 'Hello world');
    assert.equal(finalMsg?.step, 1);

    // Unsettled Pi stream aborted mid-turn preserves its creation step (1) rather than step + 1
    const abortedAcc = new RunTelemetryAccumulator({
      runId: 'run-pi-abort',
      botId: 'researcher',
      botName: 'Researcher',
      agent: 'pi',
      task: 'Abort mid turn',
      startedAt: '2026-11-30T08:00:00.000Z',
    });
    abortedAcc.ingestLine(JSON.stringify({
      type: 'message_update',
      message: { id: 'm2' },
      assistantMessageEvent: { type: 'text_delta', delta: 'A' },
    }), '2026-11-30T08:00:01.000Z');
    abortedAcc.ingestLine(JSON.stringify({
      type: 'message_update',
      message: { id: 'm2' },
      assistantMessageEvent: { type: 'text_delta', delta: 'B' },
    }), '2026-11-30T08:00:01.050Z');
    abortedAcc.ingestLine(JSON.stringify({ type: 'turn_end' }), '2026-11-30T08:00:01.100Z');

    const flushed = abortedAcc.finalize('failed', 'AB', 'aborted', '2026-11-30T08:00:01.200Z');
    const flushedMsg = flushed.find((e) => e.messageId === 'msg:m2');
    assert.equal(flushedMsg?.text, 'AB');
    assert.equal(flushedMsg?.step, 1);
  });

  it('captures OpenCode modelID, Antigravity error/thinking_tokens, Codex turn.failed, and preserves usage on empty result.usage', () => {
    const ocAcc = new RunTelemetryAccumulator({
      runId: 'run-oc-model',
      botId: 'oc-bot',
      botName: 'OpenCode',
      agent: 'opencode',
      task: 'Test modelID',
      startedAt: '2026-11-30T09:00:00.000Z',
    });
    ocAcc.ingestLine(JSON.stringify({ type: 'text', part: { messageID: 'm1', modelID: 'anthropic/claude-sonnet', text: 'hi' } }));
    assert.equal(ocAcc.snapshot().reportedModel, 'anthropic/claude-sonnet');

    const codexFailAcc = new RunTelemetryAccumulator({
      runId: 'run-codex-fail',
      botId: 'cx-bot',
      botName: 'Codex',
      agent: 'codex',
      task: 'Fail turn',
      startedAt: '2026-11-30T09:00:00.000Z',
    });
    const codexErrEvents = codexFailAcc.ingestLine(JSON.stringify({ type: 'turn.failed', error: { message: 'rate limit hit' } }));
    assert.equal(codexErrEvents[0]?.kind, 'error');
    assert.equal(codexErrEvents[0]?.text, 'rate limit hit');

    const agyAcc = new RunTelemetryAccumulator({
      runId: 'run-agy-usage',
      botId: 'agy-bot',
      botName: 'Agy',
      agent: 'antigravity',
      task: 'Think and finish',
      startedAt: '2026-11-30T09:00:00.000Z',
    });
    agyAcc.ingestLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 1,
        step_type: 'agent_response',
        state: 'DONE',
        usage: { input_tokens: 100, output_tokens: 20, thinking_tokens: 30 },
      },
    }));
    const agyErr = agyAcc.ingestLine(JSON.stringify({ event: 'error', message: 'Agy warning' }));
    assert.equal(agyErr[0]?.kind, 'error');
    // Empty result.usage must NOT overwrite previously accumulated usage
    agyAcc.ingestLine(JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'done', usage: {} } }));
    assert.deepEqual(agyAcc.snapshot().usage, {
      inputTokens: 100,
      outputTokens: 50,
      thinkingTokens: 30,
      totalTokens: 150,
    });

    const curAcc = new RunTelemetryAccumulator({
      runId: 'run-cur-empty-result',
      botId: 'cur-bot',
      botName: 'Cursor',
      agent: 'cursor',
      task: 'Preserve cursor usage',
      startedAt: '2026-11-30T09:00:00.000Z',
    });
    curAcc.ingestLine(JSON.stringify({ type: 'usage', model_call_id: 'mc1', usage: { input_tokens: 40, output_tokens: 10, total_tokens: 50 } }));
    curAcc.ingestLine(JSON.stringify({ type: 'result', usage: {} }));
    assert.deepEqual(curAcc.snapshot().usage, {
      inputTokens: 40,
      outputTokens: 10,
      totalTokens: 50,
    });
  });

  it('extracts and preserves tool action details and error details across all 5 engines', () => {
    // Antigravity (agy) real step_update(tool) shapes: read_file, run_command, mcp_agy-dart_fast_batch_search, ERROR
    const agy = new RunTelemetryAccumulator({
      runId: 'run-agy-tools',
      botId: 'bot-680f2e1e',
      botName: '后端开发',
      agent: 'antigravity',
      task: '排查工具调用详情',
      startedAt: '2026-12-01T13:30:00.000Z',
    });

    const s1 = agy.ingestLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 2,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'read_file',
        tool_info: { name: 'read_file', parameters: { Path: '/Users/example/projects/zerogrok/src/mcp/router.ts', StartLine: 10, EndLine: 80 } },
      },
    }));
    const e1 = agy.ingestLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 2,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'read_file',
        tool_info: { name: 'read_file', parameters: { Path: '/Users/example/projects/zerogrok/src/mcp/router.ts', StartLine: 10, EndLine: 80 } },
      },
    }));
    assert.equal(s1[0]?.text, 'read_file: /Users/example/projects/zerogrok/src/mcp/router.ts (L10-L80)');
    assert.equal(e1[0]?.text, 'read_file: /Users/example/projects/zerogrok/src/mcp/router.ts (L10-L80)');
    assert.equal(
      summarizeToolAction('read_file', {
        Path: '/Users/example/very/deeply/nested/workspace/directory/structure/zerogrok/src/mcp/router.ts',
        StartLine: 1,
        EndLine: 40,
      }),
      '…/src/mcp/router.ts (L1-L40)',
    );

    const s2 = agy.ingestLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 3,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'run_command',
        tool_info: { name: 'run_command', parameters: { CommandLine: 'npm run typecheck && npm run build', toolSummary: 'Typecheck and build plugin' } },
      },
    }));
    const e2 = agy.ingestLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 3,
        state: 'ERROR',
        step_type: 'tool',
        tool_name: 'run_command',
        tool_info: {
          name: 'run_command',
          parameters: { CommandLine: 'npm run typecheck && npm run build', toolSummary: 'Typecheck and build plugin' },
          error: { message: 'exit code 2' },
        },
      },
    }));
    assert.equal(s2[0]?.text, 'run_command: Typecheck and build plugin: npm run typecheck && npm run build');
    assert.equal(e2[0]?.isError, true);
    assert.equal(e2[0]?.text, 'run_command: Typecheck and build plugin: npm run typecheck && npm run build — exit code 2');

    const s3 = agy.ingestLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 4,
        state: 'ACTIVE',
        step_type: 'tool',
        tool_name: 'mcp_agy-dart_fast_batch_search',
        tool_info: {
          name: 'mcp_agy-dart_fast_batch_search',
          parameters: {
            toolSummary: 'Search UI and telemetry',
            queries: [{ pattern: '执行遥测' }, { pattern: '工具执行中' }],
          },
        },
      },
    }));
    const e3 = agy.ingestLine(JSON.stringify({
      event: 'step_update',
      step_update: {
        step_index: 4,
        state: 'DONE',
        step_type: 'tool',
        tool_name: 'mcp_agy-dart_fast_batch_search',
        tool_info: { name: 'mcp_agy-dart_fast_batch_search' },
      },
    }));
    assert.equal(s3[0]?.text, 'mcp_agy-dart_fast_batch_search: Search UI and telemetry: 执行遥测, 工具执行中');
    assert.equal(e3[0]?.text, 'mcp_agy-dart_fast_batch_search: Search UI and telemetry: 执行遥测, 工具执行中');

    // Codex
    const codex = new RunTelemetryAccumulator({
      runId: 'run-cx-tools',
      botId: 'arch',
      botName: '架构师',
      agent: 'codex',
      task: '检查',
      startedAt: '2026-12-01T13:30:00.000Z',
    });
    const cxStart = codex.ingestLine(JSON.stringify({ type: 'item.started', item: { id: 'c1', type: 'command_execution', command: 'cargo test -p zerogrok-core' } }));
    const cxEnd = codex.ingestLine(JSON.stringify({ type: 'item.completed', item: { id: 'c1', type: 'command_execution', command: 'cargo test -p zerogrok-core', status: 'failed', exit_code: 101 } }));
    assert.equal(cxStart[0]?.text, 'bash: cargo test -p zerogrok-core');
    assert.equal(cxEnd[0]?.text, 'bash: cargo test -p zerogrok-core — exit 101');

    // Pi
    const pi = new RunTelemetryAccumulator({
      runId: 'run-pi-tools',
      botId: 'web',
      botName: 'web',
      agent: 'pi',
      task: '改样式',
      startedAt: '2026-12-01T13:30:00.000Z',
    });
    const piStart = pi.ingestLine(JSON.stringify({ type: 'tool_execution_start', toolCallId: 'p1', toolName: 'read', args: { path: 'src/ui/app.ts', offset: 1, limit: 50 } }));
    const piEnd = pi.ingestLine(JSON.stringify({ type: 'tool_execution_end', toolCallId: 'p1', toolName: 'read', isError: true, result: { error: 'ENOENT' } }));
    assert.equal(piStart[0]?.text, 'read: src/ui/app.ts (offset 1, limit 50)');
    assert.equal(piEnd[0]?.text, 'read: src/ui/app.ts (offset 1, limit 50) — ENOENT');

    // Cursor
    const cursor = new RunTelemetryAccumulator({
      runId: 'run-cur-tools',
      botId: 'ui',
      botName: 'UI',
      agent: 'cursor',
      task: 'Inspect',
      startedAt: '2026-12-01T13:30:00.000Z',
    });
    const curStart = cursor.ingestLine(JSON.stringify({ type: 'tool_call', subtype: 'started', call_id: 'cur1', tool_call: { readToolCall: { args: { path: 'src/ui/styles.css' } } } }));
    const curEnd = cursor.ingestLine(JSON.stringify({ type: 'tool_call', subtype: 'completed', call_id: 'cur1', tool_call: { readToolCall: { result: { error: 'permission denied' } } } }));
    assert.equal(curStart[0]?.text, 'read: src/ui/styles.css');
    assert.equal(curEnd[0]?.text, 'read: src/ui/styles.css — permission denied');

    // OpenCode
    const oc = new RunTelemetryAccumulator({
      runId: 'run-oc-tools',
      botId: 'res',
      botName: '调研',
      agent: 'opencode',
      task: 'Search',
      startedAt: '2026-12-01T13:30:00.000Z',
    });
    const ocStart = oc.ingestLine(JSON.stringify({ type: 'tool_use', part: { id: 'o1', tool: 'grep', state: { status: 'running', input: { pattern: 'busyReason', path: 'src/store' } } } }));
    const ocEnd = oc.ingestLine(JSON.stringify({ type: 'tool_use', part: { id: 'o1', tool: 'grep', state: { status: 'error', error: 'timeout' } } }));
    assert.equal(ocStart[0]?.text, 'grep: busyReason in src/store');
    assert.equal(ocEnd[0]?.text, 'grep: busyReason in src/store — timeout');

    // Generic scalar fallback + compactPath
    assert.equal(
      summarizeToolAction('custom_tool', { foo: 'bar', count: 3, empty: '' }),
      'foo=bar count=3',
    );
    assert.equal(summarizeToolAction('empty_tool', {}), undefined);

    // ACP tool end with isError: true must update tool errors and emit tool_end instead of being swallowed
    const acp = new RunTelemetryAccumulator({
      runId: 'run-acp-err',
      botId: 'acp',
      botName: 'ACP',
      agent: 'acp',
      task: 'Run cmd',
      startedAt: '2026-12-08T10:00:00.000Z',
    });
    const acpStart = acp.ingestLine(JSON.stringify({ type: 'acp_tool_start', callId: 'c1', name: 'Bash' }));
    const acpEnd = acp.ingestLine(JSON.stringify({ type: 'acp_tool_end', callId: 'c1', name: 'Bash', isError: true }));
    assert.equal(acpStart[0]?.kind, 'tool_start');
    assert.equal(acpEnd.length, 1);
    assert.equal(acpEnd[0]?.kind, 'tool_end');
    assert.equal(acpEnd[0]?.isError, true);
    const acpSnap = acp.snapshot();
    assert.equal(acpSnap.tools[0]?.running, 0);
    assert.equal(acpSnap.tools[0]?.errors, 1);
  });
});
