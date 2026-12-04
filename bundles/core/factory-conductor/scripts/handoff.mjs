// What a phase's notes must show before end accepts them. A pass is a claim the next phase builds
// on, so it carries its evidence: every check it was given, and for work, the running app.
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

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
