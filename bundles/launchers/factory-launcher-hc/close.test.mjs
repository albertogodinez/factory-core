import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeOwnedTab } from './close.mjs';

const tag = 'conductor:task:work:3';
const id = `tb${'a'.repeat(32)}`;

function fixture() {
  const detail = { state: 'live', status: { state: 'done' }, labels: { 'factory.tag': tag, 'herdr.tab': id, 'herdr.space': 'phase' } };
  const pane = { terminal: 't3', status: 'idle', sub_agents: [] };
  const tab = { id, terminals: [pane] };
  const view = { spaces: [
    { id: 'conductor', tabs: [{ id: 'caller', terminals: [{ terminal: 't1' }] }] },
    { id: 'phase', tabs: [tab, { id: 'next', terminals: [{ terminal: 't4' }] }] },
  ] };
  const details = { t1: { state: 'live' }, t3: detail, t4: { state: 'live' } };
  const matches = [{ address: 't3' }];
  const calls = [];
  const removed = [];
  const close = (target = tag) => closeOwnedTab(target, {
    caller: 't1',
    rm: (address) => { removed.push(address); return true; },
    hc: (args) => args[0] === 'get' ? details[args[1]] :
      { terminals: args.includes('--label') ? matches : Object.keys(details).map((address) => ({ address })) },
    app: (args) => {
      if (args[0] === 'ls') return view;
      calls.push(args);
      return { ok: true };
    },
  });
  return { detail, pane, tab, details, matches, calls, removed, close };
}

test('closes only the idle tagged phase tab', () => {
  const f = fixture();
  assert.equal(f.close(), 'closed');
  assert.deepEqual(f.calls, [['do', 'tab.close', JSON.stringify({ id, confirmed: true })]]);
});

test('refuses the conductor tab, duplicated tags, foreign panes and working sessions', () => {
  const f = fixture();
  assert.equal(f.close('conductor:task:conductor:1'), 'unowned');
  f.matches.push({ address: 't4' });
  assert.equal(f.close(), 'unowned');
  f.matches.pop();
  f.tab.terminals.push({ terminal: 't9' });
  assert.equal(f.close(), 'unowned');
  f.tab.terminals.pop();
  f.pane.status = 'working';
  assert.equal(f.close(), 'busy');
  f.pane.status = 'idle';
  f.detail.status.state = 'working';
  assert.equal(f.close(), 'busy');
  f.detail.status.state = 'done';
  f.details.t4.parent = 't3';
  assert.equal(f.close(), 'busy');
  f.matches[0].address = 't1';
  assert.equal(f.close(), 'unowned');
  assert.deepEqual(f.calls, []);
});

test('a finished terminal may close its own tab without a live agent status', () => {
  const f = fixture();
  f.detail.state = 'finished';
  f.detail.status = null;
  f.pane.status = null;
  assert.equal(f.close(), 'closed');
});

test('a finished owned terminal in a shared or missing tab is removed, never a live one', () => {
  const f = fixture();
  f.tab.terminals.push({ terminal: 't9' });
  assert.equal(f.close(), 'unowned', 'live and idle: the shared tab stays');
  f.detail.state = 'finished';
  assert.equal(f.close(), 'closed');
  f.tab.terminals.pop();
  f.tab.id = 'gone';
  assert.equal(f.close(), 'closed');
  assert.deepEqual(f.removed, ['t3', 't3']);
  assert.deepEqual(f.calls, [], 'no tab closed');
});
