import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  ADAPTER_CAPABILITY_MATRIX,
  StreamTailBuffer,
  buildPrompt,
  collectPreflightWarnings,
  formatCommandPreview,
  resolveBinaryPath,
  sanitizeExtraArgs,
  splitJsonLines,
} from '../../../src/adapters/interface.ts';

describe('Adapter Shared Helpers', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(path.join(os.tmpdir(), 'agent-bots-helpers-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('redacts sensitive flags and inline Bearer/Authorization tokens in command previews', () => {
    const preview = formatCommandPreview('codex', [
      '--api-key',
      'sk-12345',
      '--auth-token=tok-abc',
      '--local-agent-api-key',
      'lak-xyz',
      '-H',
      'Authorization: Bearer header-secret',
      '-HX-Secret: topsecret',
      '-fHX-Foo: bar',
      '--header=X-Secret: val',
      '--note',
      'Authorization: Bearer inline-secret-1',
      'Bearer inline-secret-2',
    ]);

    assert.ok(!preview.includes('sk-12345'));
    assert.ok(!preview.includes('tok-abc'));
    assert.ok(!preview.includes('lak-xyz'));
    assert.ok(!preview.includes('header-secret'));
    assert.ok(!preview.includes('topsecret'));
    assert.ok(!preview.includes('X-Secret'));
    assert.ok(!preview.includes('X-Foo'));
    assert.ok(!preview.includes('inline-secret-1'));
    assert.ok(!preview.includes('inline-secret-2'));

    assert.ok(preview.includes('--api-key ***'));
    assert.ok(preview.includes('--auth-token=***'));
    assert.ok(preview.includes('--local-agent-api-key ***'));
    assert.ok(preview.includes('-H ***'));
    assert.ok(preview.includes('-H***'));
    assert.ok(preview.includes('-fH***'));
    assert.ok(preview.includes('--header=***'));
    assert.ok(preview.includes('Authorization: Bearer ***'));
    assert.ok(preview.includes('Bearer ***'));
  });

  it('redacts next argument after separated bundled -[a-zA-Z]*H flags (-fH, -vH)', () => {
    for (const flag of ['-fH', '-vH']) {
      const preview = formatCommandPreview('cursor-agent', [flag, 'X-Secret: topsecret', '--', 'hi']);
      assert.ok(!preview.includes('X-Secret'), `header name leaked for ${flag}`);
      assert.ok(!preview.includes('topsecret'), `header value leaked for ${flag}`);
      assert.ok(preview.includes(`${flag} ***`), `expected ${flag} *** in preview: ${preview}`);
    }
  });

  it('resolves executables from PATH first, skipping directories and non-executables', async () => {
    const dirA = path.join(tmpDir, 'a');
    const dirB = path.join(tmpDir, 'b');
    const fallbackDir = path.join(tmpDir, 'fallback');
    await mkdir(dirA, { recursive: true });
    await mkdir(dirB, { recursive: true });
    await mkdir(fallbackDir, { recursive: true });

    // Directory named `mycli` in dirA must be ignored even with +x
    await mkdir(path.join(dirA, 'mycli'));
    await chmod(path.join(dirA, 'mycli'), 0o755);

    // Non-executable file in dirA must be ignored
    await writeFile(path.join(dirA, 'tool2'), '#!/bin/sh\n');
    await chmod(path.join(dirA, 'tool2'), 0o644);

    // Executable symlink in dirB
    const targetBin = path.join(tmpDir, 'real-mycli');
    await writeFile(targetBin, '#!/bin/sh\necho ok\n');
    await chmod(targetBin, 0o755);
    await symlink(targetBin, path.join(dirB, 'mycli'));

    // Fallback executable
    const fallbackOnly = path.join(fallbackDir, 'fallback-tool');
    await writeFile(fallbackOnly, '#!/bin/sh\necho fb\n');
    await chmod(fallbackOnly, 0o755);

    const prevPath = process.env.PATH;
    const prevDisableFallbacks = process.env.AGENT_BOTS_DISABLE_FALLBACK_PATHS;
    try {
      process.env.PATH = `${dirA}${path.delimiter}${dirB}`;
      delete process.env.AGENT_BOTS_DISABLE_FALLBACK_PATHS;
      assert.equal(resolveBinaryPath(['mycli'], [fallbackOnly]), path.join(dirB, 'mycli'));
      assert.equal(resolveBinaryPath(['tool2'], [fallbackOnly]), fallbackOnly);
      assert.equal(resolveBinaryPath(['missing-bin'], []), null);

      process.env.AGENT_BOTS_DISABLE_FALLBACK_PATHS = '1';
      assert.equal(resolveBinaryPath(['tool2'], [fallbackOnly]), null);
      assert.equal(resolveBinaryPath(['mycli'], [fallbackOnly]), path.join(dirB, 'mycli'));
    } finally {
      process.env.PATH = prevPath;
      if (prevDisableFallbacks === undefined) {
        delete process.env.AGENT_BOTS_DISABLE_FALLBACK_PATHS;
      } else {
        process.env.AGENT_BOTS_DISABLE_FALLBACK_PATHS = prevDisableFallbacks;
      }
    }
  });

  it('splits JSONL strictly on LF and preserves U+2028/U+2029 inside JSON strings', () => {
    const line1 = JSON.stringify({
      type: 'message',
      text: 'before\u2028middle\u2029after',
    });
    const line2 = '{"type":"done","ok":true}\r';
    const raw = `\n${line1}\nnot-json-line\n[1,2,3]\n${line2}\n`;

    const parsed = splitJsonLines(raw);
    assert.equal(parsed.events.length, 2);
    assert.equal(parsed.events[0].text, 'before\u2028middle\u2029after');
    assert.equal(parsed.events[1].ok, true);
    assert.deepEqual(parsed.nonJsonLines, ['not-json-line', '[1,2,3]']);
    assert.equal(parsed.parseErrors, 1);
  });

  it('builds prompts preserving mode preamble, systemPrompt, context, and task', () => {
    assert.equal(buildPrompt('  plain task  '), 'plain task');

    const full = buildPrompt('Fix bug', 'Be concise', 'File: a.ts', 'Read-only mode');
    assert.ok(full.includes('[Mode Constraints]\nRead-only mode'));
    assert.ok(full.includes('[System Instructions]\nBe concise'));
    assert.ok(full.includes('[Context]\nFile: a.ts'));
    assert.ok(full.includes('[Task]\nFix bug'));
  });

  it('sanitizes blocked extraArgs in --flag, --flag=val, and --flag val forms', () => {
    const blocked = new Set(['--force', '-f', '--mode', '--sandbox', '--approve', '--']);
    const valueFlags = new Set(['--mode', '--sandbox', '--append-system-prompt', '--api-key']);
    const sanitized = sanitizeExtraArgs(
      [
        '--verbose',
        '-f',
        '--mode=full',
        '--sandbox',
        'disabled',
        '--timeout',
        '10',
        '--force',
      ],
      blocked,
      valueFlags,
    );
    assert.deepEqual(sanitized, ['--verbose', '--timeout', '10']);

    // Drops dangling value flags whose value is missing or stripped/flag-like, while preserving valid pairs
    assert.deepEqual(
      sanitizeExtraArgs(['--append-system-prompt', '--approve'], blocked, valueFlags),
      [],
    );
    assert.deepEqual(
      sanitizeExtraArgs(['--api-key', '--mode', 'full'], blocked, valueFlags),
      [],
    );
    assert.deepEqual(
      sanitizeExtraArgs(['--append-system-prompt'], blocked, valueFlags),
      [],
    );
    assert.deepEqual(
      sanitizeExtraArgs(['--append-system-prompt', '--'], blocked, valueFlags),
      [],
    );
    assert.deepEqual(
      sanitizeExtraArgs(['--api-key', 'sk-valid', '--append-system-prompt'], blocked, valueFlags),
      ['--api-key', 'sk-valid'],
    );
  });

  it('keeps complete data when StreamTailBuffer is within capacity', () => {
    const tail = new StreamTailBuffer(128);
    tail.push(Buffer.from('{"type":"start"}\n'));
    tail.push(Buffer.from('{"type":"result","ok":true}\n'));
    assert.equal(tail.truncated, false);
    assert.equal(tail.decode(), '{"type":"start"}\n{"type":"result","ok":true}\n');
  });

  it('preserves trailing complete JSONL lines and drops chopped leading fragments on overflow', () => {
    const tail = new StreamTailBuffer(80);
    tail.push(Buffer.from('{"type":"early","pad":"123456789012345678901234567890"}\n'));
    tail.push(Buffer.from('{"type":"mid","pad":"abcdef"}\n'));
    tail.push(Buffer.from('{"type":"turn.failed","msg":"final"}\n'));

    assert.equal(tail.truncated, true);
    const decoded = tail.decode();
    const { events, nonJsonLines } = splitJsonLines(decoded);
    assert.deepEqual(nonJsonLines, []);
    assert.equal(events.at(-1)?.type, 'turn.failed');
    assert.equal(events.at(-1)?.msg, 'final');
  });

  it('aligns multi-byte UTF-8 boundaries and handles single oversized chunks without replacement chars', () => {
    const tail = new StreamTailBuffer(16);
    const payload = Buffer.from('前缀中文字符不会被破坏末尾保留', 'utf8');
    tail.push(payload);
    assert.equal(tail.truncated, true);
    const decoded = tail.decode();
    assert.equal(decoded.includes('\uFFFD'), false);
    assert.equal(decoded.endsWith('末尾保留'), true);
  });

  it('exposes 7-engine capability matrix and collects preflight degradation warnings accurately', () => {
    assert.equal(Object.keys(ADAPTER_CAPABILITY_MATRIX).length, 7);
    assert.deepEqual(ADAPTER_CAPABILITY_MATRIX.claude.mcpBridgeModes, ['plan', 'ask', 'agent', 'full']);
    assert.deepEqual(ADAPTER_CAPABILITY_MATRIX.antigravity.mcpBridgeModes, []);
    assert.deepEqual(ADAPTER_CAPABILITY_MATRIX.acp.mcpBridgeModes, ['plan', 'ask', 'agent', 'full']);
    assert.equal(ADAPTER_CAPABILITY_MATRIX.pi.supportsContextWindow, false);
    assert.equal(ADAPTER_CAPABILITY_MATRIX.codex.supportsContextWindow, true);

    const agyWarnings = collectPreflightWarnings({
      agent: 'antigravity',
      permissionMode: 'plan',
      contextWindow: '200k',
      speedMode: 'fast',
      allowedPeerIds: ['codex-worker'],
    });
    assert.equal(agyWarnings.length, 3);
    assert.ok(agyWarnings.some((w) => w.includes('contextWindow')));
    assert.ok(agyWarnings.some((w) => w.includes('speedMode')));
    assert.ok(agyWarnings.some((w) => w.includes('allowedPeerIds')));

    const codexChatWarnings = collectPreflightWarnings({
      agent: 'codex',
      permissionMode: 'chat',
      contextWindow: '256k',
      speedMode: 'fast',
    });
    assert.equal(codexChatWarnings.length, 1);
    assert.match(codexChatWarnings[0], /strict zero-tool/);

    assert.deepEqual(
      collectPreflightWarnings({
        agent: 'pi',
        permissionMode: 'plan',
        reasoningEffort: 'high',
        allowedPeerIds: ['codex-worker'],
      }),
      [],
    );

    // pi honors PI_CURSOR_CONTEXT for Cursor-backed models, while warning on non-Cursor or unspecified models.
    assert.deepEqual(
      collectPreflightWarnings({
        agent: 'pi',
        model: 'cursor/grok-4.7',
        permissionMode: 'full',
        contextWindow: '500k',
        allowedPeerIds: ['bot-357868ec'],
      }),
      [],
    );
    assert.deepEqual(
      collectPreflightWarnings({
        agent: 'pi',
        model: 'grok-4.7',
        permissionMode: 'full',
        contextWindow: '500k',
      }),
      [],
    );
    const piNonCursorWarnings = collectPreflightWarnings({
      agent: 'pi',
      model: 'gemini-app/gemini-neon',
      permissionMode: 'full',
      contextWindow: '500k',
    });
    assert.equal(piNonCursorWarnings.length, 1);
    assert.match(piNonCursorWarnings[0], /contextWindow="500k"/);
    const piNoModelWarnings = collectPreflightWarnings({
      agent: 'pi',
      permissionMode: 'full',
      contextWindow: '500k',
    });
    assert.equal(piNoModelWarnings.length, 1);
  });
});
