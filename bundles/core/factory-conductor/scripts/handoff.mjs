// What a phase's notes must show before end accepts them. A pass is a claim the next phase builds
// on, so it carries its evidence: every check it was given, and for work, the running app.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const SKIPPED = /^skipped: [^:]+: \S/;

export function passBlocker(state, phase, notes, run) {
  if (notes.outcome !== 'pass') return null;
  const checks = notes.checks ?? [];
  const failed = checks.find((c) => c.result === 'fail');
  if (failed) return `a pass can't carry a failed check: ${failed.item}`;
  const missing = (run.require ?? []).find((item) => !checks.some((c) => c.item === item && c.result === 'pass'));
  if (missing) return `required check not passed: ${missing} (record it in checks with result pass, or end fail or blocked)`;
  if (phase === 'work') {
    const live = notes.live?.trim();
    if (!live || (!SKIPPED.test(live) && !existsSync(resolve(state.worktree, live)))) {
      return 'a work pass needs live: the artifact from driving the running app, or "skipped: <step>: <reason>"';
    }
  }
  return null;
}

// Is commit a contained in b, in the ticket's worktree? null when the worktree isn't a git repo.
export function isAncestor(worktree, a, b) {
  const git = (...args) => spawnSync('git', ['-C', worktree, ...args], { encoding: 'utf8' }).status;
  if (git('rev-parse', '--git-dir') !== 0) return null;
  return git('merge-base', '--is-ancestor', a, b) === 0;
}

const reviewedEnd = (range) => range?.split(/\.{2,3}/).at(-1) || null;

// Review credit comes only from a review run, and covers only commits the head still contains.
export function reviewBlocker(state, phase, notes) {
  const range = notes.handoff?.reviewed_range;
  if (range === undefined) return null;
  if (phase !== 'review') return `only a review run hands over reviewed_range, not ${phase}`;
  const head = notes.handoff.head_sha ?? state.head_sha;
  if (head && isAncestor(state.worktree, reviewedEnd(range), head) === false) {
    return `reviewed_range ${range} ends outside head_sha ${head}: review the commits head_sha holds`;
  }
  return null;
}

// After a handoff moves head_sha: a reviewed end the new head no longer contains (a force-push,
// a rebase) reviewed other code, so it no longer counts.
export const reviewStale = (state) => Boolean(state.reviewed_range && state.head_sha
  && isAncestor(state.worktree, reviewedEnd(state.reviewed_range), state.head_sha) === false);

// Work and deploy write the branch: state.branch must be the one the worktree has checked out,
// or later phases push, claim and open the PR on the wrong branch.
export function branchBlocker(state, phase, notes) {
  if (notes.outcome !== 'pass' || !['work', 'deploy'].includes(phase)) return null;
  const r = spawnSync('git', ['-C', state.worktree, 'branch', '--show-current'], { encoding: 'utf8' });
  const current = r.status === 0 ? r.stdout.trim() : '';
  const branch = notes.handoff?.branch ?? state.branch;
  if (!current || current === branch) return null;
  return `the worktree is on ${current} but state.branch is ${branch ?? 'unset'}: hand over branch: "${current}"`;
}

// A work or deploy pass hands over a head the PR has: origin/<branch> as this clone last saw it
// (no fetch here) is head_sha. Behind means unpushed; elsewhere means the head moved outside the run.
export function pushedBlocker(state, phase, notes) {
  if (notes.outcome !== 'pass' || !['work', 'deploy'].includes(phase)) return null;
  const head = notes.handoff?.head_sha ?? state.head_sha;
  const branch = notes.handoff?.branch ?? state.branch;
  const git = (...args) => spawnSync('git', ['-C', state.worktree, ...args], { encoding: 'utf8' });
  if (!head || !branch || git('remote', 'get-url', 'origin').status !== 0) return null;
  const remote = git('rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}^{commit}`);
  if (remote.status !== 0) return `origin/${branch} doesn't exist: push ${branch} before you end`;
  const at = remote.stdout.trim();
  const local = git('rev-parse', '--verify', '--quiet', `${head}^{commit}`).stdout.trim();
  if (at === local) return null;
  return `origin/${branch} is at ${at.slice(0, 12)}, not head_sha ${head.slice(0, 12)}: push it, or git fetch origin ${branch} and reconcile a head that moved outside this run`;
}
