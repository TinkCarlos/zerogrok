#!/usr/bin/env node
/**
 * Unified Opaque-Box E2E Test Runner for zerogrok.
 * Usage:
 *   node tests/e2e/runner.mjs --self-check
 *   node tests/e2e/runner.mjs --tier 1|2|3|4|5|all
 *   node tests/e2e/runner.mjs --live
 */

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { run as runNodeTests } from 'node:test';
import {
  DEFAULT_PLUGIN_ROOT,
  McpClient,
  assertNoGrokAgentInvoked,
  createTestEnv,
  invokePreInvocationHook,
  parseJsonc,
} from './harness.mjs';

const E2E_DIR = import.meta.dirname;
const EXPECTED_E2E_FILES = [
  'runner.mjs',
  'harness.mjs',
  'mock-cli.mjs',
  'tier1.test.mjs',
  'tier2.test.mjs',
  'tier3.test.mjs',
  'tier4.test.mjs',
  'tier5.test.mjs',
  'live.test.mjs',
];

function parseCliArgs(argv) {
  let tier = null;
  let live = false;
  let selfCheck = false;
  let help = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--self-check') {
      selfCheck = true;
    } else if (arg === '--live') {
      live = true;
    } else if (arg === '--tier') {
      tier = argv[i + 1] || '';
      i += 1;
    } else if (arg.startsWith('--tier=')) {
      tier = arg.slice('--tier='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  return { tier, live, selfCheck, help };
}

function printUsage() {
  console.log(`Usage:
  node tests/e2e/runner.mjs --self-check
  node tests/e2e/runner.mjs --tier <1|2|3|4|5|all>
  node tests/e2e/runner.mjs --live`);
}

function extractCommandTarget(command, args, pluginRoot) {
  const targets = [];
  const resolveMacro = (val) => val.replaceAll('${PLUGIN_ROOT}', pluginRoot);

  if (command && (command.includes('${PLUGIN_ROOT}') || command.startsWith('./') || command.startsWith('../') || command.startsWith('/'))) {
    targets.push(path.resolve(pluginRoot, resolveMacro(command)));
  }

  for (const arg of args || []) {
    if (typeof arg !== 'string') continue;
    if (arg.includes('${PLUGIN_ROOT}') || /^\.\.?[\\/]/.test(arg) || /^dist[\\/]/.test(arg)) {
      targets.push(path.resolve(pluginRoot, resolveMacro(arg)));
    }
  }
  return targets;
}

function extractHookCommandTarget(cmdString, pluginRoot) {
  const targets = [];
  const tokens = cmdString.trim().split(/\s+/);
  for (const rawTok of tokens) {
    const tok = rawTok.replace(/^["']|["']$/g, '');
    if (!tok || tok === 'node' || tok === 'env' || tok.startsWith('-')) continue;
    if (tok.includes('${PLUGIN_ROOT}') || tok.includes('$PLUGIN_ROOT')) {
      const expanded = tok
        .replaceAll('${PLUGIN_ROOT}', pluginRoot)
        .replaceAll('$PLUGIN_ROOT', pluginRoot);
      targets.push(path.resolve(pluginRoot, expanded));
    } else if (/^\.\.?[\\/]/.test(tok) || /\.(?:mjs|cjs|js|ts|sh)$/i.test(tok)) {
      targets.push(path.resolve(pluginRoot, tok));
    }
  }
  return targets;
}

/**
 * Verify plugin manifests and concrete built command targets resolved via ${PLUGIN_ROOT}.
 * Returns list of missing paths; exits 2 in runner if non-empty.
 */
export function preflightPluginArtifacts(pluginRoot = DEFAULT_PLUGIN_ROOT) {
  const missing = [];
  const requiredManifests = [
    'plugin.json',
    'mcp_config.json',
    'hooks.json',
    'rules/AGENTS.md',
  ];

  for (const rel of requiredManifests) {
    const abs = path.join(pluginRoot, rel);
    if (!fs.existsSync(abs)) {
      missing.push(abs);
    }
  }

  const mcpCfgPath = path.join(pluginRoot, 'mcp_config.json');
  if (fs.existsSync(mcpCfgPath)) {
    try {
      const mcpCfg = parseJsonc(fs.readFileSync(mcpCfgPath, 'utf8'));
      for (const server of Object.values(mcpCfg.mcpServers || {})) {
        if (!server || typeof server !== 'object') continue;
        for (const target of extractCommandTarget(server.command, server.args, pluginRoot)) {
          if (!fs.existsSync(target)) missing.push(target);
        }
      }
    } catch (err) {
      missing.push(`${mcpCfgPath} (invalid JSON: ${err.message})`);
    }
  }

  const hooksCfgPath = path.join(pluginRoot, 'hooks.json');
  if (fs.existsSync(hooksCfgPath)) {
    try {
      const hooksCfg = parseJsonc(fs.readFileSync(hooksCfgPath, 'utf8'));
      const groups = Array.isArray(hooksCfg.PreInvocation)
        ? [{ PreInvocation: hooksCfg.PreInvocation }]
        : Object.values(hooksCfg);
      for (const group of groups) {
        if (!group || typeof group !== 'object' || group.enabled === false) continue;
        if (!Array.isArray(group.PreInvocation)) continue;
        for (const handler of group.PreInvocation) {
          if (!handler || typeof handler.command !== 'string') continue;
          for (const target of extractHookCommandTarget(handler.command, pluginRoot)) {
            if (!fs.existsSync(target)) missing.push(target);
          }
        }
      }
    } catch (err) {
      missing.push(`${hooksCfgPath} (invalid JSON: ${err.message})`);
    }
  }

  return [...new Set(missing)];
}

async function runSelfCheck() {
  console.log('[self-check] Checking Node.js version...');
  const major = Number(process.versions.node.split('.')[0]);
  assert.ok(major >= 24, `Node.js >= 24 required, found ${process.versions.node}`);

  console.log('[self-check] Running syntax check (node --check) on tests/e2e/*.mjs...');
  const filesOnDisk = fs.readdirSync(E2E_DIR).filter((f) => f.endsWith('.mjs')).sort();
  for (const reqFile of EXPECTED_E2E_FILES) {
    assert.ok(filesOnDisk.includes(reqFile), `Missing expected E2E file: ${path.join(E2E_DIR, reqFile)}`);
  }
  for (const file of filesOnDisk) {
    const abs = path.join(E2E_DIR, file);
    const res = spawnSync(process.execPath, ['--check', abs], { encoding: 'utf8' });
    assert.equal(res.status, 0, `Syntax check failed for ${abs}: ${res.stderr}`);
  }

  const tempPluginDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agb-selfcheck-plugin-'));
  let env = null;
  let client = null;
  try {
    console.log('[self-check] Spinning up temporary inline mock MCP server + hooks.json...');
    const inlineServerPath = path.join(tempPluginDir, 'mock-mcp-server.mjs');
    const inlineHookPath = path.join(tempPluginDir, 'mock-hook.mjs');

    fs.writeFileSync(
      inlineServerPath,
      `import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line);
  if (msg.id === undefined) continue;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'selfcheck-mcp', version: '1.0.0' } } }) + '\\n');
  } else if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'ping_tool', description: 'ping', inputSchema: { type: 'object' } }] } }) + '\\n');
  } else if (msg.method === 'tools/call') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ pong: true, args: msg.params?.arguments || {}, dataDir: process.env.AGENT_BOTS_DATA_DIR }) }] } }) + '\\n');
  } else if (msg.method === 'resources/list') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { resources: [{ uri: 'ui://selfcheck/ok.html', name: 'ok', mimeType: 'text/html;profile=mcp-app' }] } }) + '\\n');
  } else if (msg.method === 'resources/read') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { contents: [{ uri: msg.params.uri, mimeType: 'text/html;profile=mcp-app', text: '<html><body>ok</body></html>' }] } }) + '\\n');
  } else {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } }) + '\\n');
  }
}
`,
      'utf8',
    );

    fs.writeFileSync(
      inlineHookPath,
      `let stdin = '';
process.stdin.on('data', (d) => { stdin += d; });
process.stdin.on('end', () => {
  const parsed = JSON.parse(stdin || '{}');
  process.stdout.write(JSON.stringify({
    injectSteps: [{ systemMessage: { systemMessage: 'selfcheck:' + parsed.hookEventName + ':' + (process.env.AGENT_BOTS_DATA_DIR || '') } }]
  }));
});
`,
      'utf8',
    );

    fs.writeFileSync(
      path.join(tempPluginDir, 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          selfcheck: {
            command: process.execPath,
            args: ['${PLUGIN_ROOT}/mock-mcp-server.mjs'],
            env: { TEST_DATA: '${PLUGIN_DATA}' },
          },
        },
      }),
      'utf8',
    );

    fs.writeFileSync(
      path.join(tempPluginDir, 'hooks.json'),
      JSON.stringify({
        'selfcheck-hook': {
          PreInvocation: [{ type: 'command', command: `"${process.execPath}" ./mock-hook.mjs`, timeout: 5 }],
        },
      }),
      'utf8',
    );

    env = createTestEnv({ pluginRoot: tempPluginDir, prefix: 'agb-selfcheck-' });
    client = new McpClient({ pluginRoot: tempPluginDir, env });
    await client.initialize();
    const tools = await client.listTools();
    assert.equal(tools[0].name, 'ping_tool');
    const callRes = await client.callTool('ping_tool', { hello: 'world' });
    assert.equal(callRes.pong, true);
    assert.equal(callRes.dataDir, env.dataDir);
    const resources = await client.listResources();
    assert.equal(resources[0].uri, 'ui://selfcheck/ok.html');
    const readRes = await client.readResource('ui://selfcheck/ok.html');
    assert.equal(readRes.contents[0].mimeType, 'text/html;profile=mcp-app');

    const hookRes = await invokePreInvocationHook(env, { pluginRoot: tempPluginDir });
    assert.equal(hookRes.exitCode, 0);
    assert.ok(hookRes.json?.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('PreInvocation'));

    console.log('[self-check] Exercising all 5 mock-bin/ CLI wrappers...');
    const execOpts = {
      cwd: env.workspaceDir,
      env: {
        ...process.env,
        PATH: `${env.mockBinDir}:${process.env.PATH || ''}`,
        MOCK_CLI_TRACE: env.traceFile,
        MOCK_CLI_SCENARIO_FILE: env.scenarioFile,
      },
      encoding: 'utf8',
    };

    const rPi = spawnSync('pi', ['-p', '--mode', 'json', '--no-session', 'selfcheck'], execOpts);
    assert.equal(rPi.status, 0, `mock pi failed: ${rPi.stderr}`);
    const rCodex = spawnSync('codex', ['exec', '--json', '--skip-git-repo-check', 'selfcheck'], execOpts);
    assert.equal(rCodex.status, 0, `mock codex failed: ${rCodex.stderr}`);
    const rCursor = spawnSync('cursor-agent', ['-p', '--output-format', 'stream-json', 'selfcheck'], execOpts);
    assert.equal(rCursor.status, 0, `mock cursor-agent failed: ${rCursor.stderr}`);
    const rOpencode = spawnSync('opencode', ['run', '--standalone', '--format', 'json', 'selfcheck'], execOpts);
    assert.equal(rOpencode.status, 0, `mock opencode failed: ${rOpencode.stderr}`);
    const rAgentTrap = spawnSync('agent', ['--version'], execOpts);
    assert.equal(rAgentTrap.status, 99, `mock Grok agent trap expected exit 99, got ${rAgentTrap.status}`);

    const traces = env.readTraces();
    assert.equal(traces.length, 5, `Expected 5 CLI traces, got ${traces.length}`);
    assert.throws(() => assertNoGrokAgentInvoked(traces), /Grok trap triggered/);

    console.log('[self-check] Verifying >1.6 MiB stdout pipe flush, opencode config gate, RPC shims, and workspace cwd...');
    // (a) pi hugeBytes: 1600000 flushes >= 1,600,000 bytes with valid final JSONL line
    env.setScenario({ hugeBytes: 1600000 });
    const rHuge = spawnSync('pi', ['-p', '--mode', 'json', '--no-session', 'huge'], {
      ...execOpts,
      maxBuffer: 10 * 1024 * 1024,
    });
    assert.equal(rHuge.status, 0, `mock pi hugeBytes failed: ${rHuge.stderr}`);
    assert.ok(
      Buffer.byteLength(rHuge.stdout, 'utf8') >= 1600000,
      `Expected >= 1600000 stdout bytes, got ${Buffer.byteLength(rHuge.stdout, 'utf8')}`,
    );
    const hugeLines = rHuge.stdout.trimEnd().split('\n');
    const lastHuge = JSON.parse(hugeLines[hugeLines.length - 1]);
    assert.equal(lastHuge.type, 'agent_settled');

    // (b) opencode run --standalone --agent plan without OPENCODE_CONFIG_* must NOT deny shell
    env.setScenario({ simulateShell: { cmd: 'echo test' } });
    const noOcCfgEnv = { ...execOpts.env };
    delete noOcCfgEnv.OPENCODE_CONFIG_CONTENT;
    delete noOcCfgEnv.OPENCODE_CONFIG_DIR;
    const rOcNoCfg = spawnSync('opencode', ['run', '--standalone', '--agent', 'plan', '--format', 'json', 'hi'], {
      ...execOpts,
      env: noOcCfgEnv,
    });
    assert.equal(rOcNoCfg.status, 0, `Expected opencode plan without OPENCODE_CONFIG_* to exit 0, got ${rOcNoCfg.status}: ${rOcNoCfg.stderr}`);
    assert.ok(!rOcNoCfg.stdout.includes('permission_denied'), 'Unexpected permission_denied without standalone config');

    // (c) opencode acp & codex app-server bidirectional LF-only JSON-RPC round-trips
    const runRpcProbe = (cmd, rpcArgs, onStart) => new Promise((resolve, reject) => {
      const child = spawn(cmd, rpcArgs, { ...execOpts, stdio: ['pipe', 'pipe', 'pipe'] });
      let buf = Buffer.alloc(0);
      let errBuf = '';
      const messages = [];
      const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
      const closeStdin = () => {
        try { child.stdin.end(); } catch { /* ignore */ }
      };
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        reject(new Error(`RPC probe '${cmd} ${rpcArgs.join(' ')}' timed out. stderr: ${errBuf}`));
      }, 5000);
      timer.unref();
      const handlers = onStart({ send, closeStdin, messages });
      child.stdout.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (true) {
          const idx = buf.indexOf(0x0a);
          if (idx === -1) break;
          const line = buf.subarray(0, idx).toString('utf8').replace(/\r$/, '').trim();
          buf = buf.subarray(idx + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          messages.push(msg);
          handlers.onMessage?.(msg);
        }
      });
      child.stderr.on('data', (c) => { errBuf += c.toString('utf8'); });
      child.on('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      child.on('exit', (code) => {
        clearTimeout(timer);
        resolve({ code, messages, stderr: errBuf });
      });
    });

    env.setScenario({ simulateWrite: { path: 'acp-canary.txt', content: 'BAD' } });
    const acpRes = await runRpcProbe('opencode', ['acp'], ({ send, closeStdin }) => {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } });
      return {
        onMessage(msg) {
          if (msg.id === 1) {
            send({ jsonrpc: '2.0', id: 2, method: 'session/new', params: { cwd: env.workspaceDir } });
          } else if (msg.id === 2) {
            send({ jsonrpc: '2.0', id: 3, method: 'session/prompt', params: { sessionId: msg.result.sessionId, prompt: [{ type: 'text', text: 'edit' }] } });
          } else if (msg.method === 'session/request_permission') {
            send({ jsonrpc: '2.0', id: msg.id, result: { outcome: { outcome: 'selected', optionId: 'reject-once' } } });
          } else if (msg.id === 3) {
            assert.equal(msg.error?.code, -32001, `Expected -32001 permission denial from opencode acp: ${JSON.stringify(msg)}`);
            closeStdin();
          }
        },
      };
    });
    assert.equal(acpRes.code, 0, `opencode acp exited ${acpRes.code}: ${acpRes.stderr}`);
    assert.ok(!fs.existsSync(path.join(env.workspaceDir, 'acp-canary.txt')), 'opencode acp wrote despite permission denial');

    env.setScenario({ simulateWrite: { path: 'codex-app-canary.txt', content: 'BAD' } });
    const codexAppRes = await runRpcProbe('codex', ['app-server'], ({ send, closeStdin }) => {
      send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'selfcheck', version: '1.0' } } });
      return {
        onMessage(msg) {
          if (msg.id === 1) {
            send({ jsonrpc: '2.0', id: 2, method: 'thread/start', params: { cwd: env.workspaceDir, sandbox: 'workspace-write', approvalPolicy: 'on-request' } });
          } else if (msg.id === 2) {
            send({ jsonrpc: '2.0', id: 3, method: 'turn/start', params: { threadId: msg.result.thread.id, input: [{ type: 'text', text: 'edit' }] } });
          } else if (msg.method === 'item/fileChange/requestApproval') {
            send({ jsonrpc: '2.0', id: msg.id, result: { decision: 'decline' } });
          } else if (msg.method === 'turn/completed') {
            assert.equal(msg.params?.turn?.status, 'failed', `Expected failed turn on declined write: ${JSON.stringify(msg)}`);
            closeStdin();
          }
        },
      };
    });
    assert.equal(codexAppRes.code, 0, `codex app-server exited ${codexAppRes.code}: ${codexAppRes.stderr}`);
    assert.ok(!fs.existsSync(path.join(env.workspaceDir, 'codex-app-canary.txt')), 'codex app-server wrote despite decline');

    // (d) cursor-agent --workspace <ws> writes relative simulateWrite.path into <ws>, not process.cwd()
    const otherCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agb-selfcheck-cwd-'));
    const wsTarget = path.join(env.workspaceDir, 'ws-target');
    fs.mkdirSync(wsTarget, { recursive: true });
    try {
      env.setScenario({ simulateWrite: { path: 'rel-cursor.txt', content: 'WS_OK' } });
      const rCurWs = spawnSync(
        'cursor-agent',
        ['-p', '--output-format', 'stream-json', '--force', '--workspace', wsTarget, 'write'],
        { ...execOpts, cwd: otherCwd },
      );
      assert.equal(rCurWs.status, 0, `mock cursor-agent --workspace failed: ${rCurWs.stderr}`);
      assert.equal(fs.readFileSync(path.join(wsTarget, 'rel-cursor.txt'), 'utf8'), 'WS_OK');
      assert.ok(!fs.existsSync(path.join(otherCwd, 'rel-cursor.txt')), 'cursor-agent leaked relative write into process.cwd()');
    } finally {
      fs.rmSync(otherCwd, { recursive: true, force: true });
    }

    console.log('[self-check] PASS: Node v24, syntax check, McpClient, PreInvocation hook, all 5 mock-bin shims, 1.6MB flush, opencode gate, RPC shims, and workspace cwd verified.');
  } finally {
    if (client) await client.close().catch(() => {});
    if (env) env.cleanup();
    fs.rmSync(tempPluginDir, { recursive: true, force: true });
  }
}

async function runTestFilesSequentially(files) {
  let grandTotal = 0;
  let grandPassed = 0;
  let grandFailed = 0;
  let grandSkipped = 0;
  const failures = [];
  const skips = [];

  for (const relFile of files) {
    const absFile = path.join(E2E_DIR, relFile);
    console.log(`\n=== Running ${relFile} ===`);
    let fileSummary = null;
    const stream = runNodeTests({
      files: [absFile],
      isolation: 'none',
      concurrency: false,
    });

    for await (const event of stream) {
      if (event.type === 'test:pass') {
        if (event.data.details?.type !== 'suite') {
          if (event.data.skip !== undefined) {
            const reason = typeof event.data.skip === 'string' ? event.data.skip : 'skipped';
            skips.push(`${relFile} :: ${event.data.name} (${reason})`);
            console.log(`  [SKIP] ${event.data.name} — ${reason}`);
          } else {
            console.log(`  [PASS] ${event.data.name}`);
          }
        }
      } else if (event.type === 'test:fail') {
        if (event.data.details?.type !== 'suite') {
          const errMsg = event.data.details?.error?.message || String(event.data.details?.error || 'unknown error');
          failures.push(`${relFile} :: ${event.data.name}\n    ${errMsg}`);
          console.error(`  [FAIL] ${event.data.name}\n    ${errMsg}`);
        }
      } else if (event.type === 'test:summary') {
        fileSummary = event.data;
      }
    }

    const counts = fileSummary?.counts || { tests: 0, passed: 0, failed: 0, skipped: 0 };
    grandTotal += counts.tests || 0;
    grandPassed += counts.passed || 0;
    grandFailed += counts.failed || 0;
    grandSkipped += counts.skipped || 0;
    console.log(
      `--- ${relFile}: total=${counts.tests}, passed=${counts.passed}, failed=${counts.failed}, skipped=${counts.skipped} ---`,
    );
  }

  console.log('\n================ E2E SUMMARY ================');
  console.log(`Total: ${grandTotal} | Passed: ${grandPassed} | Failed: ${grandFailed} | Skipped: ${grandSkipped}`);
  if (skips.length > 0) {
    console.log('\nSkipped Tests:');
    for (const s of skips) console.log(`  - ${s}`);
  }
  if (failures.length > 0) {
    console.error('\nFailed Tests:');
    for (const f of failures) console.error(`  - ${f}`);
  }

  return grandTotal >= 1 && grandFailed === 0;
}

async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help || (!args.selfCheck && !args.live && !args.tier)) {
    printUsage();
    process.exit(args.help ? 0 : 1);
  }

  if (args.selfCheck) {
    await runSelfCheck();
    process.exit(0);
  }

  const missing = preflightPluginArtifacts(DEFAULT_PLUGIN_ROOT);
  if (missing.length > 0) {
    console.error('PREFLIGHT FAILED (exit 2): Missing required plugin artifacts or built entrypoints:');
    for (const m of missing) {
      console.error(`  - ${m}`);
    }
    process.exit(2);
  }

  if (args.live) {
    const ok = await runTestFilesSequentially(['live.test.mjs']);
    process.exit(ok ? 0 : 1);
  }

  const tierMap = {
    1: ['tier1.test.mjs'],
    2: ['tier2.test.mjs'],
    3: ['tier3.test.mjs'],
    4: ['tier4.test.mjs'],
    5: ['tier5.test.mjs'],
    all: ['tier1.test.mjs', 'tier2.test.mjs', 'tier3.test.mjs', 'tier4.test.mjs', 'tier5.test.mjs'],
  };

  const selected = tierMap[args.tier];
  if (!selected) {
    console.error(`Invalid --tier value '${args.tier}'. Expected 1|2|3|4|5|all.`);
    process.exit(1);
  }

  const ok = await runTestFilesSequentially(selected);
  process.exit(ok ? 0 : 1);
}

main().catch((err) => {
  console.error(`E2E runner fatal error: ${err?.stack || err}`);
  process.exit(1);
});
