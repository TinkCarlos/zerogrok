#!/usr/bin/env node
// One-shot installer: `npx zerogrok` validates the bundled runtime and registers it with `agy plugin install`.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { cp, mkdir, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUNTIME_ENTRIES = ['plugin.json', 'mcp_config.json', 'hooks.json', 'assets', 'rules', 'skills', 'dist'];
const USAGE = `Usage: npx zerogrok [--dry-run]

Validates the bundled ZeroGrok plugin and installs it into Antigravity via \`agy plugin install\`.

  --dry-run   Validate only, do not install
  -h, --help  Show this help`;

function fail(message) {
  console.error(`zerogrok: ${message}`);
  process.exit(1);
}

function agy(args) {
  try {
    return execFileSync('agy', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (err) {
    if (err?.code === 'ENOENT') fail('`agy` CLI not found on PATH. Install Antigravity first.');
    fail(`agy ${args.join(' ')} failed: ${(err?.stderr || err?.message || err).toString().trim()}`);
  }
}

function validate(dir) {
  const report = JSON.parse(agy(['plugin', 'validate', dir, '--strict', '--json']));
  if (!Array.isArray(report.findings) || report.findings.length > 0) {
    fail(`plugin validation reported findings: ${JSON.stringify(report.findings)}`);
  }
}

function listPlugins() {
  const data = JSON.parse(agy(['plugin', 'list', '--json']));
  return Array.isArray(data) ? data : (data?.plugins ?? []);
}

const args = process.argv.slice(2);
if (args.includes('-h') || args.includes('--help')) {
  console.log(USAGE);
  process.exit(0);
}
const unknown = args.filter((a) => a !== '--dry-run');
if (unknown.length > 0) fail(`unknown option: ${unknown[0]}\n${USAGE}`);
const dryRun = args.includes('--dry-run');

if (Number(process.versions.node.split('.')[0]) < 24) fail(`Node.js >= 24 required (found ${process.versions.node}).`);
for (const entry of RUNTIME_ENTRIES) {
  if (!existsSync(path.join(PKG_ROOT, entry))) fail(`package is missing "${entry}"; reinstall zerogrok.`);
}

const manifest = JSON.parse(await readFile(path.join(PKG_ROOT, 'plugin.json'), 'utf8'));
const stage = mkdtempSync(path.join(os.tmpdir(), 'zerogrok-install-'));
try {
  for (const entry of RUNTIME_ENTRIES) {
    await cp(path.join(PKG_ROOT, entry), path.join(stage, entry), { recursive: true });
  }

  // The npm package ships no native binary; keep the one from an earlier full install.
  const previous = listPlugins().find((p) => p?.name === manifest.name);
  const previousBin = previous?.path && path.join(previous.path, 'dist/bin/zerogrokd');
  if (previousBin && existsSync(previousBin) && !existsSync(path.join(stage, 'dist/bin/zerogrokd'))) {
    await mkdir(path.join(stage, 'dist/bin'), { recursive: true });
    await cp(previousBin, path.join(stage, 'dist/bin/zerogrokd'));
  }

  validate(stage);
  if (dryRun) {
    console.log(`zerogrok ${manifest.version}: validation passed (dry run, nothing installed).`);
    process.exit(0);
  }

  agy(['plugin', 'install', stage]);
  const installed = listPlugins().find((p) => p?.name === manifest.name);
  if (!installed?.enabled || !installed.path || !existsSync(installed.path)) {
    fail(`post-install check failed: ${manifest.name} is not enabled in \`agy plugin list\`.`);
  }
  validate(installed.path);
  console.log(`zerogrok ${manifest.version} installed and verified at ${installed.path}.`);
  console.log('Restart your Antigravity session (or run RefreshMcpServers) to load it.');
} finally {
  await rm(stage, { recursive: true, force: true });
}
