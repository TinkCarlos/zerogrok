import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');

describe('Antigravity Plugin Manifest Validation', () => {
  it('passes agy plugin validate --strict --json with zero findings', async () => {
    const { stdout } = await execFileAsync(
      'agy',
      ['plugin', 'validate', REPO_ROOT, '--strict', '--json'],
      { cwd: REPO_ROOT },
    );
    const report = JSON.parse(stdout);
    assert.equal(report.name, 'zerogrok');
    assert.deepEqual(report.findings, []);
    assert.equal(report.components.hooks, 1);
    assert.equal(report.components.mcpServers, 1);
    assert.equal(report.components.rules, 1);
    assert.equal(report.components.skills, 1);
  });

  it('uses strict JSON manifests and frontmatter-free AGENTS.md under 3KB', async () => {
    const pluginJson = JSON.parse(await readFile(path.join(REPO_ROOT, 'plugin.json'), 'utf8'));
    assert.equal(pluginJson.name, 'zerogrok');
    assert.equal(pluginJson.displayName, 'ZeroGrok');
    assert.equal(pluginJson.logo, 'assets/logo.svg');
    assert.ok(pluginJson.suggestedPrompts.length <= 3);

    const mcpConfig = JSON.parse(await readFile(path.join(REPO_ROOT, 'mcp_config.json'), 'utf8'));
    assert.deepEqual(mcpConfig.mcpServers.bots.args, ['${PLUGIN_ROOT}/dist/mcp/server.mjs']);

    const hooksConfig = JSON.parse(await readFile(path.join(REPO_ROOT, 'hooks.json'), 'utf8'));
    assert.equal(
      hooksConfig['agent-bots-routing'].PreInvocation[0].command,
      'node ./dist/hooks/pre-invocation.mjs',
    );
    assert.equal(
      hooksConfig['agent-bots-routing'].Stop[0].command,
      'node ./dist/hooks/stop.mjs',
    );

    const rulesMd = await readFile(path.join(REPO_ROOT, 'rules/AGENTS.md'), 'utf8');
    assert.ok(!rulesMd.startsWith('---'));
    assert.ok(Buffer.byteLength(rulesMd, 'utf8') <= 3_072);
    assert.doesNotMatch(rulesMd, /Mandatory routing/i);
    assert.match(rulesMd, /selective/i);
    assert.match(rulesMd, /dispatch_bot/);
    assert.match(rulesMd, /do NOT force/i);
    assert.match(rulesMd, /complex/i);
    assert.match(rulesMd, /severe/i);
    assert.match(rulesMd, /invoke_subagent/);
    assert.match(rulesMd, /exit_plan_mode/);
    assert.match(rulesMd, /NEVER/i);
    assert.match(rulesMd, /`claude`/);
  });
});
