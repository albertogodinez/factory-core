import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { netdiff, conflicts } from './restack-check.mjs';

const ENV = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE']) delete ENV[k];
const git = (cwd, ...a) => execFileSync('git', ['-c', 'commit.gpgsign=false', '-c', 'core.hooksPath=/dev/null', ...a], { cwd, encoding: 'utf8', env: ENV, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (d, msg, files = {}, gone = []) => {
  for (const [f, c] of Object.entries(files)) writeFileSync(join(d, f), c);
  for (const f of gone) unlinkSync(join(d, f));
  git(d, 'add', '-A'); git(d, 'commit', '-qm', msg);
  return git(d, 'rev-parse', 'HEAD');
};

// main <- parent (adds p.txt, edits a.txt) <- child (adds c.txt). The parent's review then deletes p.txt,
// and the parent lands on main as one squash commit with no p.txt.
function squashStack() {
  const d = mkdtempSync(join(tmpdir(), 'restack-check-'));
  git(d, 'init', '-q', '-b', 'main');
  commit(d, 'init', { 'a.txt': 'one\n' });
  git(d, 'checkout', '-qb', 'parent');
  const oldParent = commit(d, 'parent', { 'a.txt': 'one\ntwo\n', 'p.txt': 'draft\n' });
  git(d, 'checkout', '-qb', 'child');
  const child = commit(d, 'child', { 'c.txt': 'child\n' });
  git(d, 'checkout', '-q', 'parent');
  commit(d, 'review: drop p.txt', {}, ['p.txt']);
  git(d, 'checkout', '-q', 'main');
  git(d, 'merge', '-q', '--squash', 'parent'); git(d, 'commit', '-qm', 'parent (#1)');
  const trunk = git(d, 'rev-parse', 'HEAD');
  return { d, oldParent, child, trunk, dispose: () => rmSync(d, { recursive: true, force: true }) };
}

test('a plain merge of trunk after a squash brings back a file the parent deleted', () => {
  const s = squashStack(); try {
    git(s.d, 'checkout', '-q', 'child');
    git(s.d, 'merge', '-q', '--no-edit', 'main');
    const r = netdiff({ before: `${s.oldParent}..${s.child}`, after: `${s.trunk}..HEAD`, cwd: s.d });
    assert.equal(r.ok, false);
    assert.deepEqual(r.resurrected, ['p.txt']);
  } finally { s.dispose(); }
});

test('a merge-tree from the old parent head keeps the child to its own net diff', () => {
  const s = squashStack(); try {
    const tree = git(s.d, 'merge-tree', '--write-tree', '--merge-base', s.oldParent, s.trunk, s.child).split('\n')[0];
    const merged = git(s.d, 'commit-tree', tree, '-p', s.child, '-p', s.trunk, '-m', 'merge main');
    const r = netdiff({ before: `${s.oldParent}..${s.child}`, after: `${s.trunk}..${merged}`, cwd: s.d });
    assert.deepEqual(r, { ok: true, added: [], dropped: [], changed: [], resurrected: [] });
  } finally { s.dispose(); }
});

// main and the branch both edit x.txt. The branch's second commit undoes its first, so a merge is clean
// while a rebase stops on the first commit.
function revertedEdit() {
  const d = mkdtempSync(join(tmpdir(), 'restack-check-'));
  git(d, 'init', '-q', '-b', 'main');
  commit(d, 'init', { 'x.txt': 'base\n', 'y.txt': 'y\n' });
  git(d, 'checkout', '-qb', 'feat');
  const first = commit(d, 'try a', { 'x.txt': 'a\n' });
  commit(d, 'back out a', { 'x.txt': 'base\n', 'y.txt': 'y2\n' });
  git(d, 'checkout', '-q', 'main');
  commit(d, 'trunk b', { 'x.txt': 'b\n' });
  return { d, first, dispose: () => rmSync(d, { recursive: true, force: true }) };
}

test('a clean merge preview does not hide a conflict a rebase would stop on', () => {
  const s = revertedEdit(); try {
    const r = conflicts({ base: 'main', head: 'feat', cwd: s.d });
    assert.deepEqual(r.merge, { ok: true, paths: [] });
    assert.equal(r.rebase.ok, false);
    assert.equal(r.rebase.commit, s.first);
    assert.equal(r.rebase.subject, 'try a');
    assert.deepEqual(r.rebase.paths, ['x.txt']);
    assert.equal(r.ok, false);
  } finally { s.dispose(); }
});

test('a real conflict is reported by path, and a clean branch passes both', () => {
  const s = revertedEdit(); try {
    git(s.d, 'checkout', '-qb', 'clash', 'main~1');
    commit(s.d, 'clash', { 'x.txt': 'c\n' });
    const r = conflicts({ base: 'main', head: 'clash', cwd: s.d });
    assert.deepEqual(r.merge, { ok: false, paths: ['x.txt'] });
    git(s.d, 'checkout', '-qb', 'calm', 'main~1');
    commit(s.d, 'calm', { 'z.txt': 'z\n' });
    assert.equal(conflicts({ base: 'main', head: 'calm', cwd: s.d }).ok, true);
  } finally { s.dispose(); }
});
