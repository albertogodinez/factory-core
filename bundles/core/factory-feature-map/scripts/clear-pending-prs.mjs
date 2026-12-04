#!/usr/bin/env node
// Clear `pending_pr` from feature-map entries whose PR has merged. Run it after a merge
// (factory-pr-ci-monitor, teardown). It reads each PR's state with gh, so it is not a pre-commit check.
//
//   node clear-pending-prs.mjs [--pr <url>] [--cwd <dir> | --skills-dir <dir>] [--apply]
//
// Without --skills-dir it scans the project's .agents/skills and the ticket drafts under
// <stateRoot>/feature-map (a bundled map's entry, written there by the conductor's intake).
// --skills-dir scans a directory of skills instead: a bundle source, where a map installed in
// other repos is edited.
//
// Without --apply it reports what it would do. Per entry:
//   MERGED  -> remove the pending_pr line (with --apply)
//   OPEN    -> keep
//   Installed bundle maps are skipped with the source route. Repo-owned ignored maps stay local.
//   CLOSED  -> keep, and say so: the entry describes code that never landed; revert those parts by hand
// Exit 0: done (also when nothing is pending). 2: usage, no project, or gh failed for a PR.
import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { MAP_PREFIX, resolveContext } from './context.mjs';

const LINE = /^pending_pr:[ \t]*['"]?(\S+?)['"]?[ \t]*\r?\n/m;

/** The pending PR URL in an entry's frontmatter, or undefined. */
export function pendingPrOf(text) {
  const end = text.startsWith('---') ? text.indexOf('\n---', 3) : -1;
  if (end === -1) return undefined;
  return LINE.exec(text.slice(0, end + 1))?.[1];
}

/** The entry with its pending_pr line removed; everything else unchanged. */
export function withoutPendingPr(text) {
  const end = text.indexOf('\n---', 3);
  return text.slice(0, end + 1).replace(LINE, '') + text.slice(end + 1);
}

/** The directories a project scan reads: installed maps, then ticket drafts under stateRoot. */
export function mapDirs(ctx) {
  return [join(ctx.project.root, '.agents/skills'), ...(ctx.stateRoot ? [join(ctx.stateRoot, 'feature-map')] : [])];
}

export function entries(skills) {
  if (!existsSync(skills)) return [];
  return readdirSync(skills)
    .filter((name) => name.startsWith(MAP_PREFIX))
    .map((name) => join(skills, name, 'features'))
    .filter((dir) => existsSync(dir))
    .flatMap((dir) => readdirSync(dir).filter((f) => f.endsWith('.md') && f !== 'README.md').map((f) => join(dir, f)));
}

function lockFor(root) {
  const read = (base) => join(base, '.agents/factory-metadata/skills-lock.json');
  const local = read(root);
  if (existsSync(local)) return local;
  let common;
  try {
    common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch { return null; }
  const shared = read(dirname(common));
  return existsSync(shared) ? shared : null;
}

/** Identify a bundle install by its lock, including a linked worktree's resolved target. */
export function installedMapOwner(file) {
  for (const path of new Set([resolve(file), realpathSync(file)])) {
    const skill = dirname(dirname(path));
    const skills = dirname(skill);
    const metadata = dirname(skills);
    if (basename(skills) !== 'skills' || !['.agents', '.claude'].includes(basename(metadata))) continue;
    const lock = lockFor(dirname(metadata));
    if (!lock) continue;
    const installed = JSON.parse(readFileSync(lock, 'utf8')).skills;
    if (Object.hasOwn(installed ?? {}, basename(skill))) return installed[basename(skill)];
  }
  return null;
}

/** True when git ignores the file, so the edit is in place and there is nothing to commit. */
export function isGitIgnored(file) {
  try {
    execFileSync('git', ['check-ignore', '-q', file], { cwd: dirname(file), stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

function prState(url) {
  const host = new URL(url).host;
  return execFileSync('gh', ['pr', 'view', url, '--json', 'state', '-q', '.state'], {
    encoding: 'utf8',
    env: { ...process.env, GH_HOST: host },
  }).trim();
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const argv = process.argv.slice(2);
  const value = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const apply = argv.includes('--apply');
  const only = value('--pr');
  const flagWithoutValue = ['--pr', '--cwd', '--skills-dir'].some((f) => argv.includes(f) && !value(f));
  if (flagWithoutValue || (argv.includes('--cwd') && argv.includes('--skills-dir'))) {
    console.error('usage: clear-pending-prs.mjs [--pr <url>] [--cwd <dir> | --skills-dir <dir>] [--apply]');
    process.exit(2);
  }
  let root, dirs = value('--skills-dir') ? [value('--skills-dir')] : undefined;
  if (dirs) root = dirs[0];
  else {
    try {
      const ctx = resolveContext({ cwd: value('--cwd') ?? process.cwd() });
      root = ctx.project.root;
      dirs = mapDirs(ctx);
    } catch (error) {
      console.error(`clear-pending-prs: ${error.message}`);
      process.exit(2);
    }
  }
  const pending = dirs.flatMap(entries).map((file) => ({ file, text: readFileSync(file, 'utf8') }))
    .map((e) => ({ ...e, url: pendingPrOf(e.text) }))
    .filter((e) => e.url && (!only || e.url === only));
  if (!pending.length) console.log(`no entry has pending_pr${only ? ` ${only}` : ''}`);
  const candidates = pending.filter((entry) => {
    const owner = installedMapOwner(entry.file);
    if (!owner) return true;
    const where = relative(root, entry.file);
    console.log(`skipped installed map ${where}; queue a fact for ${owner.source} (${owner.skillPath})`);
    return false;
  });
  const states = new Map();
  for (const entry of candidates) {
    let state = states.get(entry.url);
    if (!state) {
      try {
        state = prState(entry.url);
      } catch (error) {
        console.error(`gh pr view ${entry.url} failed: ${error.message.split('\n')[0]}`);
        process.exit(2);
      }
      states.set(entry.url, state);
    }
    const where = relative(root, entry.file);
    if (state === 'MERGED') {
      if (apply) writeFileSync(entry.file, withoutPendingPr(entry.text));
      const ignored = isGitIgnored(entry.file);
      console.log(`${apply ? 'removed' : 'would remove'} pending_pr from ${where} (${entry.url} merged)${ignored ? '; repo-owned and git-ignored, so keep the edit local' : ''}`);
    } else if (state === 'CLOSED') {
      console.log(`${where}: ${entry.url} closed without merging; the entry describes code that never landed, so revert those parts and drop pending_pr`);
    } else {
      console.log(`${where}: ${entry.url} is ${state}; keeping pending_pr`);
    }
  }
}
