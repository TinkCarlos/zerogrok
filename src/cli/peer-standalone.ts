import { createDefaultAdapterRegistry } from '../adapters/index.ts';
import { compactRunForSummary } from '../mcp/handoff.ts';
import { BotRouter, BotRouterError, pluginDispatchError, resolveAllowedPeers } from '../mcp/router.ts';
import { formatModelProfileLabel, type BotConfig, type BotRunRecord, type RunTreeSummary } from '../shared/types.ts';
import { BotStore } from '../store/bot-store.ts';
import {
  aggregateMultiModelStatus,
  formatHumanError,
  parseBatchSpec,
  parseBoolArg,
  parseIntArg,
  printBatchResults,
  printMultiModelRuns,
  printReadSlice,
  readTaskFromFlags,
  renderPeerHandoff,
  statusExitCode,
  validateContextLength,
  writeJson,
  type ParsedFlags,
  type PeerBatchResultItem,
} from './peer-helpers.ts';

function resolveTargetBot(bots: readonly BotConfig[], targetRef: string): BotConfig | undefined {
  const trimmed = targetRef.trim();
  return bots.find((b) => b.id === trimmed) ?? bots.find((b) => b.name.trim().toLowerCase() === trimmed.toLowerCase());
}

function readCallerLineage() {
  const parentRunId = process.env.ZEROGROK_PARENT_RUN_ID?.trim() || undefined;
  const rootRunId = process.env.ZEROGROK_ROOT_RUN_ID?.trim() || parentRunId;
  const conversationId = process.env.ZEROGROK_CONVERSATION_ID?.trim() || undefined;
  const callerBotId = process.env.ZEROGROK_CALLER_BOT_ID?.trim() || undefined;
  const rawDepth = process.env.ZEROGROK_CALL_DEPTH?.trim();
  const parsedDepth = rawDepth !== undefined && rawDepth !== '' ? Number(rawDepth) : 0;
  const callDepth = callerBotId || parentRunId ? (Number.isInteger(parsedDepth) ? parsedDepth : 0) + 1 : 0;
  const callChain = (process.env.ZEROGROK_CALL_CHAIN ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (callerBotId && !callChain.includes(callerBotId)) callChain.push(callerBotId);
  return { parentRunId, rootRunId, conversationId, callerBotId, callDepth, callChain };
}

async function waitFollowingEpochs(
  router: BotRouter,
  initialRunId: string,
  signal: AbortSignal,
  opts: { pollMs?: number; onRunning?: (rec: BotRunRecord, trackedRunId: string) => void } = {},
): Promise<BotRunRecord | undefined> {
  let trackedRunId = initialRunId;
  let finalRec: BotRunRecord | undefined;
  const pollMs = opts.pollMs ?? 10_000;
  while (!finalRec || finalRec.status === 'running') {
    if (signal.aborted) break;
    let next = await router.waitForRun(trackedRunId, pollMs, signal);
    if (!next) break;
    if (next.supersededByRunId) {
      const latest = await router.resolveLatestEpochRun(next.runId);
      if (latest && latest.runId !== next.runId) {
        trackedRunId = latest.runId;
        next = await router.enrichRun(latest);
      }
    }
    finalRec = next;
    if (next.status !== 'running' || signal.aborted) break;
    opts.onRunning?.(next, trackedRunId);
  }
  return finalRec;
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
    (process.env.ZEROGROK_CALL_CHAIN ?? '').split(',').map((s) => s.trim()).filter(Boolean),
  );
  if (callerBotId) chain.add(callerBotId);

  if (asJson) {
    writeJson({
      bots: enabledBots.map((b) => ({
        id: b.id,
        name: b.name,
        agent: b.agent,
        ...(b.model ? { model: b.model } : {}),
        ...(b.extraModels?.length
          ? { extraModels: b.extraModels.map((m) => formatModelProfileLabel(m)), modelCount: 1 + b.extraModels.length }
          : {}),
        permissionMode: b.permissionMode,
        routingPrompt: b.routingPrompt,
        inCallChain: chain.has(b.id),
        isCurrentCaller: callerBotId === b.id,
      })),
    });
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
  { flags, multiFlags, bools }: ParsedFlags,
  asJson: boolean,
): Promise<number> {
  const botRef = flags.get('--bot')?.trim();
  if (!botRef) throw new Error('--bot <id-or-name> is required');
  const task = readTaskFromFlags(flags, true)!;
  const disabled = pluginDispatchError(store.getPluginSettings());
  if (disabled) throw disabled;
  const target = resolveTargetBot(await store.listBots(), botRef);
  if (!target) throw new Error(`Peer bot "${botRef}" was not found`);

  const cwd = flags.get('--cwd')?.trim() || process.cwd();
  const context = validateContextLength(flags.get('--context'), '; pass --from-run <runId> or file paths instead.');
  const fromRunIds = multiFlags.get('--from-run') ?? [];
  const timeoutMsRaw = flags.get('--timeout-ms');
  const idleTimeoutMsRaw = flags.get('--idle-timeout-ms');
  const timeoutMs = timeoutMsRaw !== undefined ? parseIntArg(timeoutMsRaw, '--timeout-ms') : undefined;
  const idleTimeoutMs = idleTimeoutMsRaw !== undefined ? parseIntArg(idleTimeoutMsRaw, '--idle-timeout-ms') : undefined;
  const lineage = readCallerLineage();

  const ac = new AbortController();
  const onSignal = () => { ac.abort(); router.shutdown(); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    const models = multiFlags.get('--model') ?? [];
    const multiModel = bools.has('--multi-model') || models.length > 0;
    const commonReq = {
      botId: target.id,
      task,
      cwd,
      context,
      ...(fromRunIds.length > 0 ? { fromRunIds } : {}),
      timeoutMs,
      idleTimeoutMs,
      waitMs: 0,
      signal: ac.signal,
      parentRunId: lineage.parentRunId,
      ...(lineage.parentRunId ? { syncPeerCall: true } : {}),
      rootRunId: lineage.rootRunId,
      ...(lineage.conversationId ? { conversationId: lineage.conversationId } : {}),
      callerBotId: lineage.callerBotId,
      callDepth: lineage.callDepth,
      callChain: lineage.callChain,
    };

    if (multiModel) {
      const { result: multi } = await router.dispatchBotMultiModel({
        ...commonReq,
        multiModel: true,
        ...(models.length > 0 ? { models } : {}),
      });
      const settled = await Promise.all(
        multi.runs.map(async (item) => {
          const finalRec = await waitFollowingEpochs(router, item.runId, ac.signal);
          const runOut: BotRunRecord = finalRec ?? {
            runId: item.runId, botId: item.botId, botName: target.name, agent: item.agent,
            permissionMode: item.permissionMode, cwd, task, status: item.status, exitCode: item.exitCode,
            output: item.output, ...(item.error ? { error: item.error } : {}),
            commandPreview: item.agent, enforcementNote: `${item.agent}:${item.permissionMode}`,
            startedAt: new Date().toISOString(), durationMs: item.durationMs, modelProfileKey: item.modelProfileKey,
            ...(item.handoff ? { handoff: item.handoff } : {}),
            ...(item.failureReport ? { failureReport: item.failureReport } : {}),
            ...(item.outputRef ? { outputRef: item.outputRef } : {}),
            ...(item.diffPatchPath ? { diffPatchPath: item.diffPatchPath } : {}),
            ...(item.changedFiles ? { changedFiles: item.changedFiles } : {}),
          };
          return { item, runOut };
        }),
      );
      const aggStatus = aggregateMultiModelStatus(settled.map((s) => s.runOut.status));
      const runIds = settled.map(({ runOut }) => runOut.runId);
      if (asJson) {
        writeJson({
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
        });
      } else {
        process.stdout.write(
          `[ZeroGrok Peer Multi-Model Result] bot=${multi.botId} group=${multi.multiModelGroupId} count=${settled.length}\n`,
        );
        printMultiModelRuns(
          multi.botId,
          settled.map(({ item, runOut }) => ({ ...runOut, modelProfileKey: item.modelProfileKey })),
        );
      }
      return statusExitCode(aggStatus);
    }

    const initial = await router.dispatchBot(commonReq);
    let lastLoggedProgress: string | undefined;
    let lastHeartbeatAt = 0;
    let finalRecord =
      initial.result.status !== 'running'
        ? ((await router.resolveLatestEpochRun(initial.result.runId)) ?? (await store.getRun(initial.result.runId)))
        : undefined;
    if (!finalRecord || finalRecord.status === 'running') {
      finalRecord = await waitFollowingEpochs(router, finalRecord?.runId ?? initial.result.runId, ac.signal, {
        onRunning: (next, trackedRunId) => {
          const now = Date.now();
          const progress = next.lastProgress ?? 'running';
          if (progress !== lastLoggedProgress || now - lastHeartbeatAt >= 15_000) {
            lastLoggedProgress = progress;
            lastHeartbeatAt = now;
            process.stderr.write(`[zerogrok-peer] bot=${target.id} runId=${trackedRunId} status=${next.status} progress=${progress}\n`);
          }
        },
      });
    }

    const runId = finalRecord?.runId ?? initial.result.runId;
    const recoveredFromRunId = runId !== initial.result.runId ? initial.result.runId : undefined;
    const childRuns = await router.getChildRuns(runId);
    const runOutput: BotRunRecord = finalRecord ?? {
      runId, botId: initial.result.botId, botName: target.name, agent: initial.result.agent,
      permissionMode: initial.result.permissionMode, cwd, task, status: initial.result.status,
      exitCode: initial.result.exitCode, output: initial.result.output,
      ...(initial.result.error ? { error: initial.result.error } : {}),
      commandPreview: target.agent, enforcementNote: initial.result.enforcementNote,
      startedAt: new Date().toISOString(), durationMs: initial.result.durationMs,
      ...(initial.result.handoff ? { handoff: initial.result.handoff } : {}),
      ...(initial.result.failureReport ? { failureReport: initial.result.failureReport } : {}),
      ...(initial.result.outputRef ? { outputRef: initial.result.outputRef } : {}),
    };
    const compactRun = compactRunForSummary(runOutput);
    const compactChildren = childRuns.map(compactRunForSummary);
    const treeSummary: RunTreeSummary | undefined =
      childRuns.length > 0 ? router.summarizeRunTree(runOutput, childRuns) : undefined;

    if (asJson) {
      writeJson({
        run: compactRun,
        ...(recoveredFromRunId ? { recoveredFromRunId } : {}),
        ...(runOutput.handoff ? { handoff: runOutput.handoff } : {}),
        ...(runOutput.failureReport ? { failureReport: runOutput.failureReport } : {}),
        ...(runOutput.outputRef ? { outputRef: runOutput.outputRef } : {}),
        ...(compactChildren.length > 0 ? { childRuns: compactChildren, treeSummary } : {}),
      });
    } else if (runOutput.handoff) {
      process.stdout.write(`${renderPeerHandoff({ ...runOutput, handoff: runOutput.handoff })}\n`);
    } else {
      const body = runOutput.output || runOutput.error || '(no output)';
      process.stdout.write(
        `[ZeroGrok Peer Result] bot=${runOutput.botId} status=${runOutput.status} runId=${runOutput.runId} durationMs=${runOutput.durationMs ?? 0}\n\n${body}\n`,
      );
    }
    return statusExitCode(runOutput.status);
  } finally {
    process.removeListener('SIGINT', onSignal);
    process.removeListener('SIGTERM', onSignal);
    if (ac.signal.aborted) await router.shutdownAsync().catch(() => {});
  }
}

async function handleBatch(store: BotStore, router: BotRouter, flags: Map<string, string>, asJson: boolean): Promise<number> {
  const { items, concurrency: parsedConcurrency } = parseBatchSpec(flags);
  const concurrency = parsedConcurrency ?? 5;
  const lineage = readCallerLineage();
  const results: PeerBatchResultItem[] = new Array(items.length);

  const ac = new AbortController();
  const onSignal = () => { ac.abort(); router.shutdown(); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  let nextIdx = 0;
  const runNext = async (): Promise<void> => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      const item = items[idx];
      if (ac.signal.aborted) {
        results[idx] = { botId: item.bot, status: 'cancelled', durationMs: 0, error: 'Peer batch aborted before item dispatch' };
        continue;
      }
      const disabled = pluginDispatchError(store.getPluginSettings());
      if (disabled) {
        results[idx] = { botId: item.bot, status: 'failed', durationMs: 0, error: formatHumanError(disabled), code: disabled.code };
        continue;
      }
      const target = resolveTargetBot(await store.listBots(), item.bot);
      if (!target) {
        results[idx] = { botId: item.bot, status: 'failed', durationMs: 0, error: `Peer bot "${item.bot}" was not found` };
        continue;
      }
      try {
        if (item.multiModel === false && item.models !== undefined) {
          throw new BotRouterError('invalid_request', 'models cannot be provided when multiModel is false.');
        }
        const commonReq = {
          botId: target.id, task: item.task, cwd: item.cwd, context: item.context,
          ...(item.fromRunIds?.length ? { fromRunIds: item.fromRunIds } : {}),
          timeoutMs: item.timeoutMs, waitMs: 0, signal: ac.signal,
          parentRunId: lineage.parentRunId, ...(lineage.parentRunId ? { syncPeerCall: true } : {}),
          rootRunId: lineage.rootRunId, ...(lineage.conversationId ? { conversationId: lineage.conversationId } : {}),
          callerBotId: lineage.callerBotId, callDepth: lineage.callDepth, callChain: lineage.callChain,
        };
        if (item.multiModel || item.models !== undefined) {
          const { result: multi } = await router.dispatchBotMultiModel({
            ...commonReq, multiModel: item.multiModel, models: item.models,
          });
          const settledRuns = await Promise.all(
            multi.runs.map(async (sub) => {
              const latestRec = sub.status === 'running' ? await waitFollowingEpochs(router, sub.runId, ac.signal, { pollMs: 30_000 }) : undefined;
              return latestRec
                ? {
                    ...sub,
                    runId: latestRec.runId, status: latestRec.status,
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
          results[idx] = {
            botId: target.id,
            runId: settledRuns[0]?.runId ?? multi.runIds[0] ?? '',
            status: aggregateMultiModelStatus(settledRuns.map((r) => r.status)),
            durationMs: settledRuns.reduce((m, r) => Math.max(m, r.durationMs ?? 0), 0),
            multiModel: true,
            multiModelGroupId: multi.multiModelGroupId,
            runIds: settledRuns.map((r) => r.runId),
            runs: settledRuns.map((r) => ({
              runId: r.runId, agent: r.agent, ...(r.model ? { model: r.model } : {}),
              modelProfileKey: r.modelProfileKey, status: r.status, durationMs: r.durationMs,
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

        const { result } = await router.dispatchBot(commonReq);
        const waited = result.status === 'running' ? await waitFollowingEpochs(router, result.runId, ac.signal, { pollMs: 30_000 }) : undefined;
        const finalRec = waited ?? result;
        results[idx] = {
          botId: finalRec.botId,
          runId: finalRec.runId,
          status: finalRec.status,
          durationMs: finalRec.durationMs ?? result.durationMs,
          ...(finalRec.runId !== result.runId ? { recoveredFromRunId: result.runId } : {}),
          ...(finalRec.handoff ? { handoff: finalRec.handoff } : {}),
          ...(finalRec.failureReport ? { failureReport: finalRec.failureReport } : {}),
          ...(finalRec.outputRef ? { outputRef: finalRec.outputRef } : {}),
          ...(finalRec.error ? { error: finalRec.error } : {}),
        };
      } catch (err) {
        results[idx] = {
          botId: target.id, status: 'failed', durationMs: 0, error: formatHumanError(err),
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
    if (ac.signal.aborted) await router.shutdownAsync().catch(() => {});
  }

  const completed = results.filter((r) => r.status === 'completed').length;
  const failed = results.length - completed;
  if (asJson) {
    writeJson({ summary: { total: results.length, completed, failed }, results });
  } else {
    printBatchResults({ total: results.length, completed, failed }, results);
  }
  return failed === 0 ? 0 : 1;
}

async function handleHotSwap(store: BotStore, router: BotRouter, flags: Map<string, string>, asJson: boolean): Promise<number> {
  const runId = flags.get('--run-id')?.trim() || undefined;
  const slotId = flags.get('--slot-id')?.trim() || undefined;
  if (!runId && !slotId) throw new Error('Either --run-id or --slot-id is required');
  const botRef = flags.get('--bot')?.trim();
  const newBotId = botRef ? (resolveTargetBot(await store.listBots(), botRef)?.id ?? botRef) : undefined;
  const revisedTask = readTaskFromFlags(flags, false);
  const progressSummary = flags.get('--progress-summary')?.trim() || undefined;
  const inheritRaw = flags.get('--inherit-sandbox');
  const inheritPriorSandbox = inheritRaw !== undefined ? parseBoolArg(inheritRaw, '--inherit-sandbox') : undefined;
  const reason = flags.get('--reason')?.trim() || undefined;
  const waitMsRaw = flags.get('--wait-ms');
  const waitMs = waitMsRaw !== undefined ? parseIntArg(waitMsRaw, '--wait-ms') : undefined;
  if (waitMs !== undefined) {
    const flagLabel = waitMs <= 0 ? '--wait-ms 0' : '--wait-ms';
    throw new Error(
      `Standalone peer hot-swap cannot detach with ${flagLabel} because CLI exit shuts down its local router; omit --wait-ms or run via ZEROGROK_BRIDGE_URL.`,
    );
  }
  const { callChain } = readCallerLineage();

  const ac = new AbortController();
  const onSignal = () => { ac.abort(); router.shutdown(); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    const initial = await router.hotSwapSlot({
      slotId, runId, newBotId, revisedTask, progressSummary, inheritPriorSandbox, reason,
      ...(callChain.length > 0 ? { callerCallChain: callChain } : {}),
      waitMs: 0,
      signal: ac.signal,
    });
    const settled =
      initial.status === 'running'
        ? await waitFollowingEpochs(router, initial.newRunId, ac.signal)
        : undefined;
    const finalStatus = settled?.status ?? initial.status;
    const outputResult = settled
      ? {
          ...initial,
          ...(settled.slotEpoch !== undefined ? { epoch: settled.slotEpoch } : {}),
          newRunId: settled.runId,
          botId: settled.botId,
          botName: settled.botName,
          status: settled.status,
          ...(settled.durationMs !== undefined ? { durationMs: settled.durationMs } : {}),
          ...(settled.error ? { error: settled.error } : {}),
          ...(settled.handoff ? { handoff: settled.handoff } : {}),
          ...(settled.failureReport ? { failureReport: settled.failureReport } : {}),
          ...(settled.outputRef ? { outputRef: settled.outputRef } : {}),
        }
      : initial;

    if (asJson) {
      writeJson(outputResult);
    } else {
      process.stdout.write(
        `[ZeroGrok Peer HotSwap] slot=${outputResult.slotId} epoch=${outputResult.epoch} oldRunId=${outputResult.oldRunId} newRunId=${outputResult.newRunId} bot=${outputResult.botId} status=${outputResult.status} inheritedSandbox=${Boolean(outputResult.inheritedPriorSandbox)}\n`,
      );
      if (settled?.handoff) {
        process.stdout.write(
          `${renderPeerHandoff({
            botId: settled.botId,
            runId: settled.runId,
            status: settled.status,
            durationMs: settled.durationMs,
            handoff: settled.handoff,
            failureReport: settled.failureReport,
            outputRef: settled.outputRef,
          })}\n`,
        );
      }
    }
    return statusExitCode(finalStatus);
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

async function handleRead(router: BotRouter, flags: Map<string, string>, asJson: boolean): Promise<number> {
  const runId = flags.get('--run-id')?.trim();
  if (!runId) throw new Error('--run-id <runId> is required');
  const offsetRaw = flags.get('--offset');
  const limitRaw = flags.get('--limit');
  const slice = await router.readRunOutput(runId, {
    offset: offsetRaw !== undefined ? parseIntArg(offsetRaw, '--offset') : 0,
    limit: limitRaw !== undefined ? parseIntArg(limitRaw, '--limit') : 4_000,
    scopeRootRunId: process.env.ZEROGROK_ROOT_RUN_ID?.trim() || undefined,
  });
  printReadSlice(slice, asJson);
  return 0;
}

async function handleStatus(store: BotStore, router: BotRouter, flags: Map<string, string>, asJson: boolean): Promise<number> {
  const runId = flags.get('--run-id')?.trim();
  if (!runId) throw new Error('--run-id <runId> is required');
  const raw = await store.getRun(runId);
  if (!raw) throw new Error(`Run "${runId}" not found`);
  const run = await router.enrichRun(raw);
  const childRuns = await router.getChildRuns(runId);
  const treeSummary = childRuns.length > 0 ? router.summarizeRunTree(run, childRuns) : undefined;
  if (asJson) {
    writeJson({ run, childRuns, ...(treeSummary ? { treeSummary } : {}) });
  } else {
    process.stdout.write(
      `runId=${run.runId} bot=${run.botId} status=${run.status} alive=${run.alive ?? false} children=${childRuns.length}\n`,
    );
  }
  return 0;
}

export async function runStandalonePeerCommand(
  subcommand: string,
  parsed: ParsedFlags,
  asJson: boolean,
): Promise<number> {
  const store = new BotStore({ dataDir: parsed.flags.get('--data-dir') });
  const router = new BotRouter({ store, registry: createDefaultAdapterRegistry() });
  try {
    if (subcommand === 'list') return await handleList(store, asJson);
    if (subcommand === 'call') return await handleCall(store, router, parsed, asJson);
    if (subcommand === 'batch') return await handleBatch(store, router, parsed.flags, asJson);
    if (subcommand === 'hot-swap') return await handleHotSwap(store, router, parsed.flags, asJson);
    if (subcommand === 'read') return await handleRead(router, parsed.flags, asJson);
    if (subcommand === 'status') return await handleStatus(store, router, parsed.flags, asJson);
    throw new Error(`Unknown subcommand "${subcommand}"`);
  } finally {
    await router.shutdownAsync().catch(() => {});
  }
}
