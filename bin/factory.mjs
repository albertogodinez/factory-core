#!/usr/bin/env node
// factory: install factory-core bundles into a repo, keep them current, and check them.
// Dependency-free, copies from local paths, never touches the network.
//
//   factory install <bundle...> [--to <repo>] (--commit | --local) [--marker keep|off|text:<tag>]
//                               [--force] [--dry-run]
//   factory update [--all] [--to <repo>] [--force]
//   factory cleanup [--all] [--to <repo>] [--dry-run | --apply] [--json]
//   factory setup --cleanup-schedule [--dry-run] [--apply]  daily inventory; apply requires repo policies
//   factory remove <skill|bundle...> [--to <repo>] [--purge]
//   factory link [--to <worktree>]
//   factory doctor [--to <repo>] [--live] [--json]
//   factory list [--to <repo>]
//   factory status [--to <repo>]          one line when installed skills are behind; else silent
//   factory status --hook                 the same as a hook: also says, once per session, which skills
//                                         were updated or edited in place after the session started
//   factory setup --triage-schedule [--dry-run]   every 4 hours: open a triage session when it's due
//   factory harness [--apply] [--dry-run]         the harness bundle's hooks and permission rules: show the
//                                                 change, or merge it into ~/.claude/settings.json and ~/.codex/hooks.json
//   factory triage --due [--dry-run] [--scheduled]  per scope: when its queue is due for triage, start a
//                                         session in its source repo through the machine's launcher
//   factory setup [--root <dir>] [--dry-run]   a new machine: add the status hooks to Claude Code and
//                                         Codex, and record the repos under <dir> that carry an install
//
// Bundles: core (this repo), expedia and trips (../factory-org). A bundle's entries may be symlinks to
// the skills' real directories (a home repo that edits skills in place); install copies the real files.
// "home" in sources.json names that home repo: core and org lessons land there. Override
// a bundle's path in ~/.agents/factory/sources.json: {"expedia": "/path/to/bundles/expedia"}.
import {
  readFileSync, writeFileSync, existsSync, mkdirSync, readdirSync, statSync, lstatSync, rmSync,
  cpSync, symlinkSync, readlinkSync, realpathSync, renameSync, appendFileSync, openSync, fstatSync, readSync, closeSync, statfsSync,
} from 'node:fs';
import { join, dirname, resolve, relative, basename, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { spawnSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { cleanup, setupCleanupSchedule, installSchedule, JOBS } from './cleanup.mjs';
import { fragments as harnessFragments, merge as harnessMerge, drifted as harnessDrifted } from './harness.mjs';
import { findGit, toolkitHome, parseRemote } from '../bundles/core/factory-context/scripts/resolve.mjs';
import { isDue } from '../bundles/core/factory-reflect/scripts/due.mjs';
import { rollingSize } from '../bundles/core/factory-reflect/scripts/landing.mjs';

const FACTORY = dirname(dirname(realpathSync(import.meta.filename)));
const RESOLVE = join(FACTORY, 'bundles', 'core', 'factory-context', 'scripts', 'resolve.mjs');
const IS_WIN = process.platform === 'win32';
const LOCK = join('.agents/factory-metadata', 'skills-lock.json');
const PROJECT = join('.agents/factory-metadata', 'project.json');
const BLOCK_START = '# >>> factory-core (managed by factory; `factory remove` deletes this block)';
const BLOCK_END = '# <<< factory-core';
const LIMITS = { descriptionChars: 600, listingChars: 14000, skillMdBytes: 24 * 1024 };

// ---------- output ----------
const out = (s = '') => process.stdout.write(s + '\n');
const warn = (s) => process.stderr.write(`factory: ${s}\n`);
function die(s, code = 1) { warn(s); process.exit(code); }

// ---------- small fs helpers ----------
const readJson = (p, fallback = null) => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return fallback; } };
function writeJson(p, v) {
  mkdirSync(dirname(p), { recursive: true });
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(v, null, 2) + '\n');
  renameSync(tmp, p);
}
const lexists = (p) => { try { lstatSync(p); return true; } catch { return false; } };
const isLink = (p) => { try { return lstatSync(p).isSymbolicLink(); } catch { return false; } };
const posix = (p) => p.split(sep).join('/');

// What an install copies and hashes. Tests run in the bundle's own repo, where their fixtures
// live; a consumer can't run them, so they aren't installed (hash version 2). Version 1 hashed
// everything but .DS_Store; a lock without hashVersion is checked by that rule until the next
// update rewrites it.
export const HASH_VERSION = 2;
const SKIP = {
  1: (name) => name === '.DS_Store',
  2: (name) => name === '.DS_Store' || name === '__pycache__' || /\.(test|guard)\.mjs$/.test(name),
};
export const installs = (name) => !SKIP[HASH_VERSION](name);

function digestDir(dir, version, lineEndings) {
  const skip = SKIP[version] || SKIP[HASH_VERSION];
  const h = createHash('sha256');
  const walk = (d) => {
    for (const e of readdirSync(d).filter((x) => !skip(x)).sort()) {
      const p = join(d, e);
      const st = statSync(p);
      if (st.isDirectory()) walk(p);
      else {
        let bytes = readFileSync(p);
        if (lineEndings !== 'raw' && bytes.includes(10) && isUtf8(bytes)) {
          const text = bytes.toString('utf8');
          if (!/[\x00-\x08\x0e-\x1f]/.test(text)) {
            const normalized = text.replace(/\r?\n/g, lineEndings === 'crlf' ? '\r\n' : '\n');
            if (normalized !== text) bytes = Buffer.from(normalized);
          }
        }
        h.update(posix(relative(dir, p))).update('\0').update(bytes).update('\0');
      }
    }
  };
  walk(dir);
  return h.digest('hex');
}

export function hashDir(dir, version = HASH_VERSION) {
  return digestDir(dir, version, 'lf');
}

function matchesSkillHash(dir, expected, version) {
  // Older locks may have hashed the original checkout's bytes, including CRLF.
  return hashDir(dir, version) === expected
    || digestDir(dir, version, 'raw') === expected
    || digestDir(dir, version, 'crlf') === expected;
}

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

// ---------- sources and bundles ----------
export function bundleSources(home = toolkitHome()) {
  const def = {
    core: join(FACTORY, 'bundles', 'core'),
    launchers: join(FACTORY, 'bundles', 'launchers'),
    expedia: join(dirname(FACTORY), 'factory-org', 'skills', 'expedia'),
    trips: join(dirname(FACTORY), 'factory-org', 'skills', 'trips'),
  };
  return { ...def, ...readJson(join(home, 'sources.json'), {}) };
}
export function readBundle(name, sources = bundleSources()) {
  const dir = sources[name];
  if (!dir) die(`unknown bundle "${name}" (known: ${Object.keys(sources).join(', ')})`, 2);
  if (!existsSync(dir)) die(`bundle "${name}" not found at ${dir}`, 2);
  const skills = readdirSync(dir).filter((e) => existsSync(join(dir, e, 'SKILL.md'))).sort();
  const repo = git(dir, 'rev-parse', '--show-toplevel');
  return {
    name, dir, skills, defaults: readJson(join(dir, 'defaults.json'), {}),
    source: repo ? basename(repo) : basename(dir), repo,
    rev: repo ? git(dir, 'rev-parse', '--short', 'HEAD') : null,
  };
}
function frontmatter(skillMd) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(readFileSync(skillMd, 'utf8'));
  const fm = {};
  if (m) for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_-]+):\s*(.*)$/.exec(line);
    if (kv) fm[kv[1]] = kv[2].replace(/^["']|["']$/g, '');
  }
  return fm;
}

// Host linters that would lint the installed skills' scripts under the host's own rules. A
// skill is owned upstream and overwritten on update, so the host should skip both directories
// (.claude/skills holds symlinks that linters follow, so it counts too). Text heuristics only:
// a config or ignore file that names both directories counts as skipping them, and so does a
// package.json script that runs the linter only on paths outside them (`eslint src/**`).
const JS_EXT = /\.(m|c)?[jt]sx?$/;
const VALUE_FLAGS = new Set(['--ext', '--config', '-c', '--config-path', '--format', '-f', '--rule', '--plugin', '--ignore-pattern', '--ignore-path', '--max-warnings', '--output-file', '-o', '--tsconfig']);
// For each script invocation of `tool`: does it lint the repo root or the skill directories?
// Returns null when no script runs it (an editor or CI may still), else true/false.
function scriptReaches(scripts, tool) {
  let seen = false, reaches = false;
  for (const cmd of scripts) for (const seg of cmd.split(/&&|\|\||;|\|/)) {
    const tok = seg.trim().split(/\s+/);
    const i = tok.findIndex((x) => x === tool || x.endsWith(`/${tool}`));
    if (i < 0) continue;
    seen = true;
    const paths = [];
    for (let j = i + 1; j < tok.length; j++) {
      const x = tok[j];
      if (x.startsWith('-')) { if (VALUE_FLAGS.has(x)) j++; continue; }
      if (tool === 'biome' && ['lint', 'check', 'ci', 'format'].includes(x)) continue;
      paths.push(x.replace(/^["']|["']$/g, ''));
    }
    if (!paths.length || paths.some((p) => /^(\.\/?|\*.*|\.agents.*|\.claude.*)$/.test(p))) reaches = true;
  }
  return seen ? reaches : null;
}
function lintersCoveringSkills(root) {
  const read = (f) => { try { return readFileSync(join(root, f), 'utf8'); } catch { return null; } };
  const skips = (...texts) => { const s = texts.filter(Boolean).join('\n'); return /\.agents\b/.test(s) && /\.claude\b/.test(s); };
  let files = []; try { files = readdirSync(root); } catch {}
  const scripts = Object.values(readJson(join(root, 'package.json'), {})?.scripts || {});
  const viaScripts = (tool) => scriptReaches(scripts, tool) !== false;
  const out = [];
  // oxlint: lints every JS/TS file unless ignored; runs with built-in rules even with no config.
  const ox = files.find((f) => /^\.?oxlintrc(\.json|\.jsonc)?$|^oxlint\.json$/.test(f));
  if ((ox || scriptReaches(scripts, 'oxlint')) && viaScripts('oxlint') && !skips(ox && read(ox), read('.oxlintignore'), read('.eslintignore')))
    out.push({ tool: 'oxlint', file: ox || 'package.json', fix: 'add ".agents/skills/**", ".claude/skills/**" to ignorePatterns' });
  // ESLint: flat config ignores only node_modules and .git by default.
  const es = files.find((f) => /^eslint\.config\.(m|c)?[jt]s$|^\.eslintrc(\.\w+)?$/.test(f));
  if (es && viaScripts('eslint') && !skips(read(es), read('.eslintignore')))
    out.push({ tool: 'eslint', file: es, fix: es.startsWith('eslint.config') ? 'add { ignores: [".agents/skills/**", ".claude/skills/**"] }' : 'add both directories to ignorePatterns' });
  // Biome: lints JS/TS by default; a files.includes list with no JS-capable entry leaves skills alone.
  const bi = files.find((f) => /^biome\.jsonc?$/.test(f));
  if (bi) {
    const text = read(bi) || '';
    const inc = /"includes"\s*:\s*\[([^\]]*)\]/.exec(text);
    const positives = inc ? [...inc[1].matchAll(/"([^"]+)"/g)].map((m) => m[1]).filter((p) => !p.startsWith('!')) : null;
    const reaches = !positives || positives.some((p) => (/^(\*\*|\.agents|\.claude|\*)/.test(p)) && (JS_EXT.test(p) || !/\.[a-z]+$/i.test(p)));
    if (reaches && viaScripts('biome') && !skips(text)) out.push({ tool: 'biome', file: bi, fix: 'add "!.agents/skills", "!.claude/skills" to files.includes' });
  }
  return out;
}

// ---------- target repo ----------
function target(opts, { forLocal } = {}) {
  const start = resolve(opts.to || process.cwd());
  const g = findGit(start, null, true);
  if (!g) die(`${start} is not inside a git repository`, 2);
  return { git: g, root: forLocal ? g.mainRoot : g.toplevel };
}
const lockOf = (root) => readJson(join(root, LOCK), { version: 1, skills: {} });

// .git/info/exclude lives in the common git dir, so one block covers every worktree.
function excludeFile(g) { return join(g.commonDir, 'info', 'exclude'); }
export function setExcludeBlock(g, lines) {
  const f = excludeFile(g);
  const text = existsSync(f) ? readFileSync(f, 'utf8') : '';
  const re = new RegExp(`\\n?${BLOCK_START.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?${BLOCK_END}\\n?`);
  let next = text.replace(re, '\n').replace(/\n{3,}$/, '\n\n');
  if (lines.length) next = `${next.replace(/\n*$/, '\n')}${BLOCK_START}\n${lines.join('\n')}\n${BLOCK_END}\n`;
  mkdirSync(dirname(f), { recursive: true });
  writeFileSync(f, next.replace(/^\n+/, ''));
}
export function excludeBlock(g) {
  const f = excludeFile(g);
  const text = existsSync(f) ? readFileSync(f, 'utf8') : '';
  const i = text.indexOf(BLOCK_START), j = text.indexOf(BLOCK_END);
  return i < 0 || j < 0 ? [] : text.slice(i + BLOCK_START.length, j).trim().split('\n').filter(Boolean);
}
// A local install's plans are working files in a team's repo: hide the plan directory too, unless
// the team already tracks files there (then whether plans are committed is theirs to decide).
function planDirToHide(root) {
  const home = String(readJson(join(root, PROJECT), {})?.planHome || 'plans').replace(/^\.?\/+|\/+$/g, '');
  if (!home || home.split('/').includes('..') || home.startsWith('/')) return null;
  return git(root, 'ls-files', '--', home) ? null : home;
}
function excludeLinesFor(lock, root) {
  if (lock.mode !== 'local') return ['/.agents/factory-metadata/state/'];
  const lines = ['/.agents/factory-metadata/'];
  const plans = planDirToHide(root);
  if (plans) lines.push(`/${plans}/`);
  for (const n of Object.keys(lock.skills).sort()) lines.push(`/.agents/skills/${n}`);
  if (lock.claudeLink === 'dir') lines.push('/.claude/skills');
  else if (lock.claudeLink === 'per-skill') for (const n of Object.keys(lock.skills).sort()) lines.push(`/.claude/skills/${n}`);
  return lines;
}

// ---------- the .claude/skills link ----------
// Claude Code reads .claude/skills; the other harnesses read .agents/skills. Three layouts:
//   absent → link .claude/skills to ../.agents/skills (copy on Windows)            ("dir")
//   a link to .agents/skills → nothing to do                                          ("dir")
//   a real directory (per-skill links or copies) → add one link per installed skill  ("per-skill")
function claudeLayout(root) {
  const c = join(root, '.claude', 'skills');
  if (!lexists(c)) return 'absent';
  if (isLink(c)) return 'dir';
  return IS_WIN && existsSync(join(c, '.factory-copy')) ? 'dir' : 'per-skill';
}
function linkOrCopy(targetAbs, linkPath, relTarget) {
  rmSync(linkPath, { recursive: true, force: true });
  const parent = dirname(linkPath);
  // mkdirSync({ recursive: true }) still throws EEXIST for a directory symlink on Windows.
  if (!existsSync(parent)) mkdirSync(parent, { recursive: true });
  if (IS_WIN) cpSync(targetAbs, linkPath, { recursive: true });
  else symlinkSync(relTarget, linkPath);
}
function ensureClaudeLinks(root, names, report, { dryRun, ownedNames = new Set() } = {}) {
  const layout = claudeLayout(root);
  const c = join(root, '.claude', 'skills');
  if (layout === 'absent') {
    report.push('link .claude/skills -> ../.agents/skills');
    if (!dryRun) {
      linkOrCopy(join(root, '.agents', 'skills'), c, join('..', '.agents', 'skills'));
      if (IS_WIN) writeFileSync(join(c, '.factory-copy'), 'copied by factory; refreshed by factory update\n');
    }
    return { mode: 'dir', created: true };
  }
  if (layout === 'dir') {
    // A repository may already track a directory link. On Windows that link resolves
    // straight back to .agents/skills, so copying into it would copy a directory onto itself.
    // Only refresh the real directory copy that factory created on Windows.
    if (IS_WIN && !dryRun && !isLink(c)) {
      linkOrCopy(join(root, '.agents', 'skills'), c, join('..', '.agents', 'skills'));
      writeFileSync(join(c, '.factory-copy'), 'copied by factory; refreshed by factory update\n');
    }
    return { mode: 'dir', created: false };
  }
  const conflicts = [];
  for (const n of names) {
    const p = join(c, n);
    const rel = join('..', '..', '.agents', 'skills', n);
    if (isLink(p) && readlinkSync(p) === rel) continue;
    if (IS_WIN && ownedNames.has(n)) {
      report.push(`copy .claude/skills/${n}`);
      if (!dryRun) linkOrCopy(join(root, '.agents', 'skills', n), p, rel);
      continue;
    }
    if (lexists(p) && !isLink(p) && !report.replaced?.has(n)) { conflicts.push(n); continue; }
    report.push(`link .claude/skills/${n}`);
    if (!dryRun) linkOrCopy(join(root, '.agents', 'skills', n), p, rel);
  }
  return { mode: 'per-skill', created: false, conflicts };
}

// ---------- marker question ----------
async function ask(q) {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const a = await new Promise((r) => rl.question(q, r));
  rl.close();
  return a.trim();
}
function describeMarker(m) {
  if (!m || m.mode === 'off') return 'off (comments are posted as written)';
  return `${m.mode}: <!-- ${m.text} {...} -->${m.mode === 'banner' ? ' plus a visible banner' : ''}`;
}
async function chooseMarker(flag, bundleDefault) {
  if (flag === 'off') return { mode: 'off' };
  if (flag === 'keep') return bundleDefault || { mode: 'off' };
  if (flag?.startsWith('text:')) return { mode: 'text', text: flag.slice(5) };
  if (flag) die(`--marker must be keep, off or text:<tag> (got ${flag})`, 2);
  if (!process.stdin.isTTY) {
    const m = bundleDefault || { mode: 'off' };
    warn(`PR comment marker: ${describeMarker(m)} (no TTY; pass --marker keep|off|text:<tag> to choose)`);
    return m;
  }
  out(`PR comment marker. Comments a session posts go out under your account; a marker lets you and your tools tell them apart.`);
  out(`  default: ${describeMarker(bundleDefault)}`);
  const a = (await ask('Keep the default, turn it off, or use your own tag? [keep/off/<tag>] ')).toLowerCase();
  if (!a || a === 'keep' || a === 'k') return bundleDefault || { mode: 'off' };
  if (a === 'off' || a === 'o' || a === 'none') return { mode: 'off' };
  return { mode: 'text', text: a };
}

function deepMergeMissing(base, extra) {
  for (const [k, v] of Object.entries(extra || {})) {
    if (k.startsWith('$')) continue;
    if (!(k in base)) base[k] = v;
    else if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object') deepMergeMissing(base[k], v);
  }
  return base;
}

// ---------- installs.json ----------
// Keyed by the main checkout: a committed install made in a worktree lands in the
// main checkout once the branch merges, and the worktree is usually deleted.
function recordInstall(root, lock) {
  const f = join(toolkitHome(), 'installs.json');
  const all = readJson(f, { version: 1, repos: {} });
  all.factory = FACTORY;
  all.sources = bundleSources(); // machine-specific paths stay here, never in a repo's lock
  if (Object.keys(lock.skills).length === 0) delete all.repos[root];
  else all.repos[root] = { mode: lock.mode, bundles: lock.bundles, skills: Object.keys(lock.skills).length, updatedAt: new Date().toISOString() };
  writeJson(f, all);
}

// ---------- install / update ----------
const lockEntry = (b, n, computedHash) => ({ source: b.source, sourceType: 'local', bundle: b.name,
  skillPath: posix(join(relative(b.repo || b.dir, b.dir), n, 'SKILL.md')), sourceRev: b.rev, computedHash });
async function install(bundleNames, opts, { isUpdate = false } = {}) {
  if (!bundleNames.length) die('name at least one bundle: factory install core [expedia] [trips]', 2);
  if (!bundleNames.includes('core')) bundleNames = ['core', ...bundleNames];
  const prior = target(opts);
  const priorLock = lockOf(prior.git.mainRoot);
  let mode = opts.commit ? 'commit' : opts.local ? 'local' : (priorLock.mode || lockOf(prior.root).mode);
  if (!mode) die('pass --commit (a repo you own: the skills are committed) or --local (a team repo: nothing is committed)', 2);
  const { git: g, root } = target(opts, { forLocal: mode === 'local' });
  const lock = lockOf(root);
  const ownedClaudeNames = new Set(Object.keys(lock.skills));
  if (lock.mode && lock.mode !== mode) die(`this repo has a ${lock.mode} install; remove it before installing as ${mode}`, 2);
  lock.version = 1; lock.mode = mode;
  lock.bundles = [...new Set([...(lock.bundles || []), ...bundleNames])];
  const sources = bundleSources();
  const bundles = bundleNames.map((b) => readBundle(b, sources));
  const thirdPartyPath = join(root, 'skills-lock.json');
  const thirdParty = readJson(thirdPartyPath, null);
  const report = []; report.replaced = new Set();
  const conflicts = [], edited = [];
  const dest = (n) => join(root, '.agents', 'skills', n);
  const plan = [], relock = [];

  for (const b of bundles) for (const n of b.skills) {
    const src = join(b.dir, n);
    const srcHash = hashDir(src);
    const mine = lock.skills[n];
    if (mine && mine.bundle !== b.name) { conflicts.push(`${n}: in both ${mine.bundle} and ${b.name}`); continue; }
    if (existsSync(dest(n))) {
      if (mine) {
        if (mine.computedHash === srcHash && hashDir(dest(n)) === srcHash) {
          // Current. If the bundle moved to another repo, the files are the same but the lock
          // still names the old source: rewrite the entry only (sourceRev alone is not a move).
          const entry = lockEntry(b, n, srcHash);
          if (entry.source !== mine.source || entry.skillPath !== mine.skillPath) {
            report.push(`relock ${n} (source ${mine.source} → ${entry.source})`);
            relock.push({ n, entry });
          }
          continue;
        }
        if (!opts.force && !matchesSkillHash(dest(n), mine.computedHash, lock.hashVersion || 1)) { edited.push(n); continue; }
        report.push(`update ${n}`);
      } else if (thirdParty?.skills?.[n]) {
        report.push(`replace ${n} (was ${thirdParty.skills[n].source})`);
        report.replaced.add(n);
      } else if (!opts.force) {
        conflicts.push(`${n}: the repo already has its own skill with this name; left alone (rename ours or pass --force)`);
        continue;
      } else report.push(`replace ${n} (repo's own, --force)`);
    } else report.push(`add ${n}`);
    plan.push({ n, src, srcHash, b });
  }

  if (!opts.dryRun) {
    for (const { n, src, srcHash, b } of plan) {
      rmSync(dest(n), { recursive: true, force: true });
      mkdirSync(dirname(dest(n)), { recursive: true });
      cpSync(src, dest(n), { recursive: true, dereference: true, filter: (p) => installs(basename(p)) });
      lock.skills[n] = lockEntry(b, n, srcHash);
    }
    for (const { n, entry } of relock) lock.skills[n] = entry;
    lock.hashVersion = HASH_VERSION;
    if (report.replaced.size && thirdParty) {
      for (const n of report.replaced) delete thirdParty.skills[n];
      writeJson(thirdPartyPath, thirdParty);
    }
  }
  const names = Object.keys(lock.skills).length ? Object.keys(lock.skills) : plan.map((p) => p.n);
  const claude = ensureClaudeLinks(root, names, report, { ...opts, ownedNames: ownedClaudeNames });
  lock.claudeLink = lock.claudeLink || (claude.created ? 'dir' : claude.mode === 'per-skill' ? 'per-skill' : 'existing');
  for (const n of claude.conflicts || []) conflicts.push(`.claude/skills/${n}: exists and isn't a link to .agents/skills/${n}; left alone`);

  // project.json: create once, asking the marker question; later installs only add missing defaults.
  const projPath = join(root, PROJECT);
  const existing = readJson(projPath, null);
  const defaults = {};
  for (const b of bundles) deepMergeMissing(defaults, b.defaults);
  // The marker is chosen explicitly (chooseMarker), never merged field by field.
  const markerDefault = defaults.pr?.commentMarker;
  const rest = structuredClone(defaults);
  if (rest.pr) { delete rest.pr.commentMarker; if (!Object.keys(rest.pr).length) delete rest.pr; }
  let proj = existing;
  if (!existing) {
    // Name from the remote (a worktree's directory name is not the project's name).
    let name = basename(g.mainRoot);
    const slug = parseRemote(git(root, 'remote', 'get-url', 'origin'))?.slug;
    if (slug) name = slug.split('/').pop();
    proj = { version: 1, name };
    // A hub already resolving through a multi-repo registry stays in workspace mode:
    // without this pointer, the new project.json would outrank the registry and drop its repos.
    const registry = ['.agents/factory-metadata/workspace.json', '.claude/repos.json']
      .find((r) => Array.isArray(readJson(join(root, ...r.split('/')), null)?.repos));
    if (registry) proj.workspace = registry;
    const marker = await chooseMarker(opts.marker, markerDefault);
    proj.pr = { commentMarker: marker };
    deepMergeMissing(proj, rest);
    report.push(`write ${posix(PROJECT)} (marker ${marker.mode}${registry ? `; workspace ${registry}` : ''})`);
  } else {
    const before = JSON.stringify(existing);
    if (!existing.pr || !('commentMarker' in existing.pr)) {
      existing.pr = { ...(existing.pr || {}), commentMarker: await chooseMarker(opts.marker, markerDefault) };
    }
    deepMergeMissing(existing, rest);
    if (JSON.stringify(existing) !== before) report.push(`update ${posix(PROJECT)} (added bundle defaults)`);
  }

  if (!opts.dryRun) {
    writeJson(projPath, proj);
    writeJson(join(root, LOCK), lock);
    setExcludeBlock(g, excludeLinesFor(lock, root));
    recordInstall(g.mainRoot, lock);
    if (plan.length) logUpdate(g.mainRoot, plan.map(({ n, b }) => ({ name: n, bundle: b.name, source: b.source, rev: b.rev })));
  }

  out(`${opts.dryRun ? '[dry run] ' : ''}${isUpdate ? 'update' : 'install'} ${bundleNames.join(' ')} → ${root} (${mode})`);
  for (const r of report) out(`  ${r}`);
  if (!report.length) out('  nothing to change');
  for (const e of edited) warn(`${e}: the installed copy was edited, so it wasn't updated. Move your change into the bundle, or pass --force to overwrite it.`);
  for (const c of conflicts) warn(c);
  for (const l of lintersCoveringSkills(root)) warn(`${l.tool} (${l.file}) will lint the installed skills' scripts under this repo's rules: ${l.fix}.`);
  if (mode === 'commit' && !opts.dryRun && report.length) {
    out(`\nCommit the install: git -C ${root} add .agents/skills .claude/skills .agents/factory-metadata skills-lock.json && git -C ${root} commit -m "chore: install factory-core ${bundleNames.join(' ')}"`);
  }
  return { edited, conflicts };
}

async function update(opts) {
  const roots = opts.all
    ? Object.keys(readJson(join(toolkitHome(), 'installs.json'), { repos: {} }).repos)
    : [(() => { const t = target(opts); return existsSync(join(t.git.toplevel, LOCK)) ? t.git.toplevel : t.git.mainRoot; })()];
  let failed = 0;
  for (const r of roots) {
    if (opts.all && !existsSync(r)) {
      warn(`${r}: no longer exists; dropped from installs.json (reinstall from the repo's main checkout if it moved)`);
      recordInstall(r, { skills: {} });
      continue;
    }
    const lock = existsSync(join(r, LOCK)) ? lockOf(r) : lockOf(target({ to: r }).root);
    if (!lock.mode) {
      const g = findGit(r, null, true);
      let branch = '';
      try { branch = readFileSync(join(g.gitDir, 'HEAD'), 'utf8').match(/^ref: refs\/heads\/(.+)/)?.[1] || ''; } catch {}
      warn(`${r}: no factory install${branch ? ` on the checked-out branch (${branch}); switch to the branch that has it, or run update from a worktree of it` : ''}`);
      failed++; continue;
    }
    const res = await install([...(lock.bundles || ['core'])], { ...opts, to: r, all: false }, { isUpdate: true });
    if (res.edited.length) failed++;
  }
  if (failed) process.exitCode = 1;
}

// ---------- remove ----------
function remove(names, opts) {
  if (!names.length) die('name a skill or bundle to remove (or "all")', 2);
  const t0 = target(opts);
  const root = existsSync(join(t0.git.mainRoot, LOCK)) && lockOf(t0.git.mainRoot).mode === 'local' ? t0.git.mainRoot : t0.root;
  const lock = lockOf(root);
  if (!lock.mode) die(`no factory install in ${root}`, 2);
  const drop = Object.entries(lock.skills).filter(([n, s]) => names.includes('all') || names.includes(n) || names.includes(s.bundle)).map(([n]) => n);
  for (const n of drop) {
    rmSync(join(root, '.agents', 'skills', n), { recursive: true, force: true });
    const c = join(root, '.claude', 'skills', n);
    if (lock.claudeLink === 'per-skill' || IS_WIN) rmSync(c, { recursive: true, force: true });
    delete lock.skills[n];
    out(`  removed ${n}`);
  }
  lock.bundles = (lock.bundles || []).filter((b) => !names.includes(b) && !names.includes('all'));
  const empty = Object.keys(lock.skills).length === 0;
  if (empty && lock.claudeLink === 'dir' && isLink(join(root, '.claude', 'skills'))) rmSync(join(root, '.claude', 'skills'));
  if (empty) {
    rmSync(join(root, LOCK), { force: true });
    if (opts.purge) rmSync(join(root, '.agents/factory-metadata'), { recursive: true, force: true });
    setExcludeBlock(t0.git, opts.purge || lock.mode !== 'local' ? [] : ['/.agents/factory-metadata/']);
  } else {
    writeJson(join(root, LOCK), lock);
    setExcludeBlock(t0.git, excludeLinesFor(lock, root));
  }
  if (root === t0.git.mainRoot) recordInstall(root, empty ? { skills: {} } : lock);
  out(`remove ${names.join(' ')} → ${root}: ${drop.length} skill(s)${empty ? '; install fully removed' + (opts.purge ? ' with .agents/factory-metadata/' : ' (.agents/factory-metadata/project.json kept; --purge deletes it)') : ''}`);
}

// ---------- link (local installs, new worktrees) ----------
export function link(opts) {
  const { git: g } = target(opts);
  const wt = g.toplevel, main = g.mainRoot;
  if (wt === main) die('run link inside a linked worktree; the main checkout already has the skills', 2);
  const lock = lockOf(main);
  if (lock.mode !== 'local') die(`link is for local-only installs; this repo's install is ${lock.mode || 'missing'}`, 2);
  let n = 0;
  for (const name of Object.keys(lock.skills)) {
    const p = join(wt, '.agents', 'skills', name);
    if (existsSync(join(p, 'SKILL.md')) && !isLink(p)) continue; // the branch has its own copy
    linkOrCopy(join(main, '.agents', 'skills', name), p, relative(dirname(p), join(main, '.agents', 'skills', name)));
    n++;
  }
  const c = join(wt, '.claude', 'skills');
  if (!lexists(c)) linkOrCopy(join(wt, '.agents', 'skills'), c, join('..', '.agents', 'skills'));
  else if (claudeLayout(main) !== 'dir' && !isLink(c)) for (const name of Object.keys(lock.skills)) {
    const p = join(c, name);
    // A Windows directory link/junction may not report as a symbolic link, but it
    // already exposes the copy placed in .agents/skills above.
    if (!existsSync(join(p, 'SKILL.md')) && !lexists(p)) linkOrCopy(join(main, '.agents', 'skills', name), p, join('..', '..', '.agents', 'skills', name));
  }
  if (lock.claudeLink === 'dir' || !lexists(join(main, '.claude', 'skills'))) { /* covered by /.claude/skills */ }
  out(`link: ${n} skill(s) linked into ${wt}. They point at the main checkout's installed copies: an edit here changes that copy and blocks factory update, so edit a skill at its source (factory list names it).`);
}

// ---------- list ----------
function list(opts) {
  const t0 = target(opts);
  const lock = existsSync(join(t0.git.mainRoot, LOCK)) ? lockOf(t0.git.mainRoot) : lockOf(t0.root);
  if (!lock.mode) { out('no factory install here'); return; }
  const root = lock.mode === 'local' ? t0.git.mainRoot : t0.root;
  out(`${root} (${lock.mode}; bundles: ${(lock.bundles || []).join(', ')})`);
  for (const [n, s] of Object.entries(lock.skills).sort()) {
    const d = join(root, '.agents', 'skills', n);
    const state = !existsSync(d) ? 'MISSING' : matchesSkillHash(d, s.computedHash, lock.hashVersion || 1) ? 'ok' : 'EDITED';
    out(`  ${n.padEnd(32)} ${s.bundle.padEnd(8)} ${s.sourceRev || ''} ${state}`);
  }
}

// ---------- doctor ----------
// FACTORY_HARNESSES=claude-code,codex limits the check to those harnesses ("none" for none).
function harnessesPresent() {
  const only = process.env.FACTORY_HARNESSES ? process.env.FACTORY_HARNESSES.split(',') : null;
  const which = (b) => spawnSync(IS_WIN ? 'where' : 'sh', IS_WIN ? [b] : ['-c', `command -v ${b}`], { encoding: 'utf8' }).status === 0;
  return [
    { name: 'claude-code', bin: 'claude', dir: join('.claude', 'skills') },
    { name: 'codex', bin: 'codex', dir: join('.agents', 'skills') },
    { name: 'copilot', bin: 'copilot', dir: join('.agents', 'skills') },
    { name: 'cursor', bin: 'cursor-agent', dir: join('.agents', 'skills') },
  ].map((h) => ({ ...h, present: only ? only.includes(h.name) : which(h.bin) }));
}
const LIST_PROMPT = 'List the name of every skill available to you in this session, one per line, with no other text.';
function liveList(h, cwd) {
  const args = {
    'claude-code': ['-p', LIST_PROMPT, '--output-format', 'text'],
    codex: ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', LIST_PROMPT],
    copilot: ['-p', LIST_PROMPT],
    cursor: ['-p', LIST_PROMPT],
  }[h.name];
  const r = spawnSync(h.bin, args, { cwd, encoding: 'utf8', timeout: 240000, stdio: ['ignore', 'pipe', 'pipe'] });
  return r.status === 0 ? r.stdout : null;
}

async function doctor(opts) {
  const t0 = target(opts);
  const mainLock = lockOf(t0.git.mainRoot);
  const lock = mainLock.mode ? mainLock : lockOf(t0.root);
  const root = lock.mode === 'local' ? t0.git.mainRoot : t0.root;
  const results = [];
  const check = (name, ok, detail = '', level = 'fail') => results.push({ name, status: ok ? 'ok' : level, detail });
  const names = Object.keys(lock.skills || {});
  check('install', !!lock.mode, lock.mode ? `${lock.mode}, ${names.length} skills, bundles ${(lock.bundles || []).join(', ')}` : 'no .agents/factory-metadata/skills-lock.json');

  // resolver
  const r = spawnSync(process.execPath, [join(root, '.agents', 'skills', 'factory-context', 'scripts', 'resolve.mjs'), '--no-cache'], { cwd: t0.git.toplevel, encoding: 'utf8' });
  let ctx = null; try { ctx = JSON.parse(r.stdout); } catch {}
  check('resolver', r.status === 0 && ctx, ctx ? `${ctx.mode}, ${ctx.project?.name}, trunk ${ctx.project?.trunk}, writeAllowed ${ctx.writeAllowed}` : (r.stderr || '').trim());
  if (existsSync(join(root, PROJECT))) {
    const v = spawnSync(process.execPath, [join(root, '.agents', 'skills', 'factory-context', 'scripts', 'validate.mjs'), join(root, PROJECT)], { encoding: 'utf8' });
    check('project.json schema', v.status === 0, (v.stderr || '').trim().split('\n')[0]);
  }
  check('marker policy', ctx?.adapters && 'commentMarker' in ctx.adapters, ctx?.adapters?.commentMarker ? describeMarker(ctx.adapters.commentMarker) : 'pr.commentMarker not set');

  // collisions and lock hashes
  const third = readJson(join(root, 'skills-lock.json'), { skills: {} });
  const dup = names.filter((n) => third.skills?.[n]);
  check('no colliding skills', dup.length === 0, dup.length ? `also in skills-lock.json: ${dup.join(', ')}` : '');
  const edited = names.filter((n) => {
    const d = join(root, '.agents', 'skills', n);
    return existsSync(d) && !matchesSkillHash(d, lock.skills[n].computedHash, lock.hashVersion || 1);
  });
  const missing = names.filter((n) => !existsSync(join(root, '.agents', 'skills', n, 'SKILL.md')));
  check('lock hashes', !edited.length && !missing.length, [edited.length && `edited: ${edited.join(', ')}`, missing.length && `missing: ${missing.join(', ')}`].filter(Boolean).join('; '));
  if (lock.mode === 'local') {
    const plans = planDirToHide(root);
    const shown = plans && existsSync(join(root, plans)) && git(root, 'status', '--porcelain', '--', plans);
    check('plans hidden', !shown, shown ? `${plans}/ shows in git status; run factory update to hide it` : '', 'warn');
  }
  let behind = [];
  try {
    const src = bundleSources();
    behind = names.filter((n) => { const s = lock.skills[n]; const d = join(src[s.bundle] || '', n); return existsSync(d) && !matchesSkillHash(d, s.computedHash, HASH_VERSION); });
  } catch {}
  check('up to date with sources', !behind.length, behind.length ? `${behind.length} changed upstream; run factory update` : '', 'warn');

  // CLIs
  const [maj, min] = process.versions.node.split('.').map(Number);
  check('node >= 20.16', maj > 20 || (maj === 20 && min >= 16), process.version);
  const gv = spawnSync('git', ['--version'], { encoding: 'utf8' });
  check('git', gv.status === 0, (gv.stdout || '').trim());
  const ghv = spawnSync('gh', ['--version'], { encoding: 'utf8' });
  check('gh', ghv.status === 0, ghv.status === 0 ? ghv.stdout.split('\n')[0] : 'not found (PR skills need it)', 'warn');

  // local-only: nothing shows in git status
  if (lock.mode === 'local') {
    const st = git(root, 'status', '--porcelain', '--untracked-files=all') || '';
    const ours = st.split('\n').filter((l) => /\.agents\/factory-metadata\/|\.agents\/skills\/|\.claude\/skills/.test(l) && names.some((n) => l.includes(n) || l.includes('.agents/factory-metadata')));
    check('local-only install is invisible to git', ours.length === 0, ours.slice(0, 3).join(' | '));
  }

  // harness discovery: main checkout and a throwaway worktree
  const hs = harnessesPresent();
  const uncommitted = lock.mode === 'commit' && !!git(root, 'status', '--porcelain', '--', LOCK);
  const wtDir = join(root, '.worktrees', 'test', 'skill-discovery');
  let wtMade = false;
  if (!existsSync(wtDir) && git(root, 'worktree', 'add', '--detach', '-q', wtDir) !== null) wtMade = true;
  try {
    for (const h of hs) {
      if (!h.present) { results.push({ name: `harness ${h.name}`, status: 'skip', detail: `${h.bin} not installed` }); continue; }
      for (const [where, dir] of [['main checkout', root], ['new worktree', wtDir]]) {
        if (!existsSync(dir)) { check(`harness ${h.name} (${where})`, false, 'could not create a worktree', 'warn'); continue; }
        let seen = names.filter((n) => existsSync(join(dir, h.dir, n, 'SKILL.md')));
        let detail = `${seen.length}/${names.length} skills on disk under ${posix(h.dir)}`;
        // A local-only install is untracked, so a new worktree starts without it: link and look again.
        if (where === 'new worktree' && lock.mode === 'local' && seen.length < names.length && wtMade) {
          const l = spawnSync(process.execPath, [import.meta.filename, 'link', '--to', dir], { encoding: 'utf8' });
          seen = names.filter((n) => existsSync(join(dir, h.dir, n, 'SKILL.md')));
          detail += l.status === 0 ? `; after factory link: ${seen.length}/${names.length}` : `; factory link failed: ${(l.stderr || '').trim()}`;
        }
        let ok = seen.length === names.length;
        if (opts.live) {
          // Skills marked disable-model-invocation are user-only: harnesses keep them out of the
          // model's own listing, so only model-invocable skills are expected there.
          const expect = names.filter((n) => frontmatter(join(root, '.agents', 'skills', n, 'SKILL.md'))['disable-model-invocation'] !== 'true');
          const listed = liveList(h, dir);
          const lines = new Set((listed || '').split(/\r?\n/).map((l) => l.replace(/^[\s*`•-]+|[`\s]+$/g, '')));
          const found = expect.filter((n) => lines.has(n));
          ok = !!listed && found.length === expect.length;
          detail += `; live: ${listed ? `${found.length}/${expect.length} model-invocable listed` : 'harness run failed'}`;
          if (listed && found.length < expect.length) detail += ` (missing ${expect.filter((n) => !lines.has(n)).join(', ')})`;
        }
        if (!ok && where === 'new worktree' && lock.mode === 'local') detail += '; run factory link in each new worktree';
        if (!ok && where === 'new worktree' && lock.mode === 'commit' && uncommitted) detail += '; the install is not committed yet, and a new worktree starts from HEAD';
        check(`harness ${h.name} (${where})`, ok, detail, where === 'new worktree' && lock.mode === 'local' ? 'warn' : 'fail');
      }
    }
  } finally {
    if (wtMade) {
      git(root, 'worktree', 'remove', '--force', wtDir);
      for (const d of [dirname(wtDir), dirname(dirname(wtDir))]) { try { if (!readdirSync(d).length) rmSync(d, { recursive: true }); } catch {} }
    }
  }

  // context budget
  let listing = 0; const longDesc = [], bigMd = [];
  for (const n of names) {
    const md = join(root, '.agents', 'skills', n, 'SKILL.md');
    if (!existsSync(md)) continue;
    const fm = frontmatter(md);
    listing += (fm.name || '').length + (fm.description || '').length;
    if ((fm.description || '').length > LIMITS.descriptionChars) longDesc.push(`${n} (${fm.description.length})`);
    if (statSync(md).size > LIMITS.skillMdBytes) bigMd.push(`${n} (${Math.round(statSync(md).size / 1024)} KB)`);
  }
  check('context budget', listing <= LIMITS.listingChars && !longDesc.length,
    `listing ${listing} chars (~${Math.round(listing / 4)} tokens) of ${LIMITS.listingChars}` + (longDesc.length ? `; descriptions over ${LIMITS.descriptionChars}: ${longDesc.join(', ')}` : ''), 'warn');
  if (bigMd.length) check('SKILL.md size', false, `over 24 KB: ${bigMd.join(', ')}`, 'warn');

  // host linters
  const linters = lintersCoveringSkills(root);
  check('host linters skip installed skills', !linters.length, linters.map((l) => `${l.tool} (${l.file}): ${l.fix}`).join('; '), 'warn');

  if (opts.json) out(JSON.stringify({ root, results }, null, 2));
  else {
    out(`factory doctor: ${root}`);
    const mark = { ok: 'ok  ', fail: 'FAIL', warn: 'warn', skip: 'skip' };
    for (const x of results) out(`  ${mark[x.status]} ${x.name}${x.detail ? ` (${x.detail})` : ''}`);
  }
  const failed = results.filter((x) => x.status === 'fail').length;
  if (!opts.json) out(failed ? `${failed} check(s) failed` : 'all checks passed');
  process.exitCode = failed ? 1 : 0;
  return results;
}

// ---------- status: the session-start drift check ----------
// Cheap enough for a SessionStart hook: no hashing, and one `git log` per source repo only when that
// repo's HEAD or the lock changed since the last run (the answer is cached under ~/.agents/factory). A
// skill is behind when a commit after its sourceRev touched its directory; a bundle skill missing
// from the lock is new (update would add it). Uncommitted bundle edits don't count. Silent when the
// repo has no install or a bundle's source isn't on this machine; always exits 0.
function headOf(g) {
  // HEAD from the filesystem, so a cache hit spawns nothing. null when it can't be read cheaply.
  let head; try { head = readFileSync(join(g.gitDir, 'HEAD'), 'utf8').trim(); } catch { return null; }
  if (!head.startsWith('ref: ')) return head;
  const ref = head.slice(5);
  try { return readFileSync(join(g.commonDir, ref), 'utf8').trim(); } catch {}
  try { return (readFileSync(join(g.commonDir, 'packed-refs'), 'utf8').split('\n').find((l) => l.endsWith(` ${ref}`)) || '').split(' ')[0] || null; } catch { return null; }
}
export function drift(root, sources = bundleSources(), { maxCommits = 2000 } = {}) {
  const lock = lockOf(root);
  const byBundle = {};
  for (const [n, s] of Object.entries(lock.skills || {})) (byBundle[s.bundle] ||= []).push([n, s]);
  const behind = {}, added = {};
  const repos = new Map(); // repo toplevel -> [{ b, prefix, skills }]
  for (const [b, skills] of Object.entries(byBundle)) {
    const dir = sources[b];
    if (!dir || !existsSync(dir)) continue;
    for (const e of readdirSync(dir)) if (!lock.skills[e] && existsSync(join(dir, e, 'SKILL.md'))) (added[b] ||= []).push(e);
    const g = findGit(dir, null, true);
    if (!g) continue;
    // A skill's history is under its real directory, which a symlinked entry points elsewhere in the repo.
    const keyOf = (n) => { let d = join(dir, n); try { d = realpathSync(d); } catch {} return posix(relative(realpathSync(g.toplevel), d)); };
    if (!repos.has(g.toplevel)) repos.set(g.toplevel, []);
    repos.get(g.toplevel).push({ b, skills: skills.map(([n, s]) => [n, s, keyOf(n)]) });
  }
  for (const [top, bundles] of repos) {
    const log = git(top, 'log', `-n${maxCommits}`, '--format=%x00%H', '--name-only', 'HEAD');
    if (log == null) continue;
    const pending = bundles.flatMap(({ b, skills }) => skills.filter(([, s]) => s.sourceRev).map(([n, s, key]) => ({ b, key, n, rev: s.sourceRev })));
    const depths = [...new Set(pending.map((p) => p.key.split('/').length))];
    const touched = new Set();
    for (const block of log.split('\0').slice(1)) {
      if (!pending.length) break;
      const [sha, ...files] = block.split('\n').filter(Boolean);
      for (let i = pending.length - 1; i >= 0; i--) {
        const p = pending[i];
        if (!sha.startsWith(p.rev)) continue;
        if (touched.has(p.key)) (behind[p.b] ||= []).push(p.n);
        pending.splice(i, 1);
      }
      for (const f of files) { const parts = f.split('/'); for (const d of depths) if (parts.length > d) touched.add(parts.slice(0, d).join('/')); }
    }
  }
  for (const m of [behind, added]) for (const k in m) m[k].sort();
  return { behind, added };
}
function statusLine(root) {
  const sources = bundleSources();
  const lockFile = join(root, LOCK);
  const heads = {};
  for (const b of Object.keys(sources).sort()) {
    const g = existsSync(sources[b]) ? findGit(sources[b], null, true) : null;
    heads[b] = g ? headOf(g) : null;
  }
  let mtime = 0; try { mtime = statSync(lockFile).mtimeMs; } catch {}
  const key = JSON.stringify({ mtime, sources, heads });
  const cacheFile = join(toolkitHome(), 'status-cache.json');
  const cache = readJson(cacheFile, {});
  if (cache[root]?.key === key && Object.values(heads).every(Boolean)) return cache[root].line;
  const { behind, added } = drift(root, sources);
  const list = (m) => {
    const parts = Object.entries(m).map(([b, ns]) => `${b}: ${ns.slice(0, 4).join(', ')}${ns.length > 4 ? ` +${ns.length - 4}` : ''}`);
    return `${Object.values(m).flat().length} (${parts.join('; ')})`;
  };
  const bits = [];
  if (Object.keys(behind).length) bits.push(`${list(behind)} changed upstream`);
  if (Object.keys(added).length) bits.push(`${list(added)} new`);
  const line = bits.length ? `factory: skills ${bits.join(', ')}. Update: node ${join(FACTORY, 'bin', 'factory.mjs')} update` : '';
  try { cache[root] = { key, line }; writeJson(cacheFile, cache); } catch {}
  return line;
}
function status(opts) {
  const g = findGit(resolve(opts.to || process.cwd()), null, true);
  if (!g) return;
  const root = [g.toplevel, g.mainRoot].find((r) => existsSync(join(r, LOCK)) && Object.keys(lockOf(r).skills || {}).length);
  if (!root) return;
  const line = statusLine(root);
  if (line) out(line);
  if (opts.hint !== false) { const h = worktreeHint(g, root); if (h) out(h); }
}
// A linked worktree of a local-only install sees the skills only after `factory link`.
function worktreeHint(g, root) {
  if (root !== g.mainRoot || g.toplevel === g.mainRoot || lockOf(root).mode !== 'local') return '';
  const missing = Object.keys(lockOf(root).skills).filter((n) => !existsSync(join(g.toplevel, '.agents', 'skills', n, 'SKILL.md')));
  return missing.length ? `factory: this worktree can't see ${missing.length} installed skill(s). Link them: node ${join(FACTORY, 'bin', 'factory.mjs')} link --to '${g.toplevel}'` : '';
}

// Lesson branches factory-reflect started (lessons.mjs start records each in
// <home>/lesson-branches.jsonl) whose ref still exists. Read from the ref files, so a session start
// spawns no git; a landed or deleted branch drops out by itself.
export function lessonBranches(home = toolkitHome()) {
  const seen = new Set(), found = [];
  const lines = (readText(join(home, 'lesson-branches.jsonl')) || '').split('\n').filter(Boolean);
  for (const l of lines) {
    let e;
    try { e = JSON.parse(l); } catch { continue; }
    if (!e?.root || !e?.branch || seen.has(`${e.root}\0${e.branch}`)) continue;
    seen.add(`${e.root}\0${e.branch}`);
    const g = existsSync(e.root) ? findGit(e.root, null) : null;
    if (!g) continue;
    const live = existsSync(join(g.commonDir, 'refs', 'heads', ...e.branch.split('/')))
      || (readText(join(g.commonDir, 'packed-refs')) || '').split('\n').some((p) => p.endsWith(` refs/heads/${e.branch}`));
    if (live) found.push({ repo: basename(g.mainRoot), root: g.mainRoot, branch: e.branch, worktree: e.worktree || null });
  }
  return found;
}
// Only the branch's own repo lands it (a session writes only its own repo), so a session elsewhere
// is told where to start one instead.
export function lessonLines(waiting, here) {
  const own = waiting.filter((w) => w.root === here), away = new Map();
  for (const w of waiting) if (w.root !== here) away.set(w.root, [...(away.get(w.root) || []), w]);
  const list = (ws) => ws.slice(0, 4).map((w) => w.branch).join(', ') + (ws.length > 4 ? ` +${ws.length - 4}` : '');
  const lines = [];
  if (own.length) lines.push(`factory: ${own.length} lesson branch(es) wait for review here: ${list(own)}. factory-reflect lists and lands them (lessons.mjs open).`);
  for (const [root, ws] of away) lines.push(`factory: ${ws.length} lesson branch(es) wait for review in ${basename(root)}: ${list(ws)}. Review and land them from a session started there: cd ${root} && <your agent CLI>.`);
  return lines;
}
// Candidates already built on the repo's open lesson/triage branch: the basenames in its commits'
// `Candidates:` trailers. They stay queued until the branch lands, so counting them again would
// launch a session with nothing new to build. `full` is the branch's own cap (lessons.mjs start's):
// past it a run adds no lessons, so nothing new can be built either. Null with no open branch.
export function builtOnOpenBranch(repo, home = toolkitHome()) {
  const open = lessonBranches(home).find((b) => b.root === repo && b.branch === 'lesson/triage');
  if (!open) return null;
  const trunk = ['main', 'master'].find((t) => git(repo, 'rev-parse', '--verify', '-q', `refs/heads/${t}`) !== null);
  const size = trunk ? rollingSize(repo, trunk, open.branch) : { commits: 0, oldestDays: 0, full: false };
  const body = trunk ? git(repo, 'log', `${trunk}..${open.branch}`, '--format=%B') : null;
  const built = new Set();
  for (const l of (body || '').split('\n')) { const m = l.match(/^Candidates:\s*(.+)$/); if (m) for (const f of m[1].split(/[,\s]+/).filter(Boolean)) built.add(f); }
  return { built, full: size.full, commits: size.commits, oldestDays: size.oldestDays };
}
// Whether a scope's queue should be triaged now. The cadence (lessons.mjs cadence) sets the mode: due
// when the mode's interval has passed, or an early trigger fires (a fact waits, the queue is 5+, or
// the oldest candidate is 3+ days old). Shared by the status hook and anything that schedules triage.
export function triageDue(items, st, now = Date.now()) {
  const oldest = items.length ? Math.max(...items.map((c) => Math.floor((now - (Date.parse(c.at) || now)) / 864e5))) : 0;
  if (!items.length) return { due: false, oldest, st };
  const byMode = isDue(st, now);
  return { due: byMode || items.length >= 5 || oldest >= 3 || items.some((c) => c.kind === 'fact'), oldest, st };
}
// Queued factory-reflect candidates (~/.agents/factory/candidates/<scope>/*.json). In a scope's source
// repo the line asks for triage; elsewhere it counts this repo's own handoffs and names where to go.
export function candidateLines(here, home = toolkitHome(), sources = bundleSources(home)) {
  const lines = [];
  for (const scope of ['core', 'org']) {
    const dir = join(home, 'candidates', scope);
    let names = [];
    try { names = readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { continue; }
    if (!names.length) continue;
    const repoOf = (d) => (d && existsSync(d) ? findGit(d, null)?.mainRoot : null) || null;
    const core = repoOf(sources.core);
    const root = sources.home ? repoOf(sources.home)
      : scope === 'core' ? core : Object.entries(sources).filter(([b]) => b !== 'core').map(([, d]) => repoOf(d)).find((r) => r && r !== core) || null;
    const items = names.map((n) => { try { return JSON.parse(readFileSync(join(dir, n), 'utf8')); } catch { return null; } }).filter(Boolean);
    if (root && here.includes(root)) {
      const { due, oldest, st } = triageDue(items, readJson(join(home, 'triage-state.json'), {})[scope]);
      if (!due) continue;
      const installed = existsSync(join(root, '.agents', 'skills', 'factory-triage', 'SKILL.md')) || !sources.core;
      const how = installed ? '/factory-triage reviews them' : `factory-triage reviews them (${join(sources.core, 'factory-triage', 'SKILL.md')})`;
      lines.push(`factory: ${items.length} ${scope} lesson candidate(s) wait here (oldest ${oldest} day${oldest === 1 ? '' : 's'}${st?.mode ? `, ${st.mode} triage` : ''}): ${how}.`);
      continue;
    }
    const mine = items.filter((c) => here.includes(c.from?.root));
    if (mine.length) lines.push(`factory: ${mine.length} lesson candidate(s) from this repo are queued for ${root ? basename(root) : `the ${scope} source repo`}. They're reviewed there${root ? `: cd ${root} && <your agent CLI>, then /factory-triage` : ''}.`);
  }
  // This repo's own queue: repo lessons a session here found, triaged and landed here.
  const own = repoQueue(home).filter((c) => here.includes(c.repo));
  if (own.length) {
    const { due, oldest, st } = triageDue(own, readJson(join(home, 'triage-state.json'), {})[`repo:${own[0].repo}`]);
    if (due) lines.push(`factory: ${own.length} repo lesson candidate(s) for this repo wait here (oldest ${oldest} day${oldest === 1 ? '' : 's'}${st?.mode ? `, ${st.mode} triage` : ''}): /factory-triage reviews them.`);
  }
  return lines;
}
function repoQueue(home) {
  const dir = join(home, 'candidates', 'repo');
  let names = [];
  try { names = readdirSync(dir).filter((n) => n.endsWith('.json')); } catch { return []; }
  return names.map((n) => { const it = readJson(join(dir, n), null); return it && { ...it, _file: n }; }).filter((c) => c?.repo);
}
// A session start launches triage for a due queue without waiting for the schedule, which misses
// runs while the machine is off. triage --due keeps the quiet hours and the one-session-per-repo
// rule, so starting several sessions launches one triage session, not several.
function launchDueTriage() {
  if (process.env.FACTORY_NO_TRIAGE_LAUNCH === '1') return;
  try {
    const child = spawn(process.execPath, [join(FACTORY, 'bin', 'factory.mjs'), 'triage', '--due', '--scheduled'], { detached: true, stdio: 'ignore' });
    child.unref();
  } catch {}
}
// Squash merges look unmerged to git, so finished-worktree detection (factory-teardown) needs PR states from gh.
// Session start refreshes them in the background: at most every 12 hours per repo, only where linked worktrees
// exist and the engine is installed. File reads only until it launches; the marker is written first so parallel
// sessions launch once.
export const PR_REFRESH_MS = 12 * 3600e3;
export function launchPrRefresh(main, home = toolkitHome(), now = Date.now()) {
  if (process.env.FACTORY_NO_PR_REFRESH === '1') return false;
  const engine = join(main, '.agents', 'skills', 'factory-teardown', 'scripts', 'lifecycle.mjs');
  let linked = 0; try { linked = readdirSync(join(main, '.git', 'worktrees')).length; } catch {}
  if (!linked || !existsSync(engine)) return false;
  const file = join(home, 'pr-refresh.json'), seen = readJson(file, {}) || {};
  if (now - (Number(seen[main]) || 0) < PR_REFRESH_MS) return false;
  try { writeJson(file, { ...seen, [main]: now }); } catch { return false; }
  try { spawn(process.execPath, [engine, 'refresh-prs'], { cwd: main, detached: true, stdio: 'ignore' }).unref(); } catch {}
  return true;
}
// Free space, checked live at session start with one statfs call (no spawn). Below the machine's threshold
// (cleanup-schedule.json minFreeGB, default 50) it says so and points at what the last report found reclaimable,
// and at what that report can't see.
export const MIN_FREE_GB = 50;
export function diskLines({ path = homedir(), home = toolkitHome(), statfs = statfsSync } = {}) {
  let free; try { const s = statfs(path); free = Number(s.bavail) * Number(s.bsize); } catch { return []; }
  const set = Number(readJson(join(home, 'cleanup-schedule.json'), {})?.minFreeGB);
  const min = Number.isFinite(set) && set > 0 ? set : MIN_FREE_GB;
  if (!(free < min * 1e9)) return [];
  const sum = readJson(join(home, 'cleanup-last.json'), null)?.summary || {};
  const gb = (b) => `${(b / 1e9).toFixed(1)} GB`;
  const found = [sum.worktreeCandidates ? `${sum.worktreeCandidates} finished worktree(s), ${gb(sum.worktreeBytes || 0)}` : '', sum.outputCandidates ? `${sum.outputCandidates} idle build-output folder(s), ${gb(sum.outputBytes || 0)}` : ''].filter(Boolean);
  return [`factory: only ${gb(free)} free on this disk (under ${min} GB). ${found.length ? `The last cleanup report found ${found.join(' and ')} to reclaim (${join(home, 'cleanup-last.json')}); factory-teardown removes them with the user's OK.` : 'The last cleanup report found nothing factory can reclaim.'} It doesn't measure Docker, package or browser caches, or repos factory doesn't manage: measure those (du) before deleting anything.`];
}
// Repo lessons a reflect run proposed but nobody applied or dropped (~/.agents/factory/repo-lessons.jsonl,
// written by lessons.mjs record --scope repo). The newest record per fingerprint decides; 90 days expire it.
export function repoLessonLines(here, home = toolkitHome(), now = Date.now()) {
  const latest = new Map();
  for (const line of (readText(join(home, 'repo-lessons.jsonl')) || '').split('\n')) {
    let e; try { e = JSON.parse(line); } catch { continue; }
    const t = Date.parse(e?.ts);
    if (!Number.isFinite(t) || !(here.includes(e.root) || here.includes(e.main))) continue;
    const prev = latest.get(e.fingerprint);
    if (!prev || t >= prev.t) latest.set(e.fingerprint, { t, first: prev ? prev.first : t, status: e.status });
  }
  const open = [...latest.values()].filter((e) => e.status === 'proposed' && now - e.t <= 90 * 864e5);
  if (!open.length) return [];
  const oldest = Math.floor((now - Math.min(...open.map((e) => e.first))) / 864e5);
  return [`factory: ${open.length} proposed repo lesson(s) wait here (oldest ${oldest} day${oldest === 1 ? '' : 's'}): lessons.mjs pending lists them; /factory-reflect queues them for triage.`];
}
function readText(f) { try { return readFileSync(f, 'utf8'); } catch { return null; } }

// ---------- the update log and per-session notices ----------
// update appends what it copied; `status --hook` tells a running session about it at its next prompt.
// A skill read earlier in a session is still in that session's context, so the notice says to re-read it.
const UPDATES = () => join(toolkitHome(), 'updates.jsonl');
const SESSIONS = () => join(toolkitHome(), 'sessions');
function logUpdate(mainRoot, skills) {
  try {
    mkdirSync(toolkitHome(), { recursive: true });
    appendFileSync(UPDATES(), JSON.stringify({ at: Date.now(), root: mainRoot, skills }) + '\n');
  } catch {}
}
function updatesSince(mainRoot, since) {
  let text = '';
  try {
    const fd = openSync(UPDATES(), 'r');
    const size = fstatSync(fd).size, len = Math.min(size, 256 * 1024);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    closeSync(fd);
    text = buf.toString('utf8');
  } catch { return []; }
  const out = [];
  for (const line of text.split('\n')) {
    try { const e = JSON.parse(line); if (e.root === mainRoot && e.at > since) out.push(e); } catch {}
  }
  return out;
}
// Installed copies changed after the lock was written. A file newer than the lock is the cheap signal;
// only those skills are hashed, so a clean repo costs stats, not hashes.
function editedCopies(root, lock) {
  let lockAt = 0; try { lockAt = statSync(join(root, LOCK)).mtimeMs; } catch { return []; }
  const newer = (d) => {
    for (const e of readdirSync(d)) {
      if (!installs(e)) continue;
      const p = join(d, e);
      const st = statSync(p);
      if (st.isDirectory() ? newer(p) : st.mtimeMs > lockAt + 1000) return true;
    }
    return false;
  };
  const out = [];
  for (const [n, s] of Object.entries(lock.skills || {})) {
    const d = join(root, '.agents', 'skills', n);
    try { if (newer(d) && !matchesSkillHash(d, s.computedHash, lock.hashVersion || 1)) out.push({ name: n, source: s.source, skillPath: s.skillPath }); } catch {}
  }
  return out;
}
// The Node a session's shells get (the one running this hook) against the repo's .nvmrc. A default older than .nvmrc
// breaks the package manager and the commit hook in every shell, not only at dev-slot start. Reads one file, no spawns.
export function nodeLines(dir, nodeVersion = process.version) {
  let want;
  try { want = readFileSync(join(dir, '.nvmrc'), 'utf8').trim(); } catch { return []; }
  const major = /^v?(\d+)(?:\.|$)/.exec(want)?.[1];
  if (!major || major === String(nodeVersion).replace(/^v/, '').split('.')[0]) return [];
  return [`factory: this shell runs node ${nodeVersion} but .nvmrc wants ${want}: pnpm, npm and the commit hook can fail on the wrong Node. Run nvm use (and set it as the nvm default) before anything else.`];
}
function readHookInput() {
  if (process.stdin.isTTY) return {};
  try { return JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch { return {}; }
}
function hookStatus(opts) {
  const input = readHookInput();
  const sid = String(input.session_id || input.sessionId || '').replace(/[^A-Za-z0-9_-]/g, '');
  const g = findGit(resolve(opts.to || input.cwd || process.cwd()), null, true);
  if (!g) return;
  const root = [g.toplevel, g.mainRoot].find((r) => existsSync(join(r, LOCK)) && Object.keys(lockOf(r).skills || {}).length);
  if (!root) return;
  const lock = lockOf(root);
  const event = input.hook_event_name || input.hookEventName || '';
  const file = sid ? join(SESSIONS(), `${sid}.json`) : null;
  const state = (file && readJson(file, null)) || null;
  const now = Date.now();
  const lines = [];
  const cleanupReport = readJson(join(toolkitHome(), 'cleanup-last.json'));
  const cleanupAt = cleanupReport?.at;
  if (cleanupAt && cleanupAt !== state?.cleanupAt) {
    const summary = cleanupReport.summary;
    if (summary?.failed || summary?.candidates || summary?.attention) lines.push(`factory: scheduled cleanup found ${summary.candidates || 0} candidates and ${summary.failed || 0} failures, with ${summary.attention || 0} inactive runs needing inspection. Read ${join(toolkitHome(), 'cleanup-last.json')}; inspect before applying cleanup.`);
    if (summary?.outputCandidates) lines.push(`factory: ${summary.outputCandidates} idle build-output folder${summary.outputCandidates === 1 ? '' : 's'} (${((summary.outputBytes || 0) / 1e9).toFixed(1)} GB: node_modules, target/, dist/ …) can be regenerated. Read ${join(toolkitHome(), 'cleanup-last.json')} and follow factory-teardown's "Idle build output"; ask before cleaning any.`);
    if (summary?.worktreeCandidates) lines.push(`factory: ${summary.worktreeCandidates} finished worktree${summary.worktreeCandidates === 1 ? '' : 's'}${summary.worktreeBytes ? ` (${(summary.worktreeBytes / 1e9).toFixed(1)} GB)` : ''} can be retired. Read ${join(toolkitHome(), 'cleanup-last.json')} and follow factory-teardown's "Retiring finished worktrees"; ask before removing any.`);
    if (cleanupReport.errors?.length) lines.push(`factory: scheduled cleanup could not run: ${cleanupReport.errors[0]}`);
    if (cleanupReport.targets?.some(t => t.reason?.startsWith('upgrade required'))) lines.push('factory: scheduled cleanup skipped repos without factory-teardown; run factory update --all to install the engine.');
  }
  if (!state || event === 'SessionStart') {
    status({ ...opts, to: opts.to || input.cwd, hint: false }); // the drift line, as at any session start
    for (const l of lessonLines(lessonBranches(), g.mainRoot)) out(l);
    const due = candidateLines([g.mainRoot, g.toplevel]);
    for (const l of due) out(l);
    if (due.some((l) => / wait here /.test(l))) launchDueTriage();
    launchPrRefresh(g.mainRoot);
    for (const l of diskLines()) out(l);
    for (const l of repoLessonLines([g.mainRoot, g.toplevel])) out(l);
    for (const l of harnessLines()) out(l);
    for (const l of nodeLines(g.toplevel)) out(l);
    if (file) {
      try { // forget sessions untouched for a week
        for (const f of readdirSync(SESSIONS())) if (now - statSync(join(SESSIONS(), f)).mtimeMs > 7 * 864e5) rmSync(join(SESSIONS(), f), { force: true });
      } catch {}
    }
  }
  // A resumed session (Codex fires SessionStart on resume too) still hears about updates made while it was closed.
  if (state) {
    const ups = updatesSince(g.mainRoot, state.seen);
    const names = [...new Set(ups.flatMap((e) => e.skills.map((x) => x.name)))].sort();
    if (names.length) {
      const revs = [...new Set(ups.flatMap((e) => e.skills.map((x) => `${x.source} ${x.rev}`)))].join(', ');
      const shown = names.slice(0, 6).join(', ') + (names.length > 6 ? ` +${names.length - 6}` : '');
      lines.push(`factory: updated since this session last checked: ${shown} (${revs}). If you read one of them earlier in this session, read its SKILL.md again before following it.`);
    }
  }
  const told = new Set(state?.edited || []);
  const edited = editedCopies(root, lock).filter((e) => !told.has(e.name));
  for (const e of edited) lines.push(`factory: the installed copy of ${e.name} was edited here, but it's owned by ${e.source} (${e.skillPath}). Move the edit there, commit, then run factory update; the next update won't overwrite this copy until you do.`);
  // A session can move into a new worktree after it starts: hint once per worktree, again on a new start.
  const hinted = new Set(event === 'SessionStart' ? [] : state?.hinted || []);
  const hint = worktreeHint(g, root);
  if (hint && !hinted.has(g.toplevel)) { lines.push(hint); hinted.add(g.toplevel); }
  for (const l of lines) out(l);
  if (file) {
    try { writeJson(file, { root: g.mainRoot, seen: now, cleanupAt, edited: [...told, ...edited.map((e) => e.name)], hinted: [...hinted] }); } catch {}
  }
}

// ---------- harness ----------
// The harness bundle (bin/harness.mjs): hooks and permission rules kept in each bundle's harness/.
const HARNESS_APPLIED = () => join(toolkitHome(), 'harness-applied.json');
export function harnessLines(sources = bundleSources(), applied = readJson(HARNESS_APPLIED(), {})) {
  const lines = [];
  for (const h of ['claude-code', 'codex']) {
    const changed = harnessDrifted(sources, applied, h);
    if (changed.length) lines.push(`factory: harness settings for ${h} changed upstream (${changed.join(', ')}). See and apply them: node ${join(FACTORY, 'bin', 'factory.mjs')} harness, then harness --apply`);
  }
  return lines;
}
export function harness(opts = {}, sources = bundleSources()) {
  const applied = readJson(HARNESS_APPLIED(), {}), stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
  const write = opts.apply && !opts.dryRun;
  let pending = 0;
  for (const h of hookFiles()) {
    const frags = harnessFragments(sources, h.harness);
    for (const f of frags) if (!f.problem && h.harness === 'codex' && f.fragment.permissions) f.problem = `${f.file}: Codex keeps its rules in ~/.codex/rules, not in hooks.json; drop permissions here`;
    const bad = frags.filter((f) => f.problem);
    if (bad.length) { for (const f of bad) warn(f.problem); process.exitCode = 1; continue; }
    if (!existsSync(h.dir)) { out(`harness ${h.harness}: skipped (no ${h.dir})`); continue; }
    let cfg = {};
    if (existsSync(h.path)) { try { cfg = JSON.parse(readFileSync(h.path, 'utf8')); } catch { warn(`${h.path} isn't valid JSON; left alone`); process.exitCode = 1; continue; } }
    const { changes, record } = harnessMerge(cfg, frags, applied[h.harness]);
    if (!changes.length) { out(`harness ${h.harness}: up to date (${frags.map((f) => `${f.bundle}${f.rev ? `@${f.rev}` : ''}`).join(', ') || 'no fragments'})`); if (write) applied[h.harness] = record; continue; }
    pending++;
    out(`harness ${h.harness}${write ? '' : ' (not applied)'}:`);
    for (const c of changes) out(`  ${c}`);
    if (write) {
      if (existsSync(h.path)) cpSync(h.path, `${h.path}.bak-${stamp}`);
      writeJson(h.path, cfg);
      applied[h.harness] = record;
      out(`  wrote ${h.path}${existsSync(`${h.path}.bak-${stamp}`) ? ` (backup .bak-${stamp})` : ''}`);
    }
  }
  if (write) writeJson(HARNESS_APPLIED(), { ...applied, at: new Date().toISOString() });
  else if (pending && !opts.quiet) out(`Apply: node ${join(FACTORY, 'bin', 'factory.mjs')} harness --apply`);
}

// ---------- setup ----------
// The session launcher is a fact of the machine (is hc installed?), so it lives in
// ~/.agents/factory/config.json, not in each repo; a repo's adapters.sessionLauncher still overrides it.
// factory-reflect reads launcher.json from the launchers bundle itself, so no repo installs anything.
export const onPath = (cmd, env = process.env) => (env.PATH || '').split(':').filter(Boolean).some((d) => { try { return statSync(join(d, cmd)).isFile(); } catch { return false; } });
export function machineLauncher(home, opts = {}, env = process.env) {
  const f = join(home, 'config.json'), cfg = readJson(f, {});
  if (cfg.adapters && Object.hasOwn(cfg.adapters, 'sessionLauncher')) return [`machine config: sessionLauncher already ${cfg.adapters.sessionLauncher ?? 'off'} (${f})`];
  if (!onPath('hc', env)) return ['machine config: no hc on PATH, so lessons print the command to start a session'];
  cfg.adapters = { ...(cfg.adapters || {}), sessionLauncher: 'factory-launcher-hc' };
  if (!opts.dryRun) { mkdirSync(home, { recursive: true }); writeJson(f, cfg); }
  return [`machine config: sessionLauncher factory-launcher-hc, since hc is on PATH (${f}${opts.dryRun ? ', dry run' : ''})`];
}
// The agent CLI a launcher starts ({agent} in launcher.json): the first of claude, codex on PATH, kept
// in the machine config. A value set by hand stays.
export function machineAgent(home, opts = {}, env = process.env) {
  const f = join(home, 'config.json'), cfg = readJson(f, {});
  if (cfg.adapters?.agentCLI) return [`machine config: agentCLI already ${cfg.adapters.agentCLI} (${f})`];
  const found = ['claude', 'codex'].filter((b) => onPath(b, env));
  if (!found.length) return ['machine config: no claude or codex on PATH, so launches name <your agent CLI>'];
  cfg.adapters = { ...(cfg.adapters || {}), agentCLI: found[0] };
  if (!opts.dryRun) { mkdirSync(home, { recursive: true }); writeJson(f, cfg); }
  return [`machine config: agentCLI ${found[0]}${found.length > 1 ? ` (also on PATH: ${found.slice(1).join(', ')}; change it in ${f})` : ''} (${f}${opts.dryRun ? ', dry run' : ''})`];
}
// A new machine. Committed installs arrive with a clone, but the user hooks and installs.json don't,
// so sessions never hear about updates and `update --all` skips those repos. A hook file is backed up
// before it's written; a run that changes nothing writes nothing.
// A session started where no shell loaded nvm has no node on PATH, and a bare `node` then fails every
// time. The hooks use PATH's node, else the newest under ~/.nvm, else do nothing.
export const NODE_LOOKUP = `N=$(command -v node || ls -d "$HOME"/.nvm/versions/node/*/bin/node 2>/dev/null | sort -V | tail -1); [ -n "$N" ] || exit 0; "$N"`;
const hookCommand = () => `${NODE_LOOKUP} '${join(FACTORY, 'bin', 'factory.mjs')}' status --hook 2>/dev/null || true`;
const IS_STATUS_HOOK = /factory\.mjs'? status --hook/;
// Metrics capture at a session's end (Codex has no SessionEnd: its Stop hook fires after each turn,
// and the capture replaces the session's row, so the last turn's count stands).
const captureCommand = () => `${NODE_LOOKUP} '${join(FACTORY, 'bundles', 'core', 'factory-reflect', 'scripts', 'metrics.mjs')}' capture --hook 2>/dev/null || true`;
const IS_CAPTURE_HOOK = /metrics\.mjs'? capture --hook/;
export function addCaptureHook(cfg, harness, command = captureCommand()) {
  cfg.hooks ||= {};
  const ev = harness === 'claude-code' ? 'SessionEnd' : 'Stop';
  const groups = (cfg.hooks[ev] ||= []);
  const found = groups.flatMap((g) => g.hooks || []).filter((h) => IS_CAPTURE_HOOK.test(h.command || ''));
  const changes = [];
  for (const h of found) if (h.command !== command) { h.command = command; changes.push(`${ev}: capture repointed at this checkout`); }
  if (!found.length) { groups.push({ hooks: [{ type: 'command', command, timeout: 10 }] }); changes.push(`${ev}: capture added`); }
  return changes;
}
export function addStatusHooks(cfg, harness, command = hookCommand()) {
  cfg.hooks ||= {};
  const changes = [];
  for (const ev of ['SessionStart', 'UserPromptSubmit']) {
    const groups = (cfg.hooks[ev] ||= []);
    const found = groups.flatMap((g) => g.hooks || []).filter((h) => IS_STATUS_HOOK.test(h.command || ''));
    for (const h of found) if (h.command !== command) { h.command = command; changes.push(`${ev}: repointed at this checkout`); }
    if (found.length) continue;
    const group = { hooks: [{ type: 'command', command, timeout: 5 }] };
    if (harness === 'claude-code' && ev === 'SessionStart') group.matcher = '^(startup|clear)$';
    groups.push(group);
    changes.push(`${ev}: added`);
  }
  return changes;
}
function hookFiles(env = process.env) {
  return [
    { harness: 'claude-code', dir: env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), file: 'settings.json' },
    { harness: 'codex', dir: env.CODEX_HOME || join(homedir(), '.codex'), file: 'hooks.json' },
  ].map((h) => ({ ...h, path: join(h.dir, h.file) }));
}
async function setup(opts) {
  if (opts.triageSchedule) {
    const schedule = installSchedule(JOBS.triage, opts);
    out(`triage schedule: every 4 hours, opens a triage session when one is due${schedule.dryRun ? ' (dry run)' : ''}`);
    for (const file of schedule.files) out(`  ${file}`);
  }
  if (opts.cleanupSchedule) {
    const schedule = await setupCleanupSchedule(opts);
    out(`cleanup schedule: ${schedule.apply ? 'policy-protected apply' : 'report only'}${schedule.dryRun ? ' (dry run)' : ''}`);
    for (const file of schedule.files) out(`  ${file}`);
  }
  const stamp = new Date().toISOString().replace(/\D/g, '').slice(0, 14);
  out('hooks');
  let codexChanged = false;
  for (const h of hookFiles()) {
    if (!existsSync(h.dir)) { out(`  ${h.harness}: skipped (no ${h.dir})`); continue; }
    let cfg = {};
    if (existsSync(h.path)) {
      try { cfg = JSON.parse(readFileSync(h.path, 'utf8')); } catch { warn(`${h.path} isn't valid JSON; left alone. Add the hook by hand (README).`); process.exitCode = 1; continue; }
    }
    const changes = [...addStatusHooks(cfg, h.harness), ...addCaptureHook(cfg, h.harness)];
    if (!changes.length) { out(`  ${h.harness}: already set (${h.path})`); continue; }
    if (!opts.dryRun) {
      if (existsSync(h.path)) cpSync(h.path, `${h.path}.bak-${stamp}`);
      writeJson(h.path, cfg);
    }
    if (h.harness === 'codex') codexChanged = true;
    out(`  ${h.harness}: ${changes.join(', ')}${opts.dryRun ? ' (dry run)' : ` (${h.path}${existsSync(`${h.path}.bak-${stamp}`) ? `, backup .bak-${stamp}` : ''})`}`);
  }
  if (codexChanged) out('  codex: trust the new hooks in the next interactive session (codex exec runs no user hooks)');
  harness({ apply: true, dryRun: opts.dryRun });

  for (const l of machineLauncher(toolkitHome(), opts)) out(l);
  for (const l of machineAgent(toolkitHome(), opts)) out(l);
  if (!opts.triageSchedule && !readJson(join(toolkitHome(), 'triage-schedule.json'), {}).activated) out('triage schedule: not installed. To open a triage session whenever a lesson queue is due, run factory setup --triage-schedule');

  const root = resolve(opts.root || dirname(FACTORY));
  const known = readJson(join(toolkitHome(), 'installs.json'), { repos: {} }).repos;
  const recorded = [], already = [], none = [];
  for (const n of readdirSync(root).sort()) {
    const d = join(root, n);
    try { if (!statSync(join(d, '.git')).isDirectory()) continue; } catch { continue; } // main checkouts only
    const lock = lockOf(d);
    if (!lock.mode) { if (d !== FACTORY) none.push(n); continue; }
    if (known[d]) { already.push(n); continue; }
    if (!opts.dryRun) recordInstall(d, lock);
    recorded.push(`${n} (${lock.mode})`);
  }
  out(`repos under ${root}`);
  if (recorded.length) out(`  recorded${opts.dryRun ? ' (dry run)' : ''}: ${recorded.join(', ')}`);
  if (already.length) out(`  already recorded: ${already.join(', ')}`);
  if (none.length) {
    out(`  no install: ${none.join(', ')}`);
    out('  A team repo keeps its install out of git, so a clone has none. For each one you work in:');
    out('    factory install core [expedia] [trips] --local --to <repo>, then /factory-repo-register there');
  }
}

// ---------- triage --due: the scheduled triage job ----------
// Run by the triage schedule (setup --triage-schedule). For each repo with a due queue (the core and org
// lesson queues for their source repos, plus a repo's own repo-lesson queue), start ONE interactive
// triage session through the machine's launcher, even when two scopes share the repo: it clusters
// everything queued for that repo, builds the lesson branch and opens the review gate, the one place it
// waits. The session is tagged and its tab titled. A repo whose session is still open waits on it; a
// launcher that can't say what's open falls back to the clock (RELAUNCH_HOURS), and either way a launch
// is never repeated inside MIN_GAP_HOURS. Nothing launches at night.
// With no launcher, the run only records that triage is due: the status hook in the source repo
// already says so at its next session start.
export const RELAUNCH_HOURS = 20, MIN_GAP_HOURS = 3, QUIET_HOURS = [22, 7];
// A desktop notice, so a branch nobody reviewed does not sit unseen now that the scheduler skips it.
// Local only: macOS or Linux, nothing on other systems; a failure is ignored.
export function desktopNotify(title, body) {
  const argv = process.platform === 'darwin'
    ? ['osascript', '-e', `display notification ${JSON.stringify(body)} with title ${JSON.stringify(title)}`]
    : process.platform === 'linux' ? ['notify-send', title, body] : null;
  if (argv) spawnSync(argv[0], argv.slice(1), { stdio: 'ignore', timeout: 5000 });
}
const NOTIFY_HOURS = 24;
export async function triageDueRun({ home = toolkitHome(), now = Date.now(), dryRun = false, spawn = spawnLaunch, notify = desktopNotify } = {}) {
  const hour = new Date(now).getHours();
  if (hour >= QUIET_HOURS[0] || hour < QUIET_HOURS[1]) return { at: new Date(now).toISOString(), skipped: 'quiet hours', scopes: [] };
  const c = await import('../bundles/core/factory-reflect/scripts/candidates.mjs'); // only here: the hook never loads it
  const sources = bundleSources(home), machine = readJson(join(home, 'config.json'), {});
  const stateFile = join(home, 'triage-state.json'), state = readJson(stateFile, {});
  const scopes = [], launchedRepos = new Map(), liveByLauncher = new Map();
  const queues = ['core', 'org'].map((scope) => {
    const dir = join(home, 'candidates', scope);
    let names = []; try { names = readdirSync(dir).filter((n) => n.endsWith('.json')); } catch {}
    return { scope, key: scope, items: names.map((n) => { const it = readJson(join(dir, n), null); return it && { ...it, _file: n }; }).filter(Boolean), repo: c.sourceRepo(scope, sources) };
  });
  const byRepo = new Map();
  for (const it of repoQueue(home)) byRepo.set(it.repo, [...(byRepo.get(it.repo) || []), it]);
  for (const [repo, items] of byRepo) queues.push({ scope: 'repo', key: `repo:${repo}`, items, repo: existsSync(repo) ? repo : null });
  for (const { scope, key, items, repo } of queues) {
    const row = { scope, queued: items.length, repo };
    if (!items.length) { scopes.push({ ...row, action: 'none', reason: 'queue empty' }); continue; }
    if (!repo) { scopes.push({ ...row, action: 'none', reason: 'source repo not on this machine' }); continue; }
    const open = builtOnOpenBranch(repo, home); // lesson/triage, which waits for review
    const fresh = open ? items.filter((i) => !open.built.has(i._file)) : items;
    if (open && (open.full || !fresh.length)) {
      const reason = open.full ? 'lesson/triage is full and waits for a decision' : 'every queued candidate is already on lesson/triage, which waits for review';
      const nk = `notify:${repo}`, lastNote = Date.parse(state[nk]?.at || '');
      const notified = !dryRun && !(now - lastNote < NOTIFY_HOURS * 36e5); // once a day per repo, never in quiet hours (returned above)
      if (notified) {
        try { notify(`${basename(repo)}: lesson branch waits for review`, `lesson/triage has ${open.commits} lesson(s), oldest ${open.oldestDays} day(s). Review it from a session in ${basename(repo)}: lessons.mjs open.`); } catch {}
        state[nk] = { at: new Date(now).toISOString() };
      }
      scopes.push({ ...row, action: 'none', reason, ...(notified ? { notified: true } : {}) }); continue;
    }
    const { due } = triageDue(fresh, state[key], now);
    if (!due) { scopes.push({ ...row, action: 'none', reason: 'not due' }); continue; }
    if (launchedRepos.has(repo)) { // one session per repo: it triages every queue the repo owns
      if (!dryRun) state[key] = { ...(state[key] || {}), lastLaunch: new Date(now).toISOString() };
      scopes.push({ ...row, action: 'none', reason: `covered by the ${launchedRepos.get(repo)} session for the same repo` }); continue;
    }
    const repoAdapters = readJson(join(repo, '.agents', 'factory-metadata', 'project.json'), {}).adapters || {};
    const launcher = c.pickLauncher(repoAdapters, machine), skillsDirs = [join(repo, '.agents', 'skills'), sources.launchers];
    const tag = `triage:${repo}`;
    if (!liveByLauncher.has(launcher)) liveByLauncher.set(launcher, c.liveTags({ launcher, skillsDirs }));
    const live = liveByLauncher.get(launcher);
    const launches = queues.filter((q) => q.repo === repo).map((q) => Date.parse(state[q.key]?.lastLaunch || '')).filter(Number.isFinite);
    const last = launches.length ? Math.max(...launches) : NaN;
    const age = now - last; // NaN when never launched: every comparison below is false
    if (live?.includes(tag)) { scopes.push({ ...row, action: 'none', reason: 'a triage session for this repo is still open' }); continue; }
    if (age < (live ? MIN_GAP_HOURS : RELAUNCH_HOURS) * 36e5) { scopes.push({ ...row, action: 'none', reason: `launched ${new Date(last).toISOString()}; ${live ? 'too soon to open another' : 'waiting on that session'}` }); continue; }
    const agent = c.pickAgent(machine, { repoAdapters, env: {} }); // no session: the repo's, else the machine's
    const prompt = c.triagePrompt(repo, '--scheduled', sources, agent);
    // Triage reads files and runs scripts and CLIs: it starts with no MCP servers, which saves their
    // tool lists on every turn of the session and of the guide subagent it starts.
    const launch = c.launchFor({ launcher, skillsDirs, repo, prompt, agent, tag, agentArgs: c.noMcpArgs(agent) });
    if (!launch.argv) { scopes.push({ ...row, action: 'due', reason: launch.note || 'no sessionLauncher: the status hook in the source repo names it', command: launch.command, prompt }); continue; }
    let note = launch.placed === false ? 'not shown in a terminal app: the launcher found nowhere to place it' : null;
    if (!dryRun) {
      const r = spawn(launch.argv);
      if (r.error) { scopes.push({ ...row, action: 'failed', reason: r.error, command: launch.command }); continue; }
      for (const q of queues.filter((q) => q.repo === repo)) state[q.key] = { ...(state[q.key] || {}), lastLaunch: new Date(now).toISOString() };
      const titled = c.afterLaunch({ launcher, skillsDirs, output: r.output, title: `triage · ${basename(repo)}` });
      if (titled) note = [note, titled].filter(Boolean).join('; ');
    }
    launchedRepos.set(repo, scope);
    scopes.push({ ...row, action: dryRun ? 'would launch' : 'launched', agent: agent.name, command: launch.command, ...(note ? { note } : {}) });
  }
  if (!dryRun) writeJson(stateFile, state);
  return { at: new Date(now).toISOString(), scopes };
}
// A launcher starts a session that outlives this job (hc run --bg returns at once); 30 s is a ceiling.
function spawnLaunch(argv) {
  const r = spawnSync(argv[0], argv.slice(1), { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'pipe'] });
  return r.status === 0 ? { output: r.stdout } : { error: (r.error?.message || r.stderr || `exit ${r.status}`).trim() };
}

// ---------- CLI ----------
function parse(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--to' || a === '--marker' || a === '--root') { o[a.slice(2)] = argv[++i]; if (o[a.slice(2)] == null) die(`${a} needs a value`, 2); }
    else if (['--commit', '--local', '--force', '--dry-run', '--all', '--purge', '--live', '--json', '--hook', '--apply', '--scheduled', '--cleanup-schedule', '--triage-schedule', '--due'].includes(a)) o[a.slice(2).replace(/-(.)/g, (_, c) => c.toUpperCase())] = true;
    else if (a === '-h' || a === '--help') o.help = true;
    else if (a.startsWith('--')) die(`unknown flag ${a}`, 2);
    else o._.push(a);
  }
  if (o.commit && o.local) die('--commit and --local are exclusive', 2);
  return o;
}
function help() {
  const src = readFileSync(import.meta.filename, 'utf8').split('\n');
  out(src.slice(1, src.findIndex((l) => l.startsWith('// Bundles:'))).map((l) => l.replace(/^\/\/ ?/, '')).join('\n'));
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(import.meta.filename)) {
  const [cmd, ...rest] = process.argv.slice(2);
  const o = parse(rest);
  if (!cmd || o.help || cmd === 'help') help();
  else if (cmd === 'install') await install(o._, o);
  else if (cmd === 'update') await update(o);
  else if (cmd === 'remove') remove(o._, o);
  else if (cmd === 'link') link(o);
  else if (cmd === 'doctor') await doctor(o);
  else if (cmd === 'list') list(o);
  else if (cmd === 'setup') await setup(o);
  else if (cmd === 'cleanup') {
    try { const report = await cleanup(o); out(JSON.stringify(report, null, o.json ? 0 : 2)); if (report.summary.failed) process.exitCode = 1; }
    catch (e) { die(e.message); }
  }
  else if (cmd === 'triage') {
    if (!o.due) die('usage: factory triage --due [--dry-run] [--scheduled]', 2);
    try {
      const r = await triageDueRun({ dryRun: o.dryRun });
      if (o.scheduled) writeJson(join(toolkitHome(), 'triage-last.json'), r);
      out(JSON.stringify(r, null, 2));
      if (r.scopes.some((x) => x.action === 'failed')) process.exitCode = 1;
    } catch (e) { die(e.message); }
  }
  else if (cmd === 'harness') harness(o);
  else if (cmd === 'status') { try { o.hook ? hookStatus(o) : status(o); } catch {} process.exitCode = 0; }
  else die(`unknown command ${cmd} (see factory help)`, 2);
}
