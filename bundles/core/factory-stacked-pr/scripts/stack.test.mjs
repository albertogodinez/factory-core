import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { spawnSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { claim, who, peers, event, since, guard, isStale, sameOwner, StackError } from './stack.mjs';

const ledger = () => { const d = mkdtempSync(join(tmpdir(), 'factory-stack-test-')); return { d, dispose: () => rmSync(d, { recursive: true, force: true }) }; };
const T0 = '2026-11-18T14:56:00Z', T1 = '2026-11-18T18:16:00Z', LATE = '2026-11-19T12:00:00Z';

test('the first claim wins; the owner refreshes it; another session is refused', () => {
  const { d, dispose } = ledger(); try {
    assert.equal(claim(d, { branch: 'feat/A-1-parent', owner: 'hc:t73', pr: '1016', at: T0 }).created, true);
    const again = claim(d, { branch: 'feat/A-1-parent', owner: 'hc:t73', at: T1 });
    assert.equal(again.heartbeat, T1);
    assert.equal(again.pr, 1016, 'a refresh keeps the fields it was given before');
    assert.throws(() => claim(d, { branch: 'feat/A-1-parent', owner: 'conductor:A-2', at: T1 }), (e) => e instanceof StackError && /owned by hc:t73/.test(e.message));
  } finally { dispose(); }
});

test('a takeover needs a reason and records whom it replaced', () => {
  const { d, dispose } = ledger(); try {
    claim(d, { branch: 'b', owner: 'one', at: T0 });
    assert.throws(() => claim(d, { branch: 'b', owner: 'two', takeover: true }), /needs --why/);
    const c = claim(d, { branch: 'b', owner: 'two', takeover: true, why: 'user: one is gone', at: T1 });
    assert.deepEqual(c.took_over, { from: 'one', why: 'user: one is gone', at: T1 });
  } finally { dispose(); }
});

test('peers finds the parent and every child based on a branch', () => {
  const { d, dispose } = ledger(); try {
    claim(d, { branch: 'feat/A-1-parent', owner: 'hc:t73', at: T0 });
    claim(d, { branch: 'feat/A-2-child', owner: 'conductor:A-2', base: 'feat/A-1-parent', state: '/s/A-2/conductor/state.json', at: T0 });
    claim(d, { branch: 'feat/A-3-other', owner: 'someone', base: 'main', at: T0 });
    const up = peers(d, 'feat/A-1-parent', T1);
    assert.deepEqual(up.children.map((c) => c.owner), ['conductor:A-2']);
    const down = peers(d, 'feat/A-2-child', T1);
    assert.equal(down.parent.owner, 'hc:t73');
    assert.equal(down.base, 'feat/A-1-parent');
  } finally { dispose(); }
});

test('only the owner records events, and since returns what came after the head a child last merged', () => {
  const { d, dispose } = ledger(); try {
    claim(d, { branch: 'p', owner: 'parent', at: T0 });
    event(d, { branch: 'p', owner: 'parent', kind: 'pushed', head: '5bc22088aaaa', at: T1 });
    event(d, { branch: 'p', owner: 'parent', kind: 'pushed', head: 'a35afaaebbbb', at: T1 });
    event(d, { branch: 'p', owner: 'parent', kind: 'merging', method: 'squash', at: T1 });
    assert.throws(() => event(d, { branch: 'p', owner: 'child', kind: 'pushed', head: 'x' }), /only its owner/);
    assert.deepEqual(since(d, 'p', '5bc22088').map((e) => e.kind), ['pushed', 'merging'], 'a short sha matches');
    assert.equal(since(d, 'p').length, 3);
    assert.equal(who(d, 'p').head, 'a35afaaebbbb');
  } finally { dispose(); }
});

test('guard stops a second writer and lets the owner, a merged branch and a stale claim through', () => {
  const { d, dispose } = ledger(); try {
    assert.equal(guard(d, { branch: 'p', owner: 'anyone' }).ok, true, 'unclaimed passes with a note');
    claim(d, { branch: 'p', owner: 'hc:t73', at: T0 });
    assert.equal(guard(d, { branch: 'p', owner: 'hc:t73', at: T1 }).ok, true);
    const no = guard(d, { branch: 'p', owner: 'conductor:A-2', at: T1 });
    assert.equal(no.ok, false);
    assert.equal(no.owner, 'hc:t73');
    assert.equal(isStale(who(d, 'p', LATE), LATE), true);
    assert.match(guard(d, { branch: 'p', owner: 'conductor:A-2', at: LATE }).note, /stale claim/);
    event(d, { branch: 'p', owner: 'hc:t73', kind: 'merged', commit: 'fd26a42f', at: T1 });
    assert.equal(guard(d, { branch: 'p', owner: 'conductor:A-2', at: T1 }).ok, true, 'a merged branch is released');
    assert.equal(claim(d, { branch: 'p', owner: 'new', at: LATE }).owner, 'new', 'a released branch can be claimed again');
  } finally { dispose(); }
});

test('guard --rewrite refuses while a live branch stacks on it; --worktree stands in for the owner', () => {
  const { d, dispose } = ledger(); try {
    claim(d, { branch: 'p', owner: 'one', worktree: '/w/p', at: T0 });
    assert.equal(guard(d, { branch: 'p', owner: 'one', rewrite: true, at: T0 }).ok, true, 'no children: a rewrite passes');
    claim(d, { branch: 'c', owner: 'other-author', base: 'p', at: T0 });
    const no = guard(d, { branch: 'p', owner: 'one', rewrite: true, at: T1 });
    assert.equal(no.ok, false);
    assert.deepEqual(no.children, ['c']);
    assert.equal(guard(d, { branch: 'p', owner: 'one', at: T1 }).ok, true, 'a plain push still passes');
    assert.equal(guard(d, { branch: 'p', worktree: '/w/p', at: T1 }).ok, true);
    assert.equal(guard(d, { branch: 'p', worktree: '/w/elsewhere', at: T1 }).ok, false, 'another worktree is another writer');
    assert.equal(guard(d, { branch: 'p', owner: 'one', rewrite: true, at: LATE }).ok, true, 'a stale child no longer blocks');
  } finally { dispose(); }
});

test('a conductor slug and its short name are one owner; a refusal names both tags', () => {
  const { d, dispose } = ledger(); try {
    claim(d, { branch: 'feat/x', owner: 'ticket-a', at: T0 });
    assert.equal(guard(d, { branch: 'feat/x', owner: 'ticket-a-1a2b3c4d', at: T1 }).ok, true);
    assert.equal(event(d, { branch: 'feat/x', owner: 'ticket-a-1a2b3c4d', kind: 'pushed', head: 'abc', at: T1 }).by, 'ticket-a-1a2b3c4d');
    claim(d, { branch: 'feat/y', owner: 'other-ticket-9f9f9f9f', at: T0 });
    const no = guard(d, { branch: 'feat/y', owner: 'ticket-a-1a2b3c4d', at: T1 });
    assert.equal(no.ok, false);
    assert.match(no.note, /belongs to other-ticket-9f9f9f9f, not ticket-a-1a2b3c4d/);
    assert.equal(sameOwner('main-aaaaaaaa', 'main-bbbbbbbb'), false);
    assert.equal(sameOwner('hc:t73', 'hc:t74'), false);
  } finally { dispose(); }
});

test('the CLI exits 1 on a refused guard and 2 on a bad command', () => {
  const { d, dispose } = ledger(); try {
    const cli = (...a) => spawnSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), 'stack.mjs'), ...a, '--dir', d], { encoding: 'utf8' });
    assert.equal(cli('claim', '--branch', 'p', '--owner', 'one').status, 0);
    const g = cli('guard', '--branch', 'p', '--owner', 'two');
    assert.equal(g.status, 1);
    assert.equal(JSON.parse(g.stdout).owner, 'one');
    assert.equal(cli('nope').status, 2);
    assert.deepEqual(JSON.parse(cli('peers', '--branch', 'p').stdout).children, []);
  } finally { dispose(); }
});

test('sessions reclaiming a released branch at once: only one wins', async () => {
  const script = join(dirname(fileURLToPath(import.meta.url)), 'stack.mjs');
  // Each child loads stack.mjs, waits for a shared start time, then claims: the claims overlap.
  const child = `const { claim } = await import(${JSON.stringify(script)}); const [d, owner, t] = process.argv.slice(1);
    while (Date.now() < Number(t)) {} try { claim(d, { branch: 'p', owner }); process.exit(0); } catch { process.exit(1); }`;
  for (let round = 0; round < 5; round++) {
    const { d, dispose } = ledger(); try {
      claim(d, { branch: 'p', owner: 'old', at: T0 });
      event(d, { branch: 'p', owner: 'old', kind: 'released', at: T1 });
      const t = String(Date.now() + 600);
      const codes = await Promise.all(Array.from({ length: 12 }, (_, i) => new Promise((res) => {
        spawn(process.execPath, ['--input-type=module', '-e', child, d, `s${i}`, t]).on('exit', res);
      })));
      assert.equal(codes.filter((c) => c === 0).length, 1, `round ${round}, exit codes: ${codes}`);
    } finally { dispose(); }
  }
});
