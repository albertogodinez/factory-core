import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pendingPrOf, withoutPendingPr } from './clear-pending-prs.mjs';

const URL = 'https://github.com/acme/app/pull/754';
const entry = (field) => `---\nid: hotel-results\n${field}last_verified: 2026-10-29\n---\n\n# Hotel results\n\npending_pr: ${URL} in the body is prose, not the field\n`;

test('reads pending_pr from the frontmatter only', () => {
  assert.equal(pendingPrOf(entry(`pending_pr: ${URL}\n`)), URL);
  assert.equal(pendingPrOf(entry(`pending_pr: "${URL}"\n`)), URL);
  assert.equal(pendingPrOf(entry('')), undefined);
});

test('removing it leaves the rest of the entry byte for byte', () => {
  assert.equal(withoutPendingPr(entry(`pending_pr: ${URL}\n`)), entry(''));
});

test('entries lists map entries in a skills directory, such as a bundle source', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { entries } = await import('./clear-pending-prs.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'fm-skills-'));
  mkdirSync(join(dir, 'factory-features-app', 'features'), { recursive: true });
  mkdirSync(join(dir, 'other-skill', 'features'), { recursive: true });
  writeFileSync(join(dir, 'factory-features-app', 'features', 'a.md'), entry(''));
  writeFileSync(join(dir, 'factory-features-app', 'features', 'README.md'), '# index\n');
  writeFileSync(join(dir, 'other-skill', 'features', 'b.md'), entry(''));
  assert.deepEqual(entries(dir), [join(dir, 'factory-features-app', 'features', 'a.md')]);
  assert.deepEqual(entries(join(dir, 'missing')), []);
});

test('isGitIgnored tells an ignored map file from a tracked one', async () => {
  const { mkdtempSync, writeFileSync } = await import('node:fs');
  const { execFileSync } = await import('node:child_process');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { isGitIgnored } = await import('./clear-pending-prs.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'fm-ignore-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  writeFileSync(join(dir, '.gitignore'), 'local.md\n');
  writeFileSync(join(dir, 'local.md'), entry(''));
  writeFileSync(join(dir, 'tracked.md'), entry(''));
  assert.equal(isGitIgnored(join(dir, 'local.md')), true);
  assert.equal(isGitIgnored(join(dir, 'tracked.md')), false);
});

test('apply skips a locked map reached through an installed worktree link', async () => {
  const { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } = await import('node:fs');
  const { execFileSync } = await import('node:child_process');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { fileURLToPath } = await import('node:url');
  const { installedMapOwner } = await import('./clear-pending-prs.mjs');
  const root = mkdtempSync(join(tmpdir(), 'fm-ownership-'));
  try {
    const app = join(root, 'app'), checkout = join(root, 'linked'), bundle = join(root, 'bundle');
    const skill = 'factory-features-app';
    const skills = join(app, '.agents', 'skills');
    const map = join(skills, skill, 'features');
    mkdirSync(map, { recursive: true });
    mkdirSync(join(app, '.agents', 'factory-metadata'));
    mkdirSync(join(checkout, '.agents'), { recursive: true });
    mkdirSync(join(bundle, skill, 'features'), { recursive: true });
    symlinkSync(skills, join(checkout, '.agents', 'skills'), 'junction');
    const owner = { source: 'source-repo', skillPath: `bundles/core/${skill}/SKILL.md` };
    writeFileSync(join(app, '.agents', 'factory-metadata', 'skills-lock.json'), JSON.stringify({ skills: { [skill]: owner } }));
    const pending = entry(`pending_pr: ${URL}\n`);
    const file = join(map, 'a.md');
    const sourceFile = join(bundle, skill, 'features', 'a.md');
    writeFileSync(file, pending);
    writeFileSync(sourceFile, pending);
    assert.equal(installedMapOwner(sourceFile), null);

    const script = fileURLToPath(new globalThis.URL('./clear-pending-prs.mjs', import.meta.url));
    const out = execFileSync(process.execPath, [script, '--skills-dir', join(checkout, '.agents', 'skills'), '--apply'], {
      encoding: 'utf8', env: { ...process.env, PATH: '' },
    });
    assert.match(out, /skipped installed map.*queue a fact for source-repo/);
    assert.equal(readFileSync(file, 'utf8'), pending);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('a project scan covers the installed maps and the ticket drafts under stateRoot', async () => {
  const { mapDirs } = await import('./clear-pending-prs.mjs');
  assert.deepEqual(mapDirs({ project: { root: '/r/app' }, stateRoot: '/s/wt' }), ['/r/app/.agents/skills', '/s/wt/feature-map']);
  assert.deepEqual(mapDirs({ project: { root: '/r/app' } }), ['/r/app/.agents/skills']);
});
