import { readFileSync } from 'node:fs';
import path from 'node:path';
import { createDefaultAdapterRegistry } from '../adapters/index.ts';
import { compactRunForSummary, formatHandoffForPeer } from '../mcp/handoff.ts';
import { BotRouter, BotRouterError, pluginDispatchError, resolveAllowedPeers } from '../mcp/router.ts';
import type { BotConfig, BotRunRecord, RunTreeSummary } from '../shared/types.ts';
import { MAX_PEER_CONTEXT_CHARS } from '../shared/validation.ts';
import { BotStore } from '../store/bot-store.ts';

function printUsage(): void {
  process.stderr.write(`Usage:
  peer list [--data-dir <dir>] [--json]
  peer call --bot <id-or-name> (--task <text> | --task-file <path>) [--cwd <dir>] [--context <text>] [--from-run <runId>] [--timeout-ms <ms>] [--idle-timeout-ms <ms>] [--data-dir <dir>] [--json]
  peer batch (--spec-file <path> | --spec-json <json>) [--concurrency <1..5>] [--cwd <dir>] [--data-dir <dir>] [--json]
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
    '--spec-file',
    '--spec-json',
    '--concurrency',
    '--offset',
    '--limit',
    '--timeout-ms',
    '--idle-timeout-ms',
    '--data-dir',
    '--run-id',
  ]);
  const repeatableFlags = new Set(['--from-run']);

  const recordFlag = (key: string, val: string) => {
    flags.set(key, val);
    if (repeatableFlags.has(key)) {
      const prev = multiFlags.get(key) ?? [];
      for (const part of val.split(',').map((s) => s.trim()).filter(Boolean)) {
        prev.push(part);
      }
      multiFlags.set(key, prev);
    }
  };

  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--json' || arg === '-h' || arg === '--help') {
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
    process.stdout.write(
      `- ${b.id} (${b.name}) | agent=${b.agent} | mode=${b.permissionMode}${tagStr}\n  when_to_use: ${b.routingPrompt.replace(/\s+/g, ' ').trim()}\n`,
    );
  }
  return 0;
}

async function handleCall(
  store: BotStore,
  router: BotRouter,
  flags: Map<string, string>,
  multiFlags: Map<string, string[]>,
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

    const runId = initial.result.runId;
    let finalRecord: BotRunRecord | undefined;
    let lastLoggedProgress: string | undefined;
    let lastHeartbeatAt = 0;

    if (initial.result.status !== 'running') {
      finalRecord = await store.getRun(runId);
    }

    while (!finalRecord || finalRecord.status === 'running') {
      const next = await router.waitForRun(runId, 10_000, ac.signal);
      if (!next) break;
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
          `[zerogrok-peer] bot=${target.id} runId=${runId} status=${next.status} progress=${progress}\n`,
        );
      }
    }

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
            ...(runOutput.handoff ? { handoff: runOutput.handoff } : {}),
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
    outputRef?: BotRunRecord['outputRef'];
    error?: string;
    code?: string;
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
        let finalRec = result;
        // Loop waitForRun until each batch item settles or loses process liveness, avoiding a fixed 300s cutoff.
        while (finalRec.status === 'running' && !ac.signal.aborted) {
          const waited = await router.waitForRun(result.runId, 30_000, ac.signal);
          if (!waited) break;
          finalRec = {
            ...result,
            status: waited.status,
            exitCode: waited.exitCode,
            durationMs: waited.durationMs ?? result.durationMs,
            handoff: waited.handoff ?? result.handoff,
            outputRef: waited.outputRef ?? result.outputRef,
            error: waited.error ?? result.error,
          };
          if (waited.status !== 'running') break;
        }
        results[idx] = {
          botId: target.id,
          runId: finalRec.runId,
          status: finalRec.status,
          durationMs: finalRec.durationMs,
          ...(finalRec.handoff ? { handoff: finalRec.handoff } : {}),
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
      if (r.handoff && r.runId) {
        process.stdout.write(
          `\n${formatHandoffForPeer({
            botId: r.botId,
            runId: r.runId,
            status: (r.status as BotRunRecord['status']) ?? 'failed',
            durationMs: r.durationMs,
            handoff: r.handoff,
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
      exitCode = await handleList(store, asJson);
    } else if (subcommand === 'call') {
      exitCode = await handleCall(store, router, flags, multiFlags, asJson);
    } else if (subcommand === 'batch') {
      exitCode = await handleBatch(store, router, flags, asJson);
    } else if (subcommand === 'read') {
      exitCode = await handleRead(router, flags, asJson);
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
