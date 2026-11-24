import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickSpace, placeArgs, liveTerminals, freshTab, placeForParent } from './place.mjs';

test('pickSpace: the space of a terminal in the repo, else the busiest, else none', () => {
  const ts = [
    { cwd: '/r/other', space: 'sp-a' }, { cwd: '/r/other2', space: 'sp-a' },
    { cwd: '/home', foregroundCwd: '/r/core/.worktrees/x', space: 'sp-core' },
    { cwd: '/r/core', space: null },
  ];
  assert.deepEqual(pickSpace('/r/core', ts), { space: 'sp-core', why: 'repo' }, 'a worktree of the repo counts');
  assert.deepEqual(pickSpace('/r/cor', ts), { space: 'sp-a', why: 'busiest' }, 'a name prefix is not the repo');
  assert.equal(pickSpace('/r/core', [{ cwd: '/r/core', space: null }]).space, null, 'Herdr closed: nowhere');
  assert.deepEqual(placeArgs('/r/core', ts, () => 'tbX'), ['--label', 'herdr.space=sp-core', '--label', 'herdr.tab=tbX']);
  assert.deepEqual(placeArgs('/r/core', []), [], 'Herdr closed: no space and no tab');
});

test('placeArgs gives each launch a tab id Herdr has never seen', () => {
  assert.match(freshTab(), /^tb[0-9a-f]{32}$/);
  assert.notEqual(freshTab(), freshTab());
  const tabs = [1, 2].map(() => placeArgs('/r', [{ cwd: '/r', space: 'sp' }]).find((a) => a.startsWith('herdr.tab=')));
  assert.notEqual(tabs[0], tabs[1], 'two launches in one space get two tabs');
});

test('liveTerminals reads each placed terminal\'s labels through hc get', () => {
  const fake = (args) => (args[0] === 'ls'
    ? { terminals: [{ address: 't1', cwd: '/a', where: 'a / 1' }, { address: 't2', cwd: '/b' }] }
    : { cwd: '/a', foreground: { cwd: '/a/sub' }, labels: { 'herdr.space': 'sp1' } });
  assert.deepEqual(liveTerminals(fake), [{ cwd: '/a', foregroundCwd: '/a/sub', space: 'sp1' }], 'an unplaced terminal is skipped');
  assert.deepEqual(liveTerminals(() => null), [], 'no hc: no terminals');
});

test('the conductor space wins even when the phase worktree is open elsewhere', () => {
  const calls = [];
  const get = (args) => {
    calls.push(args);
    if (args[0] === 'ls') return { terminals: [{ address: 't2', cwd: '/repo/task', where: 'elsewhere' }] };
    if (args[1] === 't1') return { labels: { 'herdr.space': 'parent' } };
    if (args[1] === 't2') return { labels: { 'herdr.space': 'other' } };
    return null;
  };
  assert.deepEqual(placeForParent('/repo/task', 't1', get, () => 'tbX'), ['--label', 'herdr.space=parent', '--label', 'herdr.tab=tbX', '--label', 'agent.parent=t1']);
  assert.deepEqual(calls, [['get', 't1']]);
  assert.deepEqual(placeForParent('/repo/task', 'missing', get, () => 'tbY'), ['--label', 'herdr.space=other', '--label', 'herdr.tab=tbY'], 'no live parent: no agent.parent');
});
