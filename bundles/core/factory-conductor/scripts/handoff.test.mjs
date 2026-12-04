import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { init, load, start, end, launch, main } from './state.mjs';

// An established ticket (no structured intake) whose phases can start directly.
const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-conductor-handoff-'));
  const worktree = join(root, 'wt');
  mkdirSync(worktree);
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
