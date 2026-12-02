import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { LocalPeerMcpBridge, type BridgeRunBinding } from '../../../src/mcp/peer-bridge.ts';
import type { HandoffEnvelope } from '../../../src/shared/types.ts';

describe('LocalPeerMcpBridge', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agb-bridge-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('closes a listener that is still starting and refuses further registrations', async (t) => {
    const createServer = http.createServer;
    let port: number | undefined;
    let didClose = false;
    t.mock.method(http, 'createServer', (listener: http.RequestListener) => {
      const server = createServer(listener);
      server.once('listening', () => {
        const address = server.address();
        if (address && typeof address !== 'string') port = address.port;
      });
      server.once('close', () => { didClose = true; });
      return server;
    });
    const bridge = new LocalPeerMcpBridge({
      listPeers: async () => [],
      callPeer: async () => assert.fail('No peer call expected'),
      readOutput: async () => assert.fail('No output read expected'),
    });
    const binding: BridgeRunBinding = {
      runId: 'starting-run', rootRunId: 'starting-run', botId: 'web', callDepth: 0,
      callChain: ['web'], cwd: tmpDir, canCallPeers: false, onSubmitHandoff: async () => {},
    };

    try {
      const pending = bridge.registerRun(binding);
      const rejected = assert.rejects(pending, /bridge is closed/i);
      const bothClosed = Promise.all([bridge.close(), bridge.close()].map(async (closing) => {
        await closing;
        assert.equal(didClose, true, 'close finished before the pending server closed');
      }));
      await Promise.allSettled([rejected, bothClosed]);
      await bothClosed;
      await rejected;
      assert.equal(bridge.listeningPort, null);
      assert.ok(port);
      await assert.rejects(
        fetch(`http://127.0.0.1:${port}/mcp`),
        (err: TypeError) => (err.cause as NodeJS.ErrnoException)?.code === 'ECONNREFUSED',
      );
      await assert.rejects(bridge.registerRun(binding), /bridge is closed/i);
    } finally {
      await bridge.close();
    }
  });

  it('enforces Origin/Host/Bearer guards, validates submit_handoff, deduplicates peer_call, isolates peer_read, and revokes tokens', async () => {
    let submitted: HandoffEnvelope | undefined;
    let callCount = 0;

    const bridge = new LocalPeerMcpBridge({
      listPeers: async () => [
        {
          id: 'bot-qa',
          name: 'QA',
          agent: 'codex',
          permissionMode: 'full',
          whenToUse: 'Run browser checks',
          inCallChain: false,
        },
      ],
      callPeer: async (_binding, req) => {
        callCount += 1;
        return {
          runId: `child-${callCount}`,
          botId: req.botId,
          status: 'completed',
          durationMs: 42,
          handoff: {
            status: 'done',
            summary: `ok:${req.task}`,
            artifacts: [],
            evidence: ['checked'],
            source: 'mcp_tool',
          },
        };
      },
      readOutput: async (binding, req) => {
        if (req.runId === 'other-tree-run') {
          throw new Error(`Run "${req.runId}" is outside the active call tree`);
        }
        return {
          runId: req.runId,
          offset: req.offset ?? 0,
          nextOffset: null,
          totalChars: 11,
          totalBytes: 11,
          text: `root=${binding.rootRunId}`,
        };
      },
    });

    const binding: BridgeRunBinding = {
      runId: 'run-parent',
      botId: 'web',
      rootRunId: 'run-parent',
      callDepth: 0,
      callChain: ['web'],
      cwd: tmpDir,
      canCallPeers: true,
      onSubmitHandoff: async (h) => {
        submitted = h;
      },
    };

    try {
      const spec = await bridge.registerRun(binding, 60);
      assert.ok(spec.url.startsWith('http://127.0.0.1:'));

      // 1. Security HTTP checks
      const originRes = await fetch(spec.url, {
        method: 'POST',
        headers: {
          Origin: 'https://evil.example',
          Authorization: `Bearer ${spec.token}`,
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      assert.equal(originRes.status, 403);

      const badAuthRes = await fetch(spec.url, {
        method: 'POST',
        headers: { Authorization: 'Bearer wrong-token', 'Content-Type': 'application/json' },
        body: '{}',
      });
      assert.equal(badAuthRes.status, 401);

      const getRes = await fetch(spec.url, {
        method: 'GET',
        headers: { Authorization: `Bearer ${spec.token}` },
      });
      assert.equal(getRes.status, 405);

      // 2. MCP Streamable HTTP client checks
      const client = new Client({ name: 'bridge-test', version: '1.0.0' });
      const transport = new StreamableHTTPClientTransport(new URL(spec.url), {
        requestInit: { headers: { Authorization: `Bearer ${spec.token}` } },
      });
      await client.connect(transport);

      try {
        const listed = await client.listTools();
        assert.deepEqual(
          listed.tools.map((t) => t.name).sort(),
          [
            'peer_batch',
            'peer_call',
            'peer_dispatch',
            'peer_list',
            'peer_read',
            'peer_wait',
            'submit_handoff',
          ],
        );
        for (const t of listed.tools) {
          assert.equal(t.annotations?.readOnlyHint, true);
        }

        // Invalid blocked handoff (missing unblock) -> isError=true
        const badSubmit = await client.callTool({
          name: 'submit_handoff',
          arguments: { status: 'blocked', summary: 'Need login' },
        });
        assert.equal(badSubmit.isError, true);

        const goodSubmit = await client.callTool({
          name: 'submit_handoff',
          arguments: {
            status: 'done',
            summary: 'Implemented fix',
            artifacts: [{ path: 'src/a.ts', kind: 'file' }],
            evidence: ['npm test passed'],
          },
        });
        assert.equal(goodSubmit.isError, undefined);
        assert.equal(submitted?.source, 'mcp_tool');
        assert.equal(submitted?.summary, 'Implemented fix');

        // Idempotent peer_call with same idempotencyKey executes once
        const c1 = await client.callTool({
          name: 'peer_call',
          arguments: { botId: 'bot-qa', task: 'Verify UI', idempotencyKey: 'k1' },
        });
        const c2 = await client.callTool({
          name: 'peer_call',
          arguments: { botId: 'bot-qa', task: 'Verify UI', idempotencyKey: 'k1' },
        });
        assert.equal(callCount, 1);
        assert.equal(
          (c1.structuredContent as { runId: string }).runId,
          (c2.structuredContent as { runId: string }).runId,
        );

        // peer_batch parallel run up to concurrency: 5 works, and concurrency: 6 is rejected
        const batch = await client.callTool({
          name: 'peer_batch',
          arguments: {
            calls: [
              { botId: 'bot-qa', task: 'Check A' },
              { botId: 'bot-qa', task: 'Check B' },
              { botId: 'bot-qa', task: 'Check C' },
              { botId: 'bot-qa', task: 'Check D' },
              { botId: 'bot-qa', task: 'Check E' },
            ],
            concurrency: 5,
          },
        });
        const batchBody = batch.structuredContent as { summary: { total: number; completed: number } };
        assert.equal(batchBody.summary.total, 5);
        assert.equal(batchBody.summary.completed, 5);

        const rejectedConcurrency = await client.callTool({
          name: 'peer_batch',
          arguments: {
            calls: [{ botId: 'bot-qa', task: 'Too many' }],
            concurrency: 6,
          },
        });
        assert.equal(rejectedConcurrency.isError, true);
        assert.match(JSON.stringify(rejectedConcurrency.content), /Invalid peer_batch arguments/);

        // peer_read enforces rootRunId scope
        const deniedRead = await client.callTool({
          name: 'peer_read',
          arguments: { runId: 'other-tree-run' },
        });
        assert.equal(deniedRead.isError, true);
      } finally {
        await client.close();
      }

      // 3. Token revocation after unregisterRun
      bridge.unregisterRun('run-parent');
      const revokedRes = await fetch(spec.url, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${spec.token}`,
          'Content-Type': 'application/json',
        },
        body: '{}',
      });
      assert.equal(revokedRes.status, 401);
    } finally {
      await bridge.close();
    }
  });

  it('supports non-blocking peer_dispatch, isolated idempotency keys, active-child submit_handoff guard, and peer_wait modes', async () => {
    let dispatchCount = 0;
    let callCount = 0;
    let pluginEnabled = true;
    const activeChildren = new Set<string>();

    const bridge = new LocalPeerMcpBridge({
      checkPeerAccess: async () => {
        if (!pluginEnabled) {
          throw Object.assign(new Error('ZeroGrok plugin is disabled.'), { code: 'plugin_disabled' });
        }
      },
      listPeers: async () => [],
      callPeer: async (_binding, req) => {
        callCount += 1;
        return {
          runId: `sync-${callCount}`,
          botId: req.botId,
          status: 'completed',
          durationMs: 15,
          handoff: {
            status: 'done',
            summary: `sync:${req.task}`,
            artifacts: [],
            evidence: [],
            source: 'mcp_tool',
          },
        };
      },
      dispatchPeer: async (_binding, req) => {
        if (!pluginEnabled) {
          throw Object.assign(new Error('ZeroGrok plugin is disabled.'), { code: 'plugin_disabled' });
        }
        dispatchCount += 1;
        const runId = `async-${dispatchCount}`;
        activeChildren.add(runId);
        return {
          runId,
          botId: req.botId,
          agent: 'codex',
          permissionMode: 'full',
          status: 'running',
          startedAt: '2026-11-29T12:00:00.000Z',
        };
      },
      waitPeers: async (_binding, req) => {
        const ids = req.runIds ?? Array.from(activeChildren);
        if (ids.includes('outside-run')) {
          throw new Error('Run "outside-run" is outside the active call tree');
        }
        if (req.waitMs && req.waitMs > 0) {
          return {
            settled: false,
            summary: { total: ids.length, running: ids.length, completed: 0, failed: 0, blocked: 0 },
            results: ids.map((id) => ({
              runId: id,
              botId: 'bot-qa',
              status: 'running',
              durationMs: 50,
              alive: true,
              idleMs: 5,
              lastProgress: 'tool:read',
            })),
          };
        }
        for (const id of ids) activeChildren.delete(id);
        return {
          settled: true,
          summary: { total: ids.length, running: 0, completed: ids.length, failed: 0, blocked: 0 },
          results: ids.map((id) => ({
            runId: id,
            botId: 'bot-qa',
            status: 'completed',
            durationMs: 120,
            handoff: {
              status: 'done',
              summary: `settled:${id}`,
              artifacts: [],
              evidence: ['ok'],
              source: 'mcp_tool',
            },
          })),
        };
      },
      readOutput: async () => ({
        runId: 'r',
        offset: 0,
        nextOffset: null,
        totalChars: 0,
        totalBytes: 0,
        text: '',
      }),
    });

    const binding: BridgeRunBinding = {
      runId: 'parent-1',
      botId: 'bot-dev',
      rootRunId: 'parent-1',
      callDepth: 0,
      callChain: ['bot-dev'],
      cwd: tmpDir,
      canCallPeers: true,
      onSubmitHandoff: async (handoff) => {
        if (handoff.status === 'done' && activeChildren.size) {
          throw Object.assign(new Error('Active direct children; call peer_wait first.'), { code: 'active_children_pending' });
        }
      },
    };

    try {
      const spec = await bridge.registerRun(binding, 3600);
      const client = new Client({ name: 'async-bridge-test', version: '1.0.0' });
      const transport = new StreamableHTTPClientTransport(new URL(spec.url), {
        requestInit: { headers: { Authorization: `Bearer ${spec.token}` } },
      });
      await client.connect(transport);

      try {
        // 1. Same idempotencyKey in peer_dispatch vs peer_call stays isolated
        const d1 = await client.callTool({
          name: 'peer_dispatch',
          arguments: { botId: 'bot-qa', task: 'Async check', idempotencyKey: 'shared-key' },
        });
        const d2 = await client.callTool({
          name: 'peer_dispatch',
          arguments: { botId: 'bot-qa', task: 'Async check', idempotencyKey: 'shared-key' },
        });
        const s1 = await client.callTool({
          name: 'peer_call',
          arguments: { botId: 'bot-qa', task: 'Sync check', idempotencyKey: 'shared-key' },
        });
        assert.equal(dispatchCount, 1);
        assert.equal(callCount, 1);
        const dispBody = d1.structuredContent as { runId: string; status: string; startedAt: string };
        assert.equal(dispBody.runId, 'async-1');
        assert.equal(dispBody.status, 'running');
        assert.equal(dispBody.startedAt, '2026-11-29T12:00:00.000Z');
        assert.equal((d2.structuredContent as { runId: string }).runId, 'async-1');
        assert.equal((s1.structuredContent as { runId: string }).runId, 'sync-1');

        // 2. submit_handoff blocks status="done" while async-1 is running, but allows status="partial"
        const prematureDone = await client.callTool({
          name: 'submit_handoff',
          arguments: { status: 'done', summary: 'Finished early' },
        });
        assert.equal(prematureDone.isError, true);
        assert.equal(
          (prematureDone.structuredContent as { code?: string })?.code,
          'active_children_pending',
        );

        const partialAllowed = await client.callTool({
          name: 'submit_handoff',
          arguments: { status: 'partial', summary: 'Checkpoint while child runs' },
        });
        assert.equal(partialAllowed.isError, undefined);

        // 3. peer_wait with waitMs > 0 returns settled=false snapshot without clearing active child
        const partialWait = await client.callTool({
          name: 'peer_wait',
          arguments: { runIds: ['async-1'], waitMs: 50 },
        });
        assert.equal((partialWait.structuredContent as { settled: boolean }).settled, false);

        // 4. Disabling plugin rejects new/replayed peer_dispatch, but still allows peer_wait on existing run
        pluginEnabled = false;
        const blockedReplay = await client.callTool({
          name: 'peer_dispatch',
          arguments: { botId: 'bot-qa', task: 'Async check', idempotencyKey: 'shared-key' },
        });
        assert.equal(blockedReplay.isError, true);
        assert.equal((blockedReplay.structuredContent as { code?: string })?.code, 'plugin_disabled');

        const outsideWait = await client.callTool({
          name: 'peer_wait',
          arguments: { runIds: ['outside-run'] },
        });
        assert.equal(outsideWait.isError, true);

        const finalWait = await client.callTool({
          name: 'peer_wait',
          arguments: {},
        });
        assert.equal(finalWait.isError, undefined);
        const waitBody = finalWait.structuredContent as {
          settled: boolean;
          summary: { completed: number };
        };
        assert.equal(waitBody.settled, true);
        assert.equal(waitBody.summary.completed, 1);

        // 5. After peer_wait collects active child, submit_handoff(status="done") succeeds
        const finalDone = await client.callTool({
          name: 'submit_handoff',
          arguments: { status: 'done', summary: 'All collected and verified' },
        });
        assert.equal(finalDone.isError, undefined);
      } finally {
        await client.close();
      }
    } finally {
      await bridge.close();
    }
  });

  it('enforces idempotency parameter fingerprint, evicts cancelled calls for retry, and stops peer_batch after abort', async () => {
    let callIdx = 0;
    let bridgeRef!: LocalPeerMcpBridge;
    const bridge = new LocalPeerMcpBridge({
      listPeers: async () => [],
      callPeer: async (binding, req) => {
        callIdx += 1;
        if (callIdx === 1) {
          return { runId: 'run-cancelled-1', botId: req.botId, status: 'cancelled', durationMs: 5, error: 'interrupted' };
        }
        if (req.task === 'abort-batch-on-first') {
          bridgeRef.unregisterRun(binding.runId);
        }
        return {
          runId: `run-ok-${callIdx}`,
          botId: req.botId,
          status: 'completed',
          durationMs: 5,
          handoff: { status: 'done', summary: `ok-${callIdx}`, artifacts: [], evidence: [], source: 'mcp_tool' },
        };
      },
      readOutput: async () => ({
        runId: 'run-1',
        offset: 0,
        nextOffset: null,
        totalChars: 0,
        totalBytes: 0,
        text: '',
      }),
    });
    bridgeRef = bridge;

    const spec = await bridge.registerRun({
      runId: 'run-idem-parent',
      botId: 'lead',
      rootRunId: 'run-idem-parent',
      callDepth: 0,
      callChain: ['lead'],
      cwd: tmpDir,
      canCallPeers: true,
      onSubmitHandoff: async () => {},
    });

    try {
      const client = new Client({ name: 'idem-client', version: '1.0.0' });
      const transport = new StreamableHTTPClientTransport(new URL(spec.url), {
        requestInit: { headers: { Authorization: `Bearer ${spec.token}` } },
      });
      await client.connect(transport);

      try {
        // 1. First cancelled idempotent call is evicted so retrying same key + params executes cleanly
        const firstTry = await client.callTool({
          name: 'peer_call',
          arguments: { botId: 'bot-qa', task: 'Flaky task', idempotencyKey: 'retry-key' },
        });
        assert.equal((firstTry.structuredContent as { status: string }).status, 'cancelled');

        const secondTry = await client.callTool({
          name: 'peer_call',
          arguments: { botId: 'bot-qa', task: 'Flaky task', idempotencyKey: 'retry-key' },
        });
        assert.equal((secondTry.structuredContent as { status: string }).status, 'completed');
        assert.equal(callIdx, 2);

        // 2. Reusing same idempotencyKey with different task or botId rejects
        const mismatch = await client.callTool({
          name: 'peer_call',
          arguments: { botId: 'bot-qa', task: 'Tampered task', idempotencyKey: 'retry-key' },
        });
        assert.equal(mismatch.isError, true);
        assert.match(JSON.stringify(mismatch.content), /different parameters/);

        // 3. Aborting mid-batch prevents queued items from invoking callPeer and marks them cancelled
        const abortedBatch = await client.callTool({
          name: 'peer_batch',
          arguments: {
            calls: [
              { botId: 'bot-qa', task: 'abort-batch-on-first' },
              { botId: 'bot-qa', task: 'queued-item-2' },
              { botId: 'bot-qa', task: 'queued-item-3' },
            ],
            concurrency: 1,
          },
        });
        const batchOut = abortedBatch.structuredContent as {
          summary: { total: number; completed: number; failed: number };
          results: Array<{ status: string; botId: string }>;
        };
        assert.equal(callIdx, 3);
        assert.equal(batchOut.summary.total, 3);
        assert.equal(batchOut.results[0].status, 'completed');
        assert.equal(batchOut.results[1].status, 'cancelled');
        assert.equal(batchOut.results[2].status, 'cancelled');
      } finally {
        await client.close();
      }
    } finally {
      await bridge.close();
    }
  });
});
