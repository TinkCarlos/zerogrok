import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const BIN = path.join(REPO_ROOT, 'bin/zerogrok.mjs');

describe('npx zerogrok installer (bin/zerogrok.mjs)', () => {
  it('prints usage with --help', () => {
    const out = execFileSync(process.execPath, [BIN, '--help'], { encoding: 'utf8' });
    assert.match(out, /npx zerogrok \[--dry-run\]/);
  });

  it('rejects unknown options', () => {
    assert.throws(
      () => execFileSync(process.execPath, [BIN, '--bogus'], { encoding: 'utf8', stdio: 'pipe' }),
      /unknown option: --bogus/,
    );
  });

  it('validates the built bundle with --dry-run without installing', () => {
    const out = execFileSync(process.execPath, [BIN, '--dry-run'], { encoding: 'utf8' });
    assert.match(out, /validation passed \(dry run, nothing installed\)/);
  });
});
