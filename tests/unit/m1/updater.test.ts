import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { buildManifest, withUiBuildId } from '../../../src/mcp/artifacts.ts';
import { PluginUpdater, UPDATER_REQUIRED_DIST_FILES, compareSemver } from '../../../src/mcp/updater.ts';

async function createSamplePluginDir(root: string, version: string, serverContent = 'console.log("server v1");\n', runtimeContent = 'export const v = 1;\n'): Promise<void> {
  await mkdir(path.join(root, 'assets'), { recursive: true });
  await mkdir(path.join(root, 'rules'), { recursive: true });
  await mkdir(path.join(root, 'skills/zerogrok-playbook'), { recursive: true });
  await mkdir(path.join(root, 'dist/mcp'), { recursive: true });
  await mkdir(path.join(root, 'dist/hooks'), { recursive: true });
  await mkdir(path.join(root, 'dist/adapters'), { recursive: true });
  await mkdir(path.join(root, 'dist/cli'), { recursive: true });
  await mkdir(path.join(root, 'dist/ui'), { recursive: true });

  await writeFile(path.join(root, 'plugin.json'), JSON.stringify({ name: 'zerogrok', version }, null, 2));
  await writeFile(path.join(root, 'mcp_config.json'), JSON.stringify({ mcpServers: {} }));
  await writeFile(path.join(root, 'hooks.json'), JSON.stringify({}));
  await writeFile(path.join(root, 'assets/logo.svg'), '<svg></svg>');
  await writeFile(path.join(root, 'rules/AGENTS.md'), '# rules');
  await writeFile(path.join(root, 'skills/zerogrok-playbook/SKILL.md'), '---\nname: zerogrok-playbook\ndescription: Playbook\n---\n');

  const managerRaw = `<!doctype html><html><head></head><body>v${version}</body></html>`;
  const inlineRaw = `<!doctype html><html><head></head><body>inline v${version}</body></html>`;
  const runtimeBuf = Buffer.from(runtimeContent, 'utf8');
  const prelimManifest = buildManifest(runtimeBuf, { manager: managerRaw, inlineCard: inlineRaw });
  const managerHtml = withUiBuildId(managerRaw, prelimManifest.uiBuildId);
  const inlineHtml = withUiBuildId(inlineRaw, prelimManifest.uiBuildId);
  const finalManifest = buildManifest(runtimeBuf, { manager: managerHtml, inlineCard: inlineHtml });

  for (const rel of UPDATER_REQUIRED_DIST_FILES) {
    if (rel === 'dist/mcp/server.mjs') {
      await writeFile(path.join(root, rel), serverContent);
    } else if (rel === 'dist/mcp/runtime.mjs') {
      await writeFile(path.join(root, rel), runtimeBuf);
    } else if (rel === 'dist/ui/manager.html') {
      await writeFile(path.join(root, rel), managerHtml);
    } else if (rel === 'dist/ui/inline-card.html') {
      await writeFile(path.join(root, rel), inlineHtml);
    } else if (rel === 'dist/build-manifest.json') {
      await writeFile(path.join(root, rel), JSON.stringify(finalManifest, null, 2));
    } else {
      await writeFile(path.join(root, rel), '// stub');
    }
  }
}

describe('PluginUpdater (npm auto-update)', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'zerogrok-updater-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('compares semver versions including prereleases and v-prefix', () => {
    assert.equal(compareSemver('0.2.0', '0.1.0'), 1);
    assert.equal(compareSemver('v1.0.0', '1.0.0'), 0);
    assert.equal(compareSemver('1.0.0-alpha.1', '1.0.0'), -1);
    assert.equal(compareSemver('1.0.0-alpha.2', '1.0.0-alpha.1'), 1);
    assert.equal(compareSemver('0.1.0', '0.1.1'), -1);
  });

  it('treats HTTP 404 from npm registry as unpublished / up_to_date without error', async () => {
    const pluginRoot = path.join(tmpDir, 'installed');
    await createSamplePluginDir(pluginRoot, '0.1.0');

    const updater = new PluginUpdater({
      pluginRoot,
      registryUrl: 'https://registry.npmjs.org',
      fetchImpl: async () => new Response('Not found', { status: 404 }),
      getActiveRunCount: () => 0,
      getAutoUpdateEnabled: () => false,
    });

    const status = await updater.checkForUpdate();
    assert.equal(status.phase, 'up_to_date');
    assert.equal(status.updateAvailable, false);
    assert.match(status.message ?? '', /not published/i);
  });

  it('downloads, verifies SHA-512 & build-manifest, guards active runs, preserves zerogrokd, and installs atomically', async () => {
    const pluginRoot = path.join(tmpDir, 'installed');
    await createSamplePluginDir(pluginRoot, '0.1.0', 'console.log("server-same");\n', 'export const v = 1;\n');
    await mkdir(path.join(pluginRoot, 'dist/bin'), { recursive: true });
    const nativeBin = path.join(pluginRoot, 'dist/bin/zerogrokd');
    await writeFile(nativeBin, '#!/bin/sh\necho zerogrokd\n');
    await chmod(nativeBin, 0o755);

    const pkgSrcRoot = path.join(tmpDir, 'pkg-src/package');
    await createSamplePluginDir(pkgSrcRoot, '0.2.0', 'console.log("server-same");\n', 'export const v = 2;\n');
    const tgzPath = path.join(tmpDir, 'zerogrok-0.2.0.tgz');
    execFileSync('tar', ['-czf', tgzPath, '-C', path.join(tmpDir, 'pkg-src'), 'package']);
    const tgzBytes = await readFile(tgzPath);
    const sha512 = `sha512-${crypto.createHash('sha512').update(tgzBytes).digest('base64')}`;

    let activeRuns = 1;
    let serveCorrupt = false;
    const server = http.createServer((req, res) => {
      if (req.url === '/zerogrok/latest') {
        const addr = server.address() as { port: number };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          name: 'zerogrok',
          version: '0.2.0',
          dist: {
            tarball: `http://127.0.0.1:${addr.port}/zerogrok-0.2.0.tgz`,
            integrity: sha512,
          },
        }));
        return;
      }
      if (req.url === '/zerogrok-0.2.0.tgz') {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(serveCorrupt ? Buffer.from('corrupt-bytes') : tgzBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;

    try {
      const updater = new PluginUpdater({
        pluginRoot,
        registryUrl: `http://127.0.0.1:${port}`,
        getActiveRunCount: () => activeRuns,
        getAutoUpdateEnabled: () => true,
      });

      // 1. Corrupt tarball fails SHA-512 before mutating pluginRoot
      serveCorrupt = true;
      const badInstall = await updater.downloadAndInstallUpdate();
      assert.equal(badInstall.phase, 'error');
      assert.match(badInstall.error ?? '', /integrity/i);
      assert.equal(JSON.parse(await readFile(path.join(pluginRoot, 'plugin.json'), 'utf8')).version, '0.1.0');

      // 2. Valid tarball downloads & stages, but defers applying while activeRuns > 0
      serveCorrupt = false;
      const staged = await updater.downloadAndInstallUpdate();
      assert.equal(staged.phase, 'staged');
      assert.equal(staged.activeRunsBlocking, 1);
      assert.equal(JSON.parse(await readFile(path.join(pluginRoot, 'plugin.json'), 'utf8')).version, '0.1.0');

      // 3. Once idle, applying succeeds, preserves dist/bin/zerogrokd, and reports reloadRequired without restartRequired
      activeRuns = 0;
      const applied = await updater.downloadAndInstallUpdate();
      assert.equal(applied.phase, 'applied');
      assert.equal(applied.currentVersion, '0.2.0');
      assert.equal(applied.reloadRequired, true);
      assert.equal(applied.restartRequired, false);
      assert.equal(JSON.parse(await readFile(path.join(pluginRoot, 'plugin.json'), 'utf8')).version, '0.2.0');
      assert.equal(await readFile(path.join(pluginRoot, 'dist/mcp/runtime.mjs'), 'utf8'), 'export const v = 2;\n');
      assert.match(await readFile(nativeBin, 'utf8'), /zerogrokd/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('rejects tarballs containing symlinks', async () => {
    const pluginRoot = path.join(tmpDir, 'installed');
    await createSamplePluginDir(pluginRoot, '0.1.0');

    const pkgSrcRoot = path.join(tmpDir, 'pkg-sym/package');
    await createSamplePluginDir(pkgSrcRoot, '0.2.0');
    await symlink('/etc/passwd', path.join(pkgSrcRoot, 'rules/evil-link'));
    const tgzPath = path.join(tmpDir, 'evil.tgz');
    execFileSync('tar', ['-czf', tgzPath, '-C', path.join(tmpDir, 'pkg-sym'), 'package']);
    const tgzBytes = await readFile(tgzPath);
    const sha512 = `sha512-${crypto.createHash('sha512').update(tgzBytes).digest('base64')}`;

    const updater = new PluginUpdater({
      pluginRoot,
      registryUrl: 'https://registry.npmjs.org',
      fetchImpl: async (url) => {
        if (String(url).endsWith('/latest')) {
          return new Response(JSON.stringify({
            version: '0.2.0',
            dist: { tarball: 'https://registry.npmjs.org/zerogrok/-/zerogrok-0.2.0.tgz', integrity: sha512 },
          }), { status: 200 });
        }
        return new Response(tgzBytes, { status: 200 });
      },
      getActiveRunCount: () => 0,
      getAutoUpdateEnabled: () => false,
    });

    const res = await updater.downloadAndInstallUpdate();
    assert.equal(res.phase, 'error');
    assert.match(res.error ?? '', /symlink/i);
  });

  it('invokes onAutoUpdateApplied only on applied/restart_required and preserves initialRestartRequired', async () => {
    const pluginRoot = path.join(tmpDir, 'installed');
    await createSamplePluginDir(pluginRoot, '0.1.0');

    const pkgSrcRoot = path.join(tmpDir, 'pkg-cb/package');
    await createSamplePluginDir(pkgSrcRoot, '0.2.0', 'console.log("server v1");\n', 'export const v = 2;\n');
    const tgzPath = path.join(tmpDir, 'cb.tgz');
    execFileSync('tar', ['-czf', tgzPath, '-C', path.join(tmpDir, 'pkg-cb'), 'package']);
    const tgzBytes = await readFile(tgzPath);
    const sha512 = `sha512-${crypto.createHash('sha512').update(tgzBytes).digest('base64')}`;

    let activeRuns = 1;
    const appliedEvents: Array<{ phase: string; currentVersion: string; restartRequired?: boolean }> = [];
    const fetchImpl: typeof fetch = async (url) => {
      if (String(url).endsWith('/latest')) {
        return new Response(JSON.stringify({
          version: '0.2.0',
          dist: { tarball: 'https://registry.npmjs.org/zerogrok/-/zerogrok-0.2.0.tgz', integrity: sha512 },
        }), { status: 200 });
      }
      return new Response(tgzBytes, { status: 200 });
    };

    const updater = new PluginUpdater({
      pluginRoot,
      registryUrl: 'https://registry.npmjs.org',
      fetchImpl,
      getActiveRunCount: () => activeRuns,
      getAutoUpdateEnabled: () => true,
      initialRestartRequired: true,
      onAutoUpdateApplied: (status) => {
        appliedEvents.push({
          phase: status.phase,
          currentVersion: status.currentVersion,
          restartRequired: status.restartRequired,
        });
      },
    });
    assert.equal(updater.getStatus().phase, 'idle');
    assert.equal(updater.getStatus().restartRequired, true);

    // Blocked by active runs -> staged, must not invoke onAutoUpdateApplied yet
    const staged = await updater.triggerAutoUpdateIfEnabled();
    assert.equal(staged?.phase, 'staged');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(appliedEvents.length, 0);

    // Once idle -> applies update and invokes onAutoUpdateApplied asynchronously
    activeRuns = 0;
    const applied = await updater.triggerAutoUpdateIfEnabled();
    assert.equal(applied?.phase, 'applied');
    await new Promise((r) => setTimeout(r, 10));
    assert.deepEqual(appliedEvents, [{ phase: 'applied', currentVersion: '0.2.0', restartRequired: false }]);

    // Already up to date -> does not invoke callback again
    const upToDate = await updater.triggerAutoUpdateIfEnabled();
    assert.equal(upToDate?.phase, 'up_to_date');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(appliedEvents.length, 1);
  });
});
