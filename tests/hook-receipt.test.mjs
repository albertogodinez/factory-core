import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { git, makeRepo, tempRoot, write } from './fixtures/make.mjs';

test('push reuses only a passing full run for a clean, matching tree', () => {
  const { root, cleanup } = tempRoot('factory-test-receipt-');
  try {
    makeRepo(root);
    mkdirSync(join(root, 'bundles'));
    mkdirSync(join(root, 'tests'));
    for (const f of ['run.mjs', 'select.mjs']) {
      copyFileSync(fileURLToPath(new URL(f, import.meta.url)), join(root, 'tests', f));
    }
    const check = join(root, 'tests', 'fixture.test.mjs');
    const passing = "import { test } from 'node:test'; test('passes', () => {});\n";
    write(check, passing);
    git(root, 'add', 'tests');
    const runner = (mode, input = '') => spawnSync(process.execPath, ['tests/run.mjs', mode], { cwd: root, input, encoding: 'utf8' });
    const first = runner('--staged');
    assert.equal(first.status, 0, first.stdout + first.stderr);
    assert.doesNotMatch(first.stderr, /reusing/);
    git(root, 'commit', '-qm', 'add tests');
    const pushInput = () => 'refs/heads/main ' + git(root, 'rev-parse', 'HEAD') + ' refs/heads/main ' + '0'.repeat(40) + '\n';
    const reused = runner('--push', pushInput());
    assert.equal(reused.status, 0, reused.stdout + reused.stderr);
    assert.match(reused.stderr, /reusing a passing full-suite run/);
    const receipt = join(root, '.git', 'factory-full-test.json');
    assert.ok(existsSync(receipt));

    write(check, "throw new Error('the test suite fails');\n");
    const dirty = runner('--push', pushInput());
    assert.equal(dirty.status, 1);
    assert.doesNotMatch(dirty.stderr, /reusing/);
    git(root, 'add', 'tests');
    assert.equal(runner('--staged').status, 1);
    git(root, 'commit', '-qm', 'change tests');
    assert.equal(runner('--push', pushInput()).status, 1);
  } finally {
    cleanup();
  }
});
