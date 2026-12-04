#!/usr/bin/env node
// restack-check.mjs: read-only checks for a child branch rebuilt after its parent moved. A rebuilt tree with
// no conflicts can still bring back files trunk deleted or drop the child's own edits; these say whether it did.
// Local git only, no network, no writes to refs or the worktree.
//
//   netdiff --before <oldBase>..<oldHead> --after <newBase>..<newHead> [--cwd dir]
//       The child's net diff before and after the rebuild, file by file (patch-ids, so line moves don't count).
//       ok is true when they match. resurrected lists files the rebuild adds that the child never added.
//
// Prints JSON; exit 1 when ok is false, 2 on a usage or git error.
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

export class RestackError extends Error {}
const fail = (m) => { throw new RestackError(m); };
const run = (cwd, args, input) => execFileSync('git', args, { cwd, encoding: 'utf8', input, stdio: ['pipe', 'pipe', 'pipe'], maxBuffer: 256 << 20 });

function range(r) {
  const m = /^([^.]+)\.\.([^.]+)$/.exec(r || '');
  if (!m) fail(`expected <base>..<head>, got "${r ?? ''}"`);
  return [m[1], m[2]];
}

function files(cwd, base, head) {
  const out = run(cwd, ['diff', '--no-renames', '--name-status', '-z', base, head]).split('\0').filter(Boolean);
  const map = new Map();
  for (let i = 0; i < out.length; i += 2) {
    const path = out[i + 1];
    const diff = run(cwd, ['diff', '--no-renames', base, head, '--', path]);
    map.set(path, { status: out[i][0], id: run(cwd, ['patch-id', '--stable'], diff).split(' ')[0] });
  }
  return map;
}

export function netdiff({ before, after, cwd = process.cwd() }) {
  const b = files(cwd, ...range(before));
  const a = files(cwd, ...range(after));
  const added = [...a.keys()].filter((p) => !b.has(p)).sort();
  const dropped = [...b.keys()].filter((p) => !a.has(p)).sort();
  const changed = [...a.keys()].filter((p) => b.has(p) && b.get(p).id !== a.get(p).id).sort();
  const resurrected = [...a].filter(([p, f]) => f.status === 'A' && b.get(p)?.status !== 'A').map(([p]) => p).sort();
  return { ok: !added.length && !dropped.length && !changed.length, added, dropped, changed, resurrected };
}

function args(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { const v = argv[i + 1]; if (v === undefined || v.startsWith('--')) o[a.slice(2)] = true; else { o[a.slice(2)] = v; i++; } }
    else o._.push(a);
  }
  return o;
}

export function main(argv) {
  const [cmd, ...rest] = argv;
  const o = args(rest);
  switch (cmd) {
    case 'netdiff': return netdiff({ before: o.before, after: o.after, cwd: o.cwd });
    default: fail(`unknown command "${cmd ?? ''}"; see the header of restack-check.mjs`);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const r = main(process.argv.slice(2));
    console.log(JSON.stringify(r, null, 2));
    if (r.ok === false) process.exitCode = 1;
  } catch (e) {
    console.error(JSON.stringify({ error: 'restack-check', message: (e.stderr || e.message || '').toString().trim().split('\n')[0] }));
    process.exit(2);
  }
}
