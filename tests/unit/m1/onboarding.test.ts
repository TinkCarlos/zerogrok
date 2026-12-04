import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { claudeAdapter } from '../../../src/adapters/claude.ts';
import { AdapterRegistry } from '../../../src/adapters/index.ts';
import {
  buildCapabilities,
  createDefaultCommandRunnerWithEnv,
  defaultCommandRunner,
  isRealCommandRunner,
  runWithBinarySearchPath,
  type AgentAdapter,
} from '../../../src/adapters/interface.ts';
import { ToolOnboardingManager } from '../../../src/mcp/onboarding.ts';
import { createBotMcpServer } from '../../../src/mcp/server.ts';
import { ONBOARDING_TOOLS, type OnboardingStatus, type OnboardingToolId } from '../../../src/shared/types.ts';
import { BotStore } from '../../../src/store/bot-store.ts';

function makeMockAdapter(
  tool: OnboardingToolId,
  stateMap: Map<OnboardingToolId, { installed: boolean; authenticated: boolean; version?: string }>,
): AgentAdapter {
  const caps = buildCapabilities({
    chat: 'chat',
    plan: 'plan',
    ask: 'ask',
    agent: 'agent',
    full: 'full',
  });
  return {
    agent: tool,
    async checkHealth() {
      const st = stateMap.get(tool) ?? { installed: false, authenticated: false };
      return {
        agent: tool,
        installed: st.installed,
        authenticated: st.authenticated,
        ...(st.installed ? { binaryPath: `/mock/bin/${tool}`, version: st.version ?? '1.0.0' } : {}),
        authDetail: st.installed
          ? st.authenticated
            ? 'Logged in'
            : 'Not logged in'
          : `${tool} not found`,
        capabilities: caps,
      };
    },
    buildInvocation(_bot, req) {
      return { cmd: tool, args: [], cwd: req.cwd, enforcementNote: `${tool}:agent` };
    },
    async execute() {
      return {
        status: 'completed',
        output: 'ok',
        stderr: '',
        exitCode: 0,
        commandPreview: tool,
        enforcementNote: `${tool}:agent`,
      };
    },
  };
}

function makeRegistry(stateMap: Map<OnboardingToolId, { installed: boolean; authenticated: boolean; version?: string }>): AdapterRegistry {
  const registry = new AdapterRegistry();
  for (const tool of ONBOARDING_TOOLS) {
    registry.register(makeMockAdapter(tool, stateMap));
  }
  return registry;
}

describe('First-Run Tool Onboarding Manager & MCP Integration', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'zg-onboarding-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('auto-detects on first run: enables authenticated bots, pauses unauthenticated ones, and skips missing', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    const stateMap = new Map<OnboardingToolId, { installed: boolean; authenticated: boolean }>([
      ['claude', { installed: true, authenticated: true }],
      ['codex', { installed: true, authenticated: false }],
      ['opencode', { installed: false, authenticated: false }],
      ['pi', { installed: true, authenticated: true }],
      ['cursor', { installed: false, authenticated: false }],
    ]);

    const manager = new ToolOnboardingManager({
      store,
      registry: makeRegistry(stateMap),
    });

    const status = await manager.runAutoDetectIfNeeded();
    assert.equal(status.firstRunPending, true);
    assert.equal(status.dismissed, false);
    assert.ok(status.completedAt);

    const bots = await store.listBots();
    assert.equal(bots.length, 3);

    const claudeBot = bots.find((b) => b.agent === 'claude');
    const codexBot = bots.find((b) => b.agent === 'codex');
    const piBot = bots.find((b) => b.agent === 'pi');
    assert.equal(claudeBot?.enabled, true);
    assert.equal(codexBot?.enabled, false);
    assert.equal(piBot?.enabled, true);

    const settings = store.getPluginSettings();
    assert.ok(settings.onboardingCompletedAt);
    assert.equal(settings.onboardingDismissed, false);
    manager.dispose();
  });

  it('is idempotent on repeat starts and skips auto-wiring when user already has bots', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    await store.createBot({
      id: 'my-custom-codex',
      name: 'My Custom Codex',
      agent: 'codex',
      permissionMode: 'plan',
      routingPrompt: 'Custom user prompt',
      enabled: false,
    });

    let checkCalls = 0;
    const stateMap = new Map<OnboardingToolId, { installed: boolean; authenticated: boolean }>([
      ['claude', { installed: true, authenticated: true }],
      ['codex', { installed: true, authenticated: true }],
      ['opencode', { installed: true, authenticated: true }],
      ['pi', { installed: true, authenticated: true }],
      ['cursor', { installed: true, authenticated: true }],
    ]);
    const registry = new AdapterRegistry();
    for (const tool of ONBOARDING_TOOLS) {
      const base = makeMockAdapter(tool, stateMap);
      registry.register({
        ...base,
        async checkHealth() {
          checkCalls += 1;
          return base.checkHealth();
        },
      });
    }

    const manager1 = new ToolOnboardingManager({ store, registry });
    const status1 = await manager1.runAutoDetectIfNeeded();
    assert.equal(checkCalls, 0, 'Existing user should not trigger startup probing');
    assert.equal(status1.dismissed, true);
    assert.equal((await store.listBots()).length, 1);
    assert.equal((await store.listBots())[0].routingPrompt, 'Custom user prompt');
    manager1.dispose();

    const manager2 = new ToolOnboardingManager({ store, registry });
    await manager2.runAutoDetectIfNeeded();
    assert.equal(checkCalls, 0, 'Repeat startup must skip auto-detect once onboardingCompletedAt is persisted');
    manager2.dispose();
  });

  it('installs selected missing tools asynchronously in background without blocking and handles failures/retries', async () => {
    const store = new BotStore({ dataDir: tmpDir });
    const stateMap = new Map<OnboardingToolId, { installed: boolean; authenticated: boolean }>([
      ['claude', { installed: true, authenticated: true }],
      ['codex', { installed: false, authenticated: false }],
      ['opencode', { installed: false, authenticated: false }],
      ['pi', { installed: false, authenticated: false }],
      ['cursor', { installed: false, authenticated: false }],
    ]);

    let failOpencodeOnce = true;
    let releaseCodex!: () => void;
    const codexGate = new Promise<void>((resolve) => {
      releaseCodex = resolve;
    });

    const manager = new ToolOnboardingManager({
      store,
      registry: makeRegistry(stateMap),
      installer: async ({ tool, onOutput }) => {
        if (tool === 'codex') {
          onOutput('Downloading @openai/codex...\n');
          await codexGate;
          stateMap.set('codex', { installed: true, authenticated: false });
          return { exitCode: 0, stdout: 'installed codex\n', stderr: '', timedOut: false };
        }
        if (tool === 'opencode' && failOpencodeOnce) {
          failOpencodeOnce = false;
          return { exitCode: 1, stdout: '', stderr: 'network timeout\n', timedOut: false };
        }
        stateMap.set(tool, { installed: true, authenticated: true });
        return { exitCode: 0, stdout: `installed ${tool}\n`, stderr: '', timedOut: false };
      },
    });

    await manager.runAutoDetectIfNeeded();

    const startRes = manager.startInstall(['claude', 'codex', 'opencode']);
    // Immediate non-blocking return
    assert.deepEqual(startRes.acceptedTools, ['codex', 'opencode']);
    assert.equal(startRes.skippedTools.length, 1);
    assert.equal(startRes.skippedTools[0].tool, 'claude');
    assert.ok(startRes.onboarding.activeInstalls >= 1);

    // Existing bot operations remain unblocked while codex install is pending
    const manualBot = await store.createBot({
      name: 'Manual Acp',
      agent: 'acp',
      permissionMode: 'plan',
      routingPrompt: 'Manual bot during install',
    });
    assert.equal(manualBot.id, 'manual-acp');

    releaseCodex();
    await manager.waitForIdle();

    const afterFirst = manager.getStatus();
    assert.equal(afterFirst.activeInstalls, 0);
    const codexState = afterFirst.tools.find((t) => t.tool === 'codex')!;
    assert.equal(codexState.installPhase, 'installed');
    assert.equal(codexState.installed, true);
    assert.equal(codexState.botEnabled, false, 'Freshly installed unauthenticated tool is auto-wired as paused');

    const opencodeFail = afterFirst.tools.find((t) => t.tool === 'opencode')!;
    assert.equal(opencodeFail.installPhase, 'failed');
    assert.match(opencodeFail.installError ?? '', /network timeout/);

    // Retry failed tool
    const retryRes = manager.startInstall(['opencode']);
    assert.deepEqual(retryRes.acceptedTools, ['opencode']);
    await manager.waitForIdle();

    const afterRetry = manager.getStatus();
    const opencodeOk = afterRetry.tools.find((t) => t.tool === 'opencode')!;
    assert.equal(opencodeOk.installPhase, 'installed');
    assert.equal(opencodeOk.botEnabled, true);
    assert.ok((await store.listBots()).some((b) => b.id === 'manual-acp'));
    manager.dispose();

    const disposedRes = manager.startInstall(['cursor']);
    assert.deepEqual(disposedRes.acceptedTools, []);
    assert.equal(disposedRes.skippedTools[0].tool, 'cursor');
  });

  it('exposes onboarding state in bots_list and bots_onboarding_* MCP tools', async () => {
    const stateMap = new Map<OnboardingToolId, { installed: boolean; authenticated: boolean }>([
      ['claude', { installed: true, authenticated: true }],
      ['codex', { installed: false, authenticated: false }],
      ['opencode', { installed: false, authenticated: false }],
      ['pi', { installed: false, authenticated: false }],
      ['cursor', { installed: false, authenticated: false }],
    ]);

    const { server } = createBotMcpServer({
      dataDir: tmpDir,
      registry: makeRegistry(stateMap),
      enableOnboarding: true,
      onboardingInstaller: async ({ tool }) => {
        stateMap.set(tool, { installed: true, authenticated: true });
        return { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
      },
      htmlPath: path.resolve(process.cwd(), 'dist/ui/manager.html'),
      inlineHtmlPath: path.resolve(process.cwd(), 'dist/ui/inline-card.html'),
    });

    const client = new Client({ name: 'onboarding-test-client', version: '1.0.0' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);

    try {
      const detectRes = await client.callTool({ name: 'bots_onboarding_detect', arguments: { autoWire: true } });
      const detectSc = detectRes.structuredContent as { onboarding: OnboardingStatus; bots: unknown[] };
      assert.equal(detectSc.bots.length, 1);
      assert.equal(detectSc.onboarding.tools.find((t) => t.tool === 'claude')?.installed, true);

      const installRes = await client.callTool({ name: 'bots_onboarding_install', arguments: { tools: ['pi'] } });
      const installSc = installRes.structuredContent as { acceptedTools: string[] };
      assert.deepEqual(installSc.acceptedTools, ['pi']);

      // Poll until pi finishes
      let piDone = false;
      for (let i = 0; i < 40; i += 1) {
        const statusRes = await client.callTool({ name: 'bots_onboarding_status', arguments: {} });
        const statusSc = statusRes.structuredContent as OnboardingStatus;
        if (statusSc.tools.find((t) => t.tool === 'pi')?.installPhase === 'installed') {
          piDone = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(piDone, true);

      const dismissRes = await client.callTool({ name: 'bots_onboarding_dismiss', arguments: { dismissed: true } });
      const dismissSc = dismissRes.structuredContent as { onboarding: OnboardingStatus };
      assert.equal(dismissSc.onboarding.dismissed, true);

      const listRes = await client.callTool({ name: 'bots_list', arguments: {} });
      const listSc = listRes.structuredContent as { onboarding?: OnboardingStatus; bots: unknown[] };
      assert.ok(listSc.onboarding);
      assert.equal(listSc.onboarding.dismissed, true);
      assert.equal(listSc.bots.length, 2);
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it('treats createDefaultCommandRunnerWithEnv as a real command runner and resolves binaries from runWithBinarySearchPath', async () => {
    assert.equal(isRealCommandRunner(defaultCommandRunner), true);
    const wrapped = createDefaultCommandRunnerWithEnv({ PATH: '/usr/local/bin' });
    assert.equal(isRealCommandRunner(wrapped), true);
    const mockRunner = async () => ({ exitCode: 0, stdout: '', stderr: '', timedOut: false });
    assert.equal(isRealCommandRunner(mockRunner), false);

    // Real executable placed in an isolated dir not on process.env.PATH or *_FALLBACK_PATHS
    const binDir = await mkdtemp(path.join(os.tmpdir(), 'zg-custom-npm-bin-'));
    const fakeClaude = path.join(binDir, 'claude');
    const prevDisableFallback = process.env.AGENT_BOTS_DISABLE_FALLBACK_PATHS;
    process.env.AGENT_BOTS_DISABLE_FALLBACK_PATHS = '1';
    try {
      await writeFile(
        fakeClaude,
        `#!/bin/sh
if [ "$1" = "--version" ]; then echo "2.9.9 (Claude Code)"; exit 0; fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then echo '{"loggedIn":true,"authMethod":"oauth_token"}'; exit 0; fi
exit 1
`,
        'utf8',
      );
      await chmod(fakeClaude, 0o755);

      const isolatedPath = `${binDir}${path.delimiter}${process.env.PATH ?? ''}`;
      const health = await runWithBinarySearchPath(isolatedPath, () =>
        claudeAdapter.checkHealth(createDefaultCommandRunnerWithEnv({ PATH: isolatedPath })),
      );
      assert.equal(health.installed, true);
      assert.equal(health.binaryPath, fakeClaude);
      assert.equal(health.version, '2.9.9');
      assert.equal(health.authenticated, true);

      // Verify ToolOnboardingManager respects AGENT_BOTS_DISABLE_FALLBACK_PATHS=1 and does not leak host ~/.local/bin
      const prevPath = process.env.PATH;
      process.env.PATH = '';
      try {
        const reg = new AdapterRegistry();
        reg.register(claudeAdapter);
        const isolatedStore = new BotStore({ dataDir: await mkdtemp(path.join(os.tmpdir(), 'zg-nofb-')) });
        const isolatedMgr = new ToolOnboardingManager({ store: isolatedStore, registry: reg });
        const isolatedStatus = await isolatedMgr.detectAndAutoWire({ autoWire: false });
        assert.equal(isolatedStatus.tools.find((t) => t.tool === 'claude')?.installed, false);
        isolatedMgr.dispose();
        await rm(isolatedStore.dataDir, { recursive: true, force: true });
      } finally {
        if (prevPath === undefined) delete process.env.PATH;
        else process.env.PATH = prevPath;
      }
    } finally {
      if (prevDisableFallback === undefined) delete process.env.AGENT_BOTS_DISABLE_FALLBACK_PATHS;
      else process.env.AGENT_BOTS_DISABLE_FALLBACK_PATHS = prevDisableFallback;
      await rm(binDir, { recursive: true, force: true });
    }
  });
});
