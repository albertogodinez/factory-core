import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { claim } from './stack.mjs';

const HOOK = join(dirname(fileURLToPath(import.meta.url)), 'guard-push.mjs');
const ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete ENV[k];

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'guard-push-')));
  const repo = join(root, 'repo'), ledger = join(root, 'ledger');
  execFileSync('git', ['init', '-q', '-b', 'feat/p', repo], { env: ENV });
  const run = (command, cwd = repo) => spawnSync(process.execPath, [HOOK], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command }, cwd }), encoding: 'utf8', env: { ...ENV, FACTORY_STACK_DIR: ledger },
  });
  return { root, repo, ledger, run, dispose: () => rmSync(root, { recursive: true, force: true }) };
}

test('a force-push of a branch another branch stacks on is refused; a plain push passes', () => {
  const s = setup(); try {
    claim(s.ledger, { branch: 'feat/p', owner: 'me', worktree: s.repo });
    claim(s.ledger, { branch: 'feat/c', owner: 'another-author', base: 'feat/p' });
    for (const cmd of ['git push --force-with-lease origin feat/p', 'git push -f', 'git push origin +feat/p', 'cd x && git push --force origin HEAD:feat/p']) {
      const r = s.run(cmd);
      assert.equal(r.status, 2, cmd);
      assert.match(r.stderr, /feat\/c/, cmd);
    }
    assert.equal(s.run('git push origin feat/p').status, 0);
    assert.equal(s.run('git push --force-with-lease origin feat/other').status, 0, 'nothing stacks on it');
    assert.equal(s.run('git status').status, 0);
  } finally { s.dispose(); }
});

test('a push from a worktree other than the claim\'s is refused', () => {
  const s = setup(); try {
    claim(s.ledger, { branch: 'feat/p', owner: 'conductor:x', worktree: join(s.root, 'elsewhere') });
    const r = s.run('git push origin feat/p');
    assert.equal(r.status, 2);
    assert.match(r.stderr, /conductor:x/);
    assert.equal(s.run('git push origin feat/q').status, 0, 'an unclaimed branch passes');
  } finally { s.dispose(); }
});
