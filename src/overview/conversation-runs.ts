import { statSync } from 'node:fs';
import { open, readdir, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isProcessAlive, STALE_NO_PID_MS } from '../shared/run-liveness.ts';
import { groupRunsByRoot } from '../shared/run-projects.ts';
import type { AgentType, BotConfig, BotRunRecord } from '../shared/types.ts';
import { assignAvatarSlots, slotForUnknown } from '../ui/avatar.ts';

export interface OverviewRunningBotItem {
  runId: string;
  rootRunId: string;
  parentRunId?: string;
  botId: string;
  botName: string;
  agent: AgentType;
  permissionMode: BotRunRecord['permissionMode'];
  avatarSlot: number;
  startedAt: string;
  startedAtMs: number;
  elapsedMs: number;
  lastProgress?: string;
  taskPreview: string;
  isChild: boolean;
}

export interface OverviewPayload {
  conversationId: string;
  updatedAt: string;
  items: OverviewRunningBotItem[];
}

export interface InFlightDispatchHint {
  botId: string;
  cwd?: string;
  atMs: number;
  resolved: boolean;
}

export interface ConversationRunHints {
  confirmedRunIds: Set<string>;
  inFlightDispatches: InFlightDispatchHint[];
}

const VALID_CONVERSATION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_TRANSCRIPT_TAIL_BYTES = 2 * 1024 * 1024;
const IN_FLIGHT_MAX_AGE_MS = 180_000;
const IN_FLIGHT_START_BEFORE_MS = 5_000;
const IN_FLIGHT_START_AFTER_MS = 120_000;

export function isValidConversationId(conversationId: string): boolean {
  return VALID_CONVERSATION_ID_RE.test(conversationId);
}

export function defaultAntigravityAppDataDir(home = os.homedir()): string {
  return path.join(home, '.gemini', 'antigravity');
}

function unwrapJsonValue(raw: unknown): unknown {
  let current = raw;
  for (let i = 0; i < 2; i += 1) {
    if (typeof current !== 'string') break;
    const trimmed = current.trim();
    if (!trimmed) break;
    if (
      (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith('{') && trimmed.endsWith('}')) ||
      (trimmed.startsWith('[') && trimmed.endsWith(']'))
    ) {
      try {
        current = JSON.parse(trimmed);
      } catch {
        break;
      }
    } else {
      break;
    }
  }
  return current;
}

function unwrapString(raw: unknown): string | undefined {
  const val = unwrapJsonValue(raw);
  return typeof val === 'string' && val.trim() ? val.trim() : undefined;
}

function parseEntryTimeMs(entry: Record<string, unknown>): number {
  const created = typeof entry.created_at === 'string' ? Date.parse(entry.created_at) : NaN;
  return Number.isFinite(created) ? created : 0;
}

function compactText(raw: string | undefined, maxLen = 120): string {
  if (!raw) return '';
  const single = raw.replace(/\s+/g, ' ').trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, maxLen - 1)}…`;
}

function normalizeCwdForCompare(cwd: string | undefined): string | undefined {
  if (!cwd || !cwd.trim()) return undefined;
  return path.resolve(cwd.trim());
}

/**
 * Extracts confirmed ZeroGrok runIds/rootRunIds and second-0 in-flight dispatch calls
 * from a conversation's transcript.jsonl text.
 */
export function extractConversationRunHints(transcriptText: string): ConversationRunHints {
  const confirmedRunIds = new Set<string>();
  const inFlightDispatches: InFlightDispatchHint[] = [];

  if (!transcriptText) {
    return { confirmedRunIds, inFlightDispatches };
  }

  for (const line of transcriptText.split(/\r?\n/)) {
    if (!line) continue;
    const hasHintToken =
      line.includes('dispatch_bot') ||
      line.includes('get_bot_runs') ||
      line.includes('external_cli') ||
      (line.includes('"runId"') && line.includes('"botId"'));
    if (!hasHintToken) continue;

    let entry: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      entry = parsed as Record<string, unknown>;
    } catch {
      continue;
    }

    const atMs = parseEntryTimeMs(entry);

    if (Array.isArray(entry.tool_calls)) {
      for (const rawCall of entry.tool_calls) {
        if (!rawCall || typeof rawCall !== 'object') continue;
        const call = rawCall as Record<string, unknown>;
        const name = typeof call.name === 'string' ? call.name : '';
        const rawArgs = call.args && typeof call.args === 'object'
          ? (call.args as Record<string, unknown>)
          : undefined;
        if (!rawArgs) continue;

        let toolName = name;
        let toolArgs: Record<string, unknown> | undefined = rawArgs;
        if (name === 'call_mcp_tool') {
          const serverName = unwrapString(rawArgs.ServerName ?? rawArgs.serverName);
          if (serverName && !serverName.includes('zerogrok') && !serverName.includes('antigravity-agent-bots')) continue;
          toolName = unwrapString(rawArgs.ToolName ?? rawArgs.toolName) ?? '';
          const unwrappedArgs = unwrapJsonValue(rawArgs.Arguments ?? rawArgs.arguments);
          toolArgs = unwrappedArgs && typeof unwrappedArgs === 'object' && !Array.isArray(unwrappedArgs)
            ? (unwrappedArgs as Record<string, unknown>)
            : undefined;
        }
        if (!toolArgs) continue;

        if (toolName === 'dispatch_bot') {
          const botId = unwrapString(toolArgs.botId);
          if (botId) {
            inFlightDispatches.push({
              botId,
              cwd: normalizeCwdForCompare(unwrapString(toolArgs.cwd)),
              atMs,
              resolved: false,
            });
          }
        } else if (toolName === 'get_bot_runs') {
          const runId = unwrapString(toolArgs.runId);
          const rootRunId = unwrapString(toolArgs.rootRunId);
          if (runId && UUID_RE.test(runId)) confirmedRunIds.add(runId);
          if (rootRunId && UUID_RE.test(rootRunId)) confirmedRunIds.add(rootRunId);
        }
      }
    }

    if (typeof entry.content === 'string' && entry.content.includes('"runId"')) {
      const content = entry.content;
      const looksLikeBotRun =
        content.includes('"executedBy":"external_cli"') ||
        content.includes('"executedBy": "external_cli"') ||
        (content.includes('"botId"') && content.includes('"permissionMode"'));
      if (!looksLikeBotRun) continue;

      const runIdMatches = content.matchAll(/"runId"\s*:\s*"([0-9a-f-]{36})"/gi);
      for (const match of runIdMatches) {
        if (UUID_RE.test(match[1])) confirmedRunIds.add(match[1]);
      }
      const rootRunIdMatches = content.matchAll(/"rootRunId"\s*:\s*"([0-9a-f-]{36})"/gi);
      for (const match of rootRunIdMatches) {
        if (UUID_RE.test(match[1])) confirmedRunIds.add(match[1]);
      }
      const botIdMatch = content.match(/"botId"\s*:\s*"([^"\\]+)"/);
      if (botIdMatch?.[1]) {
        for (let i = inFlightDispatches.length - 1; i >= 0; i -= 1) {
          if (!inFlightDispatches[i].resolved && inFlightDispatches[i].botId === botIdMatch[1]) {
            inFlightDispatches[i].resolved = true;
            break;
          }
        }
      }
    }
  }

  return { confirmedRunIds, inFlightDispatches };
}

function isRunLive(run: BotRunRecord, nowMs: number, checkPidAlive: (pid: number | undefined) => boolean): boolean {
  if (run.status !== 'running') return false;
  if (typeof run.pid === 'number') {
    return checkPidAlive(run.pid);
  }
  const startedAtMs = Date.parse(run.startedAt);
  return Number.isFinite(startedAtMs) && nowMs - startedAtMs < STALE_NO_PID_MS;
}

function matchesInFlightDispatch(
  run: BotRunRecord,
  hints: readonly InFlightDispatchHint[],
  nowMs: number,
): boolean {
  if (run.parentRunId) return false;
  const startedAtMs = Date.parse(run.startedAt);
  if (!Number.isFinite(startedAtMs)) return false;
  const runCwd = normalizeCwdForCompare(run.canonicalCwd ?? run.cwd);

  return hints.some((hint) => {
    if (hint.resolved || hint.botId !== run.botId) return false;
    if (hint.atMs > 0) {
      if (nowMs - hint.atMs > IN_FLIGHT_MAX_AGE_MS) return false;
      if (startedAtMs < hint.atMs - IN_FLIGHT_START_BEFORE_MS || startedAtMs > hint.atMs + IN_FLIGHT_START_AFTER_MS) {
        return false;
      }
    }
    if (hint.cwd && runCwd && hint.cwd !== runCwd) return false;
    return true;
  });
}

export function resolveConversationRunningBots(input: {
  conversationId: string;
  bots: readonly BotConfig[];
  runs: readonly BotRunRecord[];
  transcriptText?: string;
  hints?: ConversationRunHints;
  nowMs?: number;
  isPidAlive?: (pid: number | undefined) => boolean;
}): OverviewRunningBotItem[] {
  const {
    conversationId,
    bots,
    runs,
    transcriptText = '',
    nowMs = Date.now(),
    isPidAlive = isProcessAlive,
  } = input;

  if (!conversationId || !isValidConversationId(conversationId)) return [];

  const liveRuns = runs.filter((run) => isRunLive(run, nowMs, isPidAlive));
  if (liveRuns.length === 0) return [];

  const hints = input.hints ?? extractConversationRunHints(transcriptText);
  const byRoot = new Map<string, BotRunRecord[]>();
  for (const run of liveRuns) {
    const rootId = run.rootRunId ?? run.runId;
    const list = byRoot.get(rootId) ?? [];
    list.push(run);
    byRoot.set(rootId, list);
  }

  const matchedTrees: Array<{ rootStartedAtMs: number; rootId: string; nodes: BotRunRecord[] }> = [];
  for (const [rootId, nodes] of byRoot) {
    const belongs =
      hints.confirmedRunIds.has(rootId) ||
      nodes.some((node) => hints.confirmedRunIds.has(node.runId)) ||
      nodes.some((node) => matchesInFlightDispatch(node, hints.inFlightDispatches, nowMs));
    if (!belongs) continue;

    const sorted = [...nodes].sort((a, b) => {
      const aIsRoot = !a.parentRunId && a.runId === rootId ? 0 : 1;
      const bIsRoot = !b.parentRunId && b.runId === rootId ? 0 : 1;
      if (aIsRoot !== bIsRoot) return aIsRoot - bIsRoot;
      return a.startedAt.localeCompare(b.startedAt) || a.runId.localeCompare(b.runId);
    });
    const rootNode = sorted[0];
    const parsedRootStart = Date.parse(rootNode.startedAt);
    matchedTrees.push({
      rootStartedAtMs: Number.isFinite(parsedRootStart) ? parsedRootStart : 0,
      rootId,
      nodes: sorted,
    });
  }

  if (matchedTrees.length === 0) return [];
  matchedTrees.sort((a, b) => a.rootStartedAtMs - b.rootStartedAtMs || a.rootId.localeCompare(b.rootId));

  const slots = assignAvatarSlots(bots);
  const botById = new Map(bots.map((bot) => [bot.id, bot]));
  const items: OverviewRunningBotItem[] = [];

  for (const tree of matchedTrees) {
    for (const run of tree.nodes) {
      const parsedStart = Date.parse(run.startedAt);
      const startedAtMs = Number.isFinite(parsedStart) ? parsedStart : nowMs;
      const bot = botById.get(run.botId);
      const lastProgress = compactText(run.lastProgress, 180) || undefined;
      items.push({
        runId: run.runId,
        rootRunId: run.rootRunId ?? run.runId,
        ...(run.parentRunId ? { parentRunId: run.parentRunId } : {}),
        botId: run.botId,
        botName: bot?.name || run.botName || run.botId,
        agent: bot?.agent ?? run.agent,
        permissionMode: run.permissionMode,
        avatarSlot: slots.get(run.botId) ?? slotForUnknown(run.botId),
        startedAt: run.startedAt,
        startedAtMs,
        elapsedMs: Math.max(0, nowMs - startedAtMs),
        ...(lastProgress ? { lastProgress } : {}),
        taskPreview: compactText(run.task, 120),
        isChild: Boolean(run.parentRunId),
      });
    }
  }

  return items;
}

export class TranscriptHintsCache {
  private readonly entries = new Map<string, { stamp: string; hints: ConversationRunHints }>();
  private readonly appDataDir: string;
  private readonly maxBytes: number;

  constructor(options: { appDataDir?: string; maxBytes?: number } = {}) {
    this.appDataDir = options.appDataDir ?? defaultAntigravityAppDataDir();
    this.maxBytes = options.maxBytes ?? DEFAULT_TRANSCRIPT_TAIL_BYTES;
  }

  async readHints(conversationId: string): Promise<ConversationRunHints> {
    if (!conversationId || !isValidConversationId(conversationId)) {
      return { confirmedRunIds: new Set(), inFlightDispatches: [] };
    }
    const filePath = path.join(
      this.appDataDir,
      'brain',
      conversationId,
      '.system_generated',
      'logs',
      'transcript.jsonl',
    );
    let stamp: string;
    let size: number;
    try {
      const st = statSync(filePath);
      if (!st.isFile()) return { confirmedRunIds: new Set(), inFlightDispatches: [] };
      size = st.size;
      stamp = `${Math.trunc(st.mtimeMs)}:${size}`;
    } catch {
      this.entries.delete(conversationId);
      return { confirmedRunIds: new Set(), inFlightDispatches: [] };
    }

    const cached = this.entries.get(conversationId);
    if (cached && cached.stamp === stamp) {
      return cached.hints;
    }

    const text = await readFileTailUtf8(filePath, size, this.maxBytes);
    const hints = extractConversationRunHints(text);
    // Bound cache size across long sessions with many visited chats.
    if (this.entries.size >= 32) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) this.entries.delete(oldestKey);
    }
    this.entries.set(conversationId, { stamp, hints });
    return hints;
  }
}

function markDispatchResolved(inFlightDispatches: InFlightDispatchHint[], botId: string | undefined): void {
  if (!botId) return;
  for (let i = inFlightDispatches.length - 1; i >= 0; i -= 1) {
    if (!inFlightDispatches[i].resolved && inFlightDispatches[i].botId === botId) {
      inFlightDispatches[i].resolved = true;
      break;
    }
  }
}

/**
 * Extracts ONLY dispatch_bot-originated runIds/rootRunIds and in-flight dispatch calls
 * from a conversation's transcript.jsonl text, preventing cross-conversation contamination
 * when one conversation inspects runs from another via get_bot_runs.
 */
export function extractConversationDispatchHints(transcriptText: string): {
  dispatchedRunIds: Set<string>;
  inFlightDispatches: InFlightDispatchHint[];
} {
  const dispatchedRunIds = new Set<string>();
  const inFlightDispatches: InFlightDispatchHint[] = [];

  if (!transcriptText || !transcriptText.includes('dispatch_bot')) {
    return { dispatchedRunIds, inFlightDispatches };
  }

  for (const line of transcriptText.split(/\r?\n/)) {
    if (!line) continue;
    const hasHintToken =
      line.includes('dispatch_bot') ||
      line.includes('external_cli') ||
      (line.includes('"runId"') && line.includes('"botId"'));
    if (!hasHintToken) continue;

    let entry: Record<string, unknown>;
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      entry = parsed as Record<string, unknown>;
    } catch {
      continue;
    }

    const atMs = parseEntryTimeMs(entry);

    if (Array.isArray(entry.tool_calls)) {
      for (const rawCall of entry.tool_calls) {
        if (!rawCall || typeof rawCall !== 'object') continue;
        const call = rawCall as Record<string, unknown>;
        const name = typeof call.name === 'string' ? call.name : '';
        const rawArgs = call.args && typeof call.args === 'object'
          ? (call.args as Record<string, unknown>)
          : undefined;
        if (!rawArgs) continue;

        let toolName = name;
        let toolArgs: Record<string, unknown> | undefined = rawArgs;
        if (name === 'call_mcp_tool') {
          const serverName = unwrapString(rawArgs.ServerName ?? rawArgs.serverName);
          if (serverName && !serverName.includes('zerogrok') && !serverName.includes('antigravity-agent-bots')) continue;
          toolName = unwrapString(rawArgs.ToolName ?? rawArgs.toolName) ?? '';
          const unwrappedArgs = unwrapJsonValue(rawArgs.Arguments ?? rawArgs.arguments);
          toolArgs = unwrappedArgs && typeof unwrappedArgs === 'object' && !Array.isArray(unwrappedArgs)
            ? (unwrappedArgs as Record<string, unknown>)
            : undefined;
        }
        if (toolName !== 'dispatch_bot' || !toolArgs) continue;
        const botId = unwrapString(toolArgs.botId);
        if (botId) {
          inFlightDispatches.push({
            botId,
            cwd: normalizeCwdForCompare(unwrapString(toolArgs.cwd)),
            atMs,
            resolved: false,
          });
        }
      }
      continue;
    }

    if (typeof entry.content === 'string' && entry.content.includes('"runId"')) {
      const content = entry.content;
      const jsonStart = content.indexOf('{');
      if (jsonStart < 0) continue;

      let parsedObj: Record<string, unknown> | undefined;
      try {
        const val = JSON.parse(content.slice(jsonStart));
        if (val && typeof val === 'object' && !Array.isArray(val)) {
          parsedObj = val as Record<string, unknown>;
        }
      } catch {
        // Fall back to pre-output header slice when truncated.
      }

      if (parsedObj) {
        if ('projects' in parsedObj || 'runs' in parsedObj) continue;
        const isDispatch =
          parsedObj.executedBy === 'external_cli' ||
          (typeof parsedObj.botId === 'string' &&
            typeof parsedObj.permissionMode === 'string' &&
            typeof parsedObj.agent === 'string');
        if (!isDispatch) continue;

        if (typeof parsedObj.runId === 'string' && UUID_RE.test(parsedObj.runId)) {
          dispatchedRunIds.add(parsedObj.runId);
        }
        if (typeof parsedObj.rootRunId === 'string' && UUID_RE.test(parsedObj.rootRunId)) {
          dispatchedRunIds.add(parsedObj.rootRunId);
        }
        if (typeof parsedObj.botId === 'string') {
          markDispatchResolved(inFlightDispatches, parsedObj.botId);
        }
      } else {
        const outputIdx = content.indexOf('"output":', jsonStart);
        const head = outputIdx >= 0 ? content.slice(jsonStart, outputIdx) : content.slice(jsonStart, jsonStart + 800);
        if (head.includes('"projects":') || head.includes('"runs":')) continue;
        const looksLikeDispatchResult =
          head.includes('"executedBy":"external_cli"') ||
          head.includes('"executedBy": "external_cli"') ||
          (head.includes('"botId"') && head.includes('"permissionMode"') && head.includes('"agent"'));
        if (!looksLikeDispatchResult) continue;

        for (const match of head.matchAll(/"(?:runId|rootRunId)"\s*:\s*"([0-9a-f-]{36})"/gi)) {
          if (UUID_RE.test(match[1])) dispatchedRunIds.add(match[1]);
        }
        const botIdMatch = head.match(/"botId"\s*:\s*"([^"\\]+)"/);
        markDispatchResolved(inFlightDispatches, botIdMatch?.[1]);
      }
    }
  }

  return { dispatchedRunIds, inFlightDispatches };
}

export class ConversationRunIndex {
  private readonly appDataDir: string;
  private readonly maxBytes: number;
  private readonly rescanIntervalMs: number;
  private readonly entries = new Map<
    string,
    { stamp: string; mtimeMs: number; dispatchedRunIds: Set<string>; inFlightDispatches: InFlightDispatchHint[] }
  >();
  private readonly resolvedRootCache = new Map<string, string>();
  private lastScanMs = 0;
  private lastCutoffMs = Number.POSITIVE_INFINITY;
  private scanInFlight?: Promise<void>;

  constructor(options: { appDataDir?: string; maxBytes?: number; rescanIntervalMs?: number } = {}) {
    this.appDataDir = options.appDataDir ?? defaultAntigravityAppDataDir();
    this.maxBytes = options.maxBytes ?? DEFAULT_TRANSCRIPT_TAIL_BYTES;
    this.rescanIntervalMs = options.rescanIntervalMs ?? 10_000;
  }

  async resolveConversationMap(runs: readonly BotRunRecord[], nowMs = Date.now()): Promise<Map<string, string>> {
    const physicalGroups = groupRunsByRoot(runs);
    const unresolvedRoots = new Map<string, BotRunRecord[]>();
    let minStartedMs = Number.POSITIVE_INFINITY;
    let hasRunningUnresolved = false;

    for (const [rootId, nodes] of physicalGroups) {
      const explicitConv = nodes.find((n) => n.conversationId?.trim())?.conversationId?.trim();
      if (explicitConv) continue;
      const cached = this.resolvedRootCache.get(rootId);
      if (cached && nodes.every((n) => n.status !== 'running')) continue;
      unresolvedRoots.set(rootId, nodes);
      for (const n of nodes) {
        if (n.status === 'running') hasRunningUnresolved = true;
        const t = Date.parse(n.startedAt);
        if (Number.isFinite(t) && t < minStartedMs) minStartedMs = t;
      }
    }

    if (unresolvedRoots.size > 0) {
      const cutoffMs = Number.isFinite(minStartedMs) ? minStartedMs - 60_000 : 0;
      const scanAgeMs = nowMs - this.lastScanMs;
      const shouldScan =
        this.lastScanMs === 0 ||
        cutoffMs < this.lastCutoffMs ||
        scanAgeMs >= this.rescanIntervalMs ||
        (hasRunningUnresolved && scanAgeMs >= 400);
      if (shouldScan) {
        await this.refreshEntries(cutoffMs, nowMs);
      }
    }

    const result = new Map<string, string>();
    for (const [rootId, nodes] of physicalGroups) {
      if (nodes.some((n) => n.conversationId?.trim())) continue;
      const cached = this.resolvedRootCache.get(rootId);
      if (cached) {
        result.set(rootId, cached);
        continue;
      }

      const nodeIds = new Set<string>([rootId]);
      for (const n of nodes) {
        nodeIds.add(n.runId);
        if (n.rootRunId) nodeIds.add(n.rootRunId);
      }
      const matchedConvs: Array<{ convId: string; mtimeMs: number }> = [];
      for (const [convId, entry] of this.entries) {
        for (const id of nodeIds) {
          if (entry.dispatchedRunIds.has(id)) {
            matchedConvs.push({ convId, mtimeMs: entry.mtimeMs });
            break;
          }
        }
      }
      if (matchedConvs.length > 0) {
        matchedConvs.sort((a, b) => a.mtimeMs - b.mtimeMs || a.convId.localeCompare(b.convId));
        const convId = matchedConvs[0].convId;
        this.resolvedRootCache.set(rootId, convId);
        result.set(rootId, convId);
        continue;
      }

      // Second-0 in-flight fallback for running top-level nodes whose tool result hasn't landed yet.
      const runningRoots = nodes.filter((n) => n.status === 'running' && !n.parentRunId);
      if (runningRoots.length > 0) {
        const inFlightMatches: string[] = [];
        for (const [convId, entry] of this.entries) {
          if (entry.inFlightDispatches.length === 0) continue;
          if (runningRoots.some((n) => matchesInFlightDispatch(n, entry.inFlightDispatches, nowMs))) {
            inFlightMatches.push(convId);
          }
        }
        if (inFlightMatches.length === 1) {
          result.set(rootId, inFlightMatches[0]);
        }
      }
    }
    return result;
  }

  private async refreshEntries(minMtimeMs: number, nowMs: number): Promise<void> {
    if (this.scanInFlight) return this.scanInFlight;
    this.scanInFlight = (async () => {
      const brainDir = path.join(this.appDataDir, 'brain');
      let dirs: string[];
      try {
        dirs = await readdir(brainDir);
      } catch {
        this.entries.clear();
        this.lastCutoffMs = Math.min(this.lastCutoffMs, minMtimeMs);
      this.lastScanMs = nowMs;
        return;
      }
      const activeConvs = new Set<string>();
      const toRead: Array<{ convId: string; filePath: string; stamp: string; mtimeMs: number; size: number }> = [];
      for (const convId of dirs) {
        if (!isValidConversationId(convId)) continue;
        const filePath = path.join(brainDir, convId, '.system_generated', 'logs', 'transcript.jsonl');
        let st;
        try {
          st = statSync(filePath);
          if (!st.isFile()) continue;
        } catch {
          continue;
        }
        activeConvs.add(convId);
        if (st.mtimeMs < minMtimeMs) continue;
        const stamp = `${Math.trunc(st.mtimeMs)}:${st.size}`;
        const cached = this.entries.get(convId);
        if (cached && cached.stamp === stamp) continue;
        toRead.push({ convId, filePath, stamp, mtimeMs: st.mtimeMs, size: st.size });
      }
      for (const oldConv of this.entries.keys()) {
        if (!activeConvs.has(oldConv)) this.entries.delete(oldConv);
      }
      await Promise.all(
        toRead.map(async ({ convId, filePath, stamp, mtimeMs, size }) => {
          try {
            const text = await readFileTailUtf8IfContains(filePath, size, this.maxBytes, 'dispatch_bot');
            const parsed = text ? extractConversationDispatchHints(text) : { dispatchedRunIds: new Set<string>(), inFlightDispatches: [] };
            this.entries.set(convId, { stamp, mtimeMs, ...parsed });
          } catch {
            // Skip unreadable transcript files safely.
          }
        }),
      );
      this.lastCutoffMs = Math.min(this.lastCutoffMs, minMtimeMs);
      this.lastScanMs = nowMs;
    })().finally(() => {
      this.scanInFlight = undefined;
    });
    return this.scanInFlight;
  }
}

async function readFileTailUtf8IfContains(
  filePath: string,
  size: number,
  maxBytes: number,
  needle: string,
): Promise<string> {
  if (size <= 0) return '';
  if (size <= maxBytes) {
    const buffer = await readFile(filePath);
    if (!buffer.includes(needle)) return '';
    return buffer.toString('utf8');
  }
  const handle = await open(filePath, 'r');
  try {
    const startOffset = size - maxBytes;
    const length = size - startOffset;
    const buffer = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(buffer, offset, length - offset, startOffset + offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    const slice = buffer.subarray(0, offset);
    if (!slice.includes(needle)) return '';
    const text = slice.toString('utf8');
    const firstNewline = text.indexOf('\n');
    return firstNewline >= 0 ? text.slice(firstNewline + 1) : '';
  } finally {
    await handle.close();
  }
}

async function readFileTailUtf8(filePath: string, size: number, maxBytes: number): Promise<string> {
  if (size <= 0) return '';
  const handle = await open(filePath, 'r');
  try {
    const startOffset = Math.max(0, size - maxBytes);
    const length = size - startOffset;
    const buffer = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(buffer, offset, length - offset, startOffset + offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    let text = buffer.subarray(0, offset).toString('utf8');
    if (startOffset > 0) {
      const firstNewline = text.indexOf('\n');
      text = firstNewline >= 0 ? text.slice(firstNewline + 1) : '';
    }
    return text;
  } finally {
    await handle.close();
  }
}
