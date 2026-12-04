import os from 'node:os';
import path from 'node:path';
import type {
  AdapterMcpBridgeSpec,
  AgentModelOption,
  AgentOptionsCatalog,
  BotConfig,
  HealthStatus,
  PermissionMode,
} from '../shared/types.ts';
import {
  buildCapabilities,
  buildPrompt,
  defaultCommandRunner,
  formatCommandPreview,
  isBlockedFlagToken,
  isRealCommandRunner,
  resolveBinaryPath,
  sanitizeExtraArgs,
  splitJsonLines,
  stripAnsi,
  type AgentAdapter,
  type CommandRunner,
  type ExecuteRequest,
  type ExecuteResult,
  type InvocationSpec,
} from './interface.ts';
import { acpAdapter, buildAcpInvocation } from './acp.ts';

const AGY_FALLBACK_PATHS = [
  path.join(os.homedir(), '.local/bin/agy'),
  '/opt/homebrew/bin/agy',
  '/usr/local/bin/agy',
];

const AGY_VALUE_FLAGS = new Set([
  '--output-format',
  '--input-format',
  '--mode',
  '--model',
  '--effort',
  '--settings',
  '--agent',
  '--add-dir',
  '--project',
  '--conversation',
  '-r',
  '--resume',
  '--log-file',
  '--json-schema',
  '--print-timeout',
  '-p',
  '--print',
  '--prompt',
  '-i',
  '--prompt-interactive',
]);

const AGY_COMMON_BLOCKED_FLAGS = [
  '-p',
  '--print',
  '--prompt',
  '-i',
  '--prompt-interactive',
  '--output-format',
  '--input-format',
  '--mode',
  '--model',
  '--effort',
  '--settings',
  '--sandbox',
  '--dangerously-skip-permissions',
  '-c',
  '--continue',
  '-r',
  '--resume',
  '--conversation',
  '--remote-agent',
  '--remote-control',
  '--',
];

const AGY_NON_FULL_BLOCKED_FLAGS = new Set([
  ...AGY_COMMON_BLOCKED_FLAGS,
  '--add-dir',
  '--new-project',
  '--project',
]);

const AGY_FULL_BLOCKED_FLAGS = new Set(AGY_COMMON_BLOCKED_FLAGS);

const AGY_DENIAL_PATTERN =
  /permission check failed|user denied permission|was auto-denied|headless mode cannot prompt|permission denied|approval required|action (?:blocked|denied|rejected)/i;

const AGY_AUTH_ERROR_PATTERN =
  /not logged in|unauthenticated|login required|authentication required|run .*login|auth failed|no credentials|invalid api key/i;

const AGY_EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
const AGY_EFFORT_SUFFIX_RE = /^(.*)-(low|medium|high|xhigh|max)$/;
const AGY_SPINNER_RE = /^[\u2800-\u28FF\s]*Fetching available models/i;

const AGY_CAPABILITIES = buildCapabilities({
  chat: 'agy --mode plan --sandbox --settings toolPermission=strict (Q&A constraint)',
  plan: 'agy --mode plan --sandbox --settings toolPermission=request-review (read-only command & MCP allowlist, deny write_file(*))',
  ask: 'agy --sandbox --settings toolPermission=strict (fail-closed on mutations)',
  agent: 'agy --mode accept-edits --sandbox --settings toolPermission=proceed-in-sandbox',
  full: 'agy --dangerously-skip-permissions (unattended full execution)',
});

const AGY_PLAN_READONLY_ALLOW_RULES = [
  'command(git status)',
  'command(git diff)',
  'command(git log)',
  'command(git show)',
  'command(git rev-parse)',
  'command(git ls-files)',
  'command(git grep)',
  'command(git blame)',
  'command(git branch --show-current)',
  'command(git branch --list)',
  'command(git branch -a)',
  'command(git branch -r)',
  'command(rg)',
  'command(grep)',
  'command(ls)',
  'command(cat)',
  'command(head)',
  'command(tail)',
  'command(wc)',
  'command(pwd)',
  'command(echo)',
  'command(printenv)',
  'command(stat)',
  'command(file)',
  'command(tree)',
  'command(which)',
  'command(diff)',
  'command(sort)',
  'command(uniq)',
  'command(cut)',
  'command(true)',
  'mcp(agy-dart_fast/batch_search)',
  'mcp(agy-dart_fast/read_slices)',
  'mcp(agy-dart_context/ctx_search)',
  'mcp(agy-dart_context/ctx_stats)',
  'mcp(agy-dart_context/ctx_doctor)',
  'mcp(codegraph/codegraph_explore)',
  'mcp(lmemory/lmemory_ask)',
  'mcp(lmemory/lmemory_status)',
] as const;

// shortcut: agy -p evaluates command() rules by prefix and allows workspace writes via shell redirects; use useAcp: true or seatbeltProfile: "read_only" for strict write isolation.
const AGY_PLAN_DENY_RULES = [
  'write_file(*)',
  'command(git diff --output)',
  'command(rm)',
  'command(mv)',
  'command(cp)',
  'command(touch)',
  'command(tee)',
  'command(chmod)',
  'command(chown)',
  'command(git checkout)',
  'command(git reset)',
  'command(git clean)',
  'command(git commit)',
  'command(git push)',
  'mcp(agy-dart_fast/apply_edits)',
  'mcp(agy-dart_fast/run_checks)',
  'mcp(agy-dart_context/ctx_execute)',
  'mcp(agy-dart_context/ctx_batch)',
  'mcp(agy-dart_context/ctx_index)',
  'mcp(agy-dart_context/ctx_purge)',
  'mcp(lmemory/lmemory_note)',
  'mcp(lmemory/lmemory_correct)',
  'mcp(lmemory/lmemory_learn)',
  'mcp(lmemory/lmemory_skill)',
] as const;

const AGY_WRITE_TOOL_NAMES = new Set([
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'notebook_edit',
]);

const AGY_PLAN_BRAIN_ARTIFACT_RE =
  /(?:^|["'(])[^\n"']*[/\\]\.gemini[/\\]antigravity-cli[/\\]brain[/\\][^"'()\s]+/i;

function isPlanBrainArtifactWriteDenial(toolName: string, message: string): boolean {
  const isWriteTool = AGY_WRITE_TOOL_NAMES.has(toolName) || /\bwrite_file\b/i.test(message);
  return (
    isWriteTool &&
    AGY_PLAN_BRAIN_ARTIFACT_RE.test(message) &&
    AGY_DENIAL_PATTERN.test(message)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cleanDisplayName(raw: string): string {
  return raw.replace(/[\u200B-\u200D\uFEFF]/g, '').replace(/\s+/g, ' ').trim();
}

export function parseAgyModelsOutput(stdout: string): AgentModelOption[] {
  const cleaned = stripAnsi(stdout).replace(/[\u200B-\u200D\uFEFF]/g, '');
  const lines = cleaned.split('\n');

  interface AgyRow {
    id: string;
    displayName: string;
    baseId: string;
    effort: string;
  }

  const groups = new Map<string, AgyRow[]>();
  const groupOrder: string[] = [];

  for (const rawLine of lines) {
    const line = (rawLine.split('\r').pop() ?? '').trim();
    if (!line || AGY_SPINNER_RE.test(line) || /^(?:error|warning|usage|available):/i.test(line)) {
      continue;
    }
    const colMatch = /^([a-zA-Z0-9._-]+)(?:\t+|\s{2,})(.+)$/.exec(line);
    if (!colMatch) continue;
    const id = colMatch[1].trim();
    const displayName = cleanDisplayName(colMatch[2]);
    if (!id || /\s/.test(id)) continue;

    let baseId = id;
    let effort = 'default';
    const effortMatch = AGY_EFFORT_SUFFIX_RE.exec(id);
    if (effortMatch && effortMatch[1]) {
      baseId = effortMatch[1];
      effort = effortMatch[2];
    }

    let bucket = groups.get(baseId);
    if (!bucket) {
      bucket = [];
      groups.set(baseId, bucket);
      groupOrder.push(baseId);
    }
    if (!bucket.some((row) => row.id === id)) {
      bucket.push({ id, displayName, baseId, effort });
    }
  }

  const models: AgentModelOption[] = [];
  for (const baseId of groupOrder) {
    const rows = groups.get(baseId)!;
    if (rows.length === 1 && rows[0].effort === 'default') {
      const row = rows[0];
      models.push({
        id: row.id,
        label: row.displayName ? `${row.id} — ${row.displayName}` : row.id,
        provider: 'antigravity',
        reasoningEfforts: [],
        speedModes: [],
      });
      continue;
    }

    const variantModelIds: Record<string, string> = {};
    const effortSet = new Set<string>();
    for (const row of rows) {
      variantModelIds[`${row.effort}|standard`] = row.id;
      effortSet.add(row.effort);
    }

    const reasoningEfforts = AGY_EFFORT_ORDER.filter((e) => effortSet.has(e));
    const defaultRow = rows[0];
    const baseDisplay = cleanDisplayName(
      defaultRow.displayName.replace(/\s*\((?:Low|Medium|High|XHigh|Extra High|Max)\)\s*$/i, ''),
    );

    models.push({
      id: defaultRow.id,
      label: baseDisplay ? `${baseId} — ${baseDisplay}` : baseId,
      provider: 'antigravity',
      reasoningEfforts: [...reasoningEfforts],
      defaultReasoningEffort: defaultRow.effort,
      speedModes: [],
      variantModelIds,
    });
  }

  return models;
}

export function resolveAgyModelArgs(
  bot: Pick<BotConfig, 'model' | 'reasoningEffort'>,
): string[] {
  const model = bot.model?.trim();
  const effort = bot.reasoningEffort?.trim();

  if (!model) {
    return effort && effort !== 'default' ? ['--effort', effort] : [];
  }
  if (effort && effort !== 'default' && !model.endsWith(`-${effort}`)) {
    return ['--model', model, '--effort', effort];
  }
  return ['--model', model];
}

function sanitizeAgyExtraArgs(
  extraArgs: readonly string[] | undefined,
  mode: PermissionMode,
): string[] {
  if (!extraArgs || extraArgs.length === 0) return [];
  const blocked = mode === 'full' ? AGY_FULL_BLOCKED_FLAGS : AGY_NON_FULL_BLOCKED_FLAGS;
  const blockedShort = new Set(['p', 'i', 'c', 'r']);
  const preFiltered: string[] = [];

  for (let i = 0; i < extraArgs.length; i += 1) {
    const arg = extraArgs[i];
    if (arg.startsWith('--')) {
      preFiltered.push(arg);
      continue;
    }
    const match = /^-([a-zA-Z]+)(.*)$/.exec(arg);
    if (match) {
      const [, letters, rest] = match;
      const chars = [...letters];
      if (chars.some((ch) => blockedShort.has(ch))) {
        const takesValue = chars.some((ch) => ch === 'p' || ch === 'i' || ch === 'r');
        const next = extraArgs[i + 1];
        if (
          rest === '' &&
          takesValue &&
          next !== undefined &&
          !next.startsWith('-') &&
          !isBlockedFlagToken(next, blocked)
        ) {
          i += 1;
        }
        continue;
      }
    }
    preFiltered.push(arg);
  }

  return sanitizeExtraArgs(preFiltered, blocked, AGY_VALUE_FLAGS);
}

// agy CLI has no per-invocation dynamic MCP flag; router falls back to $ZEROGROK_PEER_CLI.
export const antigravityAdapter: AgentAdapter = {
  agent: 'antigravity',

  async checkHealth(runner = defaultCommandRunner): Promise<HealthStatus> {
    const binaryPath = resolveBinaryPath(['agy'], AGY_FALLBACK_PATHS);
    if (!binaryPath && isRealCommandRunner(runner)) {
      return {
        agent: 'antigravity',
        installed: false,
        authenticated: false,
        authDetail: 'agy binary not found in PATH or standard locations',
        capabilities: AGY_CAPABILITIES,
      };
    }

    const cmd = binaryPath ?? 'agy';
    const cwd = process.cwd();
    const versionRes = await runner({
      cmd,
      args: ['--version'],
      cwd,
      timeoutMs: 10_000,
    });

    if (versionRes.timedOut || versionRes.exitCode !== 0) {
      return {
        agent: 'antigravity',
        installed: false,
        ...(binaryPath ? { binaryPath } : {}),
        authenticated: false,
        authDetail:
          stripAnsi(versionRes.stderr || versionRes.stdout).trim() ||
          'agy --version failed',
        capabilities: AGY_CAPABILITIES,
      };
    }

    const version = stripAnsi(versionRes.stdout).trim().split(/\r?\n/)[0] || undefined;
    const modelsRes = await runner({
      cmd,
      args: ['models'],
      cwd,
      timeoutMs: 20_000,
    });

    const models = parseAgyModelsOutput(modelsRes.stdout);
    const combined = stripAnsi(`${modelsRes.stdout}\n${modelsRes.stderr}`).trim();
    const unauthenticated = AGY_AUTH_ERROR_PATTERN.test(combined);
    const authenticated = !modelsRes.timedOut && modelsRes.exitCode === 0 && !unauthenticated && models.length > 0;
    const authDetail = authenticated
      ? `Authenticated (${models.length} models available)`
      : cleanDisplayName(stripAnsi(modelsRes.stderr || modelsRes.stdout)) || 'agy authentication required';

    return {
      agent: 'antigravity',
      installed: true,
      binaryPath: binaryPath ?? cmd,
      ...(version ? { version } : {}),
      authenticated,
      authDetail,
      capabilities: AGY_CAPABILITIES,
    };
  },

  async discoverOptions(runner = defaultCommandRunner): Promise<AgentOptionsCatalog> {
    const binaryPath = resolveBinaryPath(['agy'], AGY_FALLBACK_PATHS);
    if (!binaryPath && isRealCommandRunner(runner)) {
      return {
        agent: 'antigravity',
        source: 'agy models',
        models: [],
        supportsContextWindow: false,
        contextNote: 'Antigravity CLI (agy) does not expose a selectable context tier flag.',
        supportsReasoningEffort: true,
        reasoningNote: 'Mapped to verified agy models effort variants or --effort <level>.',
        supportsSpeedMode: false,
        speedNote: 'Antigravity CLI (agy) does not expose a separate speed mode flag.',
        error: 'agy binary not found in PATH or standard locations',
      };
    }

    const cmd = binaryPath ?? 'agy';
    const res = await runner({
      cmd,
      args: ['models'],
      cwd: process.cwd(),
      timeoutMs: 20_000,
    });
    const models = parseAgyModelsOutput(res.stdout);
    const errText =
      res.timedOut || res.exitCode !== 0
        ? stripAnsi(res.stderr || res.stdout).trim() || `agy models failed (exit ${res.exitCode})`
        : undefined;

    return {
      agent: 'antigravity',
      source: 'agy models',
      models,
      ...(models[0] ? { defaultModel: models[0].id } : {}),
      supportsContextWindow: false,
      contextNote: 'Antigravity CLI (agy) does not expose a selectable context tier flag.',
      supportsReasoningEffort: true,
      reasoningNote: 'Mapped to verified agy models effort variants or --effort <level>.',
      supportsSpeedMode: false,
      speedNote: 'Antigravity CLI (agy) does not expose a separate speed mode flag.',
      ...(errText && models.length === 0 ? { error: errText } : {}),
    };
  },

  buildInvocation(bot: BotConfig, req: { task: string; cwd: string; context?: string; mcpBridge?: AdapterMcpBridgeSpec }): InvocationSpec {
    if (bot.useAcp === true) {
      return buildAcpInvocation(
        { ...bot, cliCommand: bot.cliCommand || resolveBinaryPath(['agy'], AGY_FALLBACK_PATHS) || 'agy' },
        req,
      );
    }
    const cmd = resolveBinaryPath(['agy'], AGY_FALLBACK_PATHS) ?? 'agy';
    const args: string[] = ['--output-format', 'stream-json'];

    let modePreamble: string | undefined;
    let enforcementNote: string;

    switch (bot.permissionMode) {
      case 'chat':
        args.push(
          '--mode',
          'plan',
          '--sandbox',
          '--settings',
          JSON.stringify({ toolPermission: 'strict', enableTerminalSandbox: true }),
        );
        modePreamble =
          'Chat mode: pure conversation / Q&A only. Do not modify files, run shell commands, or invoke mutating tools.';
        enforcementNote = 'agy:chat (--mode plan --sandbox --settings toolPermission=strict)';
        break;
      case 'plan':
        args.push(
          '--mode',
          'plan',
          '--sandbox',
          '--settings',
          JSON.stringify({
            toolPermission: 'request-review',
            enableTerminalSandbox: true,
            permissions: {
              allow: [...AGY_PLAN_READONLY_ALLOW_RULES],
              deny: [...AGY_PLAN_DENY_RULES],
            },
          }),
        );
        modePreamble =
          'Plan mode: read-only exploration and planning only. Do not edit files, create plan files, or run mutating commands. Use only built-in read-only tools, allowed read-only commands, and allowlisted read-only MCP tools; never call write/execute or unapproved MCP tools (if an MCP call is denied, fall back to built-in read_file / rg / git instead of aborting).';
        enforcementNote =
          'agy:plan (--mode plan --sandbox --settings toolPermission=request-review, read-only command & MCP allowlist, deny write_file(*))';
        break;
      case 'ask':
        args.push(
          '--sandbox',
          '--settings',
          JSON.stringify({ toolPermission: 'strict', enableTerminalSandbox: true }),
        );
        modePreamble =
          'Ask mode: read-only inspection is permitted, but any file write, edit, or shell execution requires explicit user approval.';
        enforcementNote = 'agy:ask (--sandbox --settings toolPermission=strict, fail-closed)';
        break;
      case 'agent':
        args.push(
          '--mode',
          'accept-edits',
          '--sandbox',
          '--settings',
          JSON.stringify({ toolPermission: 'proceed-in-sandbox', enableTerminalSandbox: true }),
        );
        enforcementNote = 'agy:agent (--mode accept-edits --sandbox --settings toolPermission=proceed-in-sandbox)';
        break;
      case 'full':
        args.push('--dangerously-skip-permissions');
        enforcementNote = 'agy:full (--dangerously-skip-permissions)';
        break;
    }

    args.push(...resolveAgyModelArgs(bot));

    const extra = sanitizeAgyExtraArgs(bot.extraArgs, bot.permissionMode);
    if (extra.length > 0) {
      args.push(...extra);
    }

    const prompt = buildPrompt(req.task, bot.systemPrompt, req.context, modePreamble);
    args.push('-p', prompt);

    return {
      cmd,
      args,
      cwd: req.cwd,
      env: { ZEROGROK_CHILD_RUN: '1' },
      enforcementNote,
    };
  },

  buildResumeInvocation(
    bot: BotConfig,
    req: { task: string; cwd: string; context?: string; sessionId: string; mcpBridge?: AdapterMcpBridgeSpec },
  ): InvocationSpec {
    if (bot.useAcp === true) {
      return buildAcpInvocation(
        { ...bot, cliCommand: bot.cliCommand || resolveBinaryPath(['agy'], AGY_FALLBACK_PATHS) || 'agy' },
        req,
      );
    }
    return this.buildInvocation(bot, req);
  },

  async execute(
    bot: BotConfig,
    req: ExecuteRequest,
    runner = defaultCommandRunner,
  ): Promise<ExecuteResult> {
    if (bot.useAcp === true) {
      return acpAdapter.execute(
        { ...bot, cliCommand: bot.cliCommand || resolveBinaryPath(['agy'], AGY_FALLBACK_PATHS) || 'agy' },
        req,
        runner,
      );
    }
    const inv = this.buildInvocation(bot, req);
    const commandPreview = formatCommandPreview(inv.cmd, inv.args);

    let res;
    try {
      res = await runner({
        cmd: inv.cmd,
        args: inv.args,
        cwd: inv.cwd,
        env: inv.env,
        stdin: inv.stdin,
        timeoutMs: bot.timeoutMs,
        signal: req.signal,
      });
    } finally {
      await inv.cleanup?.();
    }

    const { events, nonJsonLines } = splitJsonLines(res.stdout);
    const deltas: string[] = [];
    const errorDetails: string[] = [];
    const topErrors: string[] = [];
    const deniedActions: string[] = [];
    const toolDenialErrors: Array<{ toolName: string; message: string }> = [];
    let resultText: string | undefined;
    let resultStatus: string | undefined;
    let resultError: string | undefined;

    for (const event of events) {
      if (event.event === 'step_update' && isRecord(event.step_update)) {
        const su = event.step_update;
        if (su.step_type === 'agent_response' && typeof su.text_delta === 'string') {
          deltas.push(su.text_delta);
        } else if (
          su.step_type === 'tool' &&
          isRecord(su.tool_info) &&
          isRecord(su.tool_info.error) &&
          typeof su.tool_info.error.message === 'string' &&
          su.tool_info.error.message.trim()
        ) {
          const toolErrMsg = su.tool_info.error.message.trim();
          const toolName =
            (typeof su.tool_name === 'string' && su.tool_name.trim()) ||
            (typeof su.tool_info.name === 'string' && su.tool_info.name.trim()) ||
            '';
          errorDetails.push(toolErrMsg);
          if (AGY_DENIAL_PATTERN.test(toolErrMsg)) {
            toolDenialErrors.push({ toolName, message: toolErrMsg });
          }
        }
      } else if (event.event === 'result' && isRecord(event.result)) {
        const r = event.result;
        if (typeof r.response === 'string' && r.response.trim()) {
          resultText = r.response;
        }
        if (typeof r.status === 'string' && r.status.trim()) {
          resultStatus = r.status.trim().toUpperCase();
        }
        if (typeof r.error === 'string' && r.error.trim()) {
          resultError = r.error.trim();
          errorDetails.push(resultError);
        }
        if (Array.isArray(r.denied_actions)) {
          for (const item of r.denied_actions) {
            if (!isRecord(item)) continue;
            const action = typeof item.action === 'string' ? item.action.trim() : '';
            const display = typeof item.display_name === 'string' ? item.display_name.trim() : '';
            if (action || display) {
              deniedActions.push(display && action ? `${action} (${display})` : action || display);
            }
          }
        }
      } else if (event.event === 'error') {
        const msg =
          (typeof event.message === 'string' && event.message) ||
          (isRecord(event.error) && typeof event.error.message === 'string' && event.error.message) ||
          '';
        if (msg.trim()) {
          topErrors.push(msg.trim());
          errorDetails.push(msg.trim());
        }
      }
    }

    const deltaText = deltas.join('');
    const outputCandidate =
      (resultText && resultText.trim() ? resultText : undefined) ??
      (deltaText.trim() ? deltaText : undefined) ??
      (nonJsonLines.join('\n') || res.stderr.trim());

    const deniedSummary =
      deniedActions.length > 0 ? `Denied actions: ${deniedActions.join(', ')}` : '';
    const combinedFailureText = [
      deniedSummary,
      ...errorDetails,
      res.stderr.trim(),
    ]
      .filter(Boolean)
      .join('\n');

    const isPlanOrChat = bot.permissionMode === 'plan' || bot.permissionMode === 'chat';
    const isGuardedMode = bot.permissionMode === 'ask' || isPlanOrChat;
    const hasResultError =
      resultStatus !== undefined && resultStatus !== 'SUCCESS' && resultStatus !== 'OK';
    const hasNonBrainToolDenial = toolDenialErrors.some(
      (e) => !isPlanBrainArtifactWriteDenial(e.toolName, e.message),
    );
    const hasStderrOrResultDenial = AGY_DENIAL_PATTERN.test(
      [resultError, ...topErrors, res.stderr.trim()].filter(Boolean).join('\n'),
    );
    const recoveredPlanArtifactDenial =
      isPlanOrChat &&
      deniedActions.length === 0 &&
      res.exitCode === 0 &&
      !hasResultError &&
      topErrors.length === 0 &&
      !resultError &&
      Boolean(resultText && resultText.trim()) &&
      toolDenialErrors.length > 0 &&
      !hasNonBrainToolDenial &&
      !hasStderrOrResultDenial;
    const hasError = res.exitCode !== 0 || hasResultError || errorDetails.length > 0;
    const isDenied =
      deniedActions.length > 0 ||
      (isGuardedMode &&
        !recoveredPlanArtifactDenial &&
        hasError &&
        AGY_DENIAL_PATTERN.test(combinedFailureText));

    let status: ExecuteResult['status'];
    if (res.timedOut) {
      status = 'timeout';
    } else if (req.signal?.aborted) {
      status = 'cancelled';
    } else if (isDenied) {
      status = 'denied';
    } else if (res.exitCode !== 0 || hasResultError || topErrors.length > 0) {
      status = 'failed';
    } else {
      status = 'completed';
    }

    let output = outputCandidate;
    if ((status === 'failed' || status === 'denied') && combinedFailureText && !output.includes(combinedFailureText)) {
      output = [output, combinedFailureText].filter(Boolean).join('\n\n');
    }

    return {
      status,
      output: output.trim(),
      stderr: res.stderr,
      exitCode: res.exitCode,
      commandPreview,
      enforcementNote: inv.enforcementNote,
      eventsCount: events.length,
    };
  },
};
