import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import http from 'node:http';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { buildManifest, withUiBuildId } from '../../../src/mcp/artifacts.ts';
import {
  PluginUpdater,
  UPDATER_REQUIRED_DIST_FILES,
  compareSemver,
  createProxyAwareFetch,
  formatUpdaterError,
  resolveProxyUrlForTarget,
} from '../../../src/mcp/updater.ts';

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

  it('resolves HTTPS_PROXY/HTTP_PROXY/NO_PROXY and formats nested error causes cleanly', () => {
    const npmUrl = new URL('https://registry.npmjs.org/zerogrok/latest');
    const httpUrl = new URL('http://registry.npmjs.org/zerogrok/latest');

    assert.equal(
      resolveProxyUrlForTarget(npmUrl, { HTTPS_PROXY: '127.0.0.1:7897' })?.toString(),
      'http://127.0.0.1:7897/',
    );
    assert.equal(
      resolveProxyUrlForTarget(npmUrl, { https_proxy: 'http://lower:1', HTTPS_PROXY: 'http://upper:2' })?.toString(),
      'http://upper:2/',
    );
    assert.equal(
      resolveProxyUrlForTarget(httpUrl, { HTTPS_PROXY: 'http://only-https:7897', HTTP_PROXY: 'http://only-http:7897' })?.toString(),
      'http://only-http:7897/',
    );
    assert.equal(resolveProxyUrlForTarget(npmUrl, { HTTPS_PROXY: 'socks5://127.0.0.1:7897' }), undefined);

    // NO_PROXY rules: exact, subdomain, port, IPv6, wildcard
    assert.equal(resolveProxyUrlForTarget(npmUrl, { HTTPS_PROXY: 'http://127.0.0.1:7897', NO_PROXY: 'registry.npmjs.org' }), undefined);
    assert.equal(resolveProxyUrlForTarget(npmUrl, { HTTPS_PROXY: 'http://127.0.0.1:7897', NO_PROXY: '.npmjs.org' }), undefined);
    assert.equal(resolveProxyUrlForTarget(npmUrl, { HTTPS_PROXY: 'http://127.0.0.1:7897', NO_PROXY: 'npmjs.org:443' }), undefined);
    assert.equal(
      resolveProxyUrlForTarget(npmUrl, { HTTPS_PROXY: 'http://127.0.0.1:7897', NO_PROXY: 'npmjs.org:8443' })?.toString(),
      'http://127.0.0.1:7897/',
    );
    assert.equal(
      resolveProxyUrlForTarget(new URL('http://[::1]:8080/x'), { HTTP_PROXY: 'http://127.0.0.1:7897', NO_PROXY: '[::1]:8080' }),
      undefined,
    );
    assert.equal(resolveProxyUrlForTarget(npmUrl, { HTTPS_PROXY: 'http://127.0.0.1:7897', NO_PROXY: '*' }), undefined);

    const cause = Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });
    const top = new Error('fetch failed', { cause });
    assert.equal(formatUpdaterError(top), 'fetch failed (ECONNRESET: socket hang up)');
    const credErr = new Error('connect https://user:secret@proxy.local:7897 failed');
    assert.equal(formatUpdaterError(credErr), 'connect https://***@proxy.local:7897 failed');
  });

  it('downloads and applies updates via HTTP_PROXY and bypasses when NO_PROXY matches', async () => {
    const pluginRoot = path.join(tmpDir, 'installed');
    await createSamplePluginDir(pluginRoot, '0.1.0');

    const pkgSrcRoot = path.join(tmpDir, 'pkg-proxy/package');
    await createSamplePluginDir(pkgSrcRoot, '0.2.0', 'console.log("server v1");\n', 'export const v = 2;\n');
    const tgzPath = path.join(tmpDir, 'v020.tgz');
    execFileSync('tar', ['-czf', tgzPath, '-C', path.join(tmpDir, 'pkg-proxy'), 'package']);
    const tgzBytes = await readFile(tgzPath);
    const sha512 = `sha512-${crypto.createHash('sha512').update(tgzBytes).digest('base64')}`;

    const proxiedUrls: string[] = [];
    let registryPort = 0;
    const registryServer = http.createServer((req, res) => {
      if (req.url === '/zerogrok/latest') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({
          version: '0.2.0',
          dist: { tarball: `http://127.0.0.1:${registryPort}/zerogrok-0.2.0.tgz`, integrity: sha512 },
        }));
        return;
      }
      if (req.url === '/zerogrok-0.2.0.tgz') {
        res.writeHead(200, { 'content-type': 'application/octet-stream' });
        res.end(tgzBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const proxyServer = http.createServer((req, res) => {
      proxiedUrls.push(req.url ?? '');
      const target = new URL(req.url!);
      const upstream = http.request(
        {
          host: target.hostname,
          port: Number(target.port || '80'),
          method: req.method,
          path: `${target.pathname}${target.search}`,
          headers: { ...req.headers, host: target.host },
        },
        (upRes) => {
          res.writeHead(upRes.statusCode ?? 502, upRes.headers);
          upRes.pipe(res);
        },
      );
      upstream.on('error', (err) => {
        res.writeHead(502);
        res.end(err.message);
      });
      req.pipe(upstream);
    });

    await new Promise<void>((resolve) => registryServer.listen(0, '127.0.0.1', resolve));
    registryPort = (registryServer.address() as { port: number }).port;
    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
    const proxyPort = (proxyServer.address() as { port: number }).port;

    try {
      const updaterViaProxy = new PluginUpdater({
        pluginRoot,
        registryUrl: `http://127.0.0.1:${registryPort}`,
        fetchImpl: createProxyAwareFetch({ HTTP_PROXY: `http://127.0.0.1:${proxyPort}`, NO_PROXY: '' }),
        getActiveRunCount: () => 0,
        getAutoUpdateEnabled: () => true,
      });

      const applied = await updaterViaProxy.downloadAndInstallUpdate();
      assert.equal(applied.phase, 'applied');
      assert.equal(applied.currentVersion, '0.2.0');
      assert.ok(proxiedUrls.some((u) => u.endsWith('/zerogrok/latest')));
      assert.ok(proxiedUrls.some((u) => u.endsWith('/zerogrok-0.2.0.tgz')));

      const beforeNoProxyCount = proxiedUrls.length;
      const updaterBypassed = new PluginUpdater({
        pluginRoot,
        registryUrl: `http://127.0.0.1:${registryPort}`,
        fetchImpl: createProxyAwareFetch({ HTTP_PROXY: `http://127.0.0.1:${proxyPort}`, NO_PROXY: '127.0.0.1' }),
        getActiveRunCount: () => 0,
        getAutoUpdateEnabled: () => true,
      });
      const upToDate = await updaterBypassed.checkForUpdate();
      assert.equal(upToDate.phase, 'up_to_date');
      assert.equal(proxiedUrls.length, beforeNoProxyCount, 'NO_PROXY=127.0.0.1 bypasses proxy');
    } finally {
      await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
      await new Promise<void>((resolve) => registryServer.close(() => resolve()));
    }
  });

  it('sends HTTP CONNECT with Proxy-Authorization, surfaces CONNECT errors, and aborts cleanly', async () => {
    const pluginRoot = path.join(tmpDir, 'installed');
    await createSamplePluginDir(pluginRoot, '0.1.0');

    const connectRequests: Array<{ url?: string; proxyAuth?: string }> = [];
    let holdConnect = false;
    const heldSockets = new Set<import('node:stream').Duplex>();

    const connectProxy = http.createServer();
    connectProxy.on('connect', (req, socket) => {
      connectRequests.push({
        url: req.url,
        proxyAuth: typeof req.headers['proxy-authorization'] === 'string' ? req.headers['proxy-authorization'] : undefined,
      });
      if (holdConnect) {
        heldSockets.add(socket);
        socket.once('close', () => heldSockets.delete(socket));
        return;
      }
      socket.write('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      socket.destroy();
    });

    await new Promise<void>((resolve) => connectProxy.listen(0, '127.0.0.1', resolve));
    const proxyPort = (connectProxy.address() as { port: number }).port;

    try {
      const proxyFetch = createProxyAwareFetch({
        HTTPS_PROXY: `http://alice:s3cr3t@127.0.0.1:${proxyPort}`,
        NO_PROXY: '',
      });
      const updater = new PluginUpdater({
        pluginRoot,
        registryUrl: 'https://registry.npmjs.org',
        fetchImpl: proxyFetch,
        getActiveRunCount: () => 0,
        getAutoUpdateEnabled: () => true,
      });
      const failed = await updater.checkForUpdate();
      assert.equal(failed.phase, 'error');
      assert.match(failed.error ?? '', /Proxy CONNECT failed with HTTP 502/);
      assert.equal(connectRequests.length, 1);
      assert.equal(connectRequests[0].url, 'registry.npmjs.org:443');
      assert.equal(
        connectRequests[0].proxyAuth,
        `Basic ${Buffer.from('alice:s3cr3t').toString('base64')}`,
      );

      // AbortSignal cancels an in-flight CONNECT cleanly without hanging
      holdConnect = true;
      await assert.rejects(
        () => proxyFetch('https://registry.npmjs.org/zerogrok/latest', { signal: AbortSignal.timeout(80) }),
        (err: Error) => err.name === 'TimeoutError' || /abort/i.test(err.message),
      );
      for (const s of heldSockets) s.destroy();
    } finally {
      await new Promise<void>((resolve) => connectProxy.close(() => resolve()));
    }
  });

  it('blocks HTTPS-to-nonlocal-HTTP redirect downgrades and pre-rejects path traversal / non-regular tar entries', async () => {
    const { assertSafeTarArchive, resolveSafeRedirectUrl } = await import('../../../src/mcp/updater.ts');

    // 1. HTTPS -> non-local HTTP redirect downgrade must be refused, while HTTPS -> localhost HTTP or HTTPS -> HTTPS is allowed.
    assert.throws(
      () => resolveSafeRedirectUrl(new URL('https://registry.npmjs.org/zerogrok/latest'), 'http://evil.example/evil.json'),
      /HTTPS-to-HTTP/i,
    );
    assert.equal(
      resolveSafeRedirectUrl(new URL('https://registry.npmjs.org/zerogrok/latest'), 'https://cdn.example/pkg.tgz').toString(),
      'https://cdn.example/pkg.tgz',
    );
    assert.equal(
      resolveSafeRedirectUrl(new URL('https://registry.npmjs.org/zerogrok/latest'), 'http://127.0.0.1:8080/local.tgz').toString(),
      'http://127.0.0.1:8080/local.tgz',
    );

    // 2. assertSafeTarArchive rejects symlinks and paths outside package/ before extraction.
    const symSrc = path.join(tmpDir, 'sym-src/package');
    await mkdir(symSrc, { recursive: true });
    await symlink('/etc/passwd', path.join(symSrc, 'leak'));
    const symTgz = path.join(tmpDir, 'sym-precheck.tgz');
    execFileSync('tar', ['-czf', symTgz, '-C', path.join(tmpDir, 'sym-src'), 'package']);
    await assert.rejects(() => assertSafeTarArchive(symTgz), /non-regular|symlink/i);

    const outsideSrc = path.join(tmpDir, 'outside-src/otherpkg');
    await mkdir(outsideSrc, { recursive: true });
    await writeFile(path.join(outsideSrc, 'file.txt'), 'hi');
    const outsideTgz = path.join(tmpDir, 'outside.tgz');
    execFileSync('tar', ['-czf', outsideTgz, '-C', path.join(tmpDir, 'outside-src'), 'otherpkg']);
    await assert.rejects(() => assertSafeTarArchive(outsideTgz), /outside package/i);
  });
});
