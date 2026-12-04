import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  BOT_ID_REGEX,
  BotCreateSchema,
  BotUpdateSchema,
  resolveDataDir,
  slugifyBotId,
  truncateUtf8,
} from '../../../src/shared/validation.ts';

describe('validation & data dir resolution', () => {
  it('slugifies ASCII and non-ASCII names into valid bot IDs', () => {
    assert.equal(slugifyBotId('  Codex Reviewer Pro!  '), 'codex-reviewer-pro');
    assert.ok(BOT_ID_REGEX.test(slugifyBotId('Pi Quick Chat')));
    const fallback = slugifyBotId('中文机器人');
    assert.match(fallback, /^bot-[0-9a-f]{8}$/);
    assert.ok(BOT_ID_REGEX.test(fallback));
    const longSlug = slugifyBotId('a-'.repeat(50) + 'end');
    assert.ok(longSlug.length <= 64);
    assert.ok(!longSlug.endsWith('-'));
  });

  it('validates create & update schemas and normalizes optional fields', () => {
    const created = BotCreateSchema.parse({
      name: 'Pi Reader',
      agent: 'pi',
      model: '   ',
      contextWindow: '500k',
      reasoningEffort: 'xhigh',
      speedMode: '',
      routingPrompt: 'Use for quick read-only questions',
      systemPrompt: '',
      permissionMode: 'plan',
      extraArgs: [],
    });
    assert.equal(created.model, undefined);
    assert.equal(created.contextWindow, '500k');
    assert.equal(created.reasoningEffort, 'xhigh');
    assert.equal(created.speedMode, undefined);
    assert.equal(created.systemPrompt, undefined);
    assert.equal(created.extraArgs, undefined);

    assert.throws(() =>
      BotCreateSchema.parse({
        name: 'Bad Effort',
        agent: 'codex',
        routingPrompt: 'x',
        permissionMode: 'chat',
        reasoningEffort: 'high";evil',
      }),
    );

    assert.throws(() =>
      BotCreateSchema.parse({
        id: 'Invalid_ID',
        name: 'Bad',
        agent: 'pi',
        routingPrompt: 'x',
        permissionMode: 'chat',
      }),
    );

    assert.throws(() =>
      BotCreateSchema.parse({
        name: 'Bad Timeout',
        agent: 'codex',
        routingPrompt: 'x',
        permissionMode: 'agent',
        timeoutMs: 100,
      }),
    );

    const unlimited = BotCreateSchema.parse({
      name: 'Unlimited Timeout',
      agent: 'pi',
      routingPrompt: 'Long job',
      permissionMode: 'full',
      timeoutMs: 0,
      idleTimeoutMs: 0,
    });
    assert.equal(unlimited.timeoutMs, 0);
    assert.equal(unlimited.idleTimeoutMs, 0);

    const updated = BotUpdateSchema.parse({
      id: 'pi-reader',
      model: null,
      contextWindow: null,
      reasoningEffort: null,
      speedMode: 'priority',
      systemPrompt: 'Focus on security',
      timeoutMs: 0,
      idleTimeoutMs: 120_000,
    });
    assert.equal(updated.model, null);
    assert.equal(updated.contextWindow, null);
    assert.equal(updated.reasoningEffort, null);
    assert.equal(updated.speedMode, 'priority');
    assert.equal(updated.systemPrompt, 'Focus on security');
    assert.equal(updated.timeoutMs, 0);
    assert.equal(updated.idleTimeoutMs, 120_000);
  });

  it('resolves data dir precedence and ignores unexpanded ${...} placeholders', () => {
    const prevEnv = {
      AGENT_BOTS_DATA_DIR: process.env.AGENT_BOTS_DATA_DIR,
      AGENT_BOTS_PLUGIN_DATA: process.env.AGENT_BOTS_PLUGIN_DATA,
      PLUGIN_DATA: process.env.PLUGIN_DATA,
    };

    try {
      process.env.AGENT_BOTS_DATA_DIR = '${AGENT_BOTS_DATA_DIR}';
      process.env.AGENT_BOTS_PLUGIN_DATA = '${PLUGIN_DATA}';
      process.env.PLUGIN_DATA = '${PLUGIN_DATA}';

      const fallback = resolveDataDir(undefined, ['node', 'server.mjs']);
      assert.equal(
        fallback,
        path.join(os.homedir(), '.gemini', 'antigravity', 'plugin_data', 'zerogrok'),
      );

      process.env.PLUGIN_DATA = '/tmp/from-plugin-data';
      assert.equal(resolveDataDir(undefined, ['node', 'server.mjs']), path.resolve('/tmp/from-plugin-data'));

      process.env.AGENT_BOTS_PLUGIN_DATA = '/tmp/from-agent-bots-plugin-data';
      assert.equal(
        resolveDataDir(undefined, ['node', 'server.mjs']),
        path.resolve('/tmp/from-agent-bots-plugin-data'),
      );

      assert.equal(
        resolveDataDir(undefined, ['node', 'server.mjs', '--data-dir=/tmp/from-cli']),
        path.resolve('/tmp/from-cli'),
      );

      process.env.AGENT_BOTS_DATA_DIR = '/tmp/from-env-override';
      assert.equal(
        resolveDataDir(undefined, ['node', 'server.mjs', '--data-dir=/tmp/from-cli']),
        path.resolve('/tmp/from-env-override'),
      );

      assert.equal(resolveDataDir('/tmp/from-explicit', ['node']), path.resolve('/tmp/from-explicit'));
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('truncates UTF-8 strings cleanly at byte limits without broken surrogates', () => {
    const text = '你好世界'.repeat(20);
    const out = truncateUtf8(text, 30, '...');
    assert.ok(Buffer.byteLength(out, 'utf8') <= 30);
    assert.ok(!out.includes('\uFFFD'));
    assert.ok(out.endsWith('...'));
  });

  it('validates FailureReportSchema on BotRunRecordSchema', async () => {
    const { BotRunRecordSchema, FailureReportSchema } = await import('../../../src/shared/validation.ts');
    const fr = FailureReportSchema.parse({
      category: 'semantic_stall',
      reason: 'guardrail tripped: SemanticStall',
      recoverable: true,
      attemptEpoch: 1,
      maxEpochs: 4,
      stepsCompleted: 3,
      toolCallsTotal: 9,
      touchedFiles: ['src/mcp/router.ts'],
      recentActions: ['tool_end:edit_file: src/mcp/router.ts'],
      recommendedAction: 'hot_swap_same_bot',
    });
    assert.equal(fr.category, 'semantic_stall');

    const parsedRun = BotRunRecordSchema.parse({
      runId: 'run-with-fr',
      botId: 'bot-dev',
      botName: 'Dev',
      agent: 'antigravity',
      permissionMode: 'full',
      cwd: '/tmp/proj',
      task: 'Fix bug',
      status: 'failed',
      exitCode: 1,
      output: 'failed output',
      commandPreview: 'agy',
      startedAt: '2026-12-03T00:00:00.000Z',
      failureReport: fr,
    });
    assert.equal(parsedRun.failureReport?.category, 'semantic_stall');
  });

  it('matches model selectors in two phases: exact profile key/display label before fuzzy shorthands', async () => {
    const { formatModelProfileLabel, matchBotModelSelectors, modelProfileKey } = await import(
      '../../../src/shared/types.ts'
    );
    const bot = {
      id: 'reviewer',
      name: 'Reviewer',
      agent: 'codex' as const,
      model: 'gpt-5',
      permissionMode: 'plan' as const,
      routingPrompt: 'Review',
      enabled: true,
      extraModels: [
        { agent: 'codex' as const, model: 'gpt-5', reasoningEffort: 'high' },
        { agent: 'codex' as const },
        { agent: 'codex' as const, model: 'gpt-6.1-terra', reasoningEffort: 'xhigh' },
      ],
      createdAt: '2026-12-04T00:00:00.000Z',
      updatedAt: '2026-12-04T00:00:00.000Z',
    };

    // Exact key "codex:gpt-5" and display label "codex/gpt-5" must resolve uniquely even when codex:gpt-5[effort=high] coexists
    const picked = matchBotModelSelectors(bot, [
      'codex:gpt-5',
      'codex/default',
      formatModelProfileLabel(bot.extraModels[2]),
    ]);
    assert.deepEqual(
      picked.map((p) => modelProfileKey(p)),
      ['codex:gpt-5', 'codex:default', 'codex:gpt-6.1-terra[effort=xhigh]'],
    );
    assert.equal(modelProfileKey(matchBotModelSelectors(bot, ['codex/gpt-5'])[0]), 'codex:gpt-5');

    // Genuinely ambiguous fuzzy shorthand ("gpt-5") still throws in Phase 2
    assert.throws(() => matchBotModelSelectors(bot, ['gpt-5', 'codex/default']), /ambiguous/i);
  });
});
