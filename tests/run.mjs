#!/usr/bin/env node
// Runs every *.test.mjs under tests/ and bundles/ with node --test. Node 20's
// test runner doesn't expand globs, so the files are listed here.
// Usage: node tests/run.mjs [--staged | --push] [extra files...]
//   --staged  only the tests the staged change needs (select.mjs); the pre-commit hook uses it,
//             and the pre-push hook runs everything.
import { readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join, dirname, relative, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { selectIn } from './select.mjs';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
function* walk(dir) {
  for (const e of readdirSync(dir)) {
    if (e === 'node_modules' || e.startsWith('.')) continue;
    const p = join(dir, e);
    if (statSync(p).isDirectory()) yield* walk(p); else if (e.endsWith('.test.mjs')) yield relative(ROOT, p);
  }
}
const staged = process.argv.includes('--staged');
const push = process.argv.includes('--push');
const extra = process.argv.slice(2).filter((a) => !['--staged', '--push', '--tap'].includes(a));
let files = [...walk(join(ROOT, 'tests')), ...walk(join(ROOT, 'bundles')), ...extra];
let full = true;
if (staged) {
  // Read the index with git's own variables: `git commit -a` stages into a temporary index.
  const d = spawnSync('git', ['diff', '--cached', '--name-only', '--no-renames'], { cwd: ROOT, encoding: 'utf8' });
  if (d.status !== 0) { process.stderr.write(d.stderr); process.exit(1); }
  const r = selectIn(ROOT, d.stdout.split('\n').filter(Boolean));
  process.stderr.write(`tests: ${r.mode}${r.why ? ` (${r.why})` : ''}, ${r.tests.length} of ${files.length} test files${r.mode === 'all' ? '' : '; the pre-push hook runs them all'}\n`);
  files = [...r.tests, ...extra];
  full = r.mode === 'all';
}
// A pre-commit hook runs this with git's own repo variables set (`git commit -a` points
// GIT_INDEX_FILE at a temporary index). Inherited by the factory and resolver processes the
// tests spawn, they would write fixture state into the commit being made. Tests that need
// one set it themselves.
const env = { ...process.env };
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PREFIX', 'FACTORY_RUN_ID', 'FACTORY_STATE_ROOT', 'NODE_TEST_CONTEXT']) delete env[k];
// A session start launches triage for a due queue; fixtures must not start real sessions. The test
// that proves the launch unsets it.
env.FACTORY_NO_TRIAGE_LAUNCH = '1';
// Nor refresh PR states through a real gh; the tests of that launch unset it.
env.FACTORY_NO_PR_REFRESH = '1';

function git(...args) {
  const r = spawnSync('git', args, { cwd: ROOT, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trimEnd() : null;
}

// A full run can satisfy both hooks if they see the same tree. Use a per-worktree
// receipt and decline reuse when the tests could see unstaged or untracked files.
const pushed = push ? readFileSync(0, 'utf8').trim().split(/\r?\n/).filter(Boolean)
  .map((line) => line.split(' ')[1]).filter((oid) => oid && !/^0+$/.test(oid)) : [];
function receiptKey() {
  if ((!staged && !push) || !full || extra.length) return null;
  const changes = git('status', '--porcelain=v1', '-z', '--no-renames', '--untracked-files=all');
  if (changes === null || changes.split('\0').some((entry) => entry && (entry[1] !== ' ' || entry[0] === 'U'))) return null;
  if (push) {
    const head = git('rev-parse', 'HEAD');
    if (!pushed.length || pushed.some((oid) => oid !== head) || changes) return null;
  }
  const tree = staged ? git('write-tree') : git('rev-parse', 'HEAD^{tree}');
  if (!tree) return null;
  const config = git('config', '--null', '--list');
  if (config === null) return null;
  const runtime = [process.execPath, process.version, process.platform, process.arch, env.PATH, env.NODE_OPTIONS, env.TZ];
  return createHash('sha256').update(JSON.stringify([tree, runtime, config])).digest('hex');
}

const key = receiptKey();
const receiptPath = key && git('rev-parse', '--git-path', 'factory-full-test.json');
const receipt = receiptPath && resolve(ROOT, receiptPath);
if (receipt) {
  try {
    const previous = JSON.parse(readFileSync(receipt, 'utf8'));
    if (previous.key === key && Date.now() >= previous.at && Date.now() - previous.at < 15 * 60_000) {
      process.stderr.write('tests: reusing a passing full-suite run for this tree\n');
      process.exit(0);
    }
  } catch { /* a missing or unreadable receipt needs a fresh run */ }
}
const r = spawnSync(process.execPath, ['--test', ...(process.env.CI || process.argv.includes('--tap') ? [] : ['--test-reporter=dot']), ...files], { cwd: ROOT, stdio: 'inherit', env });
if (r.status === 0 && receipt && receiptKey() === key) {
  try {
    const temp = receipt + '.' + process.pid + '.tmp';
    writeFileSync(temp, JSON.stringify({ key, at: Date.now() }));
    renameSync(temp, receipt);
  } catch { /* caching is optional */ }
}
process.exit(r.status ?? 1);
