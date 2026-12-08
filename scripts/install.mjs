import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { cp, mkdir, readFile, readdir, rename, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertBuildManifest, buildManifest } from '../src/mcp/artifacts.ts';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNTIME_ENTRIES = ['plugin.json', 'mcp_config.json', 'hooks.json', 'assets', 'rules', 'skills', 'dist'];
const REQUIRED_DIST_FILES = [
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
];

function printUsage() {
  console.log(`Usage: node scripts/install.mjs [options]

Options:
  --dry-run         Validate source and staged runtime bundle without installing
  --source <dir>    Plugin source directory (default: repository root)
  --target <dir>    Copy validated runtime bundle into <dir> instead of agy plugin install
  --home <dir>      Override HOME passed to agy CLI commands
  --no-build        Skip running scripts/build.mjs
  --json            Print machine-readable JSON output
  -h, --help        Show this help message
`);
}

function parseArgs(argv) {
  const opts = {
    dryRun: false,
    source: REPO_ROOT,
    target: undefined,
    home: undefined,
    noBuild: false,
    json: false,
    help: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--no-build') {
      opts.noBuild = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--source' && i + 1 < argv.length) {
      opts.source = path.resolve(argv[++i]);
    } else if (arg.startsWith('--source=')) {
      opts.source = path.resolve(arg.slice('--source='.length));
    } else if (arg === '--target' && i + 1 < argv.length) {
      opts.target = path.resolve(argv[++i]);
    } else if (arg.startsWith('--target=')) {
      opts.target = path.resolve(arg.slice('--target='.length));
    } else if (arg === '--home' && i + 1 < argv.length) {
      opts.home = path.resolve(argv[++i]);
    } else if (arg.startsWith('--home=')) {
      opts.home = path.resolve(arg.slice('--home='.length));
    } else {
      throw new Error(`Unknown or incomplete option: ${arg}`);
    }
  }

  return opts;
}

function runCmd(cmd, args, cwd, env) {
  try {
    const stdout = execFileSync(cmd, args, {
      cwd,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    const e = err;
    return {
      status: typeof e?.status === 'number' ? e.status : 1,
      stdout: typeof e?.stdout === 'string' ? e.stdout : '',
      stderr: typeof e?.stderr === 'string' ? e.stderr : e instanceof Error ? e.message : String(e),
    };
  }
}

function validateWithAgy(dir, env) {
  const res = runCmd('agy', ['plugin', 'validate', dir, '--strict', '--json'], dir, env);
  let report;
  const raw = res.stdout.trim() || res.stderr.trim();
  if (raw) {
    try {
      report = JSON.parse(raw);
    } catch {
      report = undefined;
    }
  }
  if (res.status !== 0 || !Array.isArray(report?.findings) || report.findings.length > 0) {
    const detail = raw || `exit ${res.status}`;
    throw new Error(`agy plugin validate --strict failed for ${dir}: ${detail}`);
  }
  return report;
}

async function verifyBuildManifest(root) {
  const dist = path.join(root, 'dist');
  const [manifestText, runtime, manager, inlineCard] = await Promise.all([
    'build-manifest.json', 'mcp/runtime.mjs', 'ui/manager.html', 'ui/inline-card.html',
  ].map((file) => readFile(path.join(dist, file))));
  const ui = { manager: manager.toString('utf8'), inlineCard: inlineCard.toString('utf8') };
  assertBuildManifest(manifestText.toString('utf8'), buildManifest(runtime, ui), ui);
}

async function copyEntryAtomically(source, target) {
  if ((await stat(source)).isDirectory()) {
    await mkdir(target, { recursive: true });
    const entries = await readdir(source);
    // The reload shell treats the manifest as the publication marker.
    if (entries.includes('build-manifest.json')) {
      entries.push(...entries.splice(entries.indexOf('build-manifest.json'), 1));
    }
    for (const entry of entries) {
      await copyEntryAtomically(path.join(source, entry), path.join(target, entry));
    }
    return;
  }
  const temp = `${target}.${randomUUID()}.tmp`;
  try {
    await cp(source, temp);
    await rename(temp, target);
  } finally {
    await rm(temp, { force: true });
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    printUsage();
    return;
  }

  const env = opts.home ? { ...process.env, HOME: opts.home } : process.env;

  if (!opts.noBuild && opts.source === REPO_ROOT && existsSync(path.join(REPO_ROOT, 'scripts/build.mjs'))) {
    const buildRes = runCmd(process.execPath, [path.join(REPO_ROOT, 'scripts/build.mjs')], REPO_ROOT, env);
    if (buildRes.status !== 0) {
      throw new Error(`Build failed: ${buildRes.stderr || buildRes.stdout}`);
    }
  }

  // 1. Preflight validate source directory
  validateWithAgy(opts.source, env);

  // 2. Verify all required runtime entries and dist outputs exist
  for (const rel of [...RUNTIME_ENTRIES, ...REQUIRED_DIST_FILES]) {
    const full = path.join(opts.source, rel);
    if (!existsSync(full)) {
      throw new Error(`Missing required plugin artifact: ${full}`);
    }
  }

  const manifest = JSON.parse(await readFile(path.join(opts.source, 'plugin.json'), 'utf8'));
  const pluginName = manifest.name || 'zerogrok';

  // 3. Stage ONLY runtime entries into an isolated temp directory
  const stageDir = mkdtempSync(path.join(os.tmpdir(), 'agb-stage-'));
  try {
    for (const entry of RUNTIME_ENTRIES) {
      await cp(path.join(opts.source, entry), path.join(stageDir, entry), { recursive: true });
    }

    await verifyBuildManifest(stageDir);
    const stageReport = validateWithAgy(stageDir, env);

    if (opts.dryRun) {
      const payload = {
        ok: true,
        dryRun: true,
        name: pluginName,
        sourceDir: opts.source,
        targetDir: opts.target ?? 'agy-plugin-default',
        stagedEntries: RUNTIME_ENTRIES,
        findings: stageReport.findings ?? [],
      };
      if (opts.json) {
        console.log(JSON.stringify(payload, null, 2));
      } else {
        console.log(`Dry-run validation passed for ${pluginName} (${opts.source}).`);
      }
      return;
    }

    if (opts.target) {
      await mkdir(opts.target, { recursive: true });
      for (const entry of RUNTIME_ENTRIES) {
        await copyEntryAtomically(path.join(stageDir, entry), path.join(opts.target, entry));
      }
      await verifyBuildManifest(opts.target);
      const targetReport = validateWithAgy(opts.target, env);
      const payload = {
        ok: true,
        dryRun: false,
        name: pluginName,
        mode: 'target',
        targetDir: opts.target,
        findings: targetReport.findings ?? [],
      };
      if (opts.json) {
        console.log(JSON.stringify(payload, null, 2));
      } else {
        console.log(`Installed ${pluginName} runtime bundle to ${opts.target}.`);
      }
      return;
    }

    // Default: install into Antigravity via `agy plugin install`
    const installRes = runCmd('agy', ['plugin', 'install', stageDir], opts.source, env);
    if (installRes.status !== 0) {
      throw new Error(`agy plugin install failed: ${installRes.stderr || installRes.stdout}`);
    }

    const listRes = runCmd('agy', ['plugin', 'list', '--json'], opts.source, env);
    if (listRes.status !== 0) {
      throw new Error(`agy plugin list --json failed: ${listRes.stderr || listRes.stdout}`);
    }
    const listData = JSON.parse(listRes.stdout);
    const plugins = Array.isArray(listData) ? listData : listData?.plugins ?? [];
    const installed = plugins.find((p) => p && p.name === pluginName);
    if (!installed || !installed.enabled || !installed.path || !existsSync(installed.path)) {
      throw new Error(`Post-install check failed: ${pluginName} not enabled/present in agy plugin list.`);
    }

    const installedReport = validateWithAgy(installed.path, env);
    const payload = {
      ok: true,
      dryRun: false,
      name: pluginName,
      mode: 'agy',
      installedPath: installed.path,
      enabled: installed.enabled,
      findings: installedReport.findings ?? [],
    };
    if (opts.json) {
      console.log(JSON.stringify(payload, null, 2));
    } else {
      console.log(`Installed and verified ${pluginName} at ${installed.path}.`);
    }
  } finally {
    await rm(stageDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  if (process.argv.includes('--json')) {
    console.error(JSON.stringify({ ok: false, error: message }));
  } else {
    console.error(`Error: ${message}`);
  }
  process.exit(1);
});
