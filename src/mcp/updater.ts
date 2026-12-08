import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import {
  cp,
  lstat,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import tls from 'node:tls';
import { promisify } from 'node:util';
import type { PluginUpdateStatus, UpdatePhase } from '../shared/types.ts';
import { assertBuildManifest, buildManifest } from './artifacts.ts';

const execFileAsync = promisify(execFile);

const DEFAULT_REGISTRY_URL = 'https://registry.npmjs.org';
const DEFAULT_POLL_INTERVAL_MS = 6 * 60 * 60 * 1000;
const DEFAULT_INITIAL_DELAY_MS = 10_000;
const CHECK_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const MAX_TARBALL_BYTES = 50 * 1024 * 1024;
const MAX_PROXY_REDIRECTS = 5;

function redactUrlCredentials(text: string): string {
  return text.replace(/(https?:\/\/)([^/@\s]+@)/gi, '$1***@');
}

export function formatUpdaterError(err: unknown): string {
  const baseRaw = err instanceof Error ? err.message : String(err);
  const base = redactUrlCredentials(baseRaw.trim() || 'Unknown error');
  const seen = new Set<string>([base]);
  const causes: string[] = [];
  let cursor: unknown = err instanceof Error ? (err as { cause?: unknown }).cause : undefined;
  for (let depth = 0; depth < 3 && cursor !== undefined && cursor !== null; depth += 1) {
    const code = typeof (cursor as { code?: unknown }).code === 'string'
      ? (cursor as { code: string }).code.trim()
      : '';
    const msgRaw = cursor instanceof Error
      ? cursor.message
      : typeof (cursor as { message?: unknown }).message === 'string'
        ? (cursor as { message: string }).message
        : typeof cursor === 'string'
          ? cursor
          : '';
    const msg = redactUrlCredentials(msgRaw.trim());
    const part = code && msg && !seen.has(msg)
      ? `${code}: ${msg}`
      : code || (msg && !seen.has(msg) ? msg : '');
    if (part && !seen.has(part)) {
      seen.add(part);
      if (msg) seen.add(msg);
      causes.push(part);
    }
    cursor = cursor instanceof Error || typeof cursor === 'object'
      ? (cursor as { cause?: unknown }).cause
      : undefined;
  }
  return causes.length > 0 ? `${base} (${causes.join(' -> ')})` : base;
}

function parseNoProxyRule(rawRule: string): { host: string; dotted: boolean; port?: string } | null {
  const trimmed = rawRule.trim().toLowerCase();
  if (!trimmed) return null;
  if (trimmed === '*') return { host: '*', dotted: false };
  let hostPart = trimmed;
  let port: string | undefined;
  if (trimmed.startsWith('[')) {
    const bracketMatch = /^\[([^\]]+)\](?::(\d+))?$/.exec(trimmed);
    if (!bracketMatch) return null;
    hostPart = bracketMatch[1];
    port = bracketMatch[2];
  } else {
    const firstColon = trimmed.indexOf(':');
    const lastColon = trimmed.lastIndexOf(':');
    if (firstColon > 0 && firstColon === lastColon) {
      const candidatePort = trimmed.slice(lastColon + 1);
      if (/^\d+$/.test(candidatePort)) {
        hostPart = trimmed.slice(0, lastColon);
        port = candidatePort;
      }
    }
  }
  const dotted = hostPart.startsWith('.');
  const cleanHost = dotted ? hostPart.slice(1) : hostPart;
  if (!cleanHost) return null;
  return { host: cleanHost, dotted, port };
}

function matchesNoProxy(targetUrl: URL, rawNoProxy: string): boolean {
  if (!rawNoProxy.trim()) return false;
  const targetHost = targetUrl.hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
  const targetPort = targetUrl.port || (targetUrl.protocol === 'https:' ? '443' : '80');
  for (const token of rawNoProxy.split(',')) {
    const rule = parseNoProxyRule(token);
    if (!rule) continue;
    if (rule.host === '*') return true;
    if (rule.port && rule.port !== targetPort) continue;
    if (targetHost === rule.host) return true;
    if (!net.isIP(rule.host) && targetHost.endsWith(`.${rule.host}`)) return true;
  }
  return false;
}

export function resolveProxyUrlForTarget(
  targetUrl: URL,
  env: NodeJS.ProcessEnv = process.env,
): URL | undefined {
  if (targetUrl.protocol !== 'http:' && targetUrl.protocol !== 'https:') {
    return undefined;
  }
  const rawNoProxy = env.NO_PROXY ?? env.no_proxy ?? '';
  if (matchesNoProxy(targetUrl, rawNoProxy)) {
    return undefined;
  }
  const rawProxy = targetUrl.protocol === 'https:'
    ? (env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || '').trim()
    : (env.HTTP_PROXY || env.http_proxy || '').trim();
  if (!rawProxy) return undefined;
  const normalized = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawProxy) ? rawProxy : `http://${rawProxy}`;
  try {
    const parsed = new URL(normalized);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.hostname) {
      return undefined;
    }
    return parsed;
  } catch {
    return undefined;
  }
}

function normalizeRequestHeaders(
  input: RequestInfo | URL,
  initHeaders?: HeadersInit,
): Record<string, string> {
  const merged = new Headers(input instanceof Request ? input.headers : undefined);
  if (initHeaders) {
    new Headers(initHeaders).forEach((value, key) => {
      merged.set(key, value);
    });
  }
  const out: Record<string, string> = {};
  merged.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

function makeAbortError(signal: AbortSignal): Error {
  const reason = signal.reason;
  if (reason instanceof Error) return reason;
  return new Error(typeof reason === 'string' && reason ? reason : 'The operation was aborted.');
}

function buildProxyAuthHeaders(proxyUrl: URL): Record<string, string> {
  if (!proxyUrl.username && !proxyUrl.password) return {};
  const user = decodeURIComponent(proxyUrl.username);
  const pass = decodeURIComponent(proxyUrl.password);
  return {
    'proxy-authorization': `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`,
  };
}

function incomingMessageToResponse(
  res: http.IncomingMessage,
  method: string,
  cleanupAbort: () => void,
): Response {
  const headers = new Headers();
  for (const [key, val] of Object.entries(res.headers)) {
    if (val === undefined) continue;
    if (Array.isArray(val)) {
      for (const item of val) headers.append(key, item);
    } else {
      headers.set(key, val);
    }
  }
  const status = res.statusCode ?? 200;
  const nullBody = status === 204 || status === 205 || status === 304 || method === 'HEAD';
  if (nullBody) {
    res.resume();
    cleanupAbort();
    return new Response(null, { status, statusText: res.statusMessage ?? '', headers });
  }
  res.once('close', cleanupAbort);
  res.once('end', cleanupAbort);
  res.once('error', cleanupAbort);
  const body = Readable.toWeb(res) as ReadableStream<Uint8Array>;
  return new Response(body, { status, statusText: res.statusMessage ?? '', headers });
}

function fetchViaProxy(
  targetUrl: URL,
  proxyUrl: URL,
  method: string,
  headers: Record<string, string>,
  signal: AbortSignal | undefined,
  env: NodeJS.ProcessEnv,
  redirectsLeft = MAX_PROXY_REDIRECTS,
): Promise<Response> {
  if (signal?.aborted) {
    return Promise.reject(makeAbortError(signal));
  }

  return new Promise<Response>((resolve, reject) => {
    const proxyHost = proxyUrl.hostname.replace(/^\[(.*)\]$/, '$1');
    const proxyPort = Number(proxyUrl.port || (proxyUrl.protocol === 'https:' ? '443' : '80'));
    const proxyTransport = proxyUrl.protocol === 'https:' ? https : http;
    const proxyAuth = buildProxyAuthHeaders(proxyUrl);

    let settled = false;
    let activeReq: http.ClientRequest | undefined;
    let activeSocket: net.Socket | tls.TLSSocket | undefined;

    const cleanupAbort = () => {
      if (signal) {
        signal.removeEventListener('abort', onAbort);
      }
    };

    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      cleanupAbort();
      activeReq?.destroy();
      activeSocket?.destroy();
      reject(err);
    };

    const onAbort = () => {
      const abortErr = makeAbortError(signal!);
      activeReq?.destroy(abortErr);
      activeSocket?.destroy(abortErr);
      fail(abortErr);
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const handleResponse = (res: http.IncomingMessage) => {
      const status = res.statusCode ?? 200;
      const location = typeof res.headers.location === 'string' ? res.headers.location : undefined;
      if (location && (status === 301 || status === 302 || status === 303 || status === 307 || status === 308)) {
        res.resume();
        if (settled) return;
        settled = true;
        cleanupAbort();
        if (redirectsLeft <= 0) {
          reject(new Error('Too many redirects while fetching update.'));
          return;
        }
        let nextUrl: URL;
        try {
          nextUrl = resolveSafeRedirectUrl(targetUrl, location);
        } catch (err) {
          reject(err);
          return;
        }
        const nextMethod = status === 303 && method !== 'GET' && method !== 'HEAD' ? 'GET' : method;
        const nextProxy = resolveProxyUrlForTarget(nextUrl, env);
        if (nextProxy) {
          void fetchViaProxy(nextUrl, nextProxy, nextMethod, headers, signal, env, redirectsLeft - 1).then(resolve, reject);
        } else {
          void globalThis.fetch(nextUrl.toString(), { method: nextMethod, headers, signal }).then(resolve, reject);
        }
        return;
      }

      if (settled) {
        res.resume();
        return;
      }
      settled = true;
      resolve(incomingMessageToResponse(res, method, cleanupAbort));
    };

    if (targetUrl.protocol === 'http:') {
      const req = proxyTransport.request(
        {
          host: proxyHost,
          port: proxyPort,
          method,
          path: targetUrl.toString(),
          headers: { ...headers, ...proxyAuth, host: targetUrl.host },
        },
        handleResponse,
      );
      activeReq = req;
      req.once('error', fail);
      req.end();
      return;
    }

    // HTTPS target via HTTP/HTTPS CONNECT tunnel
    const targetHost = targetUrl.hostname.replace(/^\[(.*)\]$/, '$1');
    const targetPort = Number(targetUrl.port || '443');
    const connectAuthority = `${targetUrl.hostname}:${targetPort}`;
    const connectReq = proxyTransport.request({
      host: proxyHost,
      port: proxyPort,
      method: 'CONNECT',
      path: connectAuthority,
      headers: { host: connectAuthority, ...proxyAuth },
    });
    activeReq = connectReq;
    connectReq.once('error', fail);
    connectReq.once('connect', (connectRes, socket, head) => {
      activeSocket = socket;
      if (settled || signal?.aborted) {
        socket.destroy();
        return;
      }
      if (connectRes.statusCode !== 200) {
        socket.destroy();
        fail(new Error(`Proxy CONNECT failed with HTTP ${connectRes.statusCode ?? 'unknown'}.`));
        return;
      }
      if (head.length > 0) {
        socket.unshift(head);
      }
      const tlsSocket = tls.connect({
        socket,
        ...(net.isIP(targetHost) ? {} : { servername: targetHost }),
      });
      activeSocket = tlsSocket;
      tlsSocket.once('error', fail);
      const innerReq = https.request(
        {
          host: targetHost,
          port: targetPort,
          method,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          headers: { ...headers, host: targetUrl.host },
          createConnection: () => tlsSocket,
        },
        handleResponse,
      );
      activeReq = innerReq;
      innerReq.once('error', fail);
      innerReq.end();
    });
    connectReq.end();
  });
}

export function createProxyAwareFetch(env: NodeJS.ProcessEnv = process.env): typeof fetch {
  return (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    if (env.NODE_USE_ENV_PROXY === '1') {
      return globalThis.fetch(input, init);
    }
    const method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') {
      return globalThis.fetch(input, init);
    }
    let targetUrl: URL;
    try {
      const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      targetUrl = new URL(rawUrl);
    } catch {
      return globalThis.fetch(input, init);
    }
    const proxyUrl = resolveProxyUrlForTarget(targetUrl, env);
    if (!proxyUrl) {
      return globalThis.fetch(input, init);
    }
    const headers = normalizeRequestHeaders(input, init?.headers);
    return fetchViaProxy(targetUrl, proxyUrl, method, headers, init?.signal ?? undefined, env);
  };
}

export const UPDATER_RUNTIME_ENTRIES = [
  'plugin.json',
  'mcp_config.json',
  'hooks.json',
  'assets',
  'rules',
  'skills',
  'dist',
] as const;

export const UPDATER_REQUIRED_DIST_FILES = [
  'dist/mcp/server.mjs',
  'dist/mcp/runtime.mjs',
  'dist/build-manifest.json',
  'dist/hooks/pre-invocation.mjs',
  'dist/hooks/stop.mjs',
  'dist/adapters/pi-ask-guard.mjs',
  'dist/adapters/pi-bridge.mjs',
  'dist/cli/peer.mjs',
  'dist/cli/peer-standalone.mjs',
  'dist/cli/acp-runner.mjs',
  'dist/ui/manager.html',
  'dist/ui/inline-card.html',
] as const;

const RESTART_SENSITIVE_FILES = [
  'dist/mcp/server.mjs',
  'hooks.json',
  'mcp_config.json',
  'dist/bin/zerogrokd',
] as const;

interface SemverParsed {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseSemver(raw: string): SemverParsed {
  const cleaned = raw.trim().replace(/^v/i, '').split('+')[0] ?? '';
  const dashIdx = cleaned.indexOf('-');
  const core = dashIdx >= 0 ? cleaned.slice(0, dashIdx) : cleaned;
  const pre = dashIdx >= 0 ? cleaned.slice(dashIdx + 1) : '';
  const parts = core.split('.');
  if (parts.length !== 3 || parts.some((p) => !/^\d+$/.test(p))) {
    throw new Error(`Invalid semver version: "${raw}"`);
  }
  return {
    major: Number(parts[0]),
    minor: Number(parts[1]),
    patch: Number(parts[2]),
    prerelease: pre ? pre.split('.') : [],
  };
}

function compareIdentifiers(a: string, b: string): number {
  const aNum = /^\d+$/.test(a);
  const bNum = /^\d+$/.test(b);
  if (aNum && bNum) return Number(a) - Number(b);
  if (aNum) return -1;
  if (bNum) return 1;
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Compare two semantic versions (`> 0` if `a > b`, `< 0` if `a < b`, `0` if equal). */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;
  if (pa.prerelease.length === 0 && pb.prerelease.length === 0) return 0;
  if (pa.prerelease.length === 0) return 1;
  if (pb.prerelease.length === 0) return -1;
  const len = Math.max(pa.prerelease.length, pb.prerelease.length);
  for (let i = 0; i < len; i += 1) {
    if (i >= pa.prerelease.length) return -1;
    if (i >= pb.prerelease.length) return 1;
    const cmp = compareIdentifiers(pa.prerelease[i], pb.prerelease[i]);
    if (cmp !== 0) return cmp;
  }
  return 0;
}

interface PendingRelease {
  version: string;
  tarballUrl: string;
  integrity?: string;
  shasum?: string;
}

export interface PluginUpdaterOptions {
  pluginRoot: string;
  packageName?: string;
  currentVersion?: string;
  registryUrl?: string;
  fetchImpl?: typeof fetch;
  getActiveRunCount: () => number;
  getAutoUpdateEnabled: () => boolean;
  pollIntervalMs?: number;
  initialDelayMs?: number;
  initialRestartRequired?: boolean;
  onAutoUpdateApplied?: (status: PluginUpdateStatus) => void | Promise<void>;
}

function readInstalledManifest(pluginRoot: string): { name?: string; version?: string } {
  try {
    const raw = readFileSync(path.join(pluginRoot, 'plugin.json'), 'utf8');
    const parsed = JSON.parse(raw) as { name?: unknown; version?: unknown };
    return {
      name: typeof parsed.name === 'string' && parsed.name.trim() ? parsed.name.trim() : undefined,
      version: typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : undefined,
    };
  } catch {
    return {};
  }
}

function isLoopbackHostname(hostname: string): boolean {
  const norm = hostname.toLowerCase().replace(/^\[(.*)\]$/, '$1');
  return norm === '127.0.0.1' || norm === 'localhost' || norm === '::1';
}

export function resolveSafeRedirectUrl(currentUrl: URL, location: string): URL {
  const nextUrl = new URL(location, currentUrl);
  if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
    throw new Error(`Refusing redirect to unsupported protocol: ${nextUrl.protocol}`);
  }
  if (currentUrl.protocol === 'https:' && nextUrl.protocol === 'http:' && !isLoopbackHostname(nextUrl.hostname)) {
    throw new Error(`Refusing insecure HTTPS-to-HTTP redirect to ${nextUrl.origin}`);
  }
  return nextUrl;
}

function assertValidTarballUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid tarball URL: "${rawUrl}"`);
  }
  const isLocalHttp = parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname);
  if (parsed.protocol !== 'https:' && !isLocalHttp) {
    throw new Error(`Refusing non-HTTPS tarball URL: "${rawUrl}"`);
  }
  return parsed;
}

export async function assertSafeTarArchive(tgzPath: string): Promise<void> {
  const { stdout: listOut } = await execFileAsync('tar', ['-tzf', tgzPath]);
  for (const rawLine of listOut.split(/\r?\n/)) {
    const entry = rawLine.trim();
    if (!entry) continue;
    if (entry.startsWith('/')) {
      throw new Error(`Refusing tarball entry with absolute path: "${entry}"`);
    }
    const normalized = entry.replace(/^\.\//, '');
    const parts = normalized.split('/').filter(Boolean);
    if (parts.includes('..') || parts[0] !== 'package') {
      throw new Error(`Refusing unsafe tarball path outside package/: "${entry}"`);
    }
  }
  const { stdout: verbOut } = await execFileAsync('tar', ['-tvzf', tgzPath]);
  for (const rawLine of verbOut.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const typeChar = line[0];
    if (typeChar !== '-' && typeChar !== 'd') {
      throw new Error(`Refusing non-regular tarball entry (symlink/hardlink/special, type=${typeChar}): "${line}"`);
    }
  }
}

function verifyTarballIntegrity(bytes: Buffer, integrity?: string, shasum?: string): void {
  if (integrity) {
    const tokens = integrity.trim().split(/\s+/);
    let verified = false;
    for (const token of tokens) {
      const idx = token.indexOf('-');
      if (idx <= 0) continue;
      const algo = token.slice(0, idx).toLowerCase();
      const expectedB64 = token.slice(idx + 1);
      if (algo !== 'sha512' && algo !== 'sha256') continue;
      const actual = crypto.createHash(algo).update(bytes).digest();
      const expected = Buffer.from(expectedB64, 'base64');
      if (actual.length === expected.length && crypto.timingSafeEqual(actual, expected)) {
        verified = true;
        break;
      }
      throw new Error(`Tarball ${algo} integrity check failed.`);
    }
    if (verified) return;
  }

  if (shasum && /^[0-9a-f]{40}$/i.test(shasum.trim())) {
    const actual = crypto.createHash('sha1').update(bytes).digest();
    const expected = Buffer.from(shasum.trim(), 'hex');
    if (actual.length === expected.length && crypto.timingSafeEqual(actual, expected)) {
      return;
    }
    throw new Error('Tarball SHA-1 shasum check failed.');
  }

  throw new Error('Registry metadata missing supported tarball integrity or shasum.');
}

async function assertNoSymlinksOrEscapes(rootDir: string, currentDir = rootDir): Promise<void> {
  const realRoot = path.resolve(rootDir);
  const entries = await readdir(currentDir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    const info = await lstat(fullPath);
    if (info.isSymbolicLink()) {
      throw new Error(`Refusing symlink in extracted update package: ${path.relative(rootDir, fullPath)}`);
    }
    const rel = path.relative(realRoot, fullPath);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new Error(`Refusing path escaping package root: ${fullPath}`);
    }
    if (info.isDirectory()) {
      await assertNoSymlinksOrEscapes(realRoot, fullPath);
    }
  }
}

async function verifyExtractedPackage(packageDir: string, expectedVersion: string): Promise<void> {
  await assertNoSymlinksOrEscapes(packageDir);

  for (const rel of [...UPDATER_RUNTIME_ENTRIES, ...UPDATER_REQUIRED_DIST_FILES]) {
    if (!existsSync(path.join(packageDir, rel))) {
      throw new Error(`Update package missing required artifact: ${rel}`);
    }
  }

  const pluginJson = JSON.parse(await readFile(path.join(packageDir, 'plugin.json'), 'utf8')) as { version?: unknown };
  if (typeof pluginJson.version !== 'string' || pluginJson.version.trim() !== expectedVersion) {
    throw new Error(`Update plugin.json version (${String(pluginJson.version)}) does not match ${expectedVersion}.`);
  }

  const distDir = path.join(packageDir, 'dist');
  const [manifestText, runtime, manager, inlineCard] = await Promise.all([
    readFile(path.join(distDir, 'build-manifest.json'), 'utf8'),
    readFile(path.join(distDir, 'mcp/runtime.mjs')),
    readFile(path.join(distDir, 'ui/manager.html'), 'utf8'),
    readFile(path.join(distDir, 'ui/inline-card.html'), 'utf8'),
  ]);
  const ui = { manager, inlineCard };
  assertBuildManifest(manifestText, buildManifest(runtime, ui), ui);
}

async function hashFileIfExists(filePath: string): Promise<string | undefined> {
  try {
    const bytes = await readFile(filePath);
    return crypto.createHash('sha256').update(bytes).digest('hex');
  } catch {
    return undefined;
  }
}

async function copyEntryAtomically(source: string, target: string): Promise<void> {
  const st = await lstat(source);
  if (st.isDirectory()) {
    await mkdir(target, { recursive: true });
    const entries = await readdir(source);
    if (entries.includes('build-manifest.json')) {
      entries.push(...entries.splice(entries.indexOf('build-manifest.json'), 1));
    }
    for (const entry of entries) {
      await copyEntryAtomically(path.join(source, entry), path.join(target, entry));
    }
    return;
  }
  const temp = `${target}.${crypto.randomUUID()}.tmp`;
  try {
    await cp(source, temp);
    await rename(temp, target);
  } finally {
    await rm(temp, { force: true });
  }
}

async function readResponseBytesWithLimit(res: Response, maxBytes: number): Promise<Buffer> {
  const lenHeader = res.headers.get('content-length');
  if (lenHeader) {
    const declared = Number(lenHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new Error(`Tarball exceeds maximum allowed size (${maxBytes} bytes).`);
    }
  }
  if (!res.body) {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new Error(`Tarball exceeds maximum allowed size (${maxBytes} bytes).`);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Tarball exceeds maximum allowed size (${maxBytes} bytes).`);
      }
      chunks.push(Buffer.from(value));
    }
  }
  return Buffer.concat(chunks, total);
}

export class PluginUpdater {
  private readonly pluginRoot: string;
  private readonly packageName: string;
  private readonly registryUrl: string;
  private readonly fetchImpl: typeof fetch;
  private readonly getActiveRunCount: () => number;
  private readonly getAutoUpdateEnabled: () => boolean;
  private readonly pollIntervalMs: number;
  private readonly initialDelayMs: number;
  private readonly onAutoUpdateApplied?: (status: PluginUpdateStatus) => void | Promise<void>;

  private currentVersion: string;
  private latestVersion?: string;
  private updateAvailable = false;
  private phase: UpdatePhase = 'idle';
  private checkedAt?: string;
  private activeRunsBlocking?: number;
  private restartRequired?: boolean;
  private reloadRequired?: boolean;
  private error?: string;
  private message?: string;

  private pendingRelease?: PendingRelease;
  private stagedPackageDir?: string;
  private stagedExtractRoot?: string;
  private checkInFlight?: Promise<PluginUpdateStatus>;
  private installInFlight?: Promise<PluginUpdateStatus>;
  private initialTimer?: ReturnType<typeof setTimeout>;
  private pollTimer?: ReturnType<typeof setInterval>;
  private disposed = false;

  constructor(options: PluginUpdaterOptions) {
    this.pluginRoot = path.resolve(options.pluginRoot);
    const manifest = readInstalledManifest(this.pluginRoot);
    this.packageName = options.packageName ?? (manifest.name === 'antigravity-agent-bots' ? 'zerogrok' : manifest.name) ?? 'zerogrok';
    this.currentVersion = options.currentVersion ?? manifest.version ?? '0.1.6';
    this.registryUrl = (options.registryUrl ?? process.env.ZEROGROK_NPM_REGISTRY?.trim() ?? DEFAULT_REGISTRY_URL).replace(/\/+$/, '');
    this.fetchImpl = options.fetchImpl ?? createProxyAwareFetch();
    this.getActiveRunCount = options.getActiveRunCount;
    this.getAutoUpdateEnabled = options.getAutoUpdateEnabled;
    this.pollIntervalMs = options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.initialDelayMs = options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS;
    this.onAutoUpdateApplied = options.onAutoUpdateApplied;
    if (options.initialRestartRequired) {
      this.restartRequired = true;
    }
  }

  getStatus(): PluginUpdateStatus {
    return {
      packageName: this.packageName,
      currentVersion: this.currentVersion,
      ...(this.latestVersion !== undefined ? { latestVersion: this.latestVersion } : {}),
      updateAvailable: this.updateAvailable,
      autoUpdate: this.getAutoUpdateEnabled(),
      phase: this.phase,
      ...(this.checkedAt !== undefined ? { checkedAt: this.checkedAt } : {}),
      ...(this.activeRunsBlocking !== undefined ? { activeRunsBlocking: this.activeRunsBlocking } : {}),
      ...(this.restartRequired !== undefined ? { restartRequired: this.restartRequired } : {}),
      ...(this.reloadRequired !== undefined ? { reloadRequired: this.reloadRequired } : {}),
      ...(this.error !== undefined ? { error: this.error } : {}),
      ...(this.message !== undefined ? { message: this.message } : {}),
    };
  }

  private async cleanupStaged(): Promise<void> {
    if (this.stagedExtractRoot) {
      const root = this.stagedExtractRoot;
      this.stagedExtractRoot = undefined;
      this.stagedPackageDir = undefined;
      await rm(root, { recursive: true, force: true }).catch(() => {});
    }
  }

  async checkForUpdate(): Promise<PluginUpdateStatus> {
    if (this.checkInFlight) return this.checkInFlight;
    this.checkInFlight = this.runCheck().finally(() => {
      this.checkInFlight = undefined;
    });
    return this.checkInFlight;
  }

  private async runCheck(): Promise<PluginUpdateStatus> {
    this.phase = 'checking';
    this.error = undefined;
    this.message = undefined;
    this.activeRunsBlocking = undefined;

    try {
      const url = `${this.registryUrl}/${encodeURIComponent(this.packageName)}/latest`;
      const res = await this.fetchImpl(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
      });
      this.checkedAt = new Date().toISOString();

      if (res.status === 404) {
        this.latestVersion = undefined;
        this.updateAvailable = false;
        this.pendingRelease = undefined;
        this.phase = 'up_to_date';
        this.message = 'Package not published on npm yet.';
        return this.getStatus();
      }
      if (!res.ok) {
        throw new Error(`npm registry returned HTTP ${res.status}.`);
      }

      const data = (await res.json()) as {
        version?: unknown;
        dist?: { tarball?: unknown; integrity?: unknown; shasum?: unknown };
      };
      if (typeof data.version !== 'string' || !data.version.trim()) {
        throw new Error('Registry response missing version field.');
      }
      const latestVersion = data.version.trim();
      const tarballUrl = typeof data.dist?.tarball === 'string' ? data.dist.tarball.trim() : '';
      const integrity = typeof data.dist?.integrity === 'string' ? data.dist.integrity.trim() : undefined;
      const shasum = typeof data.dist?.shasum === 'string' ? data.dist.shasum.trim() : undefined;

      this.latestVersion = latestVersion;
      const isNewer = compareSemver(latestVersion, this.currentVersion) > 0;
      this.updateAvailable = isNewer;

      if (!isNewer) {
        this.pendingRelease = undefined;
        await this.cleanupStaged();
        this.phase = 'up_to_date';
        return this.getStatus();
      }

      if (!tarballUrl) {
        throw new Error('Registry response missing dist.tarball URL.');
      }
      assertValidTarballUrl(tarballUrl);

      if (this.pendingRelease?.version !== latestVersion) {
        await this.cleanupStaged();
      }
      this.pendingRelease = { version: latestVersion, tarballUrl, integrity, shasum };
      this.phase = this.stagedPackageDir ? 'staged' : 'available';
      return this.getStatus();
    } catch (err) {
      this.phase = 'error';
      this.error = formatUpdaterError(err);
      return this.getStatus();
    }
  }

  async downloadAndInstallUpdate(opts: { forceWhileBusy?: boolean } = {}): Promise<PluginUpdateStatus> {
    if (this.installInFlight) return this.installInFlight;
    this.installInFlight = this.runInstall(opts).finally(() => {
      this.installInFlight = undefined;
    });
    return this.installInFlight;
  }

  private async runInstall(opts: { forceWhileBusy?: boolean }): Promise<PluginUpdateStatus> {
    this.error = undefined;
    this.message = undefined;

    if (!this.pendingRelease || !this.updateAvailable) {
      const checked = await this.checkForUpdate();
      if (!checked.updateAvailable || !this.pendingRelease) {
        return checked;
      }
    }

    const release = this.pendingRelease;

    try {
      if (!this.stagedPackageDir || !existsSync(this.stagedPackageDir)) {
        this.phase = 'downloading';
        const validatedUrl = assertValidTarballUrl(release.tarballUrl);
        const res = await this.fetchImpl(validatedUrl.toString(), {
          signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
        });
        if (!res.ok) {
          throw new Error(`Tarball download failed with HTTP ${res.status}.`);
        }
        const tgzBytes = await readResponseBytesWithLimit(res, MAX_TARBALL_BYTES);
        verifyTarballIntegrity(tgzBytes, release.integrity, release.shasum);

        const extractRoot = mkdtempSync(path.join(os.tmpdir(), 'zerogrok-update-'));
        try {
          const tgzPath = path.join(extractRoot, 'release.tgz');
          const unpackDir = path.join(extractRoot, 'unpack');
          await mkdir(unpackDir, { recursive: true });
          await writeFile(tgzPath, tgzBytes);
          await assertSafeTarArchive(tgzPath);
          await execFileAsync('tar', ['-xzf', tgzPath, '-C', unpackDir, '--no-same-owner']);
          const packageDir = path.join(unpackDir, 'package');
          if (!existsSync(packageDir)) {
            throw new Error('Extracted tarball does not contain package/ directory.');
          }
          await verifyExtractedPackage(packageDir, release.version);
          await this.cleanupStaged();
          this.stagedExtractRoot = extractRoot;
          this.stagedPackageDir = packageDir;
        } catch (err) {
          await rm(extractRoot, { recursive: true, force: true }).catch(() => {});
          throw err;
        }
      }

      const activeRuns = this.getActiveRunCount();
      if (activeRuns > 0 && !opts.forceWhileBusy) {
        this.phase = 'staged';
        this.activeRunsBlocking = activeRuns;
        this.message = `Update ${release.version} downloaded and verified; waiting for ${activeRuns} active run(s) to finish.`;
        return this.getStatus();
      }

      this.phase = 'applying';
      this.activeRunsBlocking = undefined;

      const packageDir = this.stagedPackageDir!;
      const restartHashesBefore = await Promise.all(
        RESTART_SENSITIVE_FILES.map((rel) => hashFileIfExists(path.join(this.pluginRoot, rel))),
      );

      // Copy runtime entries into pluginRoot while preserving existing dist/bin/zerogrokd
      // when the npm tarball does not ship platform binaries.
      const entries = [...UPDATER_RUNTIME_ENTRIES];
      for (const entry of entries) {
        const src = path.join(packageDir, entry);
        const dest = path.join(this.pluginRoot, entry);
        await copyEntryAtomically(src, dest);
      }

      const restartHashesAfter = await Promise.all(
        RESTART_SENSITIVE_FILES.map((rel) => hashFileIfExists(path.join(this.pluginRoot, rel))),
      );
      const restartRequired = restartHashesBefore.some((before, i) => {
        const after = restartHashesAfter[i];
        return after !== undefined && before !== after;
      });

      this.currentVersion = release.version;
      this.updateAvailable = false;
      this.pendingRelease = undefined;
      this.reloadRequired = true;
      this.restartRequired = restartRequired;
      this.phase = restartRequired ? 'restart_required' : 'applied';
      await this.cleanupStaged();
      return this.getStatus();
    } catch (err) {
      this.phase = 'error';
      this.error = formatUpdaterError(err);
      return this.getStatus();
    }
  }

  async triggerAutoUpdateIfEnabled(): Promise<PluginUpdateStatus | undefined> {
    if (this.disposed || !this.getAutoUpdateEnabled()) return undefined;
    const status = await this.checkForUpdate();
    if (this.disposed || !this.getAutoUpdateEnabled()) return status;
    if (status.updateAvailable) {
      const applied = await this.downloadAndInstallUpdate({ forceWhileBusy: false });
      if (
        !this.disposed &&
        (applied.phase === 'applied' || applied.phase === 'restart_required') &&
        this.onAutoUpdateApplied
      ) {
        const cb = this.onAutoUpdateApplied;
        queueMicrotask(() => {
          void Promise.resolve(cb(applied)).catch(() => {});
        });
      }
      return applied;
    }
    return status;
  }

  startScheduler(): void {
    if (this.disposed || this.initialTimer || this.pollTimer) return;
    this.initialTimer = setTimeout(() => {
      this.initialTimer = undefined;
      void this.triggerAutoUpdateIfEnabled();
    }, this.initialDelayMs);
    this.initialTimer.unref?.();

    this.pollTimer = setInterval(() => {
      void this.triggerAutoUpdateIfEnabled();
    }, this.pollIntervalMs);
    this.pollTimer.unref?.();
  }

  async stopScheduler(): Promise<void> {
    this.disposed = true;
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = undefined;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    await this.cleanupStaged();
  }
}
