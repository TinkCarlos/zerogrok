import os from 'node:os';
import path from 'node:path';
import type { AdapterRegistry } from '../adapters/index.ts';
import {
  createDefaultCommandRunnerWithEnv,
  defaultCommandRunner,
  runWithBinarySearchPath,
  stripAnsi,
  type CommandResult,
  type CommandRunner,
} from '../adapters/interface.ts';
import {
  ONBOARDING_TOOLS,
  type BotConfig,
  type HealthStatus,
  type OnboardingStatus,
  type OnboardingToolId,
  type OnboardingToolState,
} from '../shared/types.ts';
import type { BotStore } from '../store/bot-store.ts';

const DEFAULT_INSTALL_TIMEOUT_MS = 300_000;
const MAX_LOG_TAIL_CHARS = 320;

export interface OnboardingToolSpec {
  tool: OnboardingToolId;
  label: string;
  cliName: string;
  defaultBotId: string;
  defaultBotName: string;
  routingPrompt: string;
  loginHint: string;
  installCommandPreview: string;
  buildInstallCommand: (platform: NodeJS.Platform) => { cmd: string; args: string[] };
}

export type OnboardingInstallRunner = (spec: {
  tool: OnboardingToolId;
  cmd: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs: number;
  signal: AbortSignal;
  onOutput: (chunk: string) => void;
}) => Promise<CommandResult>;

export interface ToolOnboardingManagerOptions {
  store: BotStore;
  registry: AdapterRegistry;
  runner?: CommandRunner;
  installer?: OnboardingInstallRunner;
  installTimeoutMs?: number;
  platform?: NodeJS.Platform;
  onBotsChanged?: () => void;
}

function npmBinaryFor(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'npm.cmd' : 'npm';
}

export const ONBOARDING_TOOL_SPECS: Record<OnboardingToolId, OnboardingToolSpec> = {
  claude: {
    tool: 'claude',
    label: 'Claude Code',
    cliName: 'claude',
    defaultBotId: 'claude-code',
    defaultBotName: 'Claude Code',
    routingPrompt:
      'Use Claude Code for complex repository analysis, multi-file engineering, refactoring, and code review.',
    loginHint: 'claude',
    installCommandPreview:
      process.platform === 'win32'
        ? 'irm https://claude.ai/install.ps1 | iex'
        : 'curl -fsSL https://claude.ai/install.sh | bash',
    buildInstallCommand: (platform) =>
      platform === 'win32'
        ? {
            cmd: 'powershell',
            args: ['-NoProfile', '-Command', 'irm https://claude.ai/install.ps1 | iex'],
          }
        : {
            cmd: 'bash',
            args: ['-c', 'curl -fsSL https://claude.ai/install.sh | bash'],
          },
  },
  codex: {
    tool: 'codex',
    label: 'Codex',
    cliName: 'codex',
    defaultBotId: 'codex',
    defaultBotName: 'Codex',
    routingPrompt:
      'Use Codex for backend implementation, targeted bug fixes, test writing, and codebase changes.',
    loginHint: 'codex login',
    installCommandPreview: 'npm install -g @openai/codex',
    buildInstallCommand: (platform) => ({
      cmd: npmBinaryFor(platform),
      args: ['install', '-g', '@openai/codex'],
    }),
  },
  opencode: {
    tool: 'opencode',
    label: 'OpenCode',
    cliName: 'opencode',
    defaultBotId: 'opencode',
    defaultBotName: 'OpenCode',
    routingPrompt:
      'Use OpenCode for multi-provider coding tasks, fast repo exploration, and iterative edits.',
    loginHint: 'opencode auth login',
    installCommandPreview:
      process.platform === 'win32'
        ? 'npm install -g opencode-ai'
        : 'curl -fsSL https://opencode.ai/install | bash',
    buildInstallCommand: (platform) =>
      platform === 'win32'
        ? {
            cmd: npmBinaryFor(platform),
            args: ['install', '-g', 'opencode-ai'],
          }
        : {
            cmd: 'bash',
            args: ['-c', 'curl -fsSL https://opencode.ai/install | bash'],
          },
  },
  pi: {
    tool: 'pi',
    label: 'Pi',
    cliName: 'pi',
    defaultBotId: 'pi',
    defaultBotName: 'Pi',
    routingPrompt:
      'Use Pi for lightweight coding, scripting, fast Q&A, and multi-model agent execution.',
    loginHint: 'pi',
    installCommandPreview: 'npm install -g @earendil-works/pi-coding-agent',
    buildInstallCommand: (platform) => ({
      cmd: npmBinaryFor(platform),
      args: ['install', '-g', '@earendil-works/pi-coding-agent'],
    }),
  },
  cursor: {
    tool: 'cursor',
    label: 'Cursor',
    cliName: 'cursor-agent',
    defaultBotId: 'cursor',
    defaultBotName: 'Cursor',
    routingPrompt:
      'Use Cursor Agent for workspace-aware code editing, refactoring, and UI/feature tasks.',
    loginHint: 'cursor-agent login',
    installCommandPreview:
      process.platform === 'win32'
        ? "irm 'https://cursor.com/install?win32=true' | iex"
        : 'curl -fsSL https://cursor.com/install | bash',
    buildInstallCommand: (platform) =>
      platform === 'win32'
        ? {
            cmd: 'powershell',
            args: ['-NoProfile', '-Command', "irm 'https://cursor.com/install?win32=true' | iex"],
          }
        : {
            cmd: 'bash',
            args: ['-c', 'curl -fsSL https://cursor.com/install | bash'],
          },
  },
};

function buildEnrichedPath(basePath = process.env.PATH ?? ''): string {
  const disableFallbacks = process.env.AGENT_BOTS_DISABLE_FALLBACK_PATHS;
  if (disableFallbacks === '1' || disableFallbacks === 'true') {
    return basePath;
  }
  const parts = basePath.split(path.delimiter).filter(Boolean);
  const home = os.homedir();
  const candidates = [
    path.join(home, '.local', 'bin'),
    path.join(home, '.npm-global', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
  ];
  for (const dir of candidates) {
    if (!parts.includes(dir)) parts.push(dir);
  }
  return parts.join(path.delimiter);
}

function summarizeLogTail(raw: string): string | undefined {
  const clean = stripAnsi(raw).replace(/\r\n/g, '\n').replace(/\s+/g, ' ').trim();
  if (!clean) return undefined;
  return clean.length <= MAX_LOG_TAIL_CHARS ? clean : `…${clean.slice(-(MAX_LOG_TAIL_CHARS - 1))}`;
}

const defaultInstallRunner: OnboardingInstallRunner = (spec) =>
  defaultCommandRunner({
    cmd: spec.cmd,
    args: spec.args,
    cwd: spec.cwd,
    env: spec.env,
    timeoutMs: spec.timeoutMs,
    signal: spec.signal,
    onStdout: spec.onOutput,
    onStderr: spec.onOutput,
  });

export class ToolOnboardingManager {
  private readonly store: BotStore;
  private readonly registry: AdapterRegistry;
  private readonly runner?: CommandRunner;
  private readonly installer: OnboardingInstallRunner;
  private readonly installTimeoutMs: number;
  private readonly platform: NodeJS.Platform;
  private readonly onBotsChanged?: () => void;

  private readonly toolStates = new Map<OnboardingToolId, OnboardingToolState>();
  private readonly installQueue: OnboardingToolId[] = [];
  private scanInFlight?: Promise<OnboardingStatus>;
  private installWorker?: Promise<void>;
  private activeInstallAbort?: AbortController;
  private scanning = false;
  private lastScannedAt?: string;
  private disposed = false;

  constructor(options: ToolOnboardingManagerOptions) {
    this.store = options.store;
    this.registry = options.registry;
    this.runner = options.runner;
    this.installer = options.installer ?? defaultInstallRunner;
    this.installTimeoutMs = options.installTimeoutMs ?? DEFAULT_INSTALL_TIMEOUT_MS;
    this.platform = options.platform ?? process.platform;
    this.onBotsChanged = options.onBotsChanged;

    for (const tool of ONBOARDING_TOOLS) {
      const spec = ONBOARDING_TOOL_SPECS[tool];
      const cmdSpec = spec.buildInstallCommand(this.platform);
      this.toolStates.set(tool, {
        tool,
        label: spec.label,
        cliName: spec.cliName,
        installed: false,
        authenticated: false,
        loginHint: spec.loginHint,
        installCommandPreview:
          this.platform === options.platform && options.platform !== undefined
            ? [cmdSpec.cmd, ...cmdSpec.args].join(' ')
            : spec.installCommandPreview,
        installPhase: 'idle',
      });
    }
  }

  getStatus(): OnboardingStatus {
    const settings = this.store.getPluginSettings();
    const dismissed = Boolean(settings.onboardingDismissed);
    const completedAt = settings.onboardingCompletedAt;
    const tools = ONBOARDING_TOOLS.map((tool) => ({ ...this.toolStates.get(tool)! }));
    const activeInstalls = tools.filter(
      (t) => t.installPhase === 'queued' || t.installPhase === 'installing' || t.installPhase === 'verifying',
    ).length;
    const hasPendingIssues = tools.some(
      (t) => !t.installed || !t.authenticated || t.botCreated === true || t.installPhase !== 'idle',
    );
    const firstRunPending =
      !dismissed && (this.scanning || activeInstalls > 0 || !completedAt || hasPendingIssues);

    return {
      firstRunPending,
      dismissed,
      ...(completedAt ? { completedAt } : {}),
      scanning: this.scanning,
      ...(this.lastScannedAt ? { lastScannedAt: this.lastScannedAt } : {}),
      activeInstalls,
      tools,
    };
  }

  async runAutoDetectIfNeeded(): Promise<OnboardingStatus> {
    if (this.disposed) return this.getStatus();
    const settings = this.store.getPluginSettings();
    if (settings.settingsError) {
      return this.getStatus();
    }

    if (settings.onboardingCompletedAt) {
      const existingBots = await this.store.listBots();
      this.syncBots(existingBots);
      return this.getStatus();
    }

    // Mark scanning before awaiting store I/O so immediate manager snapshots start polling cleanly.
    this.scanning = true;
    try {
      const existingBots = await this.store.listBots();
      // Existing users with pre-configured bots are silently marked onboarded without altering bots.
      if (existingBots.length > 0) {
        this.syncBots(existingBots);
        await this.store.updatePluginSettings({
          onboardingCompletedAt: new Date().toISOString(),
          onboardingDismissed: true,
        });
        this.scanning = false;
        return this.getStatus();
      }
      if (this.disposed) {
        this.scanning = false;
        return this.getStatus();
      }
      return await this.detectAndAutoWire({ autoWire: true, markFirstRunCompleted: true });
    } catch (err) {
      this.scanning = false;
      throw err;
    } finally {
      if (this.disposed) this.scanning = false;
    }
  }

  async detectAndAutoWire(opts: {
    autoWire?: boolean;
    markFirstRunCompleted?: boolean;
    undismiss?: boolean;
  } = {}): Promise<OnboardingStatus> {
    if (this.disposed) return this.getStatus();
    if (this.scanInFlight) return this.scanInFlight;

    const autoWire = opts.autoWire ?? true;
    const scanStartedAt = new Date().toISOString();
    this.scanning = true;
    const task = (async () => {
      try {
        const healthList = await Promise.all(
          ONBOARDING_TOOLS.map(async (tool) => {
            const adapter = this.registry.get(tool);
            if (!adapter) {
              return {
                agent: tool,
                installed: false,
                authenticated: false,
                authDetail: `Adapter "${tool}" not registered`,
                capabilities: {} as HealthStatus['capabilities'],
              } satisfies HealthStatus;
            }
            try {
              return await this.runHealthCheckWithEnrichedPath(adapter);
            } catch (err) {
              return {
                agent: tool,
                installed: false,
                authenticated: false,
                authDetail: err instanceof Error ? err.message : String(err),
                capabilities: {} as HealthStatus['capabilities'],
              } satisfies HealthStatus;
            }
          }),
        );

        let botsChanged = false;
        let bots = await this.store.listBots();

        for (const health of healthList) {
          if (this.disposed) break;
          const tool = health.agent as OnboardingToolId;
          const prev = this.toolStates.get(tool)!;
          if (
            !health.installed &&
            prev.installPhase === 'installed' &&
            prev.installed &&
            prev.finishedAt &&
            prev.finishedAt >= scanStartedAt
          ) {
            continue;
          }
          const inFlightInstall =
            prev.installPhase === 'queued' ||
            prev.installPhase === 'installing' ||
            prev.installPhase === 'verifying';

          let botLink: { botId: string; botCreated: boolean; botEnabled: boolean } | undefined;
          if (health.installed && autoWire) {
            botLink = await this.ensureAutoWiredBot(tool, health, bots);
            if (botLink.botCreated) {
              botsChanged = true;
              bots = await this.store.listBots();
            }
          } else {
            const existing = bots.find((b) => b.agent === tool);
            if (existing) {
              botLink = { botId: existing.id, botCreated: false, botEnabled: existing.enabled };
            }
          }

          this.toolStates.set(tool, {
            ...prev,
            installed: health.installed,
            authenticated: health.authenticated,
            binaryPath: health.binaryPath,
            version: health.version,
            authDetail: health.authDetail,
            ...(botLink
              ? {
                  botId: botLink.botId,
                  botCreated: prev.botCreated || botLink.botCreated,
                  botEnabled: botLink.botEnabled,
                }
              : {}),
            ...(inFlightInstall
              ? {}
              : health.installed
                ? { installError: undefined }
                : {}),
          });
        }

        this.lastScannedAt = new Date().toISOString();
        const settings = this.store.getPluginSettings();
        if (!settings.settingsError && (opts.markFirstRunCompleted || opts.undismiss)) {
          const patch: { onboardingCompletedAt?: string; onboardingDismissed?: boolean } = {};
          if (opts.markFirstRunCompleted && !settings.onboardingCompletedAt) {
            patch.onboardingCompletedAt = this.lastScannedAt;
          }
          if (opts.undismiss) {
            patch.onboardingDismissed = false;
          } else if (opts.markFirstRunCompleted && settings.onboardingDismissed === undefined) {
            patch.onboardingDismissed = false;
          }
          if (Object.keys(patch).length > 0) {
            await this.store.updatePluginSettings(patch);
          }
        }
        if (botsChanged) {
          this.onBotsChanged?.();
        }
      } finally {
        this.scanning = false;
        this.scanInFlight = undefined;
      }
      return this.getStatus();
    })();

    this.scanInFlight = task;
    return task;
  }

  startInstall(tools: readonly OnboardingToolId[]): {
    onboarding: OnboardingStatus;
    acceptedTools: OnboardingToolId[];
    skippedTools: Array<{ tool: OnboardingToolId; reason: string }>;
  } {
    if (this.disposed) {
      return {
        onboarding: this.getStatus(),
        acceptedTools: [],
        skippedTools: tools.map((tool) => ({ tool, reason: 'Onboarding manager disposed' })),
      };
    }
    const acceptedTools: OnboardingToolId[] = [];
    const skippedTools: Array<{ tool: OnboardingToolId; reason: string }> = [];
    const seen = new Set<OnboardingToolId>();

    for (const tool of tools) {
      if (seen.has(tool)) continue;
      seen.add(tool);
      const state = this.toolStates.get(tool);
      if (!state) {
        skippedTools.push({ tool, reason: 'Unsupported onboarding tool' });
        continue;
      }
      if (state.installed) {
        skippedTools.push({ tool, reason: 'Already installed' });
        continue;
      }
      if (
        state.installPhase === 'queued' ||
        state.installPhase === 'installing' ||
        state.installPhase === 'verifying'
      ) {
        skippedTools.push({ tool, reason: `Install already ${state.installPhase}` });
        continue;
      }

      this.toolStates.set(tool, {
        ...state,
        installPhase: 'queued',
        installError: undefined,
        installLogTail: undefined,
        startedAt: undefined,
        finishedAt: undefined,
      });
      this.installQueue.push(tool);
      acceptedTools.push(tool);
    }

    if (acceptedTools.length > 0 && !this.disposed) {
      this.ensureInstallWorker();
    }

    return {
      onboarding: this.getStatus(),
      acceptedTools,
      skippedTools,
    };
  }

  async setDismissed(dismissed = true): Promise<OnboardingStatus> {
    const settings = this.store.getPluginSettings();
    if (!settings.settingsError) {
      await this.store.updatePluginSettings({
        onboardingDismissed: dismissed,
        ...(settings.onboardingCompletedAt ? {} : { onboardingCompletedAt: new Date().toISOString() }),
      });
    }
    return this.getStatus();
  }

  async waitForIdle(): Promise<void> {
    await this.scanInFlight?.catch(() => {});
    await this.installWorker?.catch(() => {});
  }

  dispose(): void {
    this.disposed = true;
    this.installQueue.length = 0;
    this.activeInstallAbort?.abort();
    this.activeInstallAbort = undefined;
  }

  syncBots(bots: readonly BotConfig[]): void {
    for (const tool of ONBOARDING_TOOLS) {
      const existing = bots.find((b) => b.agent === tool);
      const cur = this.toolStates.get(tool)!;
      if (existing) {
        this.toolStates.set(tool, {
          ...cur,
          installed: cur.installed || true,
          authenticated: cur.authenticated || existing.enabled,
          botId: existing.id,
          botEnabled: existing.enabled,
        });
      } else if (cur.botId !== undefined || cur.botCreated || cur.botEnabled !== undefined) {
        const next = { ...cur };
        delete next.botId;
        delete next.botCreated;
        delete next.botEnabled;
        this.toolStates.set(tool, next);
      }
    }
  }

  private async runHealthCheckWithEnrichedPath(adapter: {
    checkHealth: (runner?: CommandRunner) => Promise<HealthStatus>;
  }): Promise<HealthStatus> {
    if (this.runner) {
      return adapter.checkHealth(this.runner);
    }
    const enrichedPath = buildEnrichedPath(process.env.PATH ?? '');
    return runWithBinarySearchPath(enrichedPath, () =>
      adapter.checkHealth(createDefaultCommandRunnerWithEnv({ PATH: enrichedPath })),
    );
  }

  private async ensureAutoWiredBot(
    tool: OnboardingToolId,
    health: HealthStatus,
    currentBots?: readonly BotConfig[],
  ): Promise<{ botId: string; botCreated: boolean; botEnabled: boolean }> {
    const bots = currentBots ?? (await this.store.listBots());
    const existing = bots.find((b) => b.agent === tool);
    if (existing) {
      return { botId: existing.id, botCreated: false, botEnabled: existing.enabled };
    }

    const spec = ONBOARDING_TOOL_SPECS[tool];
    const usedIds = new Set(bots.map((b) => b.id));
    const usedNames = new Set(bots.map((b) => b.name.toLowerCase()));

    let candidateId = spec.defaultBotId;
    if (usedIds.has(candidateId)) {
      let idx = 2;
      while (usedIds.has(`${spec.defaultBotId}-${idx}`)) idx += 1;
      candidateId = `${spec.defaultBotId}-${idx}`;
    }

    let candidateName = spec.defaultBotName;
    if (usedNames.has(candidateName.toLowerCase())) {
      let idx = 2;
      while (usedNames.has(`${spec.defaultBotName} ${idx}`.toLowerCase())) idx += 1;
      candidateName = `${spec.defaultBotName} ${idx}`;
    }

    const created = await this.store.createBot({
      id: candidateId,
      name: candidateName,
      agent: tool,
      permissionMode: 'agent',
      routingPrompt: spec.routingPrompt,
      enabled: Boolean(health.authenticated),
    });

    return { botId: created.id, botCreated: true, botEnabled: created.enabled };
  }

  private ensureInstallWorker(): void {
    if (this.installWorker) return;
    this.installWorker = this.drainInstallQueue().finally(() => {
      this.installWorker = undefined;
      if (!this.disposed && this.installQueue.length > 0) {
        this.ensureInstallWorker();
      }
    });
  }

  private async drainInstallQueue(): Promise<void> {
    while (!this.disposed && this.installQueue.length > 0) {
      const tool = this.installQueue.shift()!;
      const spec = ONBOARDING_TOOL_SPECS[tool];
      const current = this.toolStates.get(tool);
      if (!spec || !current || current.installed) continue;

      const controller = new AbortController();
      this.activeInstallAbort = controller;
      const startedAt = new Date().toISOString();
      let rawOutput = '';

      this.toolStates.set(tool, {
        ...current,
        installPhase: 'installing',
        installError: undefined,
        installLogTail: undefined,
        startedAt,
        finishedAt: undefined,
      });

      const cmdSpec = spec.buildInstallCommand(this.platform);
      const installEnv: Record<string, string> = {
        PATH: buildEnrichedPath(process.env.PATH ?? ''),
      };

      try {
        const res = await this.installer({
          tool,
          cmd: cmdSpec.cmd,
          args: cmdSpec.args,
          cwd: os.homedir(),
          env: installEnv,
          timeoutMs: this.installTimeoutMs,
          signal: controller.signal,
          onOutput: (chunk) => {
            rawOutput = (rawOutput + chunk).slice(-4_096);
            const tail = summarizeLogTail(rawOutput);
            const liveState = this.toolStates.get(tool);
            if (liveState && liveState.installPhase === 'installing' && tail) {
              this.toolStates.set(tool, { ...liveState, installLogTail: tail });
            }
          },
        });

        if (this.disposed || controller.signal.aborted) {
          break;
        }

        const finalTail = summarizeLogTail(rawOutput || `${res.stdout}\n${res.stderr}`);
        if (res.timedOut) {
          this.toolStates.set(tool, {
            ...this.toolStates.get(tool)!,
            installPhase: 'failed',
            installError: `Installation timed out after ${Math.round(this.installTimeoutMs / 1000)}s.`,
            ...(finalTail ? { installLogTail: finalTail } : {}),
            finishedAt: new Date().toISOString(),
          });
          continue;
        }
        if (res.exitCode !== 0) {
          const errDetail =
            summarizeLogTail(res.stderr || res.stdout) ||
            `Installer exited with code ${res.exitCode ?? 'null'}.`;
          this.toolStates.set(tool, {
            ...this.toolStates.get(tool)!,
            installPhase: 'failed',
            installError: errDetail,
            ...(finalTail ? { installLogTail: finalTail } : {}),
            finishedAt: new Date().toISOString(),
          });
          continue;
        }

        this.toolStates.set(tool, {
          ...this.toolStates.get(tool)!,
          installPhase: 'verifying',
          ...(finalTail ? { installLogTail: finalTail } : {}),
        });

        const adapter = this.registry.get(tool);
        if (!adapter) {
          this.toolStates.set(tool, {
            ...this.toolStates.get(tool)!,
            installPhase: 'failed',
            installError: `Adapter "${tool}" is not registered.`,
            finishedAt: new Date().toISOString(),
          });
          continue;
        }

        const health = await this.runHealthCheckWithEnrichedPath(adapter);
        if (!health.installed) {
          this.toolStates.set(tool, {
            ...this.toolStates.get(tool)!,
            installed: false,
            authenticated: false,
            authDetail: health.authDetail,
            installPhase: 'failed',
            installError: `Install completed, but ${spec.cliName} was not detected on PATH.`,
            finishedAt: new Date().toISOString(),
          });
          continue;
        }

        const botLink = await this.ensureAutoWiredBot(tool, health);
        this.toolStates.set(tool, {
          ...this.toolStates.get(tool)!,
          installed: true,
          authenticated: health.authenticated,
          binaryPath: health.binaryPath,
          version: health.version,
          authDetail: health.authDetail,
          botId: botLink.botId,
          botCreated: botLink.botCreated,
          botEnabled: botLink.botEnabled,
          installPhase: 'installed',
          installError: undefined,
          finishedAt: new Date().toISOString(),
        });
        this.onBotsChanged?.();
      } catch (err) {
        if (this.disposed || controller.signal.aborted) {
          break;
        }
        this.toolStates.set(tool, {
          ...this.toolStates.get(tool)!,
          installPhase: 'failed',
          installError: err instanceof Error ? err.message : String(err),
          finishedAt: new Date().toISOString(),
        });
      } finally {
        if (this.activeInstallAbort === controller) {
          this.activeInstallAbort = undefined;
        }
      }
    }
  }
}
