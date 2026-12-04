import crypto from 'node:crypto';
import http, { type IncomingMessage, type Server as HttpServer, type ServerResponse } from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type Tool,
} from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  MAX_CONCURRENT_PER_BOT_LIMIT,
  type AdapterMcpBridgeSpec,
  type AgentType,
  type BotRunStatus,
  type FailureReport,
  type HandoffEnvelope,
  type MergeStatus,
  type PermissionMode,
  type RunOutputRef,
} from '../shared/types.ts';
import { MAX_PEER_CONTEXT_CHARS, MAX_SYNC_WAIT_MS, MIN_SYNC_WAIT_MS } from '../shared/validation.ts';
import {
  HandoffSubmitInputSchema,
  normalizeSubmittedHandoff,
  type PeerWaitResultItemForCap,
} from './handoff.ts';

const MAX_BRIDGE_BODY_BYTES = 256 * 1024;
const PROGRESS_INTERVAL_MS = 20_000;
const DEFAULT_TOOL_TIMEOUT_SEC = 300;

export interface BridgeRunBinding {
  runId: string;
  botId: string;
  rootRunId: string;
  conversationId?: string;
  callDepth: number;
  callChain: string[];
  cwd: string;
  canCallPeers: boolean;
  allowedPeerIds?: string[];
  onSubmitHandoff: (handoff: HandoffEnvelope) => Promise<void>;
}

export interface PeerCallMultiModelItem {
  runId: string;
  agent: AgentType;
  model?: string;
  modelProfileKey: string;
  status: BotRunStatus;
  durationMs: number;
  handoff?: HandoffEnvelope;
  failureReport?: FailureReport;
  outputRef?: RunOutputRef;
  mergeStatus?: MergeStatus;
  diffPatchPath?: string;
  changedFiles?: string[];
  error?: string;
}

export interface PeerCallBridgeResult {
  runId: string;
  botId: string;
  status: BotRunStatus;
  durationMs: number;
  handoff?: HandoffEnvelope;
  failureReport?: FailureReport;
  outputRef?: RunOutputRef;
  error?: string;
  code?: string;
  recoveredFromRunId?: string;
  slotId?: string;
  slotEpoch?: number;
  multiModel?: true;
  multiModelGroupId?: string;
  runIds?: string[];
  runs?: PeerCallMultiModelItem[];
}

export interface PeerHotSwapBridgeResult {
  slotId: string;
  epoch: number;
  oldRunId: string;
  newRunId: string;
  botId: string;
  botName: string;
  status: BotRunStatus;
  durationMs?: number;
  handoff?: HandoffEnvelope;
  failureReport?: FailureReport;
  outputRef?: RunOutputRef;
  error?: string;
  inheritedPriorSandbox?: boolean;
  inheritedChangedFiles?: string[];
  relinkedChildRunIds?: string[];
}

export interface PeerDispatchBridgeResult {
  runId: string;
  botId: string;
  agent: AgentType;
  permissionMode: PermissionMode;
  status: BotRunStatus;
  startedAt: string;
  multiModel?: true;
  multiModelGroupId?: string;
  runIds?: string[];
  runs?: Array<{
    runId: string;
    agent: AgentType;
    model?: string;
    modelProfileKey: string;
    status: BotRunStatus;
    startedAt: string;
  }>;
}

export type PeerWaitItemResult = PeerWaitResultItemForCap;

export interface PeerWaitBridgeResult {
  settled: boolean;
  summary: {
    total: number;
    running: number;
    completed: number;
    failed: number;
    blocked: number;
  };
  results: PeerWaitItemResult[];
}

interface PeerInfo {
  id: string;
  name: string;
  agent: string;
  model?: string;
  extraModels?: string[];
  modelCount?: number;
  permissionMode: string;
  whenToUse: string;
  inCallChain: boolean;
}

export interface PeerBridgeDeps {
  checkPeerAccess?: (binding: BridgeRunBinding, botId: string) => Promise<unknown>;
  listPeers: (binding: BridgeRunBinding) => Promise<
    | PeerInfo[]
    | { bots: PeerInfo[]; reason?: string; code?: string }
  >;
  callPeer: (
    binding: BridgeRunBinding,
    req: {
      botId: string;
      task: string;
      cwd?: string;
      context?: string;
      fromRunIds?: string[];
      timeoutMs?: number;
      idleTimeoutMs?: number;
      multiModel?: boolean;
      models?: string[];
    },
    signal: AbortSignal,
  ) => Promise<PeerCallBridgeResult>;
  dispatchPeer?: (
    binding: BridgeRunBinding,
    req: {
      botId: string;
      task: string;
      cwd?: string;
      context?: string;
      fromRunIds?: string[];
      timeoutMs?: number;
      idleTimeoutMs?: number;
      multiModel?: boolean;
      models?: string[];
    },
  ) => Promise<PeerDispatchBridgeResult>;
  waitPeers?: (
    binding: BridgeRunBinding,
    req: {
      runIds?: string[];
      mode?: 'all' | 'any';
      waitMs?: number;
    },
    signal: AbortSignal,
  ) => Promise<PeerWaitBridgeResult>;
  readOutput: (
    binding: BridgeRunBinding,
    req: { runId: string; offset?: number; limit?: number },
  ) => Promise<{
    runId: string;
    offset: number;
    nextOffset: number | null;
    totalChars: number;
    totalBytes: number;
    text: string;
  }>;
  hotSwapPeer?: (
    binding: BridgeRunBinding,
    req: {
      slotId?: string;
      runId?: string;
      newBotId?: string;
      revisedTask?: string;
      progressSummary?: string;
      inheritPriorSandbox?: boolean;
      reason?: string;
      waitMs?: number;
    },
    signal: AbortSignal,
  ) => Promise<PeerHotSwapBridgeResult>;
}

interface IdempotentEntry<T> {
  fingerprint: string;
  promise: Promise<T>;
}

function peerCallFingerprint(call: z.infer<typeof PeerCallArgsSchema>): string {
  return JSON.stringify([
    call.botId,
    call.task,
    call.cwd ?? '',
    call.context ?? '',
    call.fromRunIds ?? [],
    call.timeoutMs ?? null,
    call.idleTimeoutMs ?? null,
    call.multiModel ?? false,
    call.models ?? [],
  ]);
}

interface StoredBinding {
  tokenHash: string;
  tokenBuf: Buffer;
  binding: BridgeRunBinding;
  allowedToolNames: string[];
  allowedToolSet: Set<string>;
  abortController: AbortController;
  inFlightCalls: Set<AbortController>;
  idempotentCalls: Map<string, IdempotentEntry<PeerCallBridgeResult>>;
  idempotentDispatches: Map<string, IdempotentEntry<PeerDispatchBridgeResult>>;
}

const PeerCallArgsSchema = z
  .object({
    botId: z.string().trim().min(1),
    task: z.string().trim().min(1),
    cwd: z.string().trim().min(1).optional(),
    context: z.string().max(MAX_PEER_CONTEXT_CHARS).optional(),
    fromRunIds: z.array(z.string().trim().min(1)).max(6).optional(),
    timeoutMs: z.number().int().min(0).max(3_600_000).optional(),
    idleTimeoutMs: z.number().int().min(0).max(3_600_000).optional(),
    idempotencyKey: z.string().trim().min(1).max(128).optional(),
    multiModel: z.boolean().optional(),
    models: z.array(z.string().trim().min(1)).min(2).max(MAX_CONCURRENT_PER_BOT_LIMIT).optional(),
  })
  .refine((v) => !(v.multiModel === false && v.models && v.models.length > 0), {
    message: 'models cannot be provided when multiModel is false',
  });

const PeerBatchArgsSchema = z.object({
  calls: z.array(PeerCallArgsSchema).min(1).max(5),
  concurrency: z.number().int().min(1).max(5).optional(),
});

const PeerWaitArgsSchema = z.object({
  runIds: z.array(z.string().trim().min(1)).min(1).max(10).optional(),
  mode: z.enum(['all', 'any']).optional(),
  waitMs: z.number().int().min(0).max(3_600_000).optional(),
});

const PeerReadArgsSchema = z.object({
  runId: z.string().trim().min(1),
  offset: z.number().int().min(0).optional(),
  limit: z.number().int().min(1).max(8_000).optional(),
});

const PeerHotSwapArgsSchema = z
  .object({
    slotId: z.string().trim().min(1).optional(),
    runId: z.string().trim().min(1).optional(),
    newBotId: z.string().trim().min(1).optional(),
    revisedTask: z.string().trim().min(1).optional(),
    progressSummary: z.string().trim().min(1).max(3_000).optional(),
    inheritPriorSandbox: z.boolean().optional(),
    reason: z.string().trim().min(1).max(400).optional(),
    waitMs: z.number().int().min(MIN_SYNC_WAIT_MS).max(MAX_SYNC_WAIT_MS).optional(),
  })
  .refine((v) => Boolean(v.slotId || v.runId), {
    message: 'Either slotId or runId is required',
  });

const CliToolRequestSchema = z.object({
  tool: z.string().trim().min(1),
  args: z.record(z.string(), z.unknown()).optional(),
});

function hashToken(token: string): string {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function jsonError(res: ServerResponse, statusCode: number, error: string): void {
  if (res.headersSent) return;
  res.writeHead(statusCode, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error }));
}

function jsonToolOk(payload: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    structuredContent: payload,
  };
}

function jsonToolErr(message: string, code?: string): CallToolResult {
  return {
    isError: true,
    content: [{ type: 'text', text: message }],
    ...(code ? { structuredContent: { code, error: message } } : {}),
  };
}

function peerCallError(err: unknown) {
  const error = err instanceof Error ? err.message : String(err);
  const code = err instanceof Error && 'code' in err && typeof err.code === 'string' ? err.code : undefined;
  return { error, ...(code ? { code } : {}) };
}

const TIMEOUT_MS_DESC =
  'Optional wall-clock cap in ms (0 = unlimited, the default; silent stalls are already guarded by 300000ms idleTimeoutMs and active-child renewal — omit unless a strict hard deadline is required).';

const PEER_CALL_INPUT_PROPERTIES = {
  botId: { type: 'string' },
  task: { type: 'string' },
  cwd: { type: 'string' },
  context: { type: 'string' },
  fromRunIds: { type: 'array', items: { type: 'string' } },
  timeoutMs: { type: 'integer', description: TIMEOUT_MS_DESC },
  idleTimeoutMs: { type: 'integer' },
  idempotencyKey: { type: 'string' },
  multiModel: {
    type: 'boolean',
    description:
      'Important tasks only: set true to run multiple configured models of this same bot concurrently on this exact same task (default false = primary model only). Never use different models of the same bot on different tasks.',
  },
  models: {
    type: 'array',
    items: { type: 'string' },
    description: 'Important tasks only: optional subset (>=2) of configured model selectors/keys to fan out concurrently on this exact same task.',
  },
} as const;

// Mark all 7 bridge tools readOnlyHint=true so Codex `-s read-only` executes them without prompting;
// server-side token bindings and allowedPeerIds enforce real authorization boundaries.
const BRIDGE_TOOL_DEFINITIONS: Readonly<Record<string, Tool>> = {
  submit_handoff: {
    name: 'submit_handoff',
    description:
      'Submit your concise structured summary before finishing. Keep summary <= 6 KB UTF-8 and omit raw logs.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['done', 'partial', 'blocked', 'failed'] },
        summary: { type: 'string' },
        artifacts: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              kind: { type: 'string', enum: ['file', 'screenshot', 'report', 'diff', 'other'] },
              note: { type: 'string' },
            },
            required: ['path', 'kind'],
          },
        },
        evidence: { type: 'array', items: { type: 'string' } },
        openIssues: { type: 'array', items: { type: 'string' } },
        unblock: { type: 'string' },
      },
      required: ['status', 'summary'],
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  peer_list: {
    name: 'peer_list',
    description: 'List permitted peer bots available for direct collaboration.',
    inputSchema: { type: 'object', properties: {} },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  peer_call: {
    name: 'peer_call',
    description:
      'Delegate a task synchronously to a permitted peer bot and receive its concise HandoffEnvelope summary (<= 8 KB). Default uses the bot primary model; set multiModel=true (or models=[...]) ONLY for important tasks to fan out multiple models on the exact same task.',
    inputSchema: {
      type: 'object',
      properties: PEER_CALL_INPUT_PROPERTIES,
      required: ['botId', 'task'],
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  peer_batch: {
    name: 'peer_batch',
    description:
      'Run 1..5 peer bot calls and receive their compact HandoffEnvelope summaries. By default all items attempt admission immediately. The same permitted bot may be dispatched concurrently with its primary model for independent subtasks up to the hard cap of 5 active instances per bot; different models of the same bot are allowed only on the exact same task (multiModel=true) and strictly forbidden on different tasks.',
    inputSchema: {
      type: 'object',
      properties: {
        calls: {
          type: 'array',
          items: {
            type: 'object',
            properties: PEER_CALL_INPUT_PROPERTIES,
            required: ['botId', 'task'],
          },
        },
        concurrency: { type: 'integer' },
      },
      required: ['calls'],
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  peer_dispatch: {
    name: 'peer_dispatch',
    description:
      'Dispatch a task asynchronously to a permitted peer bot and return its runId (or runIds when multiModel=true) immediately without blocking. Multiple concurrent instances of the same permitted bot with the primary model may be dispatched for independent subtasks up to the hard cap of 5 active instances per bot; different models of the same bot are permitted only via multiModel=true/models=[...] for the exact same task. Collect results via peer_wait before calling submit_handoff(status="done").',
    inputSchema: {
      type: 'object',
      properties: PEER_CALL_INPUT_PROPERTIES,
      required: ['botId', 'task'],
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    },
  },
  peer_wait: {
    name: 'peer_wait',
    description:
      'Wait for one or more peer_dispatch runs within the current call tree (default: all direct child runs of this bot) until mode ("all" or "any") settles or waitMs elapses, returning <= 8 KB summaries.',
    inputSchema: {
      type: 'object',
      properties: {
        runIds: { type: 'array', items: { type: 'string' } },
        mode: { type: 'string', enum: ['all', 'any'] },
        waitMs: {
          type: 'integer',
          description:
            '0 (default) waits until mode ("all" or "any") settles; >0 returns a snapshot with settled=false if waitMs elapses without cancelling still-running peers.',
        },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  peer_read: {
    name: 'peer_read',
    description: 'Read a slice of full output for a run within the current call tree.',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        offset: { type: 'integer' },
        limit: { type: 'integer' },
      },
      required: ['runId'],
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
  },
  peer_hot_swap: {
    name: 'peer_hot_swap',
    description:
      'Replace or retry a failed/timed-out direct child peer run on the same TaskSlot (epoch + 1) after inspecting failureReport, preserving prior progress context, CoW sandbox edits, and downstream child links. Same-bot or fallback peer within allowedPeerIds (no privilege escalation).',
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        slotId: { type: 'string' },
        newBotId: { type: 'string' },
        revisedTask: { type: 'string' },
        progressSummary: {
          type: 'string',
          description: 'Concise summary of prior progress and remaining work to hand off to the replacement bot.',
        },
        inheritPriorSandbox: {
          type: 'boolean',
          description: 'Carry over uncommitted CoW sandbox edits from the failed epoch (default true unless scope/forbidden violation).',
        },
        reason: { type: 'string' },
        waitMs: {
          type: 'integer',
          description: `0..${MAX_SYNC_WAIT_MS} ms (0 starts asynchronously so you can collect via peer_wait; default waits up to settle/waitMs).`,
        },
      },
    },
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
  },
};

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BRIDGE_BODY_BYTES) {
      throw Object.assign(new Error('Request body too large'), { statusCode: 413 });
    }
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) {
    throw Object.assign(new Error('Empty request body'), { statusCode: 400 });
  }
  try {
    return JSON.parse(text);
  } catch {
    throw Object.assign(new Error('Invalid JSON body'), { statusCode: 400 });
  }
}

function closeHttpServer(server: HttpServer): Promise<void> {
  return new Promise<void>((resolve) => {
    server.close(() => resolve());
    server.closeAllConnections();
  });
}

export class LocalPeerMcpBridge {
  private readonly deps: PeerBridgeDeps;
  private server: HttpServer | null = null;
  private port: number | null = null;
  private startPromise: Promise<number> | null = null;
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private readonly byTokenHash = new Map<string, StoredBinding>();
  private readonly byRunId = new Map<string, StoredBinding>();

  constructor(deps: PeerBridgeDeps) {
    this.deps = deps;
  }

  get listeningPort(): number | null {
    return this.port;
  }

  private async ensureListening(): Promise<number> {
    if (this.closed) throw new Error('Peer bridge is closed.');
    if (this.port !== null && this.server?.listening) {
      return this.port;
    }

    this.startPromise ??= new Promise<number>((resolve, reject) => {
      const server = http.createServer((req, res) => {
        if (this.closed) {
          req.destroy();
          return;
        }
        void this.handleHttpRequest(req, res);
      });
      server.keepAliveTimeout = 95_000;
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (this.closed || !addr || typeof addr === 'string') {
          const error = new Error(this.closed ? 'Peer bridge is closed.' : 'Failed to resolve loopback bridge address');
          void closeHttpServer(server).then(() => reject(error), reject);
          return;
        }
        server.unref();
        this.server = server;
        this.port = addr.port;
        resolve(addr.port);
      });
    }).finally(() => {
      this.startPromise = null;
    });
    const port = await this.startPromise;
    if (this.closed) throw new Error('Peer bridge is closed.');
    return port;
  }

  async registerRun(binding: BridgeRunBinding, timeoutSec = DEFAULT_TOOL_TIMEOUT_SEC): Promise<AdapterMcpBridgeSpec> {
    const port = await this.ensureListening();
    if (this.closed) throw new Error('Peer bridge is closed.');
    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = hashToken(token);
    const allowedToolNames = binding.canCallPeers
      ? ['submit_handoff', 'peer_list', 'peer_call', 'peer_batch', 'peer_dispatch', 'peer_wait', 'peer_read', 'peer_hot_swap']
      : ['submit_handoff'];

    const stored: StoredBinding = {
      tokenHash,
      tokenBuf: Buffer.from(token, 'utf8'),
      binding,
      allowedToolNames,
      allowedToolSet: new Set(allowedToolNames),
      abortController: new AbortController(),
      inFlightCalls: new Set(),
      idempotentCalls: new Map(),
      idempotentDispatches: new Map(),
    };
    this.byTokenHash.set(tokenHash, stored);
    this.byRunId.set(binding.runId, stored);

    return {
      serverName: 'zerogrok',
      url: `http://127.0.0.1:${port}/mcp`,
      tokenEnvVar: 'ZEROGROK_BRIDGE_TOKEN',
      token,
      allowedToolNames,
      timeoutSec,
    };
  }

  unregisterRun(runId: string): void {
    const stored = this.byRunId.get(runId);
    if (!stored) return;
    this.byRunId.delete(runId);
    this.byTokenHash.delete(stored.tokenHash);
    stored.abortController.abort();
    for (const ac of stored.inFlightCalls) {
      ac.abort();
    }
    stored.inFlightCalls.clear();
  }

  close(): Promise<void> {
    this.closed = true;
    return this.closePromise ??= this.closeListeningServer();
  }

  private async closeListeningServer(): Promise<void> {
    await this.startPromise?.catch(() => {});
    for (const runId of Array.from(this.byRunId.keys())) {
      this.unregisterRun(runId);
    }
    const server = this.server;
    this.server = null;
    this.port = null;
    if (server) await closeHttpServer(server);
  }

  private authenticate(req: IncomingMessage): StoredBinding | null {
    const authHeader = req.headers.authorization;
    if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
      return null;
    }
    const token = authHeader.slice('Bearer '.length).trim();
    if (!token) return null;
    const candidate = this.byTokenHash.get(hashToken(token));
    if (!candidate) return null;
    const actualBuf = Buffer.from(token, 'utf8');
    if (actualBuf.length !== candidate.tokenBuf.length) return null;
    if (!crypto.timingSafeEqual(actualBuf, candidate.tokenBuf)) return null;
    return candidate;
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.headers.origin !== undefined) {
      jsonError(res, 403, 'origin_not_allowed');
      return;
    }
    const expectedHost = this.port !== null ? `127.0.0.1:${this.port}` : undefined;
    if (!expectedHost || req.headers.host !== expectedHost) {
      jsonError(res, 403, 'invalid_host');
      return;
    }

    const stored = this.authenticate(req);
    if (!stored) {
      jsonError(res, 401, 'unauthorized');
      return;
    }

    const reqPath = (req.url ?? '').split('?')[0];
    if (reqPath !== '/mcp' && reqPath !== '/cli-tool') {
      jsonError(res, 404, 'not_found');
      return;
    }

    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST' });
      res.end();
      return;
    }

    let body: unknown;
    try {
      body = await readJsonBody(req);
    } catch (err) {
      const status = (err as { statusCode?: number })?.statusCode ?? 400;
      jsonError(res, status, err instanceof Error ? err.message : 'Bad request');
      return;
    }

    if (reqPath === '/cli-tool') {
      const parsedReq = CliToolRequestSchema.safeParse(body);
      if (!parsedReq.success) {
        jsonError(
          res,
          400,
          `Invalid /cli-tool payload: ${parsedReq.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
        );
        return;
      }
      const { tool: toolName, args } = parsedReq.data;
      if (!stored.allowedToolSet.has(toolName)) {
        const msg = `Tool "${toolName}" is not enabled for bot "${stored.binding.botId}".`;
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, isError: true, tool: toolName, data: { error: msg }, text: msg }));
        return;
      }
      const callAc = new AbortController();
      stored.inFlightCalls.add(callAc);
      const onParentAbort = () => callAc.abort();
      const onClientClose = () => {
        // Non-blocking tools (peer_dispatch, peer_hot_swap waitMs=0) shouldn't abort spawned children on HTTP close.
        if (toolName !== 'peer_dispatch') callAc.abort();
      };
      if (stored.abortController.signal.aborted) {
        callAc.abort();
      } else {
        stored.abortController.signal.addEventListener('abort', onParentAbort, { once: true });
      }
      res.once('close', onClientClose);
      try {
        const result = await this.dispatchToolCall(stored, toolName, args ?? {}, callAc.signal);
        const firstText =
          result.content.find((c): c is { type: 'text'; text: string } => c.type === 'text')?.text ?? '';
        if (!res.writableEnded) {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(
            JSON.stringify({
              ok: !result.isError,
              isError: Boolean(result.isError),
              tool: toolName,
              data: result.structuredContent ?? null,
              text: firstText,
            }),
          );
        }
      } catch (err) {
        jsonError(res, 500, err instanceof Error ? err.message : String(err));
      } finally {
        stored.inFlightCalls.delete(callAc);
        stored.abortController.signal.removeEventListener('abort', onParentAbort);
        res.removeListener('close', onClientClose);
      }
      return;
    }

    const mcp = new Server(
      { name: 'zerogrok', version: '0.1.3' },
      { capabilities: { tools: {} } },
    );

    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: stored.allowedToolNames
        .map((name) => BRIDGE_TOOL_DEFINITIONS[name])
        .filter((tool): tool is Tool => Boolean(tool)),
    }));

    mcp.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
      const toolName = params.name;
      if (!stored.allowedToolSet.has(toolName)) {
        return jsonToolErr(`Tool "${toolName}" is not enabled for bot "${stored.binding.botId}".`);
      }

      const callAc = new AbortController();
      stored.inFlightCalls.add(callAc);
      const onParentAbort = () => callAc.abort();
      const onRequestAbort = () => callAc.abort();
      if (stored.abortController.signal.aborted || extra.signal.aborted) {
        callAc.abort();
      } else {
        stored.abortController.signal.addEventListener('abort', onParentAbort, { once: true });
        extra.signal.addEventListener('abort', onRequestAbort, { once: true });
      }

      const progressToken = extra._meta?.progressToken;
      let progress = 0;
      const keepAlive =
        progressToken === undefined
          ? undefined
          : setInterval(() => {
              progress += 1;
              extra
                .sendNotification({
                  method: 'notifications/progress',
                  params: { progressToken, progress },
                })
                .catch(() => {});
            }, PROGRESS_INTERVAL_MS);
      keepAlive?.unref();

      try {
        return await this.dispatchToolCall(stored, toolName, params.arguments ?? {}, callAc.signal);
      } finally {
        if (keepAlive) clearInterval(keepAlive);
        stored.inFlightCalls.delete(callAc);
        stored.abortController.signal.removeEventListener('abort', onParentAbort);
        extra.signal.removeEventListener('abort', onRequestAbort);
      }
    });

    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      transport.close().catch(() => {});
      mcp.close().catch(() => {});
    });

    try {
      await mcp.connect(transport);
      await transport.handleRequest(req, res, body);
    } catch (err) {
      jsonError(res, 500, err instanceof Error ? err.message : String(err));
    }
  }

  private async runIdempotent<T extends { status: BotRunStatus }>(
    cache: Map<string, IdempotentEntry<T>>,
    stored: StoredBinding,
    parsedCall: z.infer<typeof PeerCallArgsSchema>,
    execute: () => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    if (!parsedCall.idempotencyKey) {
      return execute();
    }
    const cacheKey = `${stored.binding.runId}:${parsedCall.idempotencyKey}`;
    const fingerprint = peerCallFingerprint(parsedCall);
    const existing = cache.get(cacheKey);
    if (existing) {
      if (existing.fingerprint !== fingerprint) {
        throw new Error(
          `Idempotency key "${parsedCall.idempotencyKey}" was already used with different parameters`,
        );
      }
      await this.deps.checkPeerAccess?.(stored.binding, parsedCall.botId);
      return existing.promise;
    }

    const entry: IdempotentEntry<T> = {
      fingerprint,
      promise: undefined as unknown as Promise<T>,
    };
    const evictIfCurrent = () => {
      if (cache.get(cacheKey) === entry) {
        cache.delete(cacheKey);
      }
    };
    entry.promise = execute()
      .then((res) => {
        if (res.status === 'cancelled' || signal?.aborted) {
          evictIfCurrent();
        }
        return res;
      })
      .catch((err) => {
        evictIfCurrent();
        throw err;
      });
    cache.set(cacheKey, entry);
    return entry.promise;
  }

  private async runPeerCallIdempotent(
    stored: StoredBinding,
    parsedCall: z.infer<typeof PeerCallArgsSchema>,
    signal: AbortSignal,
  ): Promise<PeerCallBridgeResult> {
    return this.runIdempotent(
      stored.idempotentCalls,
      stored,
      parsedCall,
      () => this.deps.callPeer(stored.binding, parsedCall, signal),
      signal,
    );
  }

  // Separate idempotency namespace from peer_call so non-blocking dispatch receipts never collide with blocking summaries.
  private async runPeerDispatchIdempotent(
    stored: StoredBinding,
    parsedCall: z.infer<typeof PeerCallArgsSchema>,
  ): Promise<PeerDispatchBridgeResult> {
    const dispatchPeer = this.deps.dispatchPeer;
    if (!dispatchPeer) {
      throw new Error('peer_dispatch is not configured on this bridge');
    }
    return this.runIdempotent(
      stored.idempotentDispatches,
      stored,
      parsedCall,
      () => dispatchPeer(stored.binding, parsedCall),
    );
  }

  private async dispatchToolCall(
    stored: StoredBinding,
    toolName: string,
    rawArgs: unknown,
    signal: AbortSignal,
  ): Promise<CallToolResult> {
    if (toolName === 'submit_handoff') {
      const normalized = normalizeSubmittedHandoff(rawArgs, 'mcp_tool', true);
      if (!normalized.ok) {
        return jsonToolErr(`Invalid submit_handoff payload: ${normalized.error}`);
      }
      try {
        await stored.binding.onSubmitHandoff(normalized.handoff);
      } catch (err) {
        const { error, code } = peerCallError(err);
        if (code === 'active_children_pending') return jsonToolErr(error, code);
        return jsonToolErr('Could not persist submit_handoff. The handoff was not accepted.', 'handoff_persist_failed');
      }
      return jsonToolOk({
        accepted: true,
        runId: stored.binding.runId,
        status: normalized.handoff.status,
      });
    }

    if (toolName === 'peer_list') {
      const peers = await this.deps.listPeers(stored.binding);
      return jsonToolOk(Array.isArray(peers) ? { bots: peers } : peers);
    }

    if (toolName === 'peer_call') {
      const parsed = PeerCallArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return jsonToolErr(
          `Invalid peer_call arguments: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
        );
      }
      try {
        const res = await this.runPeerCallIdempotent(stored, parsed.data, signal);
        return jsonToolOk(res as unknown as Record<string, unknown>);
      } catch (err) {
        const { error, code } = peerCallError(err);
        return jsonToolErr(error, code);
      }
    }

    if (toolName === 'peer_batch') {
      const parsed = PeerBatchArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return jsonToolErr(
          `Invalid peer_batch arguments: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
        );
      }
      const calls = parsed.data.calls;
      const concurrency = Math.min(parsed.data.concurrency ?? calls.length, calls.length);
      const results: PeerCallBridgeResult[] = new Array(calls.length);
      let nextIdx = 0;

      const worker = async () => {
        while (true) {
          const idx = nextIdx++;
          if (idx >= calls.length) return;
          const item = calls[idx];
          if (signal.aborted) {
            results[idx] = {
              runId: '',
              botId: item.botId,
              status: 'cancelled',
              durationMs: 0,
              error: 'Peer batch aborted before item dispatch',
            };
            continue;
          }
          try {
            results[idx] = await this.runPeerCallIdempotent(stored, item, signal);
          } catch (err) {
            results[idx] = {
              runId: '',
              botId: item.botId,
              status: 'failed',
              durationMs: 0,
              ...peerCallError(err),
            };
          }
        }
      };

      await Promise.all(Array.from({ length: concurrency }, () => worker()));
      const completed = results.filter((r) => r.status === 'completed').length;
      const blocked = results.filter((r) => r.status === 'denied').length;
      const failed = results.length - completed - blocked;
      return jsonToolOk({
        summary: { total: results.length, completed, failed, blocked },
        results,
      });
    }

    if (toolName === 'peer_dispatch') {
      const parsed = PeerCallArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return jsonToolErr(
          `Invalid peer_dispatch arguments: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
        );
      }
      try {
        const res = await this.runPeerDispatchIdempotent(stored, parsed.data);
        return jsonToolOk(res as unknown as Record<string, unknown>);
      } catch (err) {
        const { error, code } = peerCallError(err);
        return jsonToolErr(error, code);
      }
    }

    if (toolName === 'peer_wait') {
      const parsed = PeerWaitArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return jsonToolErr(
          `Invalid peer_wait arguments: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
        );
      }
      if (!this.deps.waitPeers) {
        return jsonToolErr('peer_wait is not configured on this bridge');
      }
      try {
        const res = await this.deps.waitPeers(stored.binding, parsed.data, signal);
        return jsonToolOk(res as unknown as Record<string, unknown>);
      } catch (err) {
        const { error, code } = peerCallError(err);
        return jsonToolErr(error, code);
      }
    }

    if (toolName === 'peer_read') {
      const parsed = PeerReadArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return jsonToolErr(
          `Invalid peer_read arguments: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
        );
      }
      try {
        const slice = await this.deps.readOutput(stored.binding, parsed.data);
        return jsonToolOk(slice);
      } catch (err) {
        return jsonToolErr(err instanceof Error ? err.message : String(err));
      }
    }

    if (toolName === 'peer_hot_swap') {
      const parsed = PeerHotSwapArgsSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return jsonToolErr(
          `Invalid peer_hot_swap arguments: ${parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')}`,
        );
      }
      if (!this.deps.hotSwapPeer) {
        return jsonToolErr('peer_hot_swap is not configured on this bridge');
      }
      try {
        const res = await this.deps.hotSwapPeer(stored.binding, parsed.data, signal);
        return jsonToolOk(res as unknown as Record<string, unknown>);
      } catch (err) {
        const { error, code } = peerCallError(err);
        return jsonToolErr(error, code);
      }
    }

    return jsonToolErr(`Unknown bridge tool: ${toolName}`);
  }
}

export { HandoffSubmitInputSchema };
