import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { git, makeRepo } from '../../../../tests/fixtures/make.mjs';
import { init, load, set, start, end, kill, launch, main } from './state.mjs';

// An established ticket (no structured intake) whose phases can start directly.
const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-conductor-handoff-'));
  const worktree = join(root, 'wt');
  mkdirSync(join(worktree, '.agents', 'skills', 'factory-conductor'), { recursive: true });
  writeFileSync(join(worktree, '.agents', 'skills', 'factory-conductor', 'SKILL.md'), '');
  const home = join(root, 'home');
  mkdirSync(home);
  const r = init({ worktree, ticket: 'PROJ-1', stateRoot: join(root, 'state', 'PROJ-1-thing') });
  delete r.state.intake;
  writeFileSync(r.file, JSON.stringify(r.state));
  return { root, worktree, file: r.file, env: { FACTORY_HOME: home }, dispose: () => rmSync(root, { recursive: true, force: true }) };
};

test('a required check the run skipped refuses its pass', () => {
  const f = fixture(); try {
    const r = main(['launch', '--state', f.file, 'work', '--require', 'compare with the prototype', '--require', 'npm test'], f.env);
    assert.match(r.prompt, /Required checks: "compare with the prototype"; "npm test"/);
    assert.deepEqual(load(f.file).phases.work.runs[0].require, ['compare with the prototype', 'npm test']);
    const notes = { phase: 'work', outcome: 'pass', live: 'skipped: 4: no UI',
      checks: [{ item: 'npm test', result: 'pass', evidence: 'npm test exit 0' }, { item: 'compare with the prototype', result: 'skipped', evidence: 'recipe replay skipped' }] };
    assert.throws(() => end(f.file, 'work', notes), /required check not passed: compare with the prototype/);
    notes.checks[1] = { item: 'compare with the prototype', result: 'pass', evidence: 'shots/compare.md' };
    assert.equal(end(f.file, 'work', notes).outcome, 'pass');
  } finally { f.dispose(); }
});

test('a pass with a failed check is refused; the same notes end fail', () => {
  const f = fixture(); try {
    start(f.file, 'deploy');
    const notes = { phase: 'deploy', outcome: 'pass', checks: [{ item: 'PR body names the ticket', result: 'fail', evidence: 'gh pr view 7' }] };
    assert.throws(() => end(f.file, 'deploy', notes), /failed check: PR body names the ticket/);
    assert.equal(end(f.file, 'deploy', { ...notes, outcome: 'fail' }).outcome, 'fail');
  } finally { f.dispose(); }
});

test('a work pass names its live artifact or the step it skipped and why', () => {
  const f = fixture(); try {
    start(f.file, 'work');
    const notes = { phase: 'work', outcome: 'pass', summary: 'Sent the event. Not driven in a live slot.' };
    assert.throws(() => end(f.file, 'work', notes), /a work pass needs live/);
    assert.throws(() => end(f.file, 'work', { ...notes, live: 'artifacts/events.har' }), /a work pass needs live/);
    assert.throws(() => end(f.file, 'work', { ...notes, live: 'skipped' }), /a work pass needs live/);
    mkdirSync(join(f.worktree, 'artifacts'));
    writeFileSync(join(f.worktree, 'artifacts', 'run.md'), 'pass\n');
    assert.equal(end(f.file, 'work', { ...notes, live: 'artifacts/run.md' }).outcome, 'pass');
    start(f.file, 'work');
    assert.equal(end(f.file, 'work', { ...notes, live: 'skipped: 4: merge of the parent only, no behaviour change' }).outcome, 'pass');
    launch(f.file, 'work', { env: f.env });
    assert.equal(end(f.file, 'work', { phase: 'work', outcome: 'blocked', question: 'Which copy?' }).outcome, 'blocked');
  } finally { f.dispose(); }
});

test('only a review run grants reviewed_range, and only for commits head_sha contains', () => {
  const f = fixture(); try {
    makeRepo(f.worktree);
    const first = git(f.worktree, 'rev-parse', 'HEAD');
    git(f.worktree, 'commit', '-q', '--allow-empty', '-m', 'second');
    const second = git(f.worktree, 'rev-parse', 'HEAD');
    set(f.file, ['automation.review=true', `head_sha=${second}`]);
    start(f.file, 'work');
    assert.throws(() => end(f.file, 'work', { phase: 'work', outcome: 'fail', handoff: { reviewed_range: `${first}..${second}` } }),
      /only a review run hands over reviewed_range, not work/);
    kill(f.file, 'work', 'test');
    start(f.file, 'review');
    git(f.worktree, 'checkout', '-q', '-b', 'rewritten', first);
    git(f.worktree, 'commit', '-q', '--allow-empty', '-m', 'force-pushed');
    const rewritten = git(f.worktree, 'rev-parse', 'HEAD');
    assert.throws(() => end(f.file, 'review', { phase: 'review', outcome: 'pass', handoff: { reviewed_range: `${first}..${rewritten}`, head_sha: second } }),
      /ends outside head_sha/);
    end(f.file, 'review', { phase: 'review', outcome: 'pass', handoff: { reviewed_range: `${first}..${second}` } });
    assert.equal(load(f.file).reviewed_range, `${first}..${second}`);
    start(f.file, 'work');
    const out = end(f.file, 'work', { phase: 'work', outcome: 'fail', handoff: { head_sha: rewritten } });
    assert.match(out.reviewed_range, /reset/);
    assert.equal(load(f.file).reviewed_range, null);
  } finally { f.dispose(); }
});

test('a work pass on a branch it cut hands that branch over', () => {
  const f = fixture(); try {
    makeRepo(f.worktree, { branch: 'research/topic' });
    set(f.file, ['branch=research/topic']);
    git(f.worktree, 'checkout', '-q', '-b', 'feat/the-change');
    start(f.file, 'work');
    const notes = { phase: 'work', outcome: 'pass', live: 'skipped: 4: no UI', handoff: { head_sha: git(f.worktree, 'rev-parse', 'HEAD') } };
    assert.throws(() => end(f.file, 'work', notes), /on feat\/the-change but state.branch is research\/topic/);
    end(f.file, 'work', { ...notes, handoff: { ...notes.handoff, branch: 'feat/the-change' } });
    assert.equal(load(f.file).branch, 'feat/the-change');
  } finally { f.dispose(); }
});

test('a work pass hands over the head origin has, not an unpushed or superseded one', () => {
  const f = fixture(); try {
    makeRepo(f.worktree, { remote: 'git@example.invalid:acme/app.git', branch: 'feat/x', originHead: null });
    set(f.file, ['branch=feat/x']);
    const pushed = git(f.worktree, 'rev-parse', 'HEAD');
    const notes = (head_sha) => ({ phase: 'work', outcome: 'pass', live: 'skipped: 4: no UI', handoff: { head_sha } });
    start(f.file, 'work');
    assert.throws(() => end(f.file, 'work', notes(pushed)), /origin\/feat\/x doesn't exist: push feat\/x/);
    git(f.worktree, 'update-ref', 'refs/remotes/origin/feat/x', pushed);
    git(f.worktree, 'commit', '-q', '--allow-empty', '-m', 'local only');
    const local = git(f.worktree, 'rev-parse', 'HEAD');
    assert.throws(() => end(f.file, 'work', notes(local)), /origin\/feat\/x is at .*not head_sha .*push it, or git fetch/);
    git(f.worktree, 'update-ref', 'refs/remotes/origin/feat/x', local);
    assert.equal(end(f.file, 'work', notes(local)).outcome, 'pass');
  } finally { f.dispose(); }
});
