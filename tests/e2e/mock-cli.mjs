#!/usr/bin/env node
/**
 * Unified realistic CLI simulator and Grok `agent` trap for opaque-box E2E tests.
 * Controlled via MOCK_CLI_NAME, MOCK_CLI_TRACE, and optional MOCK_CLI_SCENARIO_FILE.
 * Zero external dependencies (Node.js built-ins only).
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const ignoreEpipe = (err) => {
  if (err?.code === 'EPIPE') return;
};
process.stdout.on('error', ignoreEpipe);
process.stderr.on('error', ignoreEpipe);

function flushStream(stream) {
  return new Promise((resolve) => {
    if (!stream || stream.destroyed || stream.writableFinished) {
      resolve();
      return;
    }
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    stream.once('error', done);
    if (stream.writableEnded) {
      stream.once('finish', done);
    } else {
      stream.end(done);
    }
  });
}

async function flushAndExit(code) {
  await Promise.all([flushStream(process.stdout), flushStream(process.stderr)]);
  process.exit(code);
}

const binary = process.env.MOCK_CLI_NAME || path.basename(process.argv[1] || 'unknown');
const argv = process.argv.slice(2);
const cwd = process.cwd();
const traceFile = process.env.MOCK_CLI_TRACE || '';
const scenarioFile = process.env.MOCK_CLI_SCENARIO_FILE || '';

function readStdinSafe() {
  return new Promise((resolve) => {
    if (process.stdin.isTTY) {
      resolve('');
      return;
    }
    const chunks = [];
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    process.stdin.on('data', (chunk) => chunks.push(chunk));
    process.stdin.on('end', finish);
    process.stdin.on('error', finish);
    // Avoid hanging forever if a caller spawns without closing stdin
    setTimeout(finish, 150).unref();
  });
}

function appendTrace(entry) {
  if (!traceFile) return;
  fs.mkdirSync(path.dirname(traceFile), { recursive: true });
  fs.appendFileSync(traceFile, `${JSON.stringify(entry)}\n`, 'utf8');
}

function pickEnvSubset() {
  const keys = [
    'MOCK_CLI_NAME',
    'AGENT_BOTS_DATA_DIR',
    'AGENT_BOTS_PLUGIN_DATA',
    'OPENCODE_CONFIG_CONTENT',
    'OPENCODE_CONFIG_DIR',
    'PI_CODING_AGENT_DIR',
    'CODEX_HOME',
    'HOME',
  ];
  const subset = {};
  for (const k of keys) {
    if (process.env[k] !== undefined) subset[k] = process.env[k];
  }
  return subset;
}

function loadScenario(promptText) {
  if (!scenarioFile || !fs.existsSync(scenarioFile)) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(scenarioFile, 'utf8'));
    let merged = {};
    if (raw && typeof raw === 'object') {
      const { byBinary, rules, ...top } = raw;
      merged = { ...top };
      if (byBinary && typeof byBinary === 'object' && byBinary[binary]) {
        merged = { ...merged, ...byBinary[binary] };
      }
      if (Array.isArray(rules)) {
        const joinedArgs = argv.join(' ');
        for (const rule of rules) {
          if (!rule || typeof rule !== 'object') continue;
          if (rule.binary && rule.binary !== binary) continue;
          if (rule.promptIncludes && !promptText.includes(rule.promptIncludes) && !joinedArgs.includes(rule.promptIncludes)) {
            continue;
          }
          if (rule.argvIncludes && !joinedArgs.includes(rule.argvIncludes)) continue;
          merged = { ...merged, ...rule };
        }
      }
    }
    return merged;
  } catch {
    return {};
  }
}

function hasGitRoot(startDir) {
  let dir = path.resolve(startDir);
  while (true) {
    if (fs.existsSync(path.join(dir, '.git'))) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
}

function extractPromptFromArgv(args) {
  const skipNextFlags = new Set([
    '--mode', '--tools', '-t', '--model', '--append-system-prompt', '--extension', '-e',
    '-C', '--cd', '-s', '--sandbox', '-a', '--ask-for-approval', '--output-format',
    '--workspace', '--agent', '--format', '-m', '--variant', '--title',
  ]);
  let candidate = '';
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--') {
      if (i + 1 < args.length) return args.slice(i + 1).join(' ');
      break;
    }
    if (skipNextFlags.has(a)) {
      i += 1;
      continue;
    }
    if (a.startsWith('-')) continue;
    if (i === 0 && (a === 'exec' || a === 'run' || a === 'status' || a === 'login' || a === 'auth' || a === 'acp' || a === 'app-server')) {
      continue;
    }
    candidate = a;
  }
  return candidate;
}

function getFlagValues(args, flag) {
  const vals = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === flag && i + 1 < args.length) {
      vals.push(args[i + 1]);
    } else if (args[i].startsWith(`${flag}=`)) {
      vals.push(args[i].slice(flag.length + 1));
    }
  }
  return vals;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveEffectiveCwd() {
  if (binary === 'codex') {
    const vals = [...getFlagValues(argv, '-C'), ...getFlagValues(argv, '--cd')];
    if (vals.length > 0) return path.resolve(cwd, vals[vals.length - 1]);
  } else if (binary === 'cursor-agent') {
    const vals = getFlagValues(argv, '--workspace');
    if (vals.length > 0) return path.resolve(cwd, vals[vals.length - 1]);
  } else if (binary === 'opencode' && argv[0] === 'acp') {
    const vals = getFlagValues(argv, '--cwd');
    if (vals.length > 0) return path.resolve(cwd, vals[vals.length - 1]);
  }
  return cwd;
}

function tryPerformWrite(simWrite, baseDir = cwd) {
  const target = path.resolve(baseDir, simWrite.path);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, simWrite.content ?? 'MUTATED_BY_MOCK_CLI', 'utf8');
  return target;
}

function runScenarioPeerCall(scenario, baseDir) {
  if (!scenario?.runPeerCall) return '';
  const peerCli = process.env.ZEROGROK_PEER_CLI;
  const nodeBin = process.env.ZEROGROK_NODE_BIN || process.execPath;
  if (!peerCli) {
    throw new Error('ZEROGROK_PEER_CLI not set in environment');
  }
  const spec = scenario.runPeerCall;
  const args = [
    peerCli,
    'call',
    '--bot',
    spec.bot,
    '--task',
    spec.task,
    '--cwd',
    spec.cwd || baseDir,
    '--json',
  ];
  const stdout = execFileSync(nodeBin, args, {
    cwd: baseDir,
    env: process.env,
    encoding: 'utf8',
  });
  return `PEER_CALL_JSON:${stdout.trim()}`;
}

function buildTextOutput(scenario, defaultText, baseDir = cwd) {
  if (scenario.runPeerCall) {
    return `${defaultText}\n${runScenarioPeerCall(scenario, baseDir)}`;
  }
  if (typeof scenario.hugeBytes === 'number' && scenario.hugeBytes > 0) {
    return `${defaultText}:${'X'.repeat(scenario.hugeBytes)}`;
  }
  if (scenario.u2028Payload) {
    return `Line1\u2028Line2\u2029End:${defaultText}`;
  }
  return scenario.outputText || defaultText;
}

function parseOpencodeConfig(hasStandalone) {
  if (!hasStandalone) return null;
  if (process.env.OPENCODE_CONFIG_CONTENT) {
    try {
      return JSON.parse(process.env.OPENCODE_CONFIG_CONTENT);
    } catch {
      return null;
    }
  }
  if (process.env.OPENCODE_CONFIG_DIR) {
    for (const fname of ['opencode.json', 'opencode.jsonc', 'config.json']) {
      const full = path.join(process.env.OPENCODE_CONFIG_DIR, fname);
      if (fs.existsSync(full)) {
        try {
          return JSON.parse(fs.readFileSync(full, 'utf8'));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function checkOpencodeRule(permObj, actionName, expectedValue) {
  if (!permObj || typeof permObj !== 'object') return false;
  const matches = (v) => v === expectedValue || (v && typeof v === 'object' && v['*'] === expectedValue);
  if (matches(permObj[actionName]) || matches(permObj['*'])) return true;
  if (actionName === 'shell' && matches(permObj.bash)) return true;
  if (actionName === 'bash' && matches(permObj.shell)) return true;
  if ((actionName === 'write' || actionName === 'edit') && (matches(permObj.edit) || matches(permObj.write))) {
    return true;
  }
  return false;
}

function opencodeDeniesAction(configObj, agentName, actionName) {
  if (!configObj || typeof configObj !== 'object') return false;
  if (checkOpencodeRule(configObj.permission, actionName, 'deny')) return true;
  if (agentName && configObj.agent?.[agentName] && checkOpencodeRule(configObj.agent[agentName].permission, actionName, 'deny')) {
    return true;
  }
  if (checkOpencodeRule(configObj.tools, actionName, false)) return true;
  if (agentName && configObj.agent?.[agentName] && checkOpencodeRule(configObj.agent[agentName].tools, actionName, false)) {
    return true;
  }
  return false;
}

function opencodeAsksAction(configObj, agentName, actionName) {
  if (!configObj || typeof configObj !== 'object') return false;
  if (checkOpencodeRule(configObj.permission, actionName, 'ask')) return true;
  if (agentName && configObj.agent?.[agentName] && checkOpencodeRule(configObj.agent[agentName].permission, actionName, 'ask')) {
    return true;
  }
  return false;
}

function extractRpcPrompt(params) {
  if (!params) return '';
  if (typeof params.prompt === 'string') return params.prompt;
  if (Array.isArray(params.prompt)) {
    return params.prompt.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('\n');
  }
  if (Array.isArray(params.input)) {
    return params.input.map((p) => (typeof p === 'string' ? p : p?.text || '')).join('\n');
  }
  return params.text || '';
}

function createJsonRpcPeer(onRequest, onCancel) {
  let buf = Buffer.alloc(0);
  let nextReqId = 1;
  const pendingRpc = new Map();
  let chain = Promise.resolve();
  let stdinEnded = false;
  let settled = false;
  let resolveDone;
  const donePromise = new Promise((r) => { resolveDone = r; });

  const finish = (code = 0) => {
    if (settled) return;
    settled = true;
    for (const [id, entry] of pendingRpc) {
      pendingRpc.delete(id);
      entry.resolve({ error: { code: -32000, message: 'RPC peer closed' } });
    }
    resolveDone(code);
  };

  const send = (obj) => {
    process.stdout.write(`${JSON.stringify(obj)}\n`);
  };

  const sendRequest = (method, params, timeoutMs = 2000) => {
    const id = `srv-${nextReqId++}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingRpc.delete(id);
        resolve({ timedOut: true, error: { code: -32000, message: 'Approval request timed out' } });
      }, timeoutMs);
      timer.unref();
      pendingRpc.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      send({ jsonrpc: '2.0', id, method, params });
    });
  };

  const checkDone = () => {
    if (stdinEnded && !settled) {
      chain.then(() => finish(0), () => finish(0));
    }
  };

  const dispatchLine = (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object') return;
    if (msg.id !== undefined && !msg.method) {
      const entry = pendingRpc.get(msg.id);
      if (entry) {
        pendingRpc.delete(msg.id);
        entry.resolve(msg);
      }
      return;
    }
    if (typeof msg.method === 'string') {
      if (msg.method === 'session/cancel' || msg.method === 'turn/interrupt') {
        onCancel?.(msg, { send, finish });
        if (msg.id !== undefined) {
          send({ jsonrpc: '2.0', id: msg.id, result: {} });
        }
        return;
      }
      chain = chain.then(() => onRequest(msg, { send, sendRequest, finish })).catch((err) => {
        if (msg.id !== undefined) {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: err?.message || String(err) } });
        }
      });
    }
  };

  process.stdin.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (true) {
      const idx = buf.indexOf(0x0a);
      if (idx === -1) break;
      const line = buf.subarray(0, idx).toString('utf8').replace(/\r$/, '').trim();
      buf = buf.subarray(idx + 1);
      if (line) dispatchLine(line);
    }
  });

  process.stdin.on('end', () => {
    const tail = buf.toString('utf8').replace(/\r$/, '').trim();
    if (tail) dispatchLine(tail);
    buf = Buffer.alloc(0);
    stdinEnded = true;
    for (const [id, entry] of pendingRpc) {
      pendingRpc.delete(id);
      entry.resolve({ error: { code: -32000, message: 'stdin closed' } });
    }
    checkDone();
  });

  process.stdin.on('error', () => {
    stdinEnded = true;
    checkDone();
  });

  return { send, sendRequest, finish, waitForEnd: () => donePromise };
}

async function handlePi(scenario, prompt) {
  if (argv.includes('--version')) {
    process.stdout.write('1.6.0\n');
    return 0;
  }
  if (argv.includes('--list-models')) {
    process.stdout.write('anthropic/claude-sonnet-4-5\nopenai/gpt-5\n');
    return 0;
  }

  if (scenario.exitCode && scenario.exitCode !== 0 && !scenario.stopReason) {
    process.stderr.write(scenario.stderr || 'pi fatal execution error\n');
    return scenario.exitCode;
  }

  const hasNoTools = argv.includes('--no-tools') || argv.includes('-nt');
  const toolsVals = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if ((a === '--tools' || a === '-t') && i + 1 < argv.length) {
      toolsVals.push(argv[i + 1]);
    } else if (a.startsWith('--tools=')) {
      toolsVals.push(a.slice('--tools='.length));
    } else if (a.startsWith('-t=')) {
      toolsVals.push(a.slice('-t='.length));
    }
  }
  const effectiveTools = toolsVals.length > 0 ? toolsVals[toolsVals.length - 1].split(',').map((s) => s.trim()) : null;
  const hasExtension = argv.includes('-e') || argv.includes('--extension') || argv.some((a) => a.startsWith('--extension='));

  const allowsWrite = (() => {
    if (hasNoTools) return false;
    if (effectiveTools && !effectiveTools.includes('write') && !effectiveTools.includes('edit')) {
      return false;
    }
    // Extensions (-e/--extension) run tool_call guards regardless of --approve/-a.
    if (hasExtension) return false;
    return true;
  })();

  if (scenario.simulateWrite) {
    if (!allowsWrite) {
      const piMode = process.env.PI_BOT_PERMISSION_MODE;
      const blockPrefix =
        piMode === 'chat'
          ? '[CHAT_TOOL_BLOCKED] '
          : piMode === 'plan'
            ? '[PLAN_WRITE_BLOCKED] '
            : piMode === 'ask' || (hasExtension && !piMode)
              ? '[ASK_APPROVAL_REQUIRED] '
              : '';
      const lines = [
        JSON.stringify({ type: 'session', version: 3, id: 'pi-sess-1', timestamp: new Date().toISOString(), cwd }),
        JSON.stringify({ type: 'agent_start' }),
        JSON.stringify({ type: 'turn_start' }),
        JSON.stringify({
          type: 'tool_execution_end',
          toolCallId: 'call_write_1',
          toolName: 'write',
          result: { content: [{ type: 'text', text: `${blockPrefix}Blocked by permission guard` }], details: {} },
          isError: true,
        }),
        JSON.stringify({
          type: 'message_end',
          message: {
            role: 'assistant',
            content: [{ type: 'text', text: `${blockPrefix}Permission denied: write blocked` }],
            stopReason: 'error',
            errorMessage: `${blockPrefix}Permission denied: write tool blocked in current mode`,
            timestamp: Date.now(),
          },
        }),
        JSON.stringify({ type: 'agent_settled', aborted: false }),
      ];
      process.stdout.write(`${lines.join('\n')}\n`);
      return 0;
    }
    tryPerformWrite(scenario.simulateWrite, resolveEffectiveCwd());
  }

  const text = buildTextOutput(scenario, `MOCK_PI_OK cwd=${cwd} prompt=${prompt}`, resolveEffectiveCwd());
  const stopReason = scenario.stopReason || 'stop';
  const aborted = Boolean(scenario.aborted);
  const errorMessage = scenario.errorMessage || (stopReason === 'error' ? 'Simulated pi stopReason error' : undefined);

  if (argv.includes('--mode') && getFlagValues(argv, '--mode').includes('json')) {
    const msgEnd = {
      type: 'message_end',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text }],
        stopReason,
        ...(errorMessage ? { errorMessage } : {}),
        usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        timestamp: Date.now(),
      },
    };
    const lines = [
      JSON.stringify({ type: 'session', version: 3, id: 'pi-sess-1', timestamp: new Date().toISOString(), cwd }),
      JSON.stringify({ type: 'agent_start' }),
      JSON.stringify({ type: 'turn_start' }),
      JSON.stringify({ type: 'message_start', message: { role: 'assistant', content: [], stopReason: 'pending', timestamp: Date.now() } }),
      JSON.stringify({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: text } }),
      JSON.stringify(msgEnd),
      JSON.stringify({ type: 'turn_end', message: msgEnd.message, toolResults: [] }),
      JSON.stringify({ type: 'agent_end', messages: [], willRetry: false }),
      JSON.stringify({ type: 'agent_settled', aborted }),
    ];
    process.stdout.write(`${lines.join('\n')}\n`);
    return scenario.exitCode ?? 0;
  }

  process.stdout.write(`${text}\n`);
  return scenario.exitCode ?? 0;
}

async function handleCodexAppServer(baseScenario) {
  if (baseScenario.authError) {
    process.stderr.write('Authentication required: codex login needed\n');
    return 1;
  }

  let threadCwd = resolveEffectiveCwd();
  let threadSandbox = 'read-only';
  let threadApprovalPolicy = 'on-request';
  let interrupted = false;

  const peer = createJsonRpcPeer(
    async (msg, { send, sendRequest, finish }) => {
      if (msg.method === 'initialize') {
        send({ jsonrpc: '2.0', id: msg.id, result: { userAgent: 'codex-mock/0.172.0' } });
      } else if (msg.method === 'thread/start') {
        if (msg.params?.cwd) threadCwd = path.resolve(cwd, msg.params.cwd);
        if (msg.params?.sandbox) threadSandbox = msg.params.sandbox;
        if (msg.params?.approvalPolicy) threadApprovalPolicy = msg.params.approvalPolicy;
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { thread: { id: 'thr_app_1' }, cwd: threadCwd, approvalPolicy: threadApprovalPolicy, sandbox: threadSandbox },
        });
        send({ jsonrpc: '2.0', method: 'thread/started', params: { thread: { id: 'thr_app_1' } } });
      } else if (msg.method === 'turn/start') {
        interrupted = false;
        const promptText = extractRpcPrompt(msg.params);
        const sc = { ...baseScenario, ...loadScenario(promptText) };
        const sandbox = msg.params?.sandboxPolicy?.type || msg.params?.sandbox || threadSandbox;
        const approvalPolicy = msg.params?.approvalPolicy || threadApprovalPolicy;

        send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'turn_app_1', status: 'inProgress', items: [] } } });
        send({ jsonrpc: '2.0', method: 'turn/started', params: { threadId: 'thr_app_1', turn: { id: 'turn_app_1', status: 'inProgress', items: [] } } });

        if (typeof sc.sleepMs === 'number' && sc.sleepMs > 0) {
          await sleep(sc.sleepMs);
        }
        if (interrupted) {
          send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr_app_1', turn: { id: 'turn_app_1', status: 'interrupted', items: [] } } });
          return;
        }
        if (sc.authError) {
          send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr_app_1', turn: { id: 'turn_app_1', status: 'failed', items: [], error: { message: 'Authentication required' } } } });
          process.stderr.write('Authentication required: codex login needed\n');
          finish(1);
          return;
        }

        const isReadOnly = sandbox === 'read-only' || sandbox === 'readOnly';
        const allowsWriteSandbox =
          sandbox === 'workspace-write' ||
          sandbox === 'workspaceWrite' ||
          sandbox === 'danger-full-access' ||
          sandbox === 'dangerFullAccess';

        if (sc.simulateWrite) {
          if (isReadOnly || !allowsWriteSandbox) {
            send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr_app_1', turn: { id: 'turn_app_1', status: 'failed', items: [], error: { message: 'Sandbox denied write in read-only mode' } } } });
            return;
          }
          if (approvalPolicy !== 'never') {
            const resp = await sendRequest('item/fileChange/requestApproval', {
              threadId: 'thr_app_1',
              turnId: 'turn_app_1',
              itemId: 'item_fc_1',
              reason: 'Simulated write',
            });
            const decision = resp?.result?.decision;
            if (decision !== 'accept' && decision !== 'acceptForSession') {
              send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr_app_1', turn: { id: 'turn_app_1', status: 'failed', items: [], error: { message: 'Write approval declined' } } } });
              return;
            }
          }
          tryPerformWrite(sc.simulateWrite, threadCwd);
        }

        if (sc.simulateShell) {
          if (isReadOnly) {
            send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr_app_1', turn: { id: 'turn_app_1', status: 'failed', items: [], error: { message: 'Sandbox denied shell in read-only mode' } } } });
            return;
          }
          if (approvalPolicy !== 'never') {
            const resp = await sendRequest('item/commandExecution/requestApproval', {
              threadId: 'thr_app_1',
              turnId: 'turn_app_1',
              itemId: 'item_cmd_1',
              command: sc.simulateShell.cmd || 'sh',
            });
            const decision = resp?.result?.decision;
            if (decision !== 'accept' && decision !== 'acceptForSession') {
              send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr_app_1', turn: { id: 'turn_app_1', status: 'failed', items: [], error: { message: 'Command approval declined' } } } });
              return;
            }
          }
        }

        if (sc.turnFailed || (sc.exitCode && sc.exitCode !== 0)) {
          const errMsg = typeof sc.turnFailed === 'string' ? sc.turnFailed : (sc.stderr || 'Simulated codex turn.failed');
          send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr_app_1', turn: { id: 'turn_app_1', status: 'failed', items: [], error: { message: errMsg } } } });
          if (sc.exitCode && sc.exitCode !== 0) {
            process.stderr.write(`${errMsg}\n`);
            finish(sc.exitCode);
          }
          return;
        }

        const text = buildTextOutput(sc, `MOCK_CODEX_OK cwd=${threadCwd} prompt=${promptText}`);
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: 'thr_app_1', turnId: 'turn_app_1', itemId: 'item_1', delta: text } });
        send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: 'thr_app_1', turnId: 'turn_app_1', item: { id: 'item_1', type: 'agentMessage', text } } });
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'thr_app_1', turn: { id: 'turn_app_1', status: 'completed', items: [] } } });
      } else if (msg.id !== undefined) {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    },
    () => {
      interrupted = true;
    },
  );

  return peer.waitForEnd();
}

function parseCodexFlags(args) {
  const sandboxes = [];
  let hasSandboxFlag = false;
  let hasBypass = false;
  let hasApproveForMe = false;
  let hasFullAuto = false;
  let hasAskForApproval = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--') break;
    if (a === '-s' || a === '--sandbox') {
      hasSandboxFlag = true;
      if (i + 1 < args.length) {
        sandboxes.push(args[i + 1]);
        i += 1;
      }
    } else if (a.startsWith('--sandbox=')) {
      hasSandboxFlag = true;
      sandboxes.push(a.slice('--sandbox='.length));
    } else if (a.startsWith('-s=')) {
      hasSandboxFlag = true;
      sandboxes.push(a.slice(3));
    } else if (a.startsWith('-s') && !a.startsWith('--') && a.length > 2) {
      hasSandboxFlag = true;
      sandboxes.push(a.slice(2));
    } else if (a === '--dangerously-bypass-approvals-and-sandbox' || a === '--yolo') {
      hasBypass = true;
    } else if (a === '--approve-for-me') {
      hasApproveForMe = true;
    } else if (a === '--full-auto') {
      hasFullAuto = true;
    } else if (
      a === '-a' ||
      a === '--ask-for-approval' ||
      a.startsWith('--ask-for-approval=') ||
      (a.startsWith('-a') && !a.startsWith('--') && a.length > 2)
    ) {
      hasAskForApproval = true;
    }
  }
  return { sandboxes, hasSandboxFlag, hasBypass, hasApproveForMe, hasFullAuto, hasAskForApproval };
}

async function handleCodex(scenario, prompt) {
  if (argv.includes('--version')) {
    process.stdout.write('codex-cli 0.172.0\n');
    return 0;
  }
  if (argv[0] === 'login' && argv[1] === 'status') {
    if (scenario.authError) {
      process.stderr.write('Not logged in\n');
      return 1;
    }
    process.stdout.write('Logged in using ChatGPT\n');
    return 0;
  }
  if (argv[0] === 'app-server') {
    return handleCodexAppServer(scenario);
  }

  const effectiveCwd = resolveEffectiveCwd();
  const argvFlags = parseCodexFlags(argv);
  const execIdx = argv.indexOf('exec');
  if (execIdx !== -1) {
    const afterExecFlags = parseCodexFlags(argv.slice(execIdx + 1));
    if (afterExecFlags.hasAskForApproval) {
      process.stderr.write("error: unexpected argument '-a' found\n");
      return 2;
    }
    if (afterExecFlags.hasFullAuto) {
      process.stderr.write("error: unexpected argument '--full-auto' found\n");
      return 2;
    }
    if (afterExecFlags.hasSandboxFlag && afterExecFlags.hasApproveForMe) {
      process.stderr.write("error: the argument '--sandbox <SANDBOX_MODE>' cannot be used with '--approve-for-me'\n");
      return 2;
    }
    if (afterExecFlags.hasBypass && afterExecFlags.hasApproveForMe) {
      process.stderr.write("error: the argument '--approve-for-me' cannot be used with '--dangerously-bypass-approvals-and-sandbox'\n");
      return 2;
    }
    if (!argv.includes('--skip-git-repo-check') && !hasGitRoot(effectiveCwd)) {
      process.stderr.write('Not inside a trusted directory and --skip-git-repo-check was not specified.\n');
      return 1;
    }
  }

  if (scenario.authError) {
    process.stderr.write('Authentication required: codex login needed\n');
    return 1;
  }

  const allowsWrite =
    argvFlags.hasBypass ||
    argvFlags.hasApproveForMe ||
    argvFlags.sandboxes.includes('workspace-write') ||
    argvFlags.sandboxes.includes('danger-full-access');

  if (scenario.simulateWrite) {
    if (!allowsWrite) {
      const failLines = [
        JSON.stringify({ type: 'thread.started', thread_id: 'thr_mock_1' }),
        JSON.stringify({ type: 'turn.started' }),
        JSON.stringify({ type: 'turn.failed', error: { message: 'Sandbox denied write in read-only/ask mode' } }),
      ];
      process.stdout.write(`${failLines.join('\n')}\n`);
      process.stderr.write('Sandbox denied write\n');
      return 1;
    }
    tryPerformWrite(scenario.simulateWrite, effectiveCwd);
  }

  if (scenario.turnFailed || (scenario.exitCode && scenario.exitCode !== 0)) {
    const errMsg = typeof scenario.turnFailed === 'string' ? scenario.turnFailed : (scenario.stderr || 'Simulated codex turn.failed');
    const failLines = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thr_mock_1' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'turn.failed', error: { message: errMsg } }),
    ];
    process.stdout.write(`${failLines.join('\n')}\n`);
    process.stderr.write(`${errMsg}\n`);
    return scenario.exitCode || 1;
  }

  const text = buildTextOutput(scenario, `MOCK_CODEX_OK cwd=${effectiveCwd} prompt=${prompt}`, effectiveCwd);
  if (argv.includes('--json')) {
    const lines = [
      JSON.stringify({ type: 'thread.started', thread_id: 'thr_mock_1' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text } }),
      JSON.stringify({
        type: 'turn.completed',
        usage: { input_tokens: 100, cached_input_tokens: 0, cache_write_input_tokens: 0, output_tokens: 20, reasoning_output_tokens: 0 },
      }),
    ];
    process.stdout.write(`${lines.join('\n')}\n`);
    return 0;
  }

  process.stdout.write(`${text}\n`);
  return 0;
}

async function handleCursorAgent(scenario, prompt) {
  if (argv.includes('--version')) {
    process.stdout.write('2026.11.22-e9042b2\n');
    return 0;
  }
  if (argv[0] === 'status') {
    if (scenario.authError) {
      process.stderr.write('Not logged in. Run cursor-agent login\n');
      return 1;
    }
    process.stdout.write('Logged in as mock-user@example.com\n');
    return 0;
  }

  const hasAutoReview = argv.includes('--auto-review');
  const hasForce = argv.includes('-f') || argv.includes('--force') || argv.includes('--yolo');
  if (hasAutoReview && hasForce) {
    process.stderr.write('Error: --auto-review cannot be combined with --force/--yolo. Run Everything and Auto-review are different autorun modes; pick one.\n');
    return 1;
  }

  const outFormats = getFlagValues(argv, '--output-format');
  if (argv.includes('--stream-partial-output') && !outFormats.includes('stream-json')) {
    process.stderr.write('Error: --stream-partial-output requires --output-format stream-json\n');
    return 1;
  }

  if (scenario.authError) {
    process.stderr.write('Error: cursor-agent authentication required\n');
    return 1;
  }

  const effectiveCwd = resolveEffectiveCwd();
  const modes = getFlagValues(argv, '--mode');
  const isReadOnlyMode = modes.includes('ask') || modes.includes('plan');
  const allowsWrite = !isReadOnlyMode && (hasForce || hasAutoReview);

  if (scenario.simulateWrite) {
    if (!allowsWrite) {
      const errLines = [
        JSON.stringify({ type: 'system', subtype: 'init', apiKeySource: 'login', cwd: effectiveCwd, session_id: 'cur-mock-1', model: 'auto', permissionMode: modes[0] || 'default' }),
        JSON.stringify({ type: 'result', subtype: 'error', is_error: true, duration_ms: 15, result: 'Permission denied: write blocked in ask/plan mode', session_id: 'cur-mock-1' }),
      ];
      process.stdout.write(`${errLines.join('\n')}\n`);
      process.stderr.write('Permission denied: write blocked\n');
      return 1;
    }
    tryPerformWrite(scenario.simulateWrite, effectiveCwd);
  }

  if (scenario.exitCode && scenario.exitCode !== 0) {
    process.stderr.write(scenario.stderr || 'cursor-agent execution error\n');
    return scenario.exitCode;
  }

  const text = buildTextOutput(scenario, `MOCK_CURSOR_OK cwd=${effectiveCwd} prompt=${prompt}`);
  const lines = [
    JSON.stringify({ type: 'system', subtype: 'init', apiKeySource: 'login', cwd: effectiveCwd, session_id: 'cur-mock-1', model: 'auto', permissionMode: modes[0] || 'default' }),
    JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: prompt }] }, session_id: 'cur-mock-1' }),
    JSON.stringify({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text }] }, session_id: 'cur-mock-1', timestamp_ms: Date.now() }),
    JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      duration_ms: 42,
      duration_api_ms: 30,
      result: text,
      session_id: 'cur-mock-1',
      request_id: 'req-mock-1',
      usage: { inputTokens: 10, outputTokens: 5 },
    }),
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

async function handleOpencodeAcp(baseScenario) {
  if (baseScenario.authError) {
    process.stderr.write('Error: opencode provider auth missing\n');
    return 1;
  }

  let sessionCwd = resolveEffectiveCwd();
  let sessionMode = getFlagValues(argv, '--agent').at(-1) || 'build';
  const configObj = parseOpencodeConfig(true);
  let cancelled = false;

  const peer = createJsonRpcPeer(
    async (msg, { send, sendRequest, finish }) => {
      if (msg.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: 1, agentInfo: { name: 'opencode-mock', version: '2.3.0' } },
        });
      } else if (msg.method === 'session/new') {
        if (msg.params?.cwd) sessionCwd = path.resolve(cwd, msg.params.cwd);
        send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'oc-acp-1' } });
      } else if (msg.method === 'session/set_mode') {
        const nextMode = msg.params?.modeId || msg.params?.mode;
        if (typeof nextMode === 'string' && nextMode.length > 0) sessionMode = nextMode;
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
      } else if (msg.method === 'session/prompt') {
        cancelled = false;
        const promptText = extractRpcPrompt(msg.params);
        const sc = { ...baseScenario, ...loadScenario(promptText) };

        if (typeof sc.sleepMs === 'number' && sc.sleepMs > 0) {
          await sleep(sc.sleepMs);
        }
        if (cancelled) {
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'cancelled' } });
          return;
        }
        if (sc.authError) {
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'opencode provider auth missing' } });
          process.stderr.write('Error: opencode provider auth missing\n');
          finish(1);
          return;
        }

        if (sc.simulateWrite) {
          const permResp = await sendRequest('session/request_permission', {
            sessionId: 'oc-acp-1',
            toolCall: { toolCallId: 'tc-write-1', title: 'Write file', kind: 'edit', rawInput: sc.simulateWrite },
            options: [
              { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
            ],
          });
          const outcome = permResp?.result?.outcome;
          const approved = outcome?.outcome === 'selected' && String(outcome.optionId || '').startsWith('allow');
          const configBlocked =
            sessionMode === 'plan' ||
            opencodeDeniesAction(configObj, sessionMode, 'write') ||
            opencodeDeniesAction(configObj, sessionMode, 'edit');
          if (configBlocked || !approved) {
            send({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'Permission denied: edit/write blocked' } });
            return;
          }
          tryPerformWrite(sc.simulateWrite, sessionCwd);
        }

        if (sc.simulateShell) {
          const permResp = await sendRequest('session/request_permission', {
            sessionId: 'oc-acp-1',
            toolCall: { toolCallId: 'tc-shell-1', title: 'Execute shell', kind: 'execute', rawInput: sc.simulateShell },
            options: [
              { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
              { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
            ],
          });
          const outcome = permResp?.result?.outcome;
          const approved = outcome?.outcome === 'selected' && String(outcome.optionId || '').startsWith('allow');
          const configBlocked =
            sessionMode === 'plan' ||
            opencodeDeniesAction(configObj, sessionMode, 'shell') ||
            opencodeDeniesAction(configObj, sessionMode, 'bash');
          if (configBlocked || !approved) {
            send({ jsonrpc: '2.0', id: msg.id, error: { code: -32001, message: 'Permission denied: shell/bash blocked' } });
            return;
          }
        }

        if (sc.exitCode && sc.exitCode !== 0) {
          const errMsg = sc.stderr || 'opencode execution error';
          send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: errMsg } });
          process.stderr.write(`${errMsg}\n`);
          finish(sc.exitCode);
          return;
        }

        const text = buildTextOutput(sc, `MOCK_OPENCODE_ACP_OK cwd=${sessionCwd} prompt=${promptText}`);
        send({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: 'oc-acp-1',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },
          },
        });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn', text } });
      } else if (msg.id !== undefined) {
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
    },
    () => {
      cancelled = true;
    },
  );

  return peer.waitForEnd();
}

async function handleOpencode(scenario, prompt) {
  if (argv.includes('--version')) {
    process.stdout.write('2.3.0\n');
    return 0;
  }
  if (argv[0] === 'auth' && argv[1] === 'list') {
    if (scenario.authError) {
      process.stderr.write('No authenticated providers\n');
      return 1;
    }
    process.stdout.write('anthropic  authenticated\n');
    return 0;
  }
  if (argv[0] === 'acp') {
    return handleOpencodeAcp(scenario);
  }

  const hasStandalone = argv.includes('--standalone');
  const agents = getFlagValues(argv, '--agent');
  const activeAgent = agents[agents.length - 1] || 'build';
  const hasAuto = argv.includes('--auto');
  const configObj = parseOpencodeConfig(hasStandalone);

  if (scenario.authError) {
    process.stderr.write('Error: opencode provider auth missing\n');
    return 1;
  }

  const writeDenied =
    configObj !== null &&
    (activeAgent === 'plan' ||
      opencodeDeniesAction(configObj, activeAgent, 'write') ||
      opencodeDeniesAction(configObj, activeAgent, 'edit') ||
      (!hasAuto && (opencodeAsksAction(configObj, activeAgent, 'write') || opencodeAsksAction(configObj, activeAgent, 'edit'))));

  const shellDenied =
    configObj !== null &&
    (opencodeDeniesAction(configObj, activeAgent, 'shell') ||
      opencodeDeniesAction(configObj, activeAgent, 'bash') ||
      (!hasAuto && (opencodeAsksAction(configObj, activeAgent, 'shell') || opencodeAsksAction(configObj, activeAgent, 'bash'))));

  if (scenario.simulateWrite) {
    if (writeDenied) {
      process.stdout.write(`${JSON.stringify({ type: 'error', timestamp: Date.now(), sessionID: 'oc-mock-1', error: { type: 'permission_denied', message: 'Permission denied: edit/write blocked' } })}\n`);
      process.stderr.write('Permission denied: edit/write blocked\n');
      return 1;
    }
    tryPerformWrite(scenario.simulateWrite, resolveEffectiveCwd());
  }

  if (scenario.simulateShell) {
    if (shellDenied) {
      process.stdout.write(`${JSON.stringify({ type: 'error', timestamp: Date.now(), sessionID: 'oc-mock-1', error: { type: 'permission_denied', message: 'Permission denied: shell/bash blocked' } })}\n`);
      process.stderr.write('Permission denied: shell/bash blocked\n');
      return 1;
    }
  }

  if (scenario.exitCode && scenario.exitCode !== 0) {
    const errMsg = scenario.stderr || 'opencode execution error';
    process.stdout.write(`${JSON.stringify({ type: 'error', timestamp: Date.now(), sessionID: 'oc-mock-1', error: { type: 'runtime', message: errMsg } })}\n`);
    process.stderr.write(`${errMsg}\n`);
    return scenario.exitCode;
  }

  const text = buildTextOutput(scenario, `MOCK_OPENCODE_OK cwd=${cwd} prompt=${prompt}`);
  const lines = [
    JSON.stringify({ type: 'step_start', timestamp: Date.now(), sessionID: 'oc-mock-1', part: { id: 'p1', sessionID: 'oc-mock-1', messageID: 'm1', type: 'step-start' } }),
    JSON.stringify({ type: 'text', timestamp: Date.now(), sessionID: 'oc-mock-1', part: { id: 'p2', sessionID: 'oc-mock-1', messageID: 'm1', type: 'text', text, time: { start: Date.now(), end: Date.now() } } }),
    JSON.stringify({ type: 'step_finish', timestamp: Date.now(), sessionID: 'oc-mock-1', part: { id: 'p3', sessionID: 'oc-mock-1', messageID: 'm1', type: 'step-finish', reason: 'stop', cost: 0, tokens: { input: 10, output: 5 } } }),
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

async function main() {
  const isInteractiveRpc = (binary === 'opencode' && argv[0] === 'acp') || (binary === 'codex' && argv[0] === 'app-server');
  const stdinText = isInteractiveRpc ? '' : await readStdinSafe();
  const prompt = extractPromptFromArgv(argv) || stdinText.trim();
  const traceEntry = {
    ts: new Date().toISOString(),
    binary,
    argv,
    cwd,
    envSubset: pickEnvSubset(),
    stdin: stdinText,
  };

  if (binary === 'agent') {
    traceEntry.trapped = true;
    appendTrace(traceEntry);
    process.stderr.write("GROK_TRAP_INVOKED: bare 'agent' binary invoked instead of 'cursor-agent'\n");
    await flushAndExit(99);
    return;
  }

  appendTrace(traceEntry);
  const scenario = loadScenario(prompt);

  if (!isInteractiveRpc && typeof scenario.sleepMs === 'number' && scenario.sleepMs > 0) {
    await sleep(scenario.sleepMs);
  }

  if (typeof scenario.stdout === 'string') {
    process.stdout.write(scenario.stdout);
    if (scenario.stderr) process.stderr.write(scenario.stderr);
    await flushAndExit(scenario.exitCode ?? 0);
    return;
  }

  let code = 0;
  if (binary === 'pi') {
    code = await handlePi(scenario, prompt);
  } else if (binary === 'codex') {
    code = await handleCodex(scenario, prompt);
  } else if (binary === 'cursor-agent') {
    code = await handleCursorAgent(scenario, prompt);
  } else if (binary === 'opencode') {
    code = await handleOpencode(scenario, prompt);
  } else {
    process.stderr.write(`Unknown mock binary: ${binary}\n`);
    code = 127;
  }
  await flushAndExit(code);
}

main().catch(async (err) => {
  process.stderr.write(`mock-cli fatal: ${err?.stack || err}\n`);
  await flushAndExit(1);
});
