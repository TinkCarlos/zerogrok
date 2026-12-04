import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createDefaultAdapterRegistry } from '../adapters/index.ts';
import { compactRunForSummary, formatHandoffForPeer } from '../mcp/handoff.ts';
import { BotRouter, BotRouterError, pluginDispatchError, resolveAllowedPeers } from '../mcp/router.ts';
import { formatModelProfileLabel, type BotConfig, type BotRunRecord, type RunTreeSummary } from '../shared/types.ts';
import { MAX_PEER_CONTEXT_CHARS } from '../shared/validation.ts';
import { BotStore } from '../store/bot-store.ts';

function printUsage(): void {
  process.stderr.write(`Usage:
  peer list [--data-dir <dir>] [--json]
  peer call --bot <id-or-name> (--task <text> | --task-file <path>) [--cwd <dir>] [--context <text>] [--from-run <runId>] [--multi-model] [--model <selector> ...] [--timeout-ms <ms>] [--idle-timeout-ms <ms>] [--data-dir <dir>] [--json]
  peer dispatch --bot <id-or-name> (--task <text> | --task-file <path>) [--cwd <dir>] [--context <text>] [--from-run <runId>] [--multi-model] [--model <selector> ...] [--timeout-ms <ms>] [--idle-timeout-ms <ms>] [--json]
  peer wait [--run-id <runId> ...] [--mode all|any] [--wait-ms <ms>] [--json]
  peer batch (--spec-file <path> | --spec-json <json>) [--concurrency <1..5>] [--cwd <dir>] [--data-dir <dir>] [--json]
  peer hot-swap (--run-id <runId> | --slot-id <slotId>) [--bot <id-or-name>] [--task <text> | --task-file <path>] [--progress-summary <text>] [--inherit-sandbox true|false] [--reason <text>] [--wait-ms <ms>] [--data-dir <dir>] [--json]
  peer read --run-id <runId> [--offset <n>] [--limit <n>] [--data-dir <dir>] [--json]
  peer status --run-id <runId> [--data-dir <dir>] [--json]
`);
}

function parseIntArg(raw: string, flag: string): number {
  const num = Number(raw);
  if (!Number.isInteger(num)) {
    throw new Error(`${flag} must be an integer, got "${raw}"`);
  }
  return num;
}

function parseBoolArg(raw: string, flag: string): boolean {
  const lower = raw.trim().toLowerCase();
  if (lower === 'true' || lower === '1' || lower === 'yes') return true;
  if (lower === 'false' || lower === '0' || lower === 'no') return false;
  throw new Error(`${flag} must be true or false, got "${raw}"`);
}

function parseFlags(args: readonly string[]): {
  flags: Map<string, string>;
  multiFlags: Map<string, string[]>;
  bools: Set<string>;
} {
  const flags = new Map<string, string>();
  const multiFlags = new Map<string, string[]>();
  const bools = new Set<string>();
  const valueFlags = new Set([
    '--bot',
    '--task',
    '--task-file',
    '--cwd',
    '--context',
    '--from-run',
    '--model',
    '--spec-file',
    '--spec-json',
    '--concurrency',
    '--offset',
    '--limit',
    '--timeout-ms',
    '--idle-timeout-ms',
    '--data-dir',
    '--run-id',
    '--slot-id',
    '--progress-summary',
    '--inherit-sandbox',
    '--reason',
    '--wait-ms',
    '--mode',
  ]);
  const repeatableFlags = new Set(['--from-run', '--run-id', '--model']);

  const recordFlag = (key: string, val: string) => {
    flags.set(key, val);
    if (repeatableFlags.has(key)) {
      const prev = multiFlags.get(key) ?? [];
      if (key === '--model') {
        const trimmed = val.trim();
        if (trimmed) prev.push(trimmed);
      } else {
        for (const part of val.split(',').map((s) => s.trim()).filter(Boolean)) {
          prev.push(part);
        }
      }
      multiFlags.set(key, prev);
    }
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--json' || arg === '--multi-model' || arg === '-h' || arg === '--help') {
      bools.add(arg);
      continue;
    }
    const eqIdx = arg.indexOf('=');
    if (eqIdx > 0) {
      const key = arg.slice(0, eqIdx);
      if (valueFlags.has(key)) {
        recordFlag(key, arg.slice(eqIdx + 1));
        continue;
      }
    }
    if (valueFlags.has(arg)) {
      if (i + 1 >= args.length) {
        throw new Error(`Missing value for ${arg}`);
      }
      recordFlag(arg, args[++i]);
      continue;
    }
    throw new Error(`Unknown option: ${arg}`);
  }
  return { flags, multiFlags, bools };
}

function resolveTargetBot(bots: readonly BotConfig[], targetRef: string): BotConfig | undefined {
  const trimmed = targetRef.trim();
  const byId = bots.find((b) => b.id === trimmed);
  if (byId) return byId;
  const lower = trimmed.toLowerCase();
  return bots.find((b) => b.name.trim().toLowerCase() === lower);
}

function formatHumanError(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  const message = err instanceof Error ? err.message : String(err);
  if (code === 'EPERM' || code === 'EROFS' || code === 'EACCES') {
    return `${message}\n[ZeroGrok Peer Hint] Current bot sandbox blocked write access to ZeroGrok state/lock files. Configure the caller bot with permissionMode="full" when it needs to invoke peer bots.`;
  }
  return err instanceof BotRouterError ? `[${err.code}] ${message}` : message;
}

async function callBridgeTool<T = Record<string, unknown>>(
  tool: string,
  args: Record<string, unknown> = {},
): Promise<{ ok: boolean; isError: boolean; data: T | null; text: string }> {
  const url = process.env.ZEROGROK_BRIDGE_URL?.trim();
  const token = process.env.ZEROGROK_BRIDGE_TOKEN?.trim();
  if (!url || !token) {
    throw new Error('ZEROGROK_BRIDGE_URL / ZEROGROK_BRIDGE_TOKEN not configured');
  }
  const resp = await fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ tool, args }),
  });
  const payload = (await resp.json().catch(() => null)) as
    | { ok?: boolean; isError?: boolean; data?: T | null; text?: string; error?: string }
    | null;
  if (!resp.ok && !payload) {
    throw new Error(`ZeroGrok bridge HTTP ${resp.status}`);
  }
  if (payload?.error && payload.data === undefined) {
    throw new Error(payload.error);
  }
  return {
    ok: Boolean(payload?.ok ?? !payload?.isError),
    isError: Boolean(payload?.isError),
    data: (payload?.data ?? null) as T | null,
    text: payload?.text ?? '',
  };
}

function hasBridgeEnv(): boolean {
  return Boolean(process.env.ZEROGROK_BRIDGE_URL?.trim() && process.env.ZEROGROK_BRIDGE_TOKEN?.trim());
}

function readTaskFromFlags(flags: Map<string, string>, required = true): string | undefined {
  const inlineTask = flags.get('--task');
  const taskFile = flags.get('--task-file');
  if (inlineTask !== undefined && taskFile !== undefined) {
    throw new Error('Specify either --task or --task-file, not both');
  }
  let task = inlineTask;
  if (taskFile !== undefined) {
    task = readFileSync(path.resolve(taskFile), 'utf8');
  }
  if (required && (!task || !task.trim())) {
    throw new Error('Task must be non-empty (--task or --task-file)');
  }
  return task?.trim() ? task : undefined;
}

async function resolveBotIdViaStoreOrBridge(store: BotStore, botRef: string): Promise<string> {
  const allBots = await store.listBots().catch(() => [] as BotConfig[]);
  const matched = resolveTargetBot(allBots, botRef);
  if (matched) return matched.id;
  if (hasBridgeEnv()) {
    const res = await callBridgeTool<{ bots?: Array<{ id: string; name: string }> }>('peer_list', {});
    const list = res.data?.bots ?? [];
    const byId = list.find((b) => b.id === botRef.trim());
    if (byId) return byId.id;
    const lower = botRef.trim().toLowerCase();
    const byName = list.find((b) => b.name.trim().toLowerCase() === lower);
    if (byName) return byName.id;
  }
  return botRef.trim();
}

async function handleBridgeList(asJson: boolean): Promise<number> {
  const res = await callBridgeTool<{
    bots?: Array<{
      id: string;
      name: string;
      agent: string;
      model?: string;
      extraModels?: string[];
      permissionMode: string;
      whenToUse?: string;
      inCallChain?: boolean;
    }>;
    reason?: string;
  }>('peer_list', {});
  if (res.isError) {
    throw new Error(res.text || 'peer_list failed');
  }
  const bots = res.data?.bots ?? [];
  if (asJson) {
    process.stdout.write(`${JSON.stringify(res.data ?? { bots }, null, 2)}\n`);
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
  store: BotStore,
  flags: Map<string, string>,
  multiFlags: Map<string, string[]>,
  bools: Set<string>,
  asJson: boolean,
): Promise<number> {
  const botRef = flags.get('--bot')?.trim();
  if (!botRef) throw new Error('--bot <id-or-name> is required');
  const task = readTaskFromFlags(flags, true)!;
  const botId = await resolveBotIdViaStoreOrBridge(store, botRef);
  const rawContext = flags.get('--context');
  if (rawContext && rawContext.length > MAX_PEER_CONTEXT_CHARS) {
    throw new Error(
      `--context length ${rawContext.length} exceeds ${MAX_PEER_CONTEXT_CHARS} chars; pass --from-run <runId> or file paths instead.`,
    );
  }
  const fromRunIds = multiFlags.get('--from-run') ?? [];
  const models = multiFlags.get('--model') ?? [];
  const multiModel = bools.has('--multi-model') || models.length > 0;
  const timeoutMsRaw = flags.get('--timeout-ms');
  const idleTimeoutMsRaw = flags.get('--idle-timeout-ms');
  const res = await callBridgeTool<{
    runId: string;
    botId: string;
    status: BotRunRecord['status'];
    durationMs?: number;
    handoff?: BotRunRecord['handoff'];
    failureReport?: BotRunRecord['failureReport'];
    outputRef?: BotRunRecord['outputRef'];
    error?: string;
    slotId?: string;
    slotEpoch?: number;
    multiModel?: true;
    multiModelGroupId?: string;
    runIds?: string[];
    runs?: Array<{
      runId: string;
      agent: string;
      model?: string;
      modelProfileKey: string;
      status: BotRunRecord['status'];
      durationMs: number;
      handoff?: BotRunRecord['handoff'];
      failureReport?: BotRunRecord['failureReport'];
      outputRef?: BotRunRecord['outputRef'];
      diffPatchPath?: string;
      error?: string;
    }>;
  }>('peer_call', {
    botId,
    task,
    ...(flags.get('--cwd')?.trim() ? { cwd: flags.get('--cwd')!.trim() } : {}),
    ...(rawContext?.trim() ? { context: rawContext.trim() } : {}),
    ...(fromRunIds.length > 0 ? { fromRunIds } : {}),
    ...(multiModel ? { multiModel: true } : {}),
    ...(models.length > 0 ? { models } : {}),
    ...(timeoutMsRaw !== undefined ? { timeoutMs: parseIntArg(timeoutMsRaw, '--timeout-ms') } : {}),
    ...(idleTimeoutMsRaw !== undefined ? { idleTimeoutMs: parseIntArg(idleTimeoutMsRaw, '--idle-timeout-ms') } : {}),
  });
  if (res.isError || !res.data) {
    throw new Error(res.text || 'peer_call failed');
  }
  const data = res.data;
  if (asJson) {
    process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
  } else if (data.multiModel && data.runs) {
    process.stdout.write(
      `[ZeroGrok Peer Multi-Model Result] bot=${data.botId} group=${data.multiModelGroupId ?? ''} status=${data.status} count=${data.runs.length}\n`,
    );
    for (const item of data.runs) {
      if (item.handoff) {
        process.stdout.write(
          `\n[${item.modelProfileKey}]${item.diffPatchPath ? ` patch=${item.diffPatchPath}` : ''}\n${formatHandoffForPeer({
            botId: data.botId,
            runId: item.runId,
            status: item.status,
            durationMs: item.durationMs,
            handoff: item.handoff,
            ...(item.failureReport ? { failureReport: item.failureReport } : {}),
            outputRef: item.outputRef,
            readHint: `peer read --run-id ${item.runId} --offset 0 --limit 4000`,
          })}\n`,
        );
      } else {
        process.stdout.write(
          `- [${item.modelProfileKey}] runId=${item.runId} status=${item.status}${item.error ? ` error=${item.error}` : ''}\n`,
        );
      }
    }
  } else if (data.handoff) {
    process.stdout.write(
      `${formatHandoffForPeer({
        botId: data.botId,
        runId: data.runId,
        status: data.status,
        durationMs: data.durationMs ?? 0,
        handoff: data.handoff,
        ...(data.failureReport ? { failureReport: data.failureReport } : {}),
        outputRef: data.outputRef,
        readHint: `peer read --run-id ${data.runId} --offset 0 --limit 4000`,
      })}\n`,
    );
  } else {
    process.stdout.write(
      `[ZeroGrok Peer Result] bot=${data.botId} status=${data.status} runId=${data.runId} durationMs=${data.durationMs ?? 0}\n${data.error ?? ''}\n`,
    );
  }
  if (data.status === 'completed') return 0;
  if (data.status === 'denied') return 2;
  return 1;
}

async function handleBridgeDispatch(
  store: BotStore,
  flags: Map<string, string>,
  multiFlags: Map<string, string[]>,
  bools: Set<string>,
  asJson: boolean,
): Promise<number> {
  if (!hasBridgeEnv()) {
    throw new Error('`peer dispatch` requires an active ZeroGrok bridge session (ZEROGROK_BRIDGE_URL / ZEROGROK_BRIDGE_TOKEN).');
  }
  const botRef = flags.get('--bot')?.trim();
  if (!botRef) throw new Error('--bot <id-or-name> is required');
  const task = readTaskFromFlags(flags, true)!;
  const botId = await resolveBotIdViaStoreOrBridge(store, botRef);
  const rawContext = flags.get('--context');
  if (rawContext && rawContext.length > MAX_PEER_CONTEXT_CHARS) {
    throw new Error(`--context length ${rawContext.length} exceeds ${MAX_PEER_CONTEXT_CHARS} chars.`);
  }
  const fromRunIds = multiFlags.get('--from-run') ?? [];
  const models = multiFlags.get('--model') ?? [];
  const multiModel = bools.has('--multi-model') || models.length > 0;
  const timeoutMsRaw = flags.get('--timeout-ms');
  const idleTimeoutMsRaw = flags.get('--idle-timeout-ms');
  const res = await callBridgeTool<{
    runId: string;
    botId: string;
    status: string;
    startedAt: string;
    multiModel?: true;
    multiModelGroupId?: string;
    runIds?: string[];
  }>('peer_dispatch', {
    botId,
    task,
    ...(flags.get('--cwd')?.trim() ? { cwd: flags.get('--cwd')!.trim() } : {}),
    ...(rawContext?.trim() ? { context: rawContext.trim() } : {}),
    ...(fromRunIds.length > 0 ? { fromRunIds } : {}),
    ...(multiModel ? { multiModel: true } : {}),
    ...(models.length > 0 ? { models } : {}),
    ...(timeoutMsRaw !== undefined ? { timeoutMs: parseIntArg(timeoutMsRaw, '--timeout-ms') } : {}),
    ...(idleTimeoutMsRaw !== undefined ? { idleTimeoutMs: parseIntArg(idleTimeoutMsRaw, '--idle-timeout-ms') } : {}),
  });
  if (res.isError || !res.data) {
    throw new Error(res.text || 'peer_dispatch failed');
  }
  if (asJson) {
    process.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else if (res.data.multiModel && res.data.runIds) {
    process.stdout.write(
      `[ZeroGrok Peer Multi-Model Dispatched] group=${res.data.multiModelGroupId ?? ''} runIds=${res.data.runIds.join(',')} bot=${res.data.botId} status=${res.data.status}\n`,
    );
  } else {
    process.stdout.write(
      `[ZeroGrok Peer Dispatched] runId=${res.data.runId} bot=${res.data.botId} status=${res.data.status}\n`,
    );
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
      runId: string;
      botId: string;
      status: BotRunRecord['status'];
      durationMs?: number;
      handoff?: BotRunRecord['handoff'];
      failureReport?: BotRunRecord['failureReport'];
      outputRef?: BotRunRecord['outputRef'];
      error?: string;
    }>;
  }>('peer_wait', {
    ...(runIds.length > 0 ? { runIds } : {}),
    ...(modeRaw ? { mode: modeRaw } : {}),
    ...(waitMsRaw !== undefined ? { waitMs: parseIntArg(waitMsRaw, '--wait-ms') } : {}),
  });
  if (res.isError || !res.data) {
    throw new Error(res.text || 'peer_wait failed');
  }
  if (asJson) {
    process.stdout.write(`${JSON.stringify(res.data, null, 2)}\n`);
  } else {
    const s = res.data.summary;
    process.stdout.write(
      `[ZeroGrok Peer Wait] settled=${res.data.settled} total=${s.total} running=${s.running} completed=${s.completed} failed=${s.failed} blocked=${s.blocked}\n`,
    );
    for (const r of res.data.results) {
      if (r.handoff) {
        process.stdout.write(
          `\n${formatHandoffForPeer({
            botId: r.botId,
            runId: r.runId,
            status: r.status,
            durationMs: r.durationMs ?? 0,
            handoff: r.handoff,
            ...(r.failureReport ? { failureReport: r.failureReport } : {}),
            outputRef: r.outputRef,
            readHint: `peer read --run-id ${r.runId} --offset 0 --limit 4000`,
          })}\n`,
        );
      } else {
        process.stdout.write(`- runId=${r.runId} bot=${r.botId} status=${r.status}${r.error ? ` error=${r.error}` : ''}\n`);
      }
    }
  }
  return res.data.summary.failed === 0 && res.data.summary.blocked === 0 ? 0 : 1;
}

async function handleHotSwap(
  store: BotStore,
  router: BotRouter,
  flags: Map<string, string>,
  asJson: boolean,
): Promise<number> {
  const runId = flags.get('--run-id')?.trim() || undefined;
  const slotId = flags.get('--slot-id')?.trim() || undefined;
  if (!runId && !slotId) {
    throw new Error('Either --run-id or --slot-id is required');
  }
  const botRef = flags.get('--bot')?.trim();
  const newBotId = botRef ? await resolveBotIdViaStoreOrBridge(store, botRef) : undefined;
  const revisedTask = readTaskFromFlags(flags, false);
  const progressSummary = flags.get('--progress-summary')?.trim() || undefined;
  const inheritRaw = flags.get('--inherit-sandbox');
  const inheritPriorSandbox =
    inheritRaw !== undefined ? parseBoolArg(inheritRaw, '--inherit-sandbox') : undefined;
  const reason = flags.get('--reason')?.trim() || undefined;
  const waitMsRaw = flags.get('--wait-ms');
  const waitMs = waitMsRaw !== undefined ? parseIntArg(waitMsRaw, '--wait-ms') : undefined;

  if (hasBridgeEnv()) {
    const res = await callBridgeTool<{
      slotId: string;
      epoch: number;
      oldRunId: string;
      newRunId: string;
      botId: string;
      botName: string;
      status: BotRunRecord['status'];
      durationMs?: number;
      handoff?: BotRunRecord['handoff'];
      failureReport?: BotRunRecord['failureReport'];
      outputRef?: BotRunRecord['outputRef'];
      error?: string;
      inheritedPriorSandbox?: boolean;
      inheritedChangedFiles?: string[];
      relinkedChildRunIds?: string[];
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
    if (res.isError || !res.data) {
      throw new Error(res.text || 'peer_hot_swap failed');
    }
    const data = res.data;
    if (asJson) {
      process.stdout.write(`${JSON.stringify(data, null, 2)}\n`);
    } else if (data.handoff) {
      process.stdout.write(
        `${formatHandoffForPeer({
          botId: data.botId,
          runId: data.newRunId,
          status: data.status,
          durationMs: data.durationMs ?? 0,
          handoff: data.handoff,
          ...(data.failureReport ? { failureReport: data.failureReport } : {}),
          outputRef: data.outputRef,
          readHint: `peer read --run-id ${data.newRunId} --offset 0 --limit 4000`,
        })}\n`,
      );
    } else {
      process.stdout.write(
        `[ZeroGrok Peer HotSwap] slot=${data.slotId} epoch=${data.epoch} oldRunId=${data.oldRunId} newRunId=${data.newRunId} bot=${data.botId} status=${data.status} inheritedSandbox=${Boolean(data.inheritedPriorSandbox)}\n`,
      );
    }
    return data.status === 'completed' || data.status === 'running' ? 0 : 1;
  }

  const callerBotId = process.env.ZEROGROK_CALLER_BOT_ID?.trim() || undefined;
  const callChain = (process.env.ZEROGROK_CALL_CHAIN ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (callerBotId && !callChain.includes(callerBotId)) {
    callChain.push(callerBotId);
  }
  const result = await router.hotSwapSlot({
    slotId,
    runId,
    newBotId,
    revisedTask,
    progressSummary,
    inheritPriorSandbox,
    reason,
    ...(callChain.length > 0 ? { callerCallChain: callChain } : {}),
    waitMs: waitMs ?? 0,
  });
  if (asJson) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    process.stdout.write(
      `[ZeroGrok Peer HotSwap] slot=${result.slotId} epoch=${result.epoch} oldRunId=${result.oldRunId} newRunId=${result.newRunId} bot=${result.botId} status=${result.status} inheritedSandbox=${Boolean(result.inheritedPriorSandbox)}\n`,
    );
  }
  return result.status === 'completed' || result.status === 'running' ? 0 : 1;
}

async function handleList(store: BotStore, asJson: boolean): Promise<number> {
  const disabled = pluginDispatchError(store.getPluginSettings());
  if (disabled) {
    process.stdout.write(asJson
      ? `${JSON.stringify({ bots: [], reason: disabled.message, code: disabled.code })}\n`
      : `${disabled.message}\n`);
    return 0;
  }
  const allBots = await store.listBots();
  const callerBotId = process.env.ZEROGROK_CALLER_BOT_ID?.trim();
  const callerBot = callerBotId ? allBots.find((b) => b.id === callerBotId) : undefined;
  const enabledBots = callerBotId
    ? callerBot?.enabled ? resolveAllowedPeers(callerBot, allBots, []) : []
    : allBots.filter((b) => b.enabled);
  const chain = new Set(
    (process.env.ZEROGROK_CALL_CHAIN ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  if (callerBotId) chain.add(callerBotId);

  if (asJson) {
    process.stdout.write(
      `${JSON.stringify(
        {
          bots: enabledBots.map((b) => ({
            id: b.id,
            name: b.name,
            agent: b.agent,
            ...(b.model ? { model: b.model } : {}),
            ...(b.extraModels?.length ? { extraModels: b.extraModels.map((m) => formatModelProfileLabel(m)), modelCount: 1 + b.extraModels.length } : {}),
            permissionMode: b.permissionMode,
            routingPrompt: b.routingPrompt,
            inCallChain: chain.has(b.id),
            isCurrentCaller: callerBotId === b.id,
          })),
        },
        null,
        2,
      )}\n`,
    );
    return 0;
  }

  if (enabledBots.length === 0) {
    process.stdout.write('No enabled ZeroGrok bots found.\n');
    return 0;
  }

  for (const b of enabledBots) {
    const tags: string[] = [];
    if (callerBotId === b.id) tags.push('current');
    else if (chain.has(b.id)) tags.push('in-call-chain');
    const tagStr = tags.length > 0 ? ` [${tags.join(', ')}]` : '';
    const extra = b.extraModels?.length ? ` | extra_models=${b.extraModels.map(formatModelProfileLabel).join(', ')}` : '';
    process.stdout.write(
      `- ${b.id} (${b.name}) | agent=${b.agent}${b.model ? `/${b.model}` : ''} | mode=${b.permissionMode}${extra}${tagStr}\n  when_to_use: ${b.routingPrompt.replace(/\s+/g, ' ').trim()}\n`,
    );
  }
  return 0;
}

async function handleCall(
  store: BotStore,
  router: BotRouter,
  flags: Map<string, string>,
  multiFlags: Map<string, string[]>,
  bools: Set<string>,
  asJson: boolean,
): Promise<number> {
  const botRef = flags.get('--bot')?.trim();
  if (!botRef) {
    throw new Error('--bot <id-or-name> is required');
  }

  const inlineTask = flags.get('--task');
  const taskFile = flags.get('--task-file');
  if (inlineTask !== undefined && taskFile !== undefined) {
    throw new Error('Specify either --task or --task-file, not both');
  }
  let task = inlineTask ?? '';
  if (taskFile !== undefined) {
    task = readFileSync(path.resolve(taskFile), 'utf8');
  }
  if (!task.trim()) {
    throw new Error('Task must be non-empty (--task or --task-file)');
  }

  const disabled = pluginDispatchError(store.getPluginSettings());
  if (disabled) throw disabled;
  const allBots = await store.listBots();
  const target = resolveTargetBot(allBots, botRef);
  if (!target) {
    throw new Error(`Peer bot "${botRef}" was not found`);
  }

  const cwd = flags.get('--cwd')?.trim() || process.cwd();
  const rawContext = flags.get('--context');
  if (rawContext && rawContext.length > MAX_PEER_CONTEXT_CHARS) {
    throw new Error(
      `--context length ${rawContext.length} exceeds ${MAX_PEER_CONTEXT_CHARS} chars; pass --from-run <runId> or file paths instead.`,
    );
  }
  const fromRunIds = multiFlags.get('--from-run') ?? [];
  const context = rawContext?.trim() || undefined;
  const timeoutMsRaw = flags.get('--timeout-ms');
  const idleTimeoutMsRaw = flags.get('--idle-timeout-ms');
  const timeoutMs = timeoutMsRaw !== undefined ? parseIntArg(timeoutMsRaw, '--timeout-ms') : undefined;
  const idleTimeoutMs =
    idleTimeoutMsRaw !== undefined ? parseIntArg(idleTimeoutMsRaw, '--idle-timeout-ms') : undefined;

  const parentRunId = process.env.ZEROGROK_PARENT_RUN_ID?.trim() || undefined;
  const rootRunId = process.env.ZEROGROK_ROOT_RUN_ID?.trim() || parentRunId;
  const conversationId = process.env.ZEROGROK_CONVERSATION_ID?.trim() || undefined;
  const callerBotId = process.env.ZEROGROK_CALLER_BOT_ID?.trim() || undefined;
  const rawDepth = process.env.ZEROGROK_CALL_DEPTH?.trim();
  const parsedDepth = rawDepth !== undefined && rawDepth !== '' ? Number(rawDepth) : 0;
  const hasCallerContext = Boolean(callerBotId || parentRunId);
  const callDepth = hasCallerContext
    ? (Number.isInteger(parsedDepth) ? parsedDepth : 0) + 1
    : 0;
  const callChain = (process.env.ZEROGROK_CALL_CHAIN ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (callerBotId && !callChain.includes(callerBotId)) {
    callChain.push(callerBotId);
  }

  const ac = new AbortController();
  const onSignal = () => {
    ac.abort();
    router.shutdown();
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    const models = multiFlags.get('--model') ?? [];
    const multiModel = bools.has('--multi-model') || models.length > 0;
    if (multiModel) {
      const { result: multi } = await router.dispatchBotMultiModel({
        botId: target.id,
        task,
        cwd,
        context,
        ...(fromRunIds.length > 0 ? { fromRunIds } : {}),
        timeoutMs,
        idleTimeoutMs,
        waitMs: 0,
        signal: ac.signal,
        parentRunId,
        ...(parentRunId ? { syncPeerCall: true } : {}),
        rootRunId,
        ...(conversationId ? { conversationId } : {}),
        callerBotId,
        callDepth,
        callChain,
        multiModel: true,
        ...(models.length > 0 ? { models } : {}),
      });
      const settled = await Promise.all(
        multi.runs.map(async (item) => {
          let trackedRunId = item.runId;
          let finalRec: BotRunRecord | undefined;
          while (!finalRec || finalRec.status === 'running') {
            let next = await router.waitForRun(trackedRunId, 10_000, ac.signal);
            if (!next) break;
            if (next.supersededByRunId) {
              const latest = await router.resolveLatestEpochRun(next.runId);
              if (latest && latest.runId !== next.runId) {
                trackedRunId = latest.runId;
                next = await router.enrichRun(latest);
              }
            }
            finalRec = next;
            if (next.status !== 'running' || ac.signal.aborted) break;
          }
          const runOut = finalRec ?? {
            runId: item.runId,
            botId: item.botId,
            botName: target.name,
            agent: item.agent,
            permissionMode: item.permissionMode,
            cwd,
            task,
            status: item.status,
            exitCode: item.exitCode,
            output: item.output,
            ...(item.error ? { error: item.error } : {}),
            commandPreview: item.agent,
            enforcementNote: `${item.agent}:${item.permissionMode}`,
            startedAt: new Date().toISOString(),
            durationMs: item.durationMs,
            modelProfileKey: item.modelProfileKey,
            ...(item.handoff ? { handoff: item.handoff } : {}),
            ...(item.failureReport ? { failureReport: item.failureReport } : {}),
            ...(item.outputRef ? { outputRef: item.outputRef } : {}),
            ...(item.diffPatchPath ? { diffPatchPath: item.diffPatchPath } : {}),
            ...(item.changedFiles ? { changedFiles: item.changedFiles } : {}),
          };
          return { item, runOut };
        }),
      );
      const allDone = settled.every((s) => s.runOut.status === 'completed');
      const allDenied = settled.every((s) => s.runOut.status === 'denied');
      const allTimeout = settled.every((s) => s.runOut.status === 'timeout');
      const allCancelled = settled.every((s) => s.runOut.status === 'cancelled');
      const aggStatus = allDone
        ? 'completed'
        : allDenied
          ? 'denied'
          : allTimeout
            ? 'timeout'
            : allCancelled
              ? 'cancelled'
              : 'failed';
      const runIds = settled.map(({ runOut }) => runOut.runId);
      if (asJson) {
        process.stdout.write(
          `${JSON.stringify(
            {
              runId: runIds[0] ?? '',
              runIds,
              status: aggStatus,
              multiModel: true,
              multiModelGroupId: multi.multiModelGroupId,
              botId: multi.botId,
              runs: settled.map(({ item, runOut }) => ({
                ...compactRunForSummary(runOut),
                modelProfileKey: item.modelProfileKey,
                ...(runOut.diffPatchPath ? { diffPatchPath: runOut.diffPatchPath } : {}),
                ...(runOut.changedFiles ? { changedFiles: runOut.changedFiles } : {}),
              })),
            },
            null,
            2,
          )}\n`,
        );
      } else {
        process.stdout.write(
          `[ZeroGrok Peer Multi-Model Result] bot=${multi.botId} group=${multi.multiModelGroupId} count=${settled.length}\n`,
        );
        for (const { item, runOut } of settled) {
          if (runOut.handoff) {
            process.stdout.write(
              `\n[${item.modelProfileKey}]${runOut.diffPatchPath ? ` patch=${runOut.diffPatchPath}` : ''}\n${formatHandoffForPeer({
                botId: runOut.botId,
                runId: runOut.runId,
                status: runOut.status,
                durationMs: runOut.durationMs ?? 0,
                handoff: runOut.handoff,
                ...(runOut.failureReport ? { failureReport: runOut.failureReport } : {}),
                outputRef: runOut.outputRef,
                readHint: `peer read --run-id ${runOut.runId} --offset 0 --limit 4000`,
              })}\n`,
            );
          } else {
            process.stdout.write(
              `- [${item.modelProfileKey}] runId=${runOut.runId} status=${runOut.status}${runOut.error ? ` error=${runOut.error}` : ''}\n`,
            );
          }
        }
      }
      if (allDone) return 0;
      if (allDenied) return 2;
      return 1;
    }

    const initial = await router.dispatchBot({
      botId: target.id,
      task,
      cwd,
      context,
      ...(fromRunIds.length > 0 ? { fromRunIds } : {}),
      timeoutMs,
      idleTimeoutMs,
      waitMs: 0,
      signal: ac.signal,
      parentRunId,
      ...(parentRunId ? { syncPeerCall: true } : {}),
      rootRunId,
      ...(conversationId ? { conversationId } : {}),
      callerBotId,
      callDepth,
      callChain,
    });

    let trackedRunId = initial.result.runId;
    let finalRecord: BotRunRecord | undefined;
    let lastLoggedProgress: string | undefined;
    let lastHeartbeatAt = 0;

    if (initial.result.status !== 'running') {
      finalRecord = (await router.resolveLatestEpochRun(trackedRunId)) ?? (await store.getRun(trackedRunId));
      if (finalRecord) trackedRunId = finalRecord.runId;
    }

    while (!finalRecord || finalRecord.status === 'running') {
      let next = await router.waitForRun(trackedRunId, 10_000, ac.signal);
      if (!next) break;
      if (next.supersededByRunId) {
        const latest = await router.resolveLatestEpochRun(next.runId);
        if (latest && latest.runId !== next.runId) {
          trackedRunId = latest.runId;
          next = await router.enrichRun(latest);
        }
      }
      finalRecord = next;
      if (next.status !== 'running' || ac.signal.aborted) {
        break;
      }
      const now = Date.now();
      const progress = next.lastProgress ?? 'running';
      if (progress !== lastLoggedProgress || now - lastHeartbeatAt >= 15_000) {
        lastLoggedProgress = progress;
        lastHeartbeatAt = now;
        process.stderr.write(
          `[zerogrok-peer] bot=${target.id} runId=${trackedRunId} status=${next.status} progress=${progress}\n`,
        );
      }
    }

    const runId = finalRecord?.runId ?? trackedRunId;
    const recoveredFromRunId = runId !== initial.result.runId ? initial.result.runId : undefined;
    const childRuns = await router.getChildRuns(runId);
    const runOutput = finalRecord ?? {
      runId,
      botId: initial.result.botId,
      botName: target.name,
      agent: initial.result.agent,
      permissionMode: initial.result.permissionMode,
      cwd,
      task,
      status: initial.result.status,
      exitCode: initial.result.exitCode,
      output: initial.result.output,
      ...(initial.result.error ? { error: initial.result.error } : {}),
      commandPreview: target.agent,
      enforcementNote: initial.result.enforcementNote,
      startedAt: new Date().toISOString(),
      durationMs: initial.result.durationMs,
      ...(initial.result.handoff ? { handoff: initial.result.handoff } : {}),
      ...(initial.result.failureReport ? { failureReport: initial.result.failureReport } : {}),
      ...(initial.result.outputRef ? { outputRef: initial.result.outputRef } : {}),
    };
    const compactRun = compactRunForSummary(runOutput);
    const compactChildren = childRuns.map(compactRunForSummary);
    const treeSummary: RunTreeSummary | undefined =
      childRuns.length > 0 ? router.summarizeRunTree(runOutput, childRuns) : undefined;

    if (asJson) {
      process.stdout.write(
        `${JSON.stringify(
          {
            run: compactRun,
            ...(recoveredFromRunId ? { recoveredFromRunId } : {}),
            ...(runOutput.handoff ? { handoff: runOutput.handoff } : {}),
            ...(runOutput.failureReport ? { failureReport: runOutput.failureReport } : {}),
            ...(runOutput.outputRef ? { outputRef: runOutput.outputRef } : {}),
            ...(compactChildren.length > 0 ? { childRuns: compactChildren, treeSummary } : {}),
          },
          null,
          2,
        )}\n`,
      );
    } else if (runOutput.handoff) {
      const text = formatHandoffForPeer({
        botId: runOutput.botId,
        runId: runOutput.runId,
        status: runOutput.status,
        durationMs: runOutput.durationMs ?? 0,
        handoff: runOutput.handoff,
        ...(runOutput.failureReport ? { failureReport: runOutput.failureReport } : {}),
        outputRef: runOutput.outputRef,
        readHint: `peer read --run-id ${runOutput.runId} --offset 0 --limit 4000`,
      });
      process.stdout.write(`${text}\n`);
    } else {
      const body = runOutput.output || runOutput.error || '(no output)';
      process.stdout.write(
        `[ZeroGrok Peer Result] bot=${runOutput.botId} status=${runOutput.status} runId=${runOutput.runId} durationMs=${runOutput.durationMs ?? 0}\n\n${body}\n`,
      );
    }

    if (runOutput.status === 'completed') return 0;
    if (runOutput.status === 'denied') return 2;
    return 1;
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    if (ac.signal.aborted) {
      await router.shutdownAsync().catch(() => {});
    }
  }
}

async function handleRead(
  router: BotRouter,
  flags: Map<string, string>,
  asJson: boolean,
): Promise<number> {
  const runId = flags.get('--run-id')?.trim();
  if (!runId) {
    throw new Error('--run-id <runId> is required');
  }
  const offsetRaw = flags.get('--offset');
  const limitRaw = flags.get('--limit');
  const offset = offsetRaw !== undefined ? parseIntArg(offsetRaw, '--offset') : 0;
  const limit = limitRaw !== undefined ? parseIntArg(limitRaw, '--limit') : 4_000;
  const scopeRootRunId = process.env.ZEROGROK_ROOT_RUN_ID?.trim() || undefined;
  const slice = await router.readRunOutput(runId, { offset, limit, scopeRootRunId });
  if (asJson) {
    process.stdout.write(`${JSON.stringify(slice, null, 2)}\n`);
  } else {
    process.stdout.write(
      `[ZeroGrok Output Slice] runId=${slice.runId} offset=${slice.offset} nextOffset=${slice.nextOffset ?? 'eof'} totalChars=${slice.totalChars}\n\n${slice.text}\n`,
    );
  }
  return 0;
}

interface BatchSpecItem {
  bot: string;
  task: string;
  cwd?: string;
  context?: string;
  fromRunIds?: string[];
  timeoutMs?: number;
  multiModel?: boolean;
  models?: string[];
}

async function handleBatch(
  store: BotStore,
  router: BotRouter,
  flags: Map<string, string>,
  asJson: boolean,
): Promise<number> {
  const specFile = flags.get('--spec-file');
  const specJson = flags.get('--spec-json');
  if ((specFile === undefined && specJson === undefined) || (specFile !== undefined && specJson !== undefined)) {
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
    : 5;

  const items: BatchSpecItem[] = itemsRaw.map((raw, idx) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new Error(`Batch item #${idx} must be an object`);
    }
    const obj = raw as Record<string, unknown>;
    const bot = typeof obj.bot === 'string' ? obj.bot.trim() : typeof obj.botId === 'string' ? obj.botId.trim() : '';
    const task = typeof obj.task === 'string' ? obj.task.trim() : '';
    if (!bot || !task) {
      throw new Error(`Batch item #${idx} requires non-empty bot and task`);
    }
    const context = typeof obj.context === 'string' ? obj.context : undefined;
    if (context && context.length > MAX_PEER_CONTEXT_CHARS) {
      throw new Error(`Batch item #${idx} context exceeds ${MAX_PEER_CONTEXT_CHARS} chars`);
    }
    return {
      bot,
      task,
      cwd: typeof obj.cwd === 'string' && obj.cwd.trim() ? obj.cwd.trim() : defaultCwd,
      context,
      fromRunIds: Array.isArray(obj.fromRunIds)
        ? obj.fromRunIds.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        : undefined,
      timeoutMs: typeof obj.timeoutMs === 'number' && Number.isInteger(obj.timeoutMs) ? obj.timeoutMs : undefined,
      multiModel: typeof obj.multiModel === 'boolean' ? obj.multiModel : undefined,
      models: Array.isArray(obj.models)
        ? obj.models.filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
        : undefined,
    };
  });

  const parentRunId = process.env.ZEROGROK_PARENT_RUN_ID?.trim() || undefined;
  const rootRunId = process.env.ZEROGROK_ROOT_RUN_ID?.trim() || parentRunId;
  const conversationId = process.env.ZEROGROK_CONVERSATION_ID?.trim() || undefined;
  const callerBotId = process.env.ZEROGROK_CALLER_BOT_ID?.trim() || undefined;
  const rawDepth = process.env.ZEROGROK_CALL_DEPTH?.trim();
  const parsedDepth = rawDepth !== undefined && rawDepth !== '' ? Number(rawDepth) : 0;
  const hasCallerContext = Boolean(callerBotId || parentRunId);
  const callDepth = hasCallerContext ? (Number.isInteger(parsedDepth) ? parsedDepth : 0) + 1 : 0;
  const callChain = (process.env.ZEROGROK_CALL_CHAIN ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (callerBotId && !callChain.includes(callerBotId)) {
    callChain.push(callerBotId);
  }

  const results: Array<{
    botId: string;
    runId?: string;
    status: string;
    durationMs: number;
    handoff?: BotRunRecord['handoff'];
    failureReport?: BotRunRecord['failureReport'];
    outputRef?: BotRunRecord['outputRef'];
    error?: string;
    code?: string;
    multiModel?: true;
    multiModelGroupId?: string;
    runIds?: string[];
    runs?: Array<{
      runId: string;
      agent: string;
      model?: string;
      modelProfileKey?: string;
      status: string;
      durationMs: number;
      handoff?: BotRunRecord['handoff'];
      failureReport?: BotRunRecord['failureReport'];
      outputRef?: BotRunRecord['outputRef'];
      mergeStatus?: BotRunRecord['mergeStatus'];
      diffPatchPath?: string;
      changedFiles?: string[];
      error?: string;
    }>;
  }> = new Array(items.length);

  const ac = new AbortController();
  const onSignal = () => {
    ac.abort();
    router.shutdown();
  };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  let nextIdx = 0;
  const runNext = async (): Promise<void> => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      const item = items[idx];
      if (ac.signal.aborted) {
        results[idx] = {
          botId: item.bot,
          status: 'cancelled',
          durationMs: 0,
          error: 'Peer batch aborted before item dispatch',
        };
        continue;
      }
      const disabled = pluginDispatchError(store.getPluginSettings());
      if (disabled) {
        results[idx] = { botId: item.bot, status: 'failed', durationMs: 0, error: formatHumanError(disabled), code: disabled.code };
        continue;
      }
      const target = resolveTargetBot(await store.listBots(), item.bot);
      if (!target) {
        results[idx] = {
          botId: item.bot,
          status: 'failed',
          durationMs: 0,
          error: `Peer bot "${item.bot}" was not found`,
        };
        continue;
      }
      try {
        if (item.multiModel === false && item.models !== undefined) {
          throw new BotRouterError('invalid_request', 'models cannot be provided when multiModel is false.');
        }
        if (item.multiModel || item.models !== undefined) {
          const { result: multi } = await router.dispatchBotMultiModel({
            botId: target.id,
            task: item.task,
            cwd: item.cwd,
            context: item.context?.trim() || undefined,
            ...(item.fromRunIds && item.fromRunIds.length > 0 ? { fromRunIds: item.fromRunIds } : {}),
            timeoutMs: item.timeoutMs,
            waitMs: 0,
            signal: ac.signal,
            parentRunId,
            ...(parentRunId ? { syncPeerCall: true } : {}),
            rootRunId,
            ...(conversationId ? { conversationId } : {}),
            callerBotId,
            callDepth,
            callChain,
            multiModel: item.multiModel,
            models: item.models,
          });
          const settledRuns = await Promise.all(
            multi.runs.map(async (sub) => {
              let trackedRunId = sub.runId;
              let curStatus = sub.status;
              let latestRec: BotRunRecord | undefined;
              while (curStatus === 'running' && !ac.signal.aborted) {
                let waited = await router.waitForRun(trackedRunId, 30_000, ac.signal);
                if (!waited) break;
                if (waited.supersededByRunId) {
                  const latest = await router.resolveLatestEpochRun(waited.runId);
                  if (latest && latest.runId !== waited.runId) {
                    trackedRunId = latest.runId;
                    waited = await router.enrichRun(latest);
                  }
                }
                latestRec = waited;
                curStatus = waited.status;
              }
              return latestRec
                ? {
                    ...sub,
                    runId: latestRec.runId,
                    status: latestRec.status,
                    durationMs: latestRec.durationMs ?? sub.durationMs,
                    handoff: latestRec.handoff ?? sub.handoff,
                    failureReport: latestRec.failureReport ?? sub.failureReport,
                    outputRef: latestRec.outputRef ?? sub.outputRef,
                    mergeStatus: latestRec.mergeStatus ?? sub.mergeStatus,
                    diffPatchPath: latestRec.diffPatchPath ?? sub.diffPatchPath,
                    changedFiles: latestRec.changedFiles ?? sub.changedFiles,
                    error: latestRec.error ?? sub.error,
                  }
                : sub;
            }),
          );
          const allDone = settledRuns.every((r) => r.status === 'completed');
          const allDenied = settledRuns.every((r) => r.status === 'denied');
          const allTimedOut = settledRuns.every((r) => r.status === 'timeout');
          const allCancelled = settledRuns.every((r) => r.status === 'cancelled');
          results[idx] = {
            botId: target.id,
            runId: settledRuns[0]?.runId ?? multi.runIds[0] ?? '',
            status: allDone
              ? 'completed'
              : allDenied
                ? 'denied'
                : allTimedOut
                  ? 'timeout'
                  : allCancelled
                    ? 'cancelled'
                    : 'failed',
            durationMs: settledRuns.reduce((m, r) => Math.max(m, r.durationMs ?? 0), 0),
            multiModel: true,
            multiModelGroupId: multi.multiModelGroupId,
            runIds: settledRuns.map((r) => r.runId),
            runs: settledRuns.map((r) => ({
              runId: r.runId,
              agent: r.agent,
              ...(r.model ? { model: r.model } : {}),
              modelProfileKey: r.modelProfileKey,
              status: r.status,
              durationMs: r.durationMs,
              ...(r.handoff ? { handoff: r.handoff } : {}),
              ...(r.failureReport ? { failureReport: r.failureReport } : {}),
              ...(r.outputRef ? { outputRef: r.outputRef } : {}),
              ...(r.mergeStatus ? { mergeStatus: r.mergeStatus } : {}),
              ...(r.diffPatchPath ? { diffPatchPath: r.diffPatchPath } : {}),
              ...(r.changedFiles ? { changedFiles: r.changedFiles } : {}),
              ...(r.error ? { error: r.error } : {}),
            })),
          };
          continue;
        }
        const { result } = await router.dispatchBot({
          botId: target.id,
          task: item.task,
          cwd: item.cwd,
          context: item.context?.trim() || undefined,
          ...(item.fromRunIds && item.fromRunIds.length > 0 ? { fromRunIds: item.fromRunIds } : {}),
          timeoutMs: item.timeoutMs,
          waitMs: 0,
          signal: ac.signal,
          parentRunId,
          ...(parentRunId ? { syncPeerCall: true } : {}),
          rootRunId,
          ...(conversationId ? { conversationId } : {}),
          callerBotId,
          callDepth,
          callChain,
        });
        let trackedRunId = result.runId;
        let finalRec = result;
        // Loop waitForRun until each batch item settles or loses process liveness, following superseded retries.
        while (finalRec.status === 'running' && !ac.signal.aborted) {
          let waited = await router.waitForRun(trackedRunId, 30_000, ac.signal);
          if (!waited) break;
          if (waited.supersededByRunId) {
            const latest = await router.resolveLatestEpochRun(waited.runId);
            if (latest && latest.runId !== waited.runId) {
              trackedRunId = latest.runId;
              waited = await router.enrichRun(latest);
            }
          }
          finalRec = {
            ...finalRec,
            runId: waited.runId,
            botId: waited.botId,
            status: waited.status,
            exitCode: waited.exitCode,
            durationMs: waited.durationMs ?? finalRec.durationMs,
            handoff: waited.handoff ?? finalRec.handoff,
            failureReport: waited.failureReport ?? finalRec.failureReport,
            outputRef: waited.outputRef ?? finalRec.outputRef,
            error: waited.error ?? finalRec.error,
          };
          if (waited.status !== 'running') break;
        }
        results[idx] = {
          botId: finalRec.botId,
          runId: finalRec.runId,
          status: finalRec.status,
          durationMs: finalRec.durationMs,
          ...(finalRec.runId !== result.runId ? { recoveredFromRunId: result.runId } : {}),
          ...(finalRec.handoff ? { handoff: finalRec.handoff } : {}),
          ...(finalRec.failureReport ? { failureReport: finalRec.failureReport } : {}),
          ...(finalRec.outputRef ? { outputRef: finalRec.outputRef } : {}),
          ...(finalRec.error ? { error: finalRec.error } : {}),
        };
      } catch (err) {
        results[idx] = {
          botId: target.id,
          status: 'failed',
          durationMs: 0,
          error: formatHumanError(err),
          ...(err instanceof BotRouterError ? { code: err.code } : {}),
        };
      }
    }
  };

  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => runNext()));
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    if (ac.signal.aborted) {
      await router.shutdownAsync().catch(() => {});
    }
  }
  const completed = results.filter((r) => r.status === 'completed').length;
  const failed = results.length - completed;

  if (asJson) {
    process.stdout.write(
      `${JSON.stringify({ summary: { total: results.length, completed, failed }, results }, null, 2)}\n`,
    );
  } else {
    process.stdout.write(
      `[ZeroGrok Batch Result] total=${results.length} completed=${completed} failed=${failed}\n`,
    );
    for (const r of results) {
      if (r.multiModel && r.runs?.length) {
        process.stdout.write(
          `\n[ZeroGrok Peer Multi-Model Batch Item] bot=${r.botId} group=${r.multiModelGroupId ?? ''} status=${r.status} count=${r.runs.length}\n`,
        );
        for (const sub of r.runs) {
          if (sub.handoff) {
            process.stdout.write(
              `[${sub.modelProfileKey ?? sub.agent}]${sub.diffPatchPath ? ` patch=${sub.diffPatchPath}` : ''}\n${formatHandoffForPeer({
                botId: r.botId,
                runId: sub.runId,
                status: sub.status as BotRunRecord['status'],
                durationMs: sub.durationMs,
                handoff: sub.handoff,
                ...(sub.failureReport ? { failureReport: sub.failureReport } : {}),
                outputRef: sub.outputRef,
                readHint: `peer read --run-id ${sub.runId} --offset 0 --limit 4000`,
              })}\n`,
            );
          } else {
            process.stdout.write(
              `- [${sub.modelProfileKey ?? sub.agent}] runId=${sub.runId} status=${sub.status} error=${sub.error ?? 'none'}\n`,
            );
          }
        }
      } else if (r.handoff && r.runId) {
        process.stdout.write(
          `\n${formatHandoffForPeer({
            botId: r.botId,
            runId: r.runId,
            status: (r.status as BotRunRecord['status']) ?? 'failed',
            durationMs: r.durationMs,
            handoff: r.handoff,
            ...('failureReport' in r && r.failureReport ? { failureReport: r.failureReport as NonNullable<BotRunRecord['failureReport']> } : {}),
            outputRef: r.outputRef,
            readHint: `peer read --run-id ${r.runId} --offset 0 --limit 4000`,
          })}\n`,
        );
      } else {
        process.stdout.write(`- bot=${r.botId} status=${r.status} error=${r.error ?? 'none'}\n`);
      }
    }
  }
  return failed === 0 ? 0 : 1;
}

async function handleStatus(
  store: BotStore,
  router: BotRouter,
  flags: Map<string, string>,
  asJson: boolean,
): Promise<number> {
  const runId = flags.get('--run-id')?.trim();
  if (!runId) {
    throw new Error('--run-id <runId> is required');
  }
  const raw = await store.getRun(runId);
  if (!raw) {
    throw new Error(`Run "${runId}" not found`);
  }
  const run = await router.enrichRun(raw);
  const childRuns = await router.getChildRuns(runId);
  const treeSummary = childRuns.length > 0 ? router.summarizeRunTree(run, childRuns) : undefined;

  if (asJson) {
    process.stdout.write(
      `${JSON.stringify({ run, childRuns, ...(treeSummary ? { treeSummary } : {}) }, null, 2)}\n`,
    );
  } else {
    process.stdout.write(
      `runId=${run.runId} bot=${run.botId} status=${run.status} alive=${run.alive ?? false} children=${childRuns.length}\n`,
    );
  }
  return 0;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const subcommand = argv[0];
  if (!subcommand || subcommand === '-h' || subcommand === '--help') {
    printUsage();
    process.exit(0);
  }

  const { flags, multiFlags, bools } = parseFlags(argv.slice(1));
  if (bools.has('-h') || bools.has('--help')) {
    printUsage();
    process.exit(0);
  }

  const asJson = bools.has('--json');
  const dataDir = flags.get('--data-dir');
  const store = new BotStore({ dataDir });
  const registry = createDefaultAdapterRegistry();
  const router = new BotRouter({ store, registry });

  let exitCode = 0;
  try {
    if (subcommand === 'list') {
      exitCode = hasBridgeEnv() ? await handleBridgeList(asJson) : await handleList(store, asJson);
    } else if (subcommand === 'call') {
      exitCode = hasBridgeEnv()
        ? await handleBridgeCall(store, flags, multiFlags, bools, asJson)
        : await handleCall(store, router, flags, multiFlags, bools, asJson);
    } else if (subcommand === 'dispatch') {
      exitCode = await handleBridgeDispatch(store, flags, multiFlags, bools, asJson);
    } else if (subcommand === 'wait') {
      exitCode = await handleBridgeWait(flags, multiFlags, asJson);
    } else if (subcommand === 'batch') {
      if (hasBridgeEnv()) {
        const specFile = flags.get('--spec-file');
        const specJson = flags.get('--spec-json');
        if ((specFile === undefined && specJson === undefined) || (specFile !== undefined && specJson !== undefined)) {
          throw new Error('Specify either --spec-file <path> or --spec-json <json>');
        }
        const rawSpec = specFile !== undefined ? readFileSync(path.resolve(specFile), 'utf8') : specJson!;
        const parsedSpec = JSON.parse(rawSpec) as unknown;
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
        const calls = await Promise.all(
          itemsRaw.map(async (raw, idx) => {
            if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
              throw new Error(`Batch item #${idx} must be an object`);
            }
            const obj = raw as Record<string, unknown>;
            const botRef =
              typeof obj.bot === 'string'
                ? obj.bot.trim()
                : typeof obj.botId === 'string'
                  ? obj.botId.trim()
                  : '';
            const task = typeof obj.task === 'string' ? obj.task.trim() : '';
            if (!botRef || !task) {
              throw new Error(`Batch item #${idx} requires non-empty bot and task`);
            }
            const botId = await resolveBotIdViaStoreOrBridge(store, botRef);
            return {
              botId,
              task,
              cwd: typeof obj.cwd === 'string' && obj.cwd.trim() ? obj.cwd.trim() : defaultCwd,
              ...(typeof obj.context === 'string' && obj.context.trim() ? { context: obj.context.trim() } : {}),
              ...(Array.isArray(obj.fromRunIds) ? { fromRunIds: obj.fromRunIds } : {}),
              ...(typeof obj.timeoutMs === 'number' ? { timeoutMs: obj.timeoutMs } : {}),
              ...(typeof obj.multiModel === 'boolean' ? { multiModel: obj.multiModel } : {}),
              ...(Array.isArray(obj.models) ? { models: obj.models } : {}),
            };
          }),
        );
        const bridgeRes = await callBridgeTool<{
          summary: { total: number; completed: number; failed: number; blocked: number };
          results: Array<{
            runId: string;
            botId: string;
            status: BotRunRecord['status'];
            durationMs?: number;
            handoff?: BotRunRecord['handoff'];
            failureReport?: BotRunRecord['failureReport'];
            outputRef?: BotRunRecord['outputRef'];
            error?: string;
            multiModel?: true;
            multiModelGroupId?: string;
            runs?: Array<{
              runId: string;
              agent: string;
              modelProfileKey?: string;
              status: BotRunRecord['status'];
              durationMs: number;
              handoff?: BotRunRecord['handoff'];
              failureReport?: BotRunRecord['failureReport'];
              outputRef?: BotRunRecord['outputRef'];
              diffPatchPath?: string;
              error?: string;
            }>;
          }>;
        }>('peer_batch', {
          calls,
          ...(concurrencyRaw !== undefined
            ? { concurrency: Math.max(1, Math.min(5, parseIntArg(concurrencyRaw, '--concurrency'))) }
            : {}),
        });
        if (bridgeRes.isError || !bridgeRes.data) {
          throw new Error(bridgeRes.text || 'peer_batch failed');
        }
        if (asJson) {
          process.stdout.write(`${JSON.stringify(bridgeRes.data, null, 2)}\n`);
        } else {
          const s = bridgeRes.data.summary;
          process.stdout.write(
            `[ZeroGrok Batch Result] total=${s.total} completed=${s.completed} failed=${s.failed + s.blocked}\n`,
          );
          for (const r of bridgeRes.data.results) {
            if (r.multiModel && r.runs?.length) {
              process.stdout.write(
                `\n[ZeroGrok Peer Multi-Model Batch Item] bot=${r.botId} group=${r.multiModelGroupId ?? ''} status=${r.status} count=${r.runs.length}\n`,
              );
              for (const sub of r.runs) {
                if (sub.handoff) {
                  process.stdout.write(
                    `[${sub.modelProfileKey ?? sub.agent}]${sub.diffPatchPath ? ` patch=${sub.diffPatchPath}` : ''}\n${formatHandoffForPeer({
                      botId: r.botId,
                      runId: sub.runId,
                      status: sub.status,
                      durationMs: sub.durationMs,
                      handoff: sub.handoff,
                      ...(sub.failureReport ? { failureReport: sub.failureReport } : {}),
                      outputRef: sub.outputRef,
                      readHint: `peer read --run-id ${sub.runId} --offset 0 --limit 4000`,
                    })}\n`,
                  );
                } else {
                  process.stdout.write(
                    `- [${sub.modelProfileKey ?? sub.agent}] runId=${sub.runId} status=${sub.status} error=${sub.error ?? 'none'}\n`,
                  );
                }
              }
            } else if (r.handoff && r.runId) {
              process.stdout.write(
                `\n${formatHandoffForPeer({
                  botId: r.botId,
                  runId: r.runId,
                  status: r.status,
                  durationMs: r.durationMs ?? 0,
                  handoff: r.handoff,
                  ...(r.failureReport ? { failureReport: r.failureReport } : {}),
                  outputRef: r.outputRef,
                  readHint: `peer read --run-id ${r.runId} --offset 0 --limit 4000`,
                })}\n`,
              );
            } else {
              process.stdout.write(`- bot=${r.botId} status=${r.status} error=${r.error ?? 'none'}\n`);
            }
          }
        }
        exitCode = bridgeRes.data.summary.failed + bridgeRes.data.summary.blocked === 0 ? 0 : 1;
      } else {
        exitCode = await handleBatch(store, router, flags, asJson);
      }
    } else if (subcommand === 'hot-swap') {
      exitCode = await handleHotSwap(store, router, flags, asJson);
    } else if (subcommand === 'read') {
      if (hasBridgeEnv()) {
        const runId = flags.get('--run-id')?.trim();
        if (!runId) throw new Error('--run-id <runId> is required');
        const offsetRaw = flags.get('--offset');
        const limitRaw = flags.get('--limit');
        const bridgeRes = await callBridgeTool<{
          runId: string;
          offset: number;
          nextOffset: number | null;
          totalChars: number;
          text: string;
        }>('peer_read', {
          runId,
          ...(offsetRaw !== undefined ? { offset: parseIntArg(offsetRaw, '--offset') } : {}),
          ...(limitRaw !== undefined ? { limit: parseIntArg(limitRaw, '--limit') } : {}),
        });
        if (bridgeRes.isError || !bridgeRes.data) {
          throw new Error(bridgeRes.text || 'peer_read failed');
        }
        const slice = bridgeRes.data;
        if (asJson) {
          process.stdout.write(`${JSON.stringify(slice, null, 2)}\n`);
        } else {
          process.stdout.write(
            `[ZeroGrok Output Slice] runId=${slice.runId} offset=${slice.offset} nextOffset=${slice.nextOffset ?? 'eof'} totalChars=${slice.totalChars}\n\n${slice.text}\n`,
          );
        }
        exitCode = 0;
      } else {
        exitCode = await handleRead(router, flags, asJson);
      }
    } else if (subcommand === 'status') {
      exitCode = await handleStatus(store, router, flags, asJson);
    } else {
      throw new Error(`Unknown subcommand "${subcommand}"`);
    }
  } finally {
    await router.shutdownAsync().catch(() => {});
  }
  process.exit(exitCode);
}

main().catch((err) => {
  process.stderr.write(`Error: ${formatHumanError(err)}\n`);
  process.exit(1);
});
