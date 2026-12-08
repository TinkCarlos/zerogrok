import {
  formatHumanError,
  parseBatchSpec,
  parseBoolArg,
  parseFlags,
  parseIntArg,
  printBatchResults,
  printMultiModelRuns,
  printReadSlice,
  readTaskFromFlags,
  renderPeerHandoff,
  statusExitCode,
  validateContextLength,
  writeJson,
  type PeerBatchResultItem,
  type PeerMultiModelSubItem,
} from './peer-helpers.ts';
import type { BotRunRecord } from '../shared/types.ts';

const IDEMPOTENT_BRIDGE_TOOLS = new Set(['peer_list', 'peer_wait', 'peer_read']);
const TRANSIENT_FETCH_ERR_RE = /ECONNRESET|EPIPE|ETIMEDOUT|UND_ERR_SOCKET|fetch failed|socket hang up/i;

function printUsage(): void {
  process.stderr.write(`Usage:
  peer list [--data-dir <dir>] [--json]
  peer call --bot <id-or-name> (--task <text> | --task-file <path>) [--cwd <dir>] [--context <text>] [--from-run <runId>] [--multi-model] [--model <selector> ...] [--timeout-ms <ms>] [--idle-timeout-ms <ms>] [--data-dir <dir>] [--json]
  peer dispatch --bot <id-or-name> (--task <text> | --task-file <path>) [--cwd <dir>] [--context <text>] [--from-run <runId>] [--multi-model] [--model <selector> ...] [--timeout-ms <ms>] [--idle-timeout-ms <ms>] [--data-dir <dir>] [--json]
  peer wait [--run-id <runId> ...] [--mode all|any] [--wait-ms <ms>] [--json]
  peer batch (--spec-file <path> | --spec-json <json>) [--concurrency <1..5>] [--cwd <dir>] [--data-dir <dir>] [--json]
  peer hot-swap (--run-id <runId> | --slot-id <slotId>) [--bot <id-or-name>] [--task <text> | --task-file <path>] [--progress-summary <text>] [--inherit-sandbox true|false] [--reason <text>] [--wait-ms <ms>] [--data-dir <dir>] [--json]
  peer read --run-id <runId> [--offset <n>] [--limit <n>] [--data-dir <dir>] [--json]
  peer status --run-id <runId> [--data-dir <dir>] [--json]
`);
}

function hasBridgeEnv(): boolean {
  return Boolean(process.env.ZEROGROK_BRIDGE_URL?.trim() && process.env.ZEROGROK_BRIDGE_TOKEN?.trim());
}

async function callBridgeTool<T = Record<string, unknown>>(
  tool: string,
  args: Record<string, unknown> = {},
): Promise<{ ok: boolean; isError: boolean; data: T | null; text: string }> {
  const url = process.env.ZEROGROK_BRIDGE_URL?.trim();
  const token = process.env.ZEROGROK_BRIDGE_TOKEN?.trim();
  if (!url || !token) throw new Error('ZEROGROK_BRIDGE_URL / ZEROGROK_BRIDGE_TOKEN not configured');

  const maxAttempts = IDEMPOTENT_BRIDGE_TOOLS.has(tool) ? 3 : 1;
  let lastErr: unknown;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    try {
      const resp = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ tool, args }),
      });
      const payload = (await resp.json().catch(() => null)) as
        | { ok?: boolean; isError?: boolean; data?: T | null; text?: string; error?: string }
        | null;
      if (!resp.ok && !payload) throw new Error(`ZeroGrok bridge HTTP ${resp.status}`);
      if (payload?.error && payload.data === undefined) throw new Error(payload.error);
      return {
        ok: Boolean(payload?.ok ?? !payload?.isError),
        isError: Boolean(payload?.isError),
        data: (payload?.data ?? null) as T | null,
        text: payload?.text ?? '',
      };
    } catch (err) {
      lastErr = err;
      const cause = (err as { cause?: { code?: unknown; message?: unknown } } | undefined)?.cause;
      const msg =
        err instanceof Error
          ? `${err.message} ${String(cause?.code ?? '')} ${String(cause?.message ?? cause ?? '')}`
          : String(err);
      if (attempt + 1 < maxAttempts && TRANSIENT_FETCH_ERR_RE.test(msg)) {
        await new Promise((r) => setTimeout(r, attempt === 0 ? 20 : 60));
        continue;
      }
      throw err;
    }
  }
  throw lastErr;
}

let cachedBridgePeersPromise: Promise<Array<{ id: string; name: string }>> | null = null;

async function resolveBotIdViaBridge(botRef: string): Promise<string> {
  const trimmed = botRef.trim();
  if (!cachedBridgePeersPromise) {
    cachedBridgePeersPromise = callBridgeTool<{ bots?: Array<{ id: string; name: string }> }>('peer_list', {})
      .then((res) => res.data?.bots ?? [])
      .catch(() => []);
  }
  const peers = await cachedBridgePeersPromise;
  const byId = peers.find((b) => b.id === trimmed);
  if (byId) return byId.id;
  const lower = trimmed.toLowerCase();
  return peers.find((b) => b.name.trim().toLowerCase() === lower)?.id ?? trimmed;
}

async function buildBridgeCallPayload(
  flags: Map<string, string>,
  multiFlags: Map<string, string[]>,
  bools: Set<string>,
  contextHint: string,
): Promise<Record<string, unknown>> {
  const botRef = flags.get('--bot')?.trim();
  if (!botRef) throw new Error('--bot <id-or-name> is required');
  const task = readTaskFromFlags(flags, true)!;
  const botId = await resolveBotIdViaBridge(botRef);
  const context = validateContextLength(flags.get('--context'), contextHint);
  const fromRunIds = multiFlags.get('--from-run') ?? [];
  const models = multiFlags.get('--model') ?? [];
  const multiModel = bools.has('--multi-model') || models.length > 0;
  const timeoutMsRaw = flags.get('--timeout-ms');
  const idleTimeoutMsRaw = flags.get('--idle-timeout-ms');
  return {
    botId,
    task,
    ...(flags.get('--cwd')?.trim() ? { cwd: flags.get('--cwd')!.trim() } : {}),
    ...(context ? { context } : {}),
    ...(fromRunIds.length > 0 ? { fromRunIds } : {}),
    ...(multiModel ? { multiModel: true } : {}),
    ...(models.length > 0 ? { models } : {}),
    ...(timeoutMsRaw !== undefined ? { timeoutMs: parseIntArg(timeoutMsRaw, '--timeout-ms') } : {}),
    ...(idleTimeoutMsRaw !== undefined ? { idleTimeoutMs: parseIntArg(idleTimeoutMsRaw, '--idle-timeout-ms') } : {}),
  };
}

async function handleBridgeList(asJson: boolean): Promise<number> {
  const res = await callBridgeTool<{
    bots?: Array<{
      id: string; name: string; agent: string; model?: string; extraModels?: string[];
      permissionMode: string; whenToUse?: string; inCallChain?: boolean;
    }>;
  }>('peer_list', {});
  if (res.isError) throw new Error(res.text || 'peer_list failed');
  const bots = res.data?.bots ?? [];
  if (asJson) {
    writeJson(res.data ?? { bots });
    return 0;
  }
  if (bots.length === 0) {
    process.stdout.write('No enabled ZeroGrok bots found.\n');
    return 0;
  }
  for (const b of bots) {
    const tag = b.inCallChain ? ' [in-call-chain]' : '';
    const extra = b.extraModels?.length ? ` | extra_models=${b.extraModels.join(', ')}` : '';
    process.stdout.write(
      `- ${b.id} (${b.name}) | agent=${b.agent}${b.model ? `/${b.model}` : ''} | mode=${b.permissionMode}${extra}${tag}\n  when_to_use: ${(b.whenToUse ?? '').replace(/\s+/g, ' ').trim()}\n`,
    );
  }
  return 0;
}

async function handleBridgeCall(
  flags: Map<string, string>,
  multiFlags: Map<string, string[]>,
  bools: Set<string>,
  asJson: boolean,
): Promise<number> {
  const payload = await buildBridgeCallPayload(flags, multiFlags, bools, '; pass --from-run <runId> or file paths instead.');
  const res = await callBridgeTool<{
    runId: string; botId: string; status: BotRunRecord['status']; durationMs?: number;
    handoff?: BotRunRecord['handoff']; failureReport?: BotRunRecord['failureReport'];
    outputRef?: BotRunRecord['outputRef']; error?: string;
    multiModel?: true; multiModelGroupId?: string; runIds?: string[]; runs?: PeerMultiModelSubItem[];
  }>('peer_call', payload);
  if (res.isError || !res.data) throw new Error(res.text || 'peer_call failed');
  const data = res.data;
  if (asJson) {
    writeJson(data);
  } else if (data.multiModel && data.runs) {
    process.stdout.write(
      `[ZeroGrok Peer Multi-Model Result] bot=${data.botId} group=${data.multiModelGroupId ?? ''} status=${data.status} count=${data.runs.length}\n`,
    );
    printMultiModelRuns(data.botId, data.runs);
  } else if (data.handoff) {
    process.stdout.write(`${renderPeerHandoff(data as Required<Pick<typeof data, 'botId' | 'runId' | 'status' | 'handoff'>> & typeof data)}\n`);
  } else {
    process.stdout.write(
      `[ZeroGrok Peer Result] bot=${data.botId} status=${data.status} runId=${data.runId} durationMs=${data.durationMs ?? 0}\n${data.error ?? ''}\n`,
    );
  }
  return statusExitCode(data.status);
}

async function handleBridgeDispatch(
  flags: Map<string, string>,
  multiFlags: Map<string, string[]>,
  bools: Set<string>,
  asJson: boolean,
): Promise<number> {
  if (!hasBridgeEnv()) {
    throw new Error('`peer dispatch` requires an active ZeroGrok bridge session (ZEROGROK_BRIDGE_URL / ZEROGROK_BRIDGE_TOKEN).');
  }
  const payload = await buildBridgeCallPayload(flags, multiFlags, bools, '.');
  const res = await callBridgeTool<{
    runId: string; botId: string; status: string; startedAt: string;
    multiModel?: true; multiModelGroupId?: string; runIds?: string[];
  }>('peer_dispatch', payload);
  if (res.isError || !res.data) throw new Error(res.text || 'peer_dispatch failed');
  if (asJson) {
    writeJson(res.data);
  } else if (res.data.multiModel && res.data.runIds) {
    process.stdout.write(
      `[ZeroGrok Peer Multi-Model Dispatched] group=${res.data.multiModelGroupId ?? ''} runIds=${res.data.runIds.join(',')} bot=${res.data.botId} status=${res.data.status}\n`,
    );
  } else {
    process.stdout.write(`[ZeroGrok Peer Dispatched] runId=${res.data.runId} bot=${res.data.botId} status=${res.data.status}\n`);
  }
  return 0;
}

async function handleBridgeWait(
  flags: Map<string, string>,
  multiFlags: Map<string, string[]>,
  asJson: boolean,
): Promise<number> {
  if (!hasBridgeEnv()) {
    throw new Error('`peer wait` requires an active ZeroGrok bridge session (ZEROGROK_BRIDGE_URL / ZEROGROK_BRIDGE_TOKEN).');
  }
  const runIds = multiFlags.get('--run-id') ?? [];
  const modeRaw = flags.get('--mode')?.trim();
  if (modeRaw && modeRaw !== 'all' && modeRaw !== 'any') {
    throw new Error(`--mode must be "all" or "any", got "${modeRaw}"`);
  }
  const waitMsRaw = flags.get('--wait-ms');
  const res = await callBridgeTool<{
    settled: boolean;
    summary: { total: number; running: number; completed: number; failed: number; blocked: number };
    results: Array<{
      runId: string; botId: string; status: BotRunRecord['status']; durationMs?: number;
      handoff?: BotRunRecord['handoff']; failureReport?: BotRunRecord['failureReport'];
      outputRef?: BotRunRecord['outputRef']; error?: string;
    }>;
  }>('peer_wait', {
    ...(runIds.length > 0 ? { runIds } : {}),
    ...(modeRaw ? { mode: modeRaw } : {}),
    ...(waitMsRaw !== undefined ? { waitMs: parseIntArg(waitMsRaw, '--wait-ms') } : {}),
  });
  if (res.isError || !res.data) throw new Error(res.text || 'peer_wait failed');
  if (asJson) {
    writeJson(res.data);
  } else {
    const s = res.data.summary;
    process.stdout.write(
      `[ZeroGrok Peer Wait] settled=${res.data.settled} total=${s.total} running=${s.running} completed=${s.completed} failed=${s.failed} blocked=${s.blocked}\n`,
    );
    for (const r of res.data.results) {
      if (r.handoff) {
        process.stdout.write(`\n${renderPeerHandoff({ ...r, handoff: r.handoff })}\n`);
      } else {
        process.stdout.write(`- runId=${r.runId} bot=${r.botId} status=${r.status}${r.error ? ` error=${r.error}` : ''}\n`);
      }
    }
  }
  return res.data.summary.failed === 0 && res.data.summary.blocked === 0 ? 0 : 1;
}

async function handleBridgeBatch(flags: Map<string, string>, asJson: boolean): Promise<number> {
  const { items, concurrency } = parseBatchSpec(flags);
  const calls = await Promise.all(
    items.map(async (item) => ({
      botId: await resolveBotIdViaBridge(item.bot),
      task: item.task,
      cwd: item.cwd,
      ...(item.context ? { context: item.context } : {}),
      ...(item.fromRunIds?.length ? { fromRunIds: item.fromRunIds } : {}),
      ...(item.timeoutMs !== undefined ? { timeoutMs: item.timeoutMs } : {}),
      ...(item.multiModel !== undefined ? { multiModel: item.multiModel } : {}),
      ...(item.models?.length ? { models: item.models } : {}),
    })),
  );
  const bridgeRes = await callBridgeTool<{
    summary: { total: number; completed: number; failed: number; blocked: number };
    results: PeerBatchResultItem[];
  }>('peer_batch', { calls, ...(concurrency !== undefined ? { concurrency } : {}) });
  if (bridgeRes.isError || !bridgeRes.data) throw new Error(bridgeRes.text || 'peer_batch failed');
  if (asJson) {
    writeJson(bridgeRes.data);
  } else {
    const s = bridgeRes.data.summary;
    printBatchResults({ total: s.total, completed: s.completed, failed: s.failed + s.blocked }, bridgeRes.data.results);
  }
  return bridgeRes.data.summary.failed + bridgeRes.data.summary.blocked === 0 ? 0 : 1;
}

async function handleBridgeHotSwap(flags: Map<string, string>, asJson: boolean): Promise<number> {
  const runId = flags.get('--run-id')?.trim() || undefined;
  const slotId = flags.get('--slot-id')?.trim() || undefined;
  if (!runId && !slotId) throw new Error('Either --run-id or --slot-id is required');
  const botRef = flags.get('--bot')?.trim();
  const newBotId = botRef ? await resolveBotIdViaBridge(botRef) : undefined;
  const revisedTask = readTaskFromFlags(flags, false);
  const progressSummary = flags.get('--progress-summary')?.trim() || undefined;
  const inheritRaw = flags.get('--inherit-sandbox');
  const inheritPriorSandbox = inheritRaw !== undefined ? parseBoolArg(inheritRaw, '--inherit-sandbox') : undefined;
  const reason = flags.get('--reason')?.trim() || undefined;
  const waitMsRaw = flags.get('--wait-ms');
  const waitMs = waitMsRaw !== undefined ? parseIntArg(waitMsRaw, '--wait-ms') : undefined;

  const res = await callBridgeTool<{
    slotId: string; epoch: number; oldRunId: string; newRunId: string; botId: string; botName: string;
    status: BotRunRecord['status']; durationMs?: number; handoff?: BotRunRecord['handoff'];
    failureReport?: BotRunRecord['failureReport']; outputRef?: BotRunRecord['outputRef'];
    error?: string; inheritedPriorSandbox?: boolean;
  }>('peer_hot_swap', {
    ...(runId ? { runId } : {}),
    ...(slotId ? { slotId } : {}),
    ...(newBotId ? { newBotId } : {}),
    ...(revisedTask ? { revisedTask } : {}),
    ...(progressSummary ? { progressSummary } : {}),
    ...(inheritPriorSandbox !== undefined ? { inheritPriorSandbox } : {}),
    ...(reason ? { reason } : {}),
    ...(waitMs !== undefined ? { waitMs } : {}),
  });
  if (res.isError || !res.data) throw new Error(res.text || 'peer_hot_swap failed');
  const data = res.data;
  if (asJson) {
    writeJson(data);
  } else if (data.handoff) {
    process.stdout.write(`${renderPeerHandoff({ ...data, runId: data.newRunId, handoff: data.handoff })}\n`);
  } else {
    process.stdout.write(
      `[ZeroGrok Peer HotSwap] slot=${data.slotId} epoch=${data.epoch} oldRunId=${data.oldRunId} newRunId=${data.newRunId} bot=${data.botId} status=${data.status} inheritedSandbox=${Boolean(data.inheritedPriorSandbox)}\n`,
    );
  }
  return data.status === 'completed' || data.status === 'running' ? 0 : 1;
}

async function handleBridgeRead(flags: Map<string, string>, asJson: boolean): Promise<number> {
  const runId = flags.get('--run-id')?.trim();
  if (!runId) throw new Error('--run-id <runId> is required');
  const offsetRaw = flags.get('--offset');
  const limitRaw = flags.get('--limit');
  const bridgeRes = await callBridgeTool<{
    runId: string; offset: number; nextOffset: number | null; totalChars: number; text: string;
  }>('peer_read', {
    runId,
    ...(offsetRaw !== undefined ? { offset: parseIntArg(offsetRaw, '--offset') } : {}),
    ...(limitRaw !== undefined ? { limit: parseIntArg(limitRaw, '--limit') } : {}),
  });
  if (bridgeRes.isError || !bridgeRes.data) throw new Error(bridgeRes.text || 'peer_read failed');
  printReadSlice(bridgeRes.data, asJson);
  return 0;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const subcommand = argv[0];
  if (!subcommand || subcommand === '-h' || subcommand === '--help') {
    printUsage();
    process.exit(0);
  }

  const parsed = parseFlags(argv.slice(1));
  if (parsed.bools.has('-h') || parsed.bools.has('--help')) {
    printUsage();
    process.exit(0);
  }

  const asJson = parsed.bools.has('--json');
  const bridgeActive = hasBridgeEnv();

  let exitCode: number;
  if (subcommand === 'dispatch') {
    exitCode = await handleBridgeDispatch(parsed.flags, parsed.multiFlags, parsed.bools, asJson);
  } else if (subcommand === 'wait') {
    exitCode = await handleBridgeWait(parsed.flags, parsed.multiFlags, asJson);
  } else if (bridgeActive && subcommand === 'list') {
    exitCode = await handleBridgeList(asJson);
  } else if (bridgeActive && subcommand === 'call') {
    exitCode = await handleBridgeCall(parsed.flags, parsed.multiFlags, parsed.bools, asJson);
  } else if (bridgeActive && subcommand === 'batch') {
    exitCode = await handleBridgeBatch(parsed.flags, asJson);
  } else if (bridgeActive && subcommand === 'hot-swap') {
    exitCode = await handleBridgeHotSwap(parsed.flags, asJson);
  } else if (bridgeActive && subcommand === 'read') {
    exitCode = await handleBridgeRead(parsed.flags, asJson);
  } else {
    // Lazy-load standalone BotRouter/BotStore/adapters only when bridge env is absent or `status` is requested.
    const standalonePath = import.meta.url.endsWith('.ts') ? './peer-standalone.ts' : './peer-standalone.mjs';
    const mod = (await import(new URL(standalonePath, import.meta.url).href)) as typeof import('./peer-standalone.ts');
    exitCode = await mod.runStandalonePeerCommand(subcommand, parsed, asJson);
  }
  process.exit(exitCode);
}

main().catch((err) => {
  process.stderr.write(`Error: ${formatHumanError(err)}\n`);
  process.exit(1);
});
