import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveDataDir as resolveSharedDataDir } from '../../../src/shared/validation.ts';
import { BotStore } from '../../../src/store/bot-store.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const INSTALL_SCRIPT = path.join(REPO_ROOT, 'scripts/install.mjs');

describe('M3 Antigravity Installer & Manifest Parity', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agb-m3-install-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('defines install:plugin and m3 test coverage in package.json and passes node --check on install.mjs', async () => {
    const pkg = JSON.parse(await readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    assert.ok(pkg.scripts?.build);
    assert.ok(pkg.scripts?.validate);
    assert.equal(pkg.scripts?.['install:plugin'], 'node scripts/install.mjs');
    assert.ok(String(pkg.scripts?.test).includes('tests/unit/m3/*.test.ts'));

    const chk = spawnSync(process.execPath, ['--check', INSTALL_SCRIPT], { encoding: 'utf8' });
    assert.equal(chk.status, 0, chk.stderr);
  });

  it('runs --dry-run --no-build --json cleanly with isolated HOME without mutating target', async () => {
    const fakeHome = path.join(tmpDir, 'fake-home');
    const res = spawnSync(process.execPath, [INSTALL_SCRIPT, '--dry-run', '--no-build', '--home', fakeHome, '--json'], {
      cwd: REPO_ROOT,
      env: { ...process.env, HOME: fakeHome },
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.dryRun, true);
    assert.deepEqual(parsed.findings, []);
    assert.equal(existsSync(path.join(fakeHome, '.gemini/config/plugins')), false);
  });

  it('installs only runtime artifacts into --target and passes agy plugin validate --strict', async () => {
    const targetDir = path.join(tmpDir, 'installed-plugin');
    await mkdir(targetDir);
    await writeFile(path.join(targetDir, 'local-notes.txt'), 'preserve');
    const res = spawnSync(
      process.execPath,
      [INSTALL_SCRIPT, '--target', targetDir, '--no-build', '--json'],
      { cwd: REPO_ROOT, encoding: 'utf8' },
    );
    assert.equal(res.status, 0, `${res.stdout}\n${res.stderr}`);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.mode, 'target');
    assert.deepEqual(parsed.findings, []);

    for (const expected of [
      'plugin.json',
      'mcp_config.json',
      'hooks.json',
      'assets/logo.svg',
      'rules/AGENTS.md',
      'dist/mcp/server.mjs',
      'dist/mcp/runtime.mjs',
      'dist/build-manifest.json',
      'dist/hooks/pre-invocation.mjs',
      'dist/hooks/stop.mjs',
      'dist/adapters/pi-ask-guard.mjs',
      'dist/adapters/pi-bridge.mjs',
      'dist/cli/peer.mjs',
      'dist/ui/manager.html',
      'dist/ui/inline-card.html',
    ]) {
      assert.equal(existsSync(path.join(targetDir, expected)), true, `Missing staged file ${expected}`);
    }

    for (const excluded of ['node_modules', 'src', 'tests', 'package.json']) {
      assert.equal(existsSync(path.join(targetDir, excluded)), false, `Must exclude ${excluded} from installed bundle`);
    }

    assert.equal(await readFile(path.join(targetDir, 'local-notes.txt'), 'utf8'), 'preserve');
    const rawValidate = execFileSync('agy', ['plugin', 'validate', targetDir, '--strict', '--json'], {
      encoding: 'utf8',
    });
    const report = JSON.parse(rawValidate);
    assert.deepEqual(report.findings, []);
  });

  it('fails non-zero when --source points to a broken plugin directory', async () => {
    const brokenDir = path.join(tmpDir, 'broken-plugin');
    await mkdir(brokenDir, { recursive: true });
    await writeFile(path.join(brokenDir, 'plugin.json'), '{ invalid json', 'utf8');

    const res = spawnSync(
      process.execPath,
      [INSTALL_SCRIPT, '--dry-run', '--source', brokenDir],
      { cwd: brokenDir, encoding: 'utf8' },
    );
    assert.notEqual(res.status, 0);
  });

  it('keeps PLUGIN_DATA resolution identical between MCP server validation.ts and PreInvocation hook', async () => {
    const pluginDataDir = path.join(tmpDir, 'plugin-data');
    const store = new BotStore({ dataDir: pluginDataDir });
    await store.createBot({
      name: 'Parity Bot',
      agent: 'pi',
      routingPrompt: 'Verify PLUGIN_DATA parity',
      permissionMode: 'chat',
    });

    const prevEnv = { ...process.env };
    try {
      delete process.env.AGENT_BOTS_DATA_DIR;
      delete process.env.AGENT_BOTS_PLUGIN_DATA;
      process.env.PLUGIN_DATA = pluginDataDir;
      assert.equal(resolveSharedDataDir(undefined, ['node', 'script']), pluginDataDir);

      const hookEnv: NodeJS.ProcessEnv = { ...process.env, PLUGIN_DATA: pluginDataDir };
      delete hookEnv.AGENT_BOTS_DATA_DIR;
      delete hookEnv.AGENT_BOTS_PLUGIN_DATA;

      const hookRes = spawnSync(process.execPath, [path.join(REPO_ROOT, 'dist/hooks/pre-invocation.mjs')], {
        cwd: REPO_ROOT,
        env: hookEnv,
        input: JSON.stringify({ conversationId: 'conv-parity' }),
        encoding: 'utf8',
      });
      assert.equal(hookRes.status, 0, hookRes.stderr);
      const out = JSON.parse(hookRes.stdout);
      const injectedText = JSON.stringify(out);
      assert.ok(injectedText.includes('parity-bot'), `Expected hook to inject parity-bot from PLUGIN_DATA: ${injectedText}`);
    } finally {
      process.env = prevEnv;
    }
  });
});
