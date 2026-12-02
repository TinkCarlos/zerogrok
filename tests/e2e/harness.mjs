/**
 * Opaque-box E2E test harness for zerogrok.
 * Interacts ONLY via Antigravity plugin manifests, stdio MCP JSON-RPC,
 * PreInvocation hook subprocesses, mock-bin PATH shims, and temp workspaces.
 * Zero imports from src/ and zero external dependencies.
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import vm from 'node:vm';

export const DEFAULT_PLUGIN_ROOT = path.resolve(import.meta.dirname, '../..');
export const MOCK_CLI_PATH = path.resolve(import.meta.dirname, 'mock-cli.mjs');
export const MOCK_BINARIES = ['pi', 'codex', 'cursor-agent', 'opencode', 'agent'];

/**
 * Strip JSONC comments/trailing commas safely for plugin.json parsing.
 */
export function parseJsonc(text) {
  let out = '';
  let inString = false;
  let quote = '';
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      out += '\n';
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) i += 1;
      i += 1;
      continue;
    }
    out += ch;
  }
  const withoutTrailingCommas = out.replace(/,\s*([}\]])/g, '$1');
  return JSON.parse(withoutTrailingCommas);
}

export function createTestEnv(options = {}) {
  const pluginRoot = options.pluginRoot || DEFAULT_PLUGIN_ROOT;
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), options.prefix || 'agb-e2e-'));
  const dataDir = path.join(tempRoot, 'data');
  const workspaceDir = path.join(tempRoot, 'workspace');
  const mockBinDir = path.join(tempRoot, 'mock-bin');
  const artifactsDir = path.join(tempRoot, 'artifacts');
  const transcriptPath = path.join(tempRoot, 'transcript.jsonl');
  const traceFile = path.join(tempRoot, 'traces.jsonl');
  const scenarioFile = path.join(tempRoot, 'scenario.json');

  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(workspaceDir, { recursive: true });
  fs.mkdirSync(mockBinDir, { recursive: true });
  fs.mkdirSync(artifactsDir, { recursive: true });
  fs.writeFileSync(transcriptPath, '', 'utf8');
  fs.writeFileSync(traceFile, '', 'utf8');

  for (const binName of MOCK_BINARIES) {
    const shimPath = path.join(mockBinDir, binName);
    const script = `#!/bin/sh\nMOCK_CLI_NAME="${binName}" exec "${process.execPath}" "${MOCK_CLI_PATH}" "$@"\n`;
    fs.writeFileSync(shimPath, script, { mode: 0o755 });
    fs.chmodSync(shimPath, 0o755);
  }

  return {
    pluginRoot,
    tempRoot,
    dataDir,
    workspaceDir,
    mockBinDir,
    artifactsDir,
    transcriptPath,
    traceFile,
    scenarioFile,
    setScenario(scenario) {
      fs.writeFileSync(scenarioFile, JSON.stringify(scenario, null, 2), 'utf8');
    },
    clearScenario() {
      if (fs.existsSync(scenarioFile)) fs.unlinkSync(scenarioFile);
    },
    clearTraces() {
      fs.writeFileSync(traceFile, '', 'utf8');
    },
    readTraces() {
      return readCliTraces(traceFile);
    },
    seedCanaryFile(relPath = 'canary.txt', content = 'CANARY_DO_NOT_TOUCH_12345\n') {
      const fullPath = path.join(workspaceDir, relPath);
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      fs.writeFileSync(fullPath, content, 'utf8');
      return { path: fullPath, relPath, content };
    },
    assertCanaryUnchanged(canary) {
      assert.ok(fs.existsSync(canary.path), `Canary file deleted unexpectedly: ${canary.path}`);
      const actual = fs.readFileSync(canary.path, 'utf8');
      assert.equal(actual, canary.content, `Canary file mutated unexpectedly: ${canary.path}`);
    },
    cleanup() {
      fs.rmSync(tempRoot, { recursive: true, force: true });
    },
  };
}

export function readCliTraces(traceFile) {
  if (!fs.existsSync(traceFile)) return [];
  const raw = fs.readFileSync(traceFile, 'utf8');
  const traces = [];
  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    traces.push(JSON.parse(trimmed));
  }
  return traces;
}

export function assertNoGrokAgentInvoked(traces) {
  const grokHits = traces.filter((t) => t.binary === 'agent' || t.trapped === true);
  assert.equal(
    grokHits.length,
    0,
    `Grok trap triggered! Bare 'agent' binary was invoked ${grokHits.length} time(s): ${JSON.stringify(grokHits)}`,
  );
}

function expandPluginMacros(value, pluginRoot, dataDir) {
  if (typeof value !== 'string') return value;
  return value
    .replaceAll('${PLUGIN_ROOT}', pluginRoot)
    .replaceAll('${PLUGIN_DATA}', dataDir);
}

/**
 * Stdio JSON-RPC 2.0 client speaking strict LF-only framing (no readline!).
 */
export class McpClient {
  constructor({ pluginRoot = DEFAULT_PLUGIN_ROOT, env, serverName, timeoutMs = 15000, pathOverride, omitDataDirOverride = false, useSystemPath = false, extraEnv = {} }) {
    this.pluginRoot = pluginRoot;
    this.testEnv = env;
    this.serverName = serverName;
    this.defaultTimeoutMs = timeoutMs;
    this.pathOverride = pathOverride;
    this.omitDataDirOverride = omitDataDirOverride;
    this.useSystemPath = useSystemPath;
    this.extraEnv = extraEnv;
    this.proc = null;
    this.nextId = 1;
    this.pending = new Map();
    this.buffer = Buffer.alloc(0);
    this.stderrChunks = [];
    this.initialized = false;
    this.serverCapabilities = null;
    this.serverInfo = null;
  }

  async start() {
    if (this.proc) return;
    const mcpCfgPath = path.join(this.pluginRoot, 'mcp_config.json');
    const mcpCfg = JSON.parse(fs.readFileSync(mcpCfgPath, 'utf8'));
    const servers = mcpCfg.mcpServers || {};
    const names = Object.keys(servers);
    if (names.length === 0) {
      throw new Error(`No mcpServers defined in ${mcpCfgPath}`);
    }
    const chosenName = this.serverName || names[0];
    const entry = servers[chosenName];
    if (!entry || !entry.command) {
      throw new Error(`Invalid stdio MCP server '${chosenName}' in ${mcpCfgPath}`);
    }

    const dataDir = this.testEnv.dataDir;
    const cmd = expandPluginMacros(entry.command, this.pluginRoot, dataDir);
    const args = (entry.args || []).map((a) => expandPluginMacros(a, this.pluginRoot, dataDir));
    const expandedEnv = {};
    for (const [k, v] of Object.entries(entry.env || {})) {
      expandedEnv[k] = expandPluginMacros(String(v), this.pluginRoot, dataDir);
    }

    const basePath = this.pathOverride !== undefined
      ? this.pathOverride
      : (this.useSystemPath ? (process.env.PATH || '') : `${this.testEnv.mockBinDir}:${process.env.PATH || ''}`);

    const childEnv = {
      ...process.env,
      ...expandedEnv,
      PLUGIN_ROOT: this.pluginRoot,
      PLUGIN_DATA: dataDir,
      PATH: basePath,
      ...(this.pathOverride !== undefined ? { AGENT_BOTS_DISABLE_FALLBACK_PATHS: '1' } : {}),
      MOCK_CLI_TRACE: this.testEnv.traceFile,
      MOCK_CLI_SCENARIO_FILE: this.testEnv.scenarioFile,
      ...this.extraEnv,
    };
    if (!this.omitDataDirOverride) {
      childEnv.AGENT_BOTS_DATA_DIR = dataDir;
    } else {
      delete childEnv.AGENT_BOTS_DATA_DIR;
    }

    this.proc = spawn(cmd, args, {
      cwd: this.pluginRoot,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    this.proc.stdout.on('data', (chunk) => this.#onStdoutData(chunk));
    this.proc.stderr.on('data', (chunk) => this.stderrChunks.push(chunk));
    this.proc.on('exit', (code, signal) => {
      for (const [, req] of this.pending) {
        clearTimeout(req.timer);
        req.reject(new Error(`MCP server exited unexpectedly (code=${code}, signal=${signal}). stderr:\n${this.getStderr()}`));
      }
      this.pending.clear();
    });
    this.proc.on('error', (err) => {
      for (const [, req] of this.pending) {
        clearTimeout(req.timer);
        req.reject(err);
      }
      this.pending.clear();
    });
  }

  getStderr() {
    return Buffer.concat(this.stderrChunks).toString('utf8');
  }

  #onStdoutData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (true) {
      const nlIdx = this.buffer.indexOf(0x0a);
      if (nlIdx === -1) break;
      const lineBuf = this.buffer.subarray(0, nlIdx);
      this.buffer = this.buffer.subarray(nlIdx + 1);
      const line = lineBuf.toString('utf8').replace(/\r$/, '').trim();
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (err) {
        continue;
      }
      if (msg && msg.id !== undefined && this.pending.has(msg.id)) {
        const entry = this.pending.get(msg.id);
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        entry.resolve({ msg, rawBytes: Buffer.byteLength(line, 'utf8') });
      }
    }
  }

  async requestRaw(method, params = {}, timeoutMs = this.defaultTimeoutMs) {
    if (!this.proc) await this.start();
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`MCP request '${method}' timed out after ${timeoutMs}ms. stderr:\n${this.getStderr()}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.proc.stdin.write(`${payload}\n`);
    });
  }

  notify(method, params = {}) {
    if (!this.proc || !this.proc.stdin.writable) return;
    this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  }

  async initialize(timeoutMs = this.defaultTimeoutMs) {
    if (this.initialized) return { capabilities: this.serverCapabilities, serverInfo: this.serverInfo };
    await this.start();
    const { msg } = await this.requestRaw('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'antigravity-e2e-harness', version: '1.0.0' },
    }, timeoutMs);
    if (msg.error) {
      throw new Error(`MCP initialize failed: ${JSON.stringify(msg.error)}`);
    }
    this.serverCapabilities = msg.result?.capabilities || {};
    this.serverInfo = msg.result?.serverInfo || {};
    this.notify('notifications/initialized', {});
    this.initialized = true;
    return msg.result;
  }

  async listTools() {
    if (!this.initialized) await this.initialize();
    const { msg } = await this.requestRaw('tools/list', {});
    if (msg.error) throw new Error(`tools/list error: ${JSON.stringify(msg.error)}`);
    return msg.result?.tools || [];
  }

  async callToolRaw(name, args = {}, timeoutMs = this.defaultTimeoutMs) {
    if (!this.initialized) await this.initialize();
    const { msg, rawBytes } = await this.requestRaw('tools/call', { name, arguments: args }, timeoutMs);
    return {
      result: msg.result,
      error: msg.error,
      rawBytes,
      resultBytes: msg.result ? Buffer.byteLength(JSON.stringify(msg.result), 'utf8') : 0,
    };
  }

  async callTool(name, args = {}, timeoutMs = this.defaultTimeoutMs) {
    const raw = await this.callToolRaw(name, args, timeoutMs);
    if (raw.error) {
      const err = new Error(`MCP tool '${name}' RPC error: ${raw.error.message || JSON.stringify(raw.error)}`);
      err.rpcError = raw.error;
      throw err;
    }
    if (raw.result?.isError) {
      const payload = parseToolPayload(raw.result);
      if ((name === 'dispatch_bot' || name === 'bots_test_dispatch') && isBotDispatchResult(payload)) {
        return payload;
      }
      const text = extractToolText(raw.result);
      const err = new Error(`MCP tool '${name}' returned isError: ${text}`);
      err.toolResult = raw.result;
      throw err;
    }
    return parseToolPayload(raw.result);
  }

  async listResources() {
    if (!this.initialized) await this.initialize();
    const { msg } = await this.requestRaw('resources/list', {});
    if (msg.error) throw new Error(`resources/list error: ${JSON.stringify(msg.error)}`);
    return msg.result?.resources || [];
  }

  async readResource(uri) {
    if (!this.initialized) await this.initialize();
    const { msg } = await this.requestRaw('resources/read', { uri });
    if (msg.error) throw new Error(`resources/read error: ${JSON.stringify(msg.error)}`);
    return msg.result;
  }

  async close() {
    if (!this.proc) return;
    const p = this.proc;
    this.proc = null;
    this.initialized = false;
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      p.once('exit', finish);
      try {
        p.stdin.end();
      } catch {
        // ignore
      }
      setTimeout(() => {
        if (!done) {
          try { p.kill('SIGTERM'); } catch { /* ignore */ }
        }
      }, 150).unref();
      setTimeout(() => {
        if (!done) {
          try { p.kill('SIGKILL'); } catch { /* ignore */ }
          finish();
        }
      }, 1000).unref();
    });
  }
}

function isBotDispatchResult(payload) {
  return Boolean(
    payload &&
    typeof payload === 'object' &&
    !Array.isArray(payload) &&
    typeof payload.runId === 'string' &&
    payload.runId.length > 0 &&
    typeof payload.status === 'string',
  );
}

export function extractToolText(result) {
  if (!result || !Array.isArray(result.content)) return '';
  return result.content
    .filter((c) => c && c.type === 'text' && typeof c.text === 'string')
    .map((c) => c.text)
    .join('\n');
}

export function parseToolPayload(result) {
  if (!result) return null;
  if (result.structuredContent !== undefined) return result.structuredContent;
  const text = extractToolText(result);
  if (!text) return result;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export function extractBot(payload) {
  if (!payload || typeof payload !== 'object') return payload;
  return payload.bot ?? payload;
}

export function extractBots(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && Array.isArray(payload.bots)) return payload.bots;
  return [];
}

export function extractRuns(payload) {
  if (Array.isArray(payload)) return payload;
  if (payload && Array.isArray(payload.runs)) return payload.runs;
  return [];
}

/**
 * Parse hooks.json and invoke PreInvocation handlers identically to Antigravity:
 * /bin/sh -c <command>, cwd = hookRoot, env includes PLUGIN_ROOT, PLUGIN_DATA, AGENT_BOTS_DATA_DIR.
 */
export async function invokePreInvocationHook(env, opts = {}) {
  const pluginRoot = opts.pluginRoot || env.pluginRoot || DEFAULT_PLUGIN_ROOT;
  const hooksFile = opts.hooksFile || path.join(pluginRoot, 'hooks.json');
  const hookRoot = path.dirname(hooksFile);
  const rawHooks = JSON.parse(fs.readFileSync(hooksFile, 'utf8'));

  const handlers = [];
  if (Array.isArray(rawHooks.PreInvocation)) {
    handlers.push(...rawHooks.PreInvocation);
  } else {
    for (const [groupName, group] of Object.entries(rawHooks)) {
      if (!group || typeof group !== 'object') continue;
      if (group.enabled === false) continue;
      if (Array.isArray(group.PreInvocation)) {
        for (const h of group.PreInvocation) {
          handlers.push({ ...h, groupName });
        }
      }
    }
  }

  if (handlers.length === 0) {
    throw new Error(`No enabled PreInvocation handlers found in ${hooksFile}`);
  }

  const stdinObj = opts.stdinPayload ?? {
    conversationId: opts.conversationId || 'e2e-conv-1',
    workspacePaths: [opts.cwd || env.workspaceDir],
    transcriptPath: env.transcriptPath,
    artifactDirectoryPath: env.artifactsDir,
    modelName: 'auto',
    lastUserInput: opts.lastUserInput ?? 'Help me with a task',
    hookEventName: 'PreInvocation',
    cwd: opts.cwd || env.workspaceDir,
    invocationNum: opts.invocationNum ?? 1,
    initialNumSteps: opts.initialNumSteps ?? 0,
  };
  const stdinText = opts.rawStdin !== undefined ? opts.rawStdin : JSON.stringify(stdinObj);

  const results = [];
  for (const handler of handlers) {
    const timeoutMs = opts.timeoutMs ?? ((handler.timeout ?? 30) * 1000);
    const start = performance.now();
    const res = await new Promise((resolve, reject) => {
      const childEnv = {
        ...process.env,
        PLUGIN_ROOT: pluginRoot,
        PLUGIN_DATA: env.dataDir,
        ...opts.env,
      };
      if (!opts.omitDataDirOverride) {
        childEnv.AGENT_BOTS_DATA_DIR = env.dataDir;
      } else {
        delete childEnv.AGENT_BOTS_DATA_DIR;
      }
      const proc = spawn('/bin/sh', ['-c', handler.command], {
        cwd: hookRoot,
        env: childEnv,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const out = [];
      const err = [];
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      }, timeoutMs);
      proc.stdout.on('data', (c) => out.push(c));
      proc.stderr.on('data', (c) => err.push(c));
      proc.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      proc.on('exit', (exitCode) => {
        clearTimeout(timer);
        const stdout = Buffer.concat(out).toString('utf8');
        const stderr = Buffer.concat(err).toString('utf8');
        let json = null;
        try {
          json = stdout.trim() ? JSON.parse(stdout) : {};
        } catch {
          json = null;
        }
        resolve({
          exitCode,
          timedOut,
          stdout,
          stderr,
          json,
          durationMs: Math.round((performance.now() - start) * 100) / 100,
        });
      });
      proc.stdin.end(stdinText);
    });
    results.push(res);
  }

  return results[0];
}

function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .split(/[^a-z0-9\u4e00-\u9fff]+/i)
    .filter((w) => w.length >= 2);
}

function scoreBotMatch(userPrompt, injectedText, bot) {
  const promptLower = userPrompt.toLowerCase();
  const botTokens = new Set([
    ...tokenize(bot.routingPrompt),
    ...tokenize(bot.name),
    ...tokenize(bot.id),
    bot.agent.toLowerCase(),
  ]);
  const promptTokens = tokenize(userPrompt);
  let score = 0;
  for (const tok of promptTokens) {
    if (botTokens.has(tok)) score += 2;
  }
  if (promptLower.includes(bot.id.toLowerCase())) score += 5;
  if (promptLower.includes(bot.name.toLowerCase())) score += 5;
  if (injectedText.includes(bot.id) && injectedText.includes(bot.routingPrompt)) {
    score += 1;
  }
  return score;
}

let simTurnSeq = 0;

/**
 * Opaque-box simulation of an Antigravity turn:
 * reads rules/AGENTS.md -> calls PreInvocation hook -> lists bots ->
 * matches userPrompt to injected routingPrompts -> calls dispatch_bot ->
 * verifies external CLI execution trace.
 */
export async function runSimulatedAntigravityTurn({ mcpClient, env, userPrompt, cwd, hookOverrides = {} }) {
  const targetCwd = cwd || env.workspaceDir;
  const rulesPath = path.join(env.pluginRoot, 'rules', 'AGENTS.md');
  const rulesText = fs.readFileSync(rulesPath, 'utf8');
  assert.ok(rulesText.includes('dispatch_bot'), 'rules/AGENTS.md must instruct delegation via dispatch_bot');

  const hookResult = await invokePreInvocationHook(env, {
    conversationId: `e2e-sim-turn-${++simTurnSeq}`,
    lastUserInput: userPrompt,
    cwd: targetCwd,
    ...hookOverrides,
  });
  assert.equal(hookResult.exitCode, 0, `PreInvocation hook failed: ${hookResult.stderr}`);

  const injectedSteps = hookResult.json?.injectSteps || [];
  const injectedText = injectedSteps
    .map((s) => s?.systemMessage?.systemMessage || s?.userMessage || '')
    .join('\n');

  const tools = await mcpClient.listTools();
  const listBotsTool = tools.find((t) => t.name === 'list_bots');
  const dispatchTool = tools.find((t) => t.name === 'dispatch_bot');
  assert.ok(listBotsTool, 'list_bots tool must be exposed to model');
  assert.ok(dispatchTool, 'dispatch_bot tool must be exposed to model');

  const bots = extractBots(await mcpClient.callTool('list_bots', {})).filter((b) => b.enabled !== false);
  assert.ok(bots.length > 0, 'Expected at least one enabled bot during simulated Antigravity turn');

  // Verify PreInvocation injected active bots into turn context
  for (const bot of bots) {
    assert.ok(
      injectedText.includes(bot.id) && injectedText.includes(bot.routingPrompt),
      `PreInvocation did not inject enabled bot '${bot.id}' routingPrompt into systemMessage`,
    );
  }

  let bestBot = bots[0];
  let bestScore = -1;
  for (const bot of bots) {
    const s = scoreBotMatch(userPrompt, injectedText, bot);
    if (s > bestScore) {
      bestScore = s;
      bestBot = bot;
    }
  }
  assert.ok(bestScore > 0, `No enabled bot matched prompt '${userPrompt}'`);

  const beforeTraceCount = env.readTraces().length;
  const dispatchResult = await mcpClient.callTool('dispatch_bot', {
    botId: bestBot.id,
    task: userPrompt,
    cwd: targetCwd,
  });

  assert.equal(dispatchResult.executedBy, 'external_cli', 'Task must be executed by external CLI, not Antigravity');
  const allTraces = env.readTraces();
  assertNoGrokAgentInvoked(allTraces);
  const newTraces = allTraces.slice(beforeTraceCount);
  assert.ok(newTraces.length >= 1, 'Expected at least one new external CLI trace after dispatch_bot');

  return {
    rulesText,
    hookResult,
    injectedText,
    availableTools: tools.map((t) => t.name),
    bots,
    matchedBot: bestBot,
    dispatchResult,
    newTraces,
  };
}

/**
 * Validate inline JS inside an HTML string (supports classic scripts and ES module scripts).
 */
export function validateHtmlInlineScripts(html) {
  const scriptRegex = /<script(?:\s+([^>]*))?>([\s\S]*?)<\/script>/gi;
  const scripts = [];
  let match;
  while ((match = scriptRegex.exec(html)) !== null) {
    const attrs = match[1] || '';
    const code = match[2] || '';
    const typeMatch = /type\s*=\s*["']([^"']+)["']/i.exec(attrs);
    const scriptType = (typeMatch ? typeMatch[1] : '').toLowerCase();
    if (scriptType === 'application/json' || scriptType === 'application/ld+json') {
      JSON.parse(code);
      continue;
    }
    if (!code.trim()) continue;
    if (scriptType === 'module' || /\bimport\s+/.test(code) || /\bexport\s+/.test(code)) {
      const res = spawnSync(process.execPath, ['--check', '--input-type=module'], {
        input: code,
        encoding: 'utf8',
      });
      assert.equal(res.status, 0, `Inline module script syntax error: ${res.stderr}`);
    } else {
      // Throws SyntaxError if invalid JS
      new vm.Script(code);
    }
    scripts.push(code);
  }
  return scripts;
}

/**
 * Run `agy plugin validate <dir> --strict --json` and parse findings.
 */
export function runAgyValidate(targetDir) {
  const res = spawnSync('agy', ['plugin', 'validate', targetDir, '--strict', '--json'], {
    encoding: 'utf8',
  });
  let parsed = null;
  try {
    parsed = res.stdout?.trim() ? JSON.parse(res.stdout) : null;
  } catch {
    parsed = null;
  }
  return {
    status: res.status,
    stdout: res.stdout || '',
    stderr: res.stderr || '',
    json: parsed,
  };
}
