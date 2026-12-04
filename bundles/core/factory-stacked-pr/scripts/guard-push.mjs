#!/usr/bin/env node
// PreToolUse hook for Bash: runs `stack.mjs guard` on every branch a `git push` writes, with the push's worktree
// standing in for the owner. Refused (exit 2): a push to a branch the stack ledger says another worktree owns,
// and a force-push (--force, -f, --force-with-lease, a +refspec) of a branch another live branch stacks on.
// No ledger, no claim, or anything it can't read: the push passes. Reads the hook's JSON on stdin.
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { ledgerDir, guard } from './stack.mjs';

let input = {};
try { input = JSON.parse(readFileSync(0, 'utf8')); } catch {}
const command = input.tool_input?.command ?? '';
const cwd = input.cwd || process.cwd();
const git = (dir, ...a) => execFileSync('git', ['-C', dir, ...a], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();

const pushes = [];
for (const seg of command.split(/&&|\|\||[;|\n]/)) {
  const m = /^\s*(?:\w+=\S*\s+)*git((?:\s+-[Cc]\s+\S+|\s+--?[\w-]+(?:=\S+)?)*)\s+push\b(.*)/.exec(seg);
  if (!m) continue;
  const dir = /-C\s+(\S+)/.exec(m[1])?.[1];
  const words = m[2].trim().split(/\s+/).filter(Boolean);
  const flags = words.filter((w) => w.startsWith('-'));
  const pos = words.filter((w) => !w.startsWith('-'));
  const rewrite = flags.some((f) => /^(-f|--force|--force-with-lease(=.*)?|--force-if-includes)$/.test(f) || /^-[a-z]*f/.test(f)) || pos.slice(1).some((r) => r.startsWith('+'));
  const refs = pos.slice(1).map((r) => r.replace(/^\+/, '').split(':').pop().replace(/^refs\/heads\//, '')).filter((r) => r && r !== 'HEAD');
  pushes.push({ dir: dir ? resolve(cwd, dir) : cwd, rewrite, refs, bareHead: pos.slice(1).some((r) => /^\+?HEAD$/.test(r)) || pos.length < 2 });
}
if (!pushes.length) process.exit(0);

for (const p of pushes) {
  let top, ledger, branches = p.refs;
  try {
    top = git(p.dir, 'rev-parse', '--show-toplevel');
    if (p.bareHead || !branches.length) branches = [...branches, git(p.dir, 'symbolic-ref', '--short', 'HEAD')];
    ledger = ledgerDir({ cwd: top });
  } catch { continue; }
  for (const branch of new Set(branches)) {
    let g;
    try { g = guard(ledger, { branch, worktree: top, rewrite: p.rewrite }); } catch { continue; }
    if (!g.ok) {
      console.error(`Refused: ${g.note}. (stack.mjs guard; the stack ledger is in ${ledger})`);
      process.exit(2);
    }
  }
}
process.exit(0);
