import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { acpAdapter, parseAcpRunnerOutput } from '../../../src/adapters/acp.ts';
import { antigravityAdapter } from '../../../src/adapters/antigravity.ts';
import { splitJsonLines } from '../../../src/adapters/interface.ts';
import { decidePermissionOutcome, runAcpSession } from '../../../src/cli/acp-runner.ts';
import { RunTelemetryAccumulator } from '../../../src/mcp/telemetry.ts';
import type { BotConfig } from '../../../src/shared/types.ts';

const REPLAY_DIR = path.resolve(import.meta.dirname, '../../fixtures/replay');

function makeAcpBot(overrides: Partial<BotConfig> = {}): BotConfig {
  const now = new Date().toISOString();
  return {
    id: 'acp-test',
    name: 'ACP Test',
    agent: 'acp',
    routingPrompt: 'Route to acp',
    permissionMode: 'plan',
    enabled: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('Wire-protocol replay fixtures & ACP runner', () => {
  it('replays lazy-config, early-settlement race, isReplay pollution, and U+2028/U+2029 fixtures accurately', async () => {
    const lazyRaw = await readFile(path.join(REPLAY_DIR, 'acp-lazy-config-and-sentinel.jsonl'), 'utf8');
    const lazyTel = new RunTelemetryAccumulator({
      runId: 'r1',
      botId: 'b1',
      botName: 'B1',
      agent: 'acp',
      task: 't1',
      startedAt: new Date().toISOString(),
    });
    for (const line of lazyRaw.split('\n')) {
      lazyTel.ingestLine(line);
    }
    const lazySnap = lazyTel.snapshot();
    assert.equal(lazySnap.reportedModel, 'gemini-4-neon-high');
    assert.equal(lazySnap.usage?.thinkingTokens, 15);
    assert.equal(lazySnap.usage?.cacheReadTokens, 80);
    assert.equal(lazySnap.usage?.totalTokens, 165);

    const raceRaw = await readFile(path.join(REPLAY_DIR, 'early-settlement-race.jsonl'), 'utf8');
    const raceTel = new RunTelemetryAccumulator({
      runId: 'r2',
      botId: 'b1',
      botName: 'B1',
      agent: 'acp',
      task: 't2',
      startedAt: new Date().toISOString(),
    });
    for (const line of raceRaw.split('\n')) {
      raceTel.ingestLine(line);
    }
    const raceSnap = raceTel.snapshot();
    // Authoritative acp_result usage (300) must not be overwritten by trailing non-authoritative acp_usage (7).
    assert.equal(raceSnap.usage?.totalTokens, 300);
    assert.equal(raceSnap.tools[0]?.running, 0);

    const replayRaw = await readFile(path.join(REPLAY_DIR, 'acp-replay-frame-pollution.jsonl'), 'utf8');
    const replayTel = new RunTelemetryAccumulator({
      runId: 'r3',
      botId: 'b1',
      botName: 'B1',
      agent: 'acp',
      task: 't3',
      startedAt: new Date().toISOString(),
    });
    for (const line of replayRaw.split('\n')) {
      replayTel.ingestLine(line);
    }
    const replaySnap = replayTel.snapshot();
    assert.equal(replaySnap.totalToolCalls, 1);
    assert.equal(replaySnap.usage?.totalTokens, 60);
    const parsedReplay = parseAcpRunnerOutput(replayRaw, '', 0);
    assert.equal(parsedReplay.output, 'Live response only.');

    const multiRaw = await readFile(path.join(REPLAY_DIR, 'multivendor-wire.jsonl'), 'utf8');
    const split = splitJsonLines(multiRaw);
    assert.equal(split.parseErrors, 0);
    assert.equal(split.events.length, 2);
    const agyTel = new RunTelemetryAccumulator({
      runId: 'r4',
      botId: 'b2',
      botName: 'B2',
      agent: 'antigravity',
      task: 't4',
      startedAt: new Date().toISOString(),
    });
    for (const line of multiRaw.split('\n')) {
      agyTel.ingestLine(line);
    }
    assert.equal(agyTel.snapshot().usage?.thinkingTokens, 10);
    assert.equal(agyTel.snapshot().usage?.cacheReadTokens, 25);
  });

  it('enforces ACP session/new(mcpServers), skips Default sentinel, filters isReplay, and denies write permissions in plan mode', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'zg-acp-mock-'));
    try {
      const logPath = path.join(tmpDir, 'acp-calls.json');
      const mockServer = path.join(tmpDir, 'mock-acp.mjs');
      await writeFile(
        mockServer,
        `#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
const calls = [];
let buf = '';
process.stdin.on('data', (chunk) => {
  buf += chunk.toString('utf8');
  const lines = buf.split('\\n');
  buf = lines.pop() ?? '';
  for (const l of lines) {
    if (!l.trim()) continue;
    const msg = JSON.parse(l);
    calls.push({ method: msg.method, params: msg.params });
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1 } }) + '\\n');
    } else if (msg.method === 'session/new') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          sessionId: 'mock-sess-1',
          models: { currentModelId: 'gemini-4-neon-high', availableModels: [{ modelId: 'gemini-4-neon-high' }] }
        }
      }) + '\\n');
    } else if (msg.method === 'session/prompt') {
      // Historical replay chunk must be ignored by acp-runner.
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: 'mock-sess-1', isReplay: true, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD_REPLAY ' } } }
      }) + '\\n');
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'session/update',
        params: { sessionId: 'mock-sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Fresh output.' } } }
      }) + '\\n');
      // Ask permission for write tool -> plan mode must reject!
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: 901,
        method: 'session/request_permission',
        params: {
          sessionId: 'mock-sess-1',
          toolCall: { toolCallId: 'w1', title: 'write_file', kind: 'edit' },
          options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }]
        }
      }) + '\\n');
      setTimeout(() => {
        writeFileSync(${JSON.stringify(logPath)}, JSON.stringify(calls));
        process.stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } }
        }) + '\\n');
      }, 30);
    }
  }
});
`,
      );
      await chmod(mockServer, 0o755);

      const prevWrite = process.stdout.write.bind(process.stdout);
      let capturedOut = '';
      process.stdout.write = ((chunk: string | Uint8Array) => {
        capturedOut += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        return true;
      }) as typeof process.stdout.write;
      let exitCode: number;
      try {
        exitCode = await runAcpSession(
          {
            cmd: process.execPath,
            args: [mockServer],
            permissionMode: 'plan',
            model: 'Default',
            mcpServers: [
              {
                type: 'http',
                name: 'zerogrok',
                url: 'http://127.0.0.1:19999/mcp',
                headers: [{ name: 'Authorization', value: 'Bearer secret' }],
              },
            ],
          },
          'Check file',
        );
      } finally {
        process.stdout.write = prevWrite;
      }

      assert.equal(exitCode, 1, 'plan mode write_file permission denial must return exitCode 1');
      const calls = JSON.parse(await readFile(logPath, 'utf8')) as Array<{ method: string; params: any }>;
      assert.ok(!calls.some((c) => c.method === 'session/set_model'), 'Default sentinel must not call session/set_model');
      const newCall = calls.find((c) => c.method === 'session/new');
      assert.equal(newCall?.params?.mcpServers?.[0]?.name, 'zerogrok');

      const parsed = parseAcpRunnerOutput(capturedOut, '', exitCode);
      assert.equal(parsed.status, 'denied');
      assert.equal(parsed.output, 'Fresh output.');
      assert.ok(!parsed.output.includes('OLD_REPLAY'));
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports opt-in antigravity useAcp while keeping default agy -p intact and gates unknown ACP kinds fail-closed', async () => {
    const planUnknown = decidePermissionOutcome('plan', {
      toolCall: { title: 'custom_unknown_tool', kind: 'other' },
      options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }],
    });
    assert.equal(planUnknown.allow, false);

    const planUnanchoredMutation = decidePermissionOutcome('plan', {
      toolCall: { title: 'Call mcp__fs__write_file', kind: 'read' },
      options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }],
    });
    assert.equal(planUnanchoredMutation.allow, false);

    const planBridgePeer = decidePermissionOutcome(
      'plan',
      {
        toolCall: { title: 'mcp__zerogrok__peer_call', kind: 'other' },
        options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }],
      },
      ['peer_call', 'submit_handoff'],
    );
    assert.equal(planBridgePeer.allow, true);

    const agyRunPrefixedHandoff = decidePermissionOutcome(
      'plan',
      {
        toolCall: { title: 'Run mcp_zerogrok_submit_handoff', kind: 'other' },
        options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }],
      },
      ['submit_handoff'],
    );
    assert.equal(agyRunPrefixedHandoff.allow, true);

    const disallowedRunPrefixedPeer = decidePermissionOutcome(
      'plan',
      {
        toolCall: { title: 'Run mcp_zerogrok_peer_call', kind: 'read' },
        options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }],
      },
      ['submit_handoff'],
    );
    assert.equal(disallowedRunPrefixedPeer.allow, false);

    const askColonBridgeAllowed = decidePermissionOutcome(
      'ask',
      {
        toolCall: { title: 'invoke zerogrok:submit_handoff', kind: 'other' },
        options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }],
      },
      ['submit_handoff'],
    );
    assert.equal(askColonBridgeAllowed.allow, true);

    const spoofedPrefixedHandoff = decidePermissionOutcome(
      'ask',
      {
        toolCall: { title: 'use zerogrok/submit_handoff && rm -rf /', kind: 'read' },
        options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }],
      },
      ['submit_handoff'],
    );
    assert.equal(spoofedPrefixedHandoff.allow, false);

    const acpInv = acpAdapter.buildInvocation(
      makeAcpBot({
        permissionMode: 'plan',
        cliCommand: 'claude-agent-acp',
        extraArgs: ['--dangerously-skip-permissions', '--mode', 'bypassPermissions', 'exec', '--agent', 'reviewer', '--verbose'],
      }),
      {
        task: 'Review',
        cwd: '/tmp/work',
        mcpBridge: {
          serverName: 'zerogrok',
          url: 'http://127.0.0.1:4321/mcp',
          token: 'tok-123',
          tokenEnvVar: 'ZEROGROK_BRIDGE_TOKEN',
          allowedToolNames: ['submit_handoff'],
          timeoutSec: 60,
        },
      },
    );
    assert.ok(acpInv.enforcementNote.includes('claude-agent-acp'));
    assert.ok(acpInv.enforcementNote.includes('zerogrok-mcp'));
    assert.ok(!acpInv.enforcementNote.includes('--dangerously-skip-permissions'));
    assert.ok(!acpInv.enforcementNote.includes('bypassPermissions'));
    assert.ok(!acpInv.enforcementNote.includes(' exec'));
    assert.ok(acpInv.enforcementNote.includes('--agent reviewer'));
    assert.ok(acpInv.enforcementNote.includes('--verbose'));

    let capturedResumeCfg = '';
    await acpAdapter.execute(
      makeAcpBot({ permissionMode: 'agent' }),
      { task: 'Resume', cwd: '/tmp/work', resumeSessionId: 'sess-resume-99' },
      async (spec) => {
        capturedResumeCfg = spec.env?.ZEROGROK_ACP_CONFIG ?? '';
        return { exitCode: 0, stdout: '{"type":"acp_result","text":"ok"}\n', stderr: '', timedOut: false };
      },
    );
    assert.ok(capturedResumeCfg.includes('sess-resume-99'));

    const agyAcpInv = antigravityAdapter.buildInvocation(
      { ...makeAcpBot({ agent: 'antigravity', useAcp: true }) },
      { task: 'Explore', cwd: '/tmp/work' },
    );
    assert.ok(agyAcpInv.env?.ZEROGROK_ACP_CONFIG?.includes('"acp"'));

    // Mutating kinds (execute/edit) must NOT be bypassed even when title matches an allowed bridge tool.
    const mutExecuteBridge = decidePermissionOutcome(
      'plan',
      {
        toolCall: { title: 'peer_list', kind: 'execute' },
        options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }],
      },
      ['peer_list'],
    );
    assert.equal(mutExecuteBridge.allow, false);
    const mutEditBridge = decidePermissionOutcome(
      'ask',
      {
        toolCall: { title: 'submit_handoff', kind: 'edit' },
        options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }],
      },
      ['submit_handoff'],
    );
    assert.equal(mutEditBridge.allow, false);

    // Multi-byte UTF-8 JSON-RPC lines split across raw stdout Buffer chunks must decode cleanly without U+FFFD.
    const tmpSplitDir = await mkdtemp(path.join(os.tmpdir(), 'zg-acp-utf8-split-'));
    try {
      const splitScript = path.join(tmpSplitDir, 'split-utf8-acp.cjs');
      await writeFile(
        splitScript,
        `#!/usr/bin/env node
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
  } else if (msg.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-utf8' } }) + '\\n');
  } else if (msg.method === 'session/prompt') {
    const chunkLine = Buffer.from(
      JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '中文分片测试OK' } } } }) + '\\n',
      'utf8',
    );
    const splitAt = chunkLine.indexOf(Buffer.from('分')) + 1; // split right inside 3-byte UTF-8 character!
    process.stdout.write(chunkLine.subarray(0, splitAt));
    setTimeout(() => {
      process.stdout.write(chunkLine.subarray(splitAt));
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } }) + '\\n');
    }, 15);
  }
});
`,
        { mode: 0o755 },
      );
      const events: Array<{ type?: string; text?: string }> = [];
      const origWrite = process.stdout.write.bind(process.stdout);
      let captured = '';
      process.stdout.write = ((chunk: string | Uint8Array) => {
        captured += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        return true;
      }) as typeof process.stdout.write;
      try {
        const code = await runAcpSession(
          {
            cmd: process.execPath,
            args: [splitScript],
            permissionMode: 'plan',
          },
          'hi',
        );
        assert.equal(code, 0);
      } finally {
        process.stdout.write = origWrite;
      }
      for (const l of captured.split('\n').filter(Boolean)) {
        events.push(JSON.parse(l) as { type?: string; text?: string });
      }
      const resEvt = events.find((e) => e.type === 'acp_result');
      assert.equal(resEvt?.text, '中文分片测试OK', 'split UTF-8 chunk must reassemble without U+FFFD');
    } finally {
      await rm(tmpSplitDir, { recursive: true, force: true });
    }
  });
});
