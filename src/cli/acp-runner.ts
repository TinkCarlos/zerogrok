import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { pathToFileURL } from 'node:url';
import type { PermissionMode } from '../shared/types.ts';

export interface AcpMcpServerEntry {
  type: 'http' | 'sse' | 'stdio';
  name: string;
  url?: string;
  headers?: Array<{ name: string; value: string }>;
  command?: string;
  args?: string[];
  env?: Array<{ name: string; value: string }>;
}

export interface AcpRunnerConfig {
  cmd: string;
  args: string[];
  permissionMode: PermissionMode;
  model?: string;
  resumeSessionId?: string;
  mcpServers?: AcpMcpServerEntry[];
  allowedBridgeTools?: string[];
  authMethodId?: string;
}

const READONLY_KINDS = new Set(['read', 'search', 'fetch', 'list', 'grep', 'glob', 'think']);
const MUTATING_KINDS = new Set(['edit', 'write', 'delete', 'execute', 'command', 'shell', 'terminal', 'move']);
const ALL_ZEROGROK_BRIDGE_TOOLS = new Set([
  'submit_handoff',
  'peer_list',
  'peer_call',
  'peer_batch',
  'peer_dispatch',
  'peer_wait',
  'peer_read',
  'peer_hot_swap',
]);
const MUTATING_NAME_RE =
  /(?:^|[^a-z0-9])(write|edit|delete|remove|mkdir|rm|mv|cp|run_command|execute|bash|shell|terminal|apply_patch|apply_edits|save|replace_file_content|create_file|patch|insert)(?:$|[^a-z0-9])/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isDefaultSentinelModel(model?: string): boolean {
  const trimmed = model?.trim().toLowerCase();
  return !trimmed || trimmed === 'default';
}

export function decidePermissionOutcome(
  permissionMode: PermissionMode,
  params: Record<string, unknown>,
  allowedBridgeTools?: readonly string[],
): { allow: boolean; optionId?: string; denialReason?: string } {
  const options = Array.isArray(params.options) ? params.options : [];
  const allowOpt = options.find(
    (o) => isRecord(o) && (o.kind === 'allow_once' || o.kind === 'allow_always') && typeof o.optionId === 'string',
  ) as Record<string, unknown> | undefined;
  const rejectOpt = options.find(
    (o) => isRecord(o) && (o.kind === 'reject_once' || o.kind === 'reject_always') && typeof o.optionId === 'string',
  ) as Record<string, unknown> | undefined;

  const toolCall = isRecord(params.toolCall) ? params.toolCall : {};
  const rawKind = typeof toolCall.kind === 'string' ? toolCall.kind.trim().toLowerCase() : '';
  const rawTitle =
    (typeof toolCall.title === 'string' && toolCall.title.trim()) ||
    (typeof toolCall.toolName === 'string' && toolCall.toolName.trim()) ||
    (typeof toolCall.name === 'string' && toolCall.name.trim()) ||
    'tool';

  if (permissionMode === 'chat') {
    return {
      allow: false,
      ...(rejectOpt ? { optionId: String(rejectOpt.optionId) } : {}),
      denialReason: `Chat mode blocks ACP tool "${rawTitle}".`,
    };
  }

  if (permissionMode === 'agent' || permissionMode === 'full') {
    return allowOpt
      ? { allow: true, optionId: String(allowOpt.optionId) }
      : { allow: true };
  }

  // `plan` / `ask`: allow only read-only tools or explicit ZeroGrok bridge tools.
  const bridgeAllowSet = new Set(
    (allowedBridgeTools && allowedBridgeTools.length > 0
      ? allowedBridgeTools
      : ['peer_list', 'peer_read', 'peer_wait', 'submit_handoff']
    ).map((t) => t.toLowerCase()),
  );
  const strippedVerb = rawTitle.trim().toLowerCase().replace(/^(?:run|call|invoke|use)\s+/, '');
  const bridgePrefixRe = /^(?:mcp__zerogrok__|mcp_zerogrok_|zerogrok[/:])/;
  const hasBridgePrefix = bridgePrefixRe.test(strippedVerb);
  const normalizedTitle = strippedVerb.replace(bridgePrefixRe, '');
  const isBridgeAllowed = bridgeAllowSet.has(normalizedTitle);
  const isDisallowedBridgeTool =
    (hasBridgePrefix || ALL_ZEROGROK_BRIDGE_TOOLS.has(normalizedTitle)) && !isBridgeAllowed;
  const camelSplitTitle = rawTitle.replace(/([a-z0-9])([A-Z])/g, '$1_$2');
  const isBlockedKind = MUTATING_KINDS.has(rawKind) || MUTATING_NAME_RE.test(camelSplitTitle);
  const isReadKind =
    (isBridgeAllowed && !MUTATING_KINDS.has(rawKind)) ||
    (!isDisallowedBridgeTool && !isBlockedKind && READONLY_KINDS.has(rawKind));

  if (isReadKind) {
    return allowOpt
      ? { allow: true, optionId: String(allowOpt.optionId) }
      : { allow: true };
  }

  return {
    allow: false,
    ...(rejectOpt ? { optionId: String(rejectOpt.optionId) } : {}),
    denialReason: `${permissionMode} mode denied ACP tool "${rawTitle}" (kind=${rawKind || 'unknown'}).`,
  };
}

function emitLine(obj: Record<string, unknown>): void {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

async function readStdinAll(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((item) => extractTextFromContent(item)).join('');
  }
  if (!isRecord(content)) return '';
  if (content.type === 'text' && typeof content.text === 'string') return content.text;
  if (isRecord(content.content)) return extractTextFromContent(content.content);
  if (typeof content.text === 'string') return content.text;
  return '';
}

function normalizeUsage(raw: unknown): Record<string, number> | undefined {
  if (!isRecord(raw)) return undefined;
  const input =
    typeof raw.inputTokens === 'number'
      ? raw.inputTokens
      : typeof raw.input_tokens === 'number'
        ? raw.input_tokens
        : 0;
  const output =
    typeof raw.outputTokens === 'number'
      ? raw.outputTokens
      : typeof raw.output_tokens === 'number'
        ? raw.output_tokens
        : 0;
  const thinking =
    typeof raw.thinkingTokens === 'number'
      ? raw.thinkingTokens
      : typeof raw.thinking_tokens === 'number'
        ? raw.thinking_tokens
        : typeof raw.thoughtTokens === 'number'
          ? raw.thoughtTokens
          : 0;
  const cacheRead =
    typeof raw.cacheReadTokens === 'number'
      ? raw.cacheReadTokens
      : typeof raw.cache_read_tokens === 'number'
        ? raw.cache_read_tokens
        : undefined;
  const total =
    typeof raw.totalTokens === 'number'
      ? raw.totalTokens
      : typeof raw.total_tokens === 'number'
        ? raw.total_tokens
        : input + output + thinking;
  if (input === 0 && output === 0 && thinking === 0 && total === 0 && !cacheRead) {
    return undefined;
  }
  return {
    inputTokens: input,
    outputTokens: output + thinking,
    ...(thinking > 0 ? { thinkingTokens: thinking } : {}),
    ...(cacheRead !== undefined && cacheRead > 0 ? { cacheReadTokens: cacheRead } : {}),
    totalTokens: total,
  };
}

export async function runAcpSession(config: AcpRunnerConfig, promptText: string): Promise<number> {
  const childEnv = { ...process.env };
  delete childEnv.ZEROGROK_ACP_CONFIG;

  const child = spawn(config.cmd, config.args, {
    cwd: process.cwd(),
    env: childEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let nextId = 1;
  const pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void; method: string }
  >();
  let buf = '';
  const stdoutDecoder = new StringDecoder('utf8');
  let sessionId: string | undefined;
  let activeModel: string | undefined;
  let denied = false;
  let denialReason: string | undefined;
  let textOutput = '';
  let lastUsage: Record<string, number> | undefined;
  let settled = false;
  let cancelling = false;

  const sendRaw = (payload: Record<string, unknown>): void => {
    if (!child.stdin.destroyed && child.stdin.writable) {
      child.stdin.write(JSON.stringify(payload) + '\n');
    }
  };

  const sendRequest = (method: string, params: Record<string, unknown>): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject, method });
      sendRaw({ jsonrpc: '2.0', id, method, params });
    });

  const handleNotification = (method: string, params: Record<string, unknown>): void => {
    if (method !== 'session/update') return;
    const update = isRecord(params.update) ? params.update : params;
    // Ignore historical replay notifications so resumed sessions never pollute live output/telemetry.
    if (params.isReplay === true || params.replay === true || update.isReplay === true || update.replay === true) {
      return;
    }

    const kind =
      (typeof update.sessionUpdate === 'string' && update.sessionUpdate) ||
      (typeof update.type === 'string' && update.type) ||
      '';

    if (kind === 'agent_message_chunk' || kind === 'message_chunk') {
      const delta = extractTextFromContent(update.content ?? update.text ?? update.delta);
      if (delta) {
        textOutput += delta;
        emitLine({ type: 'acp_text', text: delta });
      }
      return;
    }

    if (kind === 'agent_thought_chunk' || kind === 'thought_chunk') {
      const delta = extractTextFromContent(update.content ?? update.text ?? update.delta);
      if (delta) emitLine({ type: 'acp_thought', text: delta });
      return;
    }

    if (kind === 'tool_call') {
      const callId = typeof update.toolCallId === 'string' ? update.toolCallId : `acp-${Date.now()}`;
      const name =
        (typeof update.title === 'string' && update.title) ||
        (typeof update.toolName === 'string' && update.toolName) ||
        (typeof update.kind === 'string' && update.kind) ||
        'tool';
      emitLine({
        type: 'acp_tool_start',
        callId,
        name,
        ...(typeof update.kind === 'string' ? { kind: update.kind } : {}),
      });
      return;
    }

    if (kind === 'tool_call_update') {
      const status = typeof update.status === 'string' ? update.status.toLowerCase() : '';
      if (status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'error') {
        const callId = typeof update.toolCallId === 'string' ? update.toolCallId : `acp-${Date.now()}`;
        const name =
          (typeof update.title === 'string' && update.title) ||
          (typeof update.toolName === 'string' && update.toolName) ||
          'tool';
        emitLine({
          type: 'acp_tool_end',
          callId,
          name,
          isError: status === 'failed' || status === 'error' || status === 'cancelled',
        });
      }
      return;
    }

    if (kind === 'usage_update' || kind === 'token_usage' || isRecord(update.usage)) {
      const u = normalizeUsage(update.usage ?? update);
      if (u) {
        lastUsage = u;
        emitLine({ type: 'acp_usage', usage: u });
      }
    }
  };

  const handleServerRequest = (id: unknown, method: string, params: Record<string, unknown>): void => {
    if (method === 'session/request_permission') {
      const decision = decidePermissionOutcome(config.permissionMode, params, config.allowedBridgeTools);
      if (!decision.allow) {
        denied = true;
        denialReason ??= decision.denialReason ?? 'ACP permission denied';
      }
      const outcome = decision.allow
        ? decision.optionId
          ? { outcome: 'selected', optionId: decision.optionId }
          : { outcome: 'selected' }
        : decision.optionId
          ? { outcome: 'selected', optionId: decision.optionId }
          : { outcome: 'cancelled' };
      sendRaw({ jsonrpc: '2.0', id, result: { outcome } });
      return;
    }
    sendRaw({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Unsupported ACP client method: ${method}` },
    });
  };

  child.stderr.on('data', (chunk) => {
    process.stderr.write(chunk);
  });

  const processStdoutLine = (rawLine: string): void => {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: unknown;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!isRecord(msg)) return;
    if (typeof msg.method === 'string' && msg.id !== undefined) {
      handleServerRequest(msg.id, msg.method, isRecord(msg.params) ? msg.params : {});
      return;
    }
    if (typeof msg.method === 'string') {
      handleNotification(msg.method, isRecord(msg.params) ? msg.params : {});
      return;
    }
    if (typeof msg.id === 'number' && pending.has(msg.id)) {
      const entry = pending.get(msg.id)!;
      pending.delete(msg.id);
      if (isRecord(msg.error)) {
        const errMsg = typeof msg.error.message === 'string' ? msg.error.message : JSON.stringify(msg.error);
        entry.reject(new Error(`${entry.method}: ${errMsg}`));
      } else {
        entry.resolve(msg.result);
      }
    }
  };

  const drainStdout = (chunkText: string, flushTrailing = false): void => {
    buf += chunkText;
    // Split strictly on LF; avoid Node readline U+2028/U+2029 corruption.
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const rawLine of lines) {
      processStdoutLine(rawLine);
    }
    if (flushTrailing && buf) {
      const trailing = buf;
      buf = '';
      processStdoutLine(trailing);
    }
  };

  const childClosePromise = new Promise<number | null>((resolve) => {
    child.on('close', (code) => {
      drainStdout(stdoutDecoder.end(), true);
      settled = true;
      for (const p of pending.values()) {
        p.reject(new Error(`ACP server exited before completing ${p.method} (exit=${code})`));
      }
      pending.clear();
      resolve(code);
    });
  });

  child.on('error', (err) => {
    for (const p of pending.values()) {
      p.reject(err);
    }
    pending.clear();
  });

  child.stdout.on('data', (chunk: Buffer) => {
    drainStdout(stdoutDecoder.write(chunk), false);
  });

  const onSignal = (): void => {
    if (cancelling) return;
    cancelling = true;
    if (sessionId) {
      sendRaw({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
    }
    setTimeout(() => {
      if (!settled) child.kill('SIGTERM');
    }, 500).unref();
    setTimeout(() => {
      if (!settled) child.kill('SIGKILL');
    }, 2000).unref();
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  try {
    await sendRequest('initialize', { protocolVersion: 1, clientCapabilities: {} });

    if (config.authMethodId) {
      await sendRequest('authenticate', { methodId: config.authMethodId }).catch(() => {});
    }

    let sessionResp: Record<string, unknown> | undefined;
    if (config.resumeSessionId?.trim()) {
      const resumeId = config.resumeSessionId.trim();
      const resumeParams = {
        sessionId: resumeId,
        cwd: process.cwd(),
        mcpServers: config.mcpServers ?? [],
      };
      try {
        const r = await sendRequest('session/resume', resumeParams);
        if (isRecord(r)) sessionResp = { sessionId: resumeId, ...r };
      } catch {
        try {
          const r = await sendRequest('session/load', resumeParams);
          if (isRecord(r)) sessionResp = { sessionId: resumeId, ...r };
        } catch {
          // Fall back to a fresh session if resume/load is unsupported.
        }
      }
    }

    if (!sessionResp) {
      const created = await sendRequest('session/new', {
        cwd: process.cwd(),
        mcpServers: config.mcpServers ?? [],
      });
      if (!isRecord(created) || typeof created.sessionId !== 'string') {
        throw new Error('ACP session/new returned invalid response without sessionId');
      }
      sessionResp = created;
    }

    sessionId = String(sessionResp.sessionId);
    const advertisedModels =
      isRecord(sessionResp.models) && Array.isArray(sessionResp.models.availableModels)
        ? sessionResp.models.availableModels
        : [];
    const currentAdvertised =
      isRecord(sessionResp.models) && typeof sessionResp.models.currentModelId === 'string'
        ? sessionResp.models.currentModelId
        : undefined;
    activeModel = currentAdvertised;

    if (!isDefaultSentinelModel(config.model)) {
      const targetModel = config.model!.trim();
      const modelKnown =
        advertisedModels.length === 0 ||
        advertisedModels.some((m) => isRecord(m) && (m.modelId === targetModel || m.id === targetModel));
      if (modelKnown && targetModel !== currentAdvertised) {
        try {
          await sendRequest('session/set_model', { sessionId, modelId: targetModel });
          activeModel = targetModel;
        } catch {
          // Lazy model configuration may reject unsupported set_model; keep currentAdvertised.
        }
      } else if (modelKnown && targetModel === currentAdvertised) {
        activeModel = targetModel;
      }
    }

    emitLine({
      type: 'acp_session',
      sessionId,
      ...(activeModel ? { model: activeModel } : {}),
    });

    const promptResp = await sendRequest('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: promptText }],
    });

    let stopReason = 'end_turn';
    if (isRecord(promptResp)) {
      if (typeof promptResp.stopReason === 'string') stopReason = promptResp.stopReason;
      const respUsage = normalizeUsage(promptResp.usage);
      if (respUsage) {
        lastUsage = respUsage;
        emitLine({ type: 'acp_usage', usage: respUsage });
      }
      if (!textOutput) {
        const fallbackText = extractTextFromContent(promptResp.output ?? promptResp.text ?? promptResp.content);
        if (fallbackText) textOutput = fallbackText;
      }
    }

    emitLine({
      type: 'acp_result',
      sessionId,
      text: textOutput,
      stopReason,
      denied,
      ...(denialReason ? { denialReason } : {}),
      ...(lastUsage ? { usage: lastUsage } : {}),
    });

    child.stdin.end();
    if (!settled) {
      child.kill('SIGTERM');
      await Promise.race([childClosePromise, new Promise((r) => setTimeout(r, 400))]);
    }
    return denied ? 1 : 0;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    emitLine({
      type: 'acp_result',
      ...(sessionId ? { sessionId } : {}),
      text: textOutput,
      stopReason: 'error',
      denied,
      error: msg,
      ...(denialReason ? { denialReason } : {}),
      ...(lastUsage ? { usage: lastUsage } : {}),
    });
    if (!settled) child.kill('SIGTERM');
    return 1;
  } finally {
    process.off('SIGTERM', onSignal);
    process.off('SIGINT', onSignal);
  }
}

async function main(): Promise<void> {
  const rawConfig = process.env.ZEROGROK_ACP_CONFIG ?? '';
  if (!rawConfig.trim()) {
    process.stderr.write('Missing ZEROGROK_ACP_CONFIG\n');
    process.exit(2);
  }
  const config = JSON.parse(rawConfig) as AcpRunnerConfig;
  const promptText = await readStdinAll();
  const code = await runAcpSession(config, promptText);
  process.exit(code);
}

const isEntry = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isEntry) {
  void main();
}
