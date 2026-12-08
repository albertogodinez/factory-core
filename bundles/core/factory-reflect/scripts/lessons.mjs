#!/usr/bin/env node
// lessons.mjs: the lesson log, the cross-repo index and the candidate queue for factory-reflect.
//
//   lessons.mjs record --scope repo|core|org --fingerprint <slug> --summary <text> [--skill <name>]
//                      [--destination <path>] [--status applied|proposed|queued|dropped] [--source <session|PR>]
//   lessons.mjs pending [--root <dir>]       repo lessons still proposed here (the newest record per
//                                            fingerprint says proposed); record applied or dropped to clear one
//   lessons.mjs decide --fingerprint <slug> --decision never [--summary <text>]
//                                            a lesson family triage must never land; known lists it
//   lessons.mjs known [--scope core|org] [--never]   fingerprints seen before, and the never list;
//                                            skillSessions and rate: sightings per session that used the skill
//   lessons.mjs target --skill <name>        the source repo that owns an installed skill
//   lessons.mjs classify --text <s> | --file <f>   core or org for new content, by the installed
//                                            skills' internal-data.json patterns
//   lessons.mjs start --repo <dir> --slug <s> a lesson branch and worktree in that source repo
//   lessons.mjs start --repo <dir> --rolling  the repo's one lesson/triage branch: reused, brought up to trunk, sized
//   lessons.mjs open [--repo <dir>,<dir>]     open lesson branches (default: every bundle source repo)
//   lessons.mjs candidate --kind fact|pattern|harness --scope core|org|repo --summary <text>
//                      [--skill <name>] [--evidence <json array>] [--draft <patch>] [--fixed-when <json>]
//                      [--slug <s>] [--session <id>] [--now | --queue]
//                                            hand a lesson to the repo that owns it (repo: this one);
//                                            prints the lane and launch
//   lessons.mjs queue [--scope core|org|repo] [--skill <name>] [--repo <dir>]
//                                            queued candidates, their owner repo and launch command,
//                                            and the open lesson branches: what's waiting
//   lessons.mjs done --file <candidate> --outcome landed|dropped|merged [--commit <sha>]
//   lessons.mjs cadence [--scope core|org|repo [--repo <dir>]] [--pin thrice|daily|weekly|off] [--ran --clusters <largest>]
//                                            triage's mode per scope (cadence.mjs); triage ends with --ran
//   lessons.mjs report [--days 90]           the trend report per layer (metrics.mjs), for triage to post
//   lessons.mjs land --repo <dir> --branch <b> --reviewed <sha>
//                                            fast-forward trunk to a reviewed branch, then clean up;
//                                            only from a session started in that repo (wrong-session)
//
// start, open, land and classify live in landing.mjs; candidate, queue and done in candidates.mjs. Exit 1 with {error, message} when one refuses.
//
// Every lesson goes to <stateRoot>/lessons.jsonl. A core or org lesson also goes to
// ~/.agents/factory/lessons-index.jsonl (or $FACTORY_HOME), which spans every repo; entries expire
// after 90 days without a new occurrence. A repo lesson also goes to ~/.agents/factory/repo-lessons.jsonl,
// keyed by its repo root, so the status hook can name the ones still proposed without the resolver. Nothing counts to a threshold: factory-triage clusters the
// queued candidates, and a cluster's size is the count that matters. Prints JSON. node: imports only.
import { readFileSync, appendFileSync, writeFileSync, mkdirSync, existsSync, realpathSync, renameSync } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { start, open, land, classify, LandingError } from './landing.mjs';
import { writeCandidate, queue, markDone, sourceRepo, repoOwners, launchFor, triagePrompt, pickLauncher, pickAgent, sessionAgent } from './candidates.mjs';
import { report, readRows } from './metrics.mjs';
import { cadence } from './cadence.mjs';

export const EXPIRY_DAYS = 90;
const DAY = 86400000;

const home = (env = process.env) => (env.FACTORY_HOME ? resolve(env.FACTORY_HOME) : join(homedir(), '.agents/factory'));
const indexFile = (env) => join(home(env), 'lessons-index.jsonl');
const decisionsFile = (env) => join(home(env), 'lessons-decisions.json');
const repoLessonsFile = (env) => join(home(env), 'repo-lessons.jsonl');
export const STATUSES = ['applied', 'proposed', 'queued', 'dropped'];

// Repo lessons still proposed in a repo: the newest record per fingerprint, within the expiry.
export function pendingRepoLessons(entries, roots, now = Date.now()) {
  const latest = new Map();
  for (const e of entries) {
    if (!(roots.includes(e.root) || roots.includes(e.main)) || !Number.isFinite(Date.parse(e.ts))) continue;
    const prev = latest.get(e.fingerprint);
    if (!prev || Date.parse(e.ts) >= Date.parse(prev.ts)) latest.set(e.fingerprint, { ...e, first: prev?.first || e.ts });
  }
  return [...latest.values()].filter((e) => e.status === 'proposed' && now - Date.parse(e.ts) <= EXPIRY_DAYS * DAY)
    .map(({ fingerprint, summary, destination, first, ts }) => ({ fingerprint, summary, destination, since: first, lastSeen: ts }))
    .sort((a, b) => a.since.localeCompare(b.since));
}
const readJsonl = (f) => (existsSync(f) ? readFileSync(f, 'utf8').split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) : []);
const readJson = (f, d) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return d; } };
function writeJson(f, v) { mkdirSync(dirname(f), { recursive: true }); const t = `${f}.${process.pid}`; writeFileSync(t, JSON.stringify(v, null, 2) + '\n'); renameSync(t, f); }
function fail(m, c = 2) { process.stderr.write(`lessons: ${m}\n`); process.exit(c); }

export function normalizeFingerprint(s) {
  return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80);
}

// Occurrences per fingerprint across the index, with expiry and the never list.
export function summarize(entries, decisions, now = Date.now()) {
  const by = new Map();
  for (const e of entries) {
    const t = Date.parse(e.ts);
    if (!Number.isFinite(t)) continue;
    const s = by.get(e.fingerprint) || { fingerprint: e.fingerprint, scope: e.scope, occurrences: [], projects: new Set(), sessions: new Set(), skills: new Set(), summary: e.summary };
    s.occurrences.push(t); s.projects.add(e.project); if (e.session) s.sessions.add(e.session); if (e.skill) s.skills.add(e.skill); s.summary = e.summary || s.summary; s.scope = e.scope || s.scope;
    by.set(e.fingerprint, s);
  }
  const out = [];
  for (const s of by.values()) {
    const last = Math.max(...s.occurrences);
    const live = s.occurrences.filter((t) => now - t <= EXPIRY_DAYS * DAY);
    const d = decisions.fingerprints?.[s.fingerprint];
    let reason = `${live.length} in ${EXPIRY_DAYS} days`;
    if (now - last > EXPIRY_DAYS * DAY) reason = 'expired';
    if (d?.decision === 'never') reason = 'never';
    out.push({ fingerprint: s.fingerprint, scope: s.scope, summary: s.summary, occurrences: live.length,
      projects: [...s.projects].filter(Boolean).sort(), sessions: s.sessions.size, skills: [...s.skills].sort(), lastSeen: new Date(last).toISOString(), reason });
  }
  // A never decided in triage for a family no single fingerprint named.
  for (const [fp, d] of Object.entries(decisions.fingerprints || {})) {
    if (d?.decision === 'never' && !by.has(fp)) out.push({ fingerprint: fp, scope: d.scope || null, summary: d.summary || fp, occurrences: 0, projects: [], lastSeen: d.at, reason: 'never' });
  }
  return out.sort((a, b) => b.occurrences - a.occurrences || a.fingerprint.localeCompare(b.fingerprint));
}

const SKILLS_DIR = dirname(dirname(dirname(realpathSync(import.meta.filename))));
function context() {
  const resolver = join(SKILLS_DIR, 'factory-context', 'scripts', 'resolve.mjs');
  if (!existsSync(resolver)) return { error: `no resolver at ${resolver}` };
  const r = spawnSync(process.execPath, [resolver], { encoding: 'utf8' });
  if (r.status !== 0) return { error: (r.stderr || '').trim() };
  return JSON.parse(r.stdout);
}

// The main checkout of a repo or worktree, so a lesson recorded in one worktree shows in the others.
// A feature map is a skill whose directory holds features/README.md: in a bundle source, or in a
// repo's own .agents/skills. Triage handles its candidates as map entries, not lessons.
const isMapSkill = (skill, dirs) => !!skill && dirs.some((d) => d && existsSync(join(d, skill, 'features', 'README.md')));

function mainOf(dir) {
  if (!dir) return null;
  const r = spawnSync('git', ['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' });
  const common = r.status === 0 ? r.stdout.trim() : '';
  return common.endsWith('/.git') ? dirname(common) : (common ? dir : null);
}

function parse(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--now' || a === '--queue' || a === '--never' || a === '--ran' || a === '--rolling') o[a.slice(2)] = true;
    else if (a.startsWith('--')) { const v = argv[i + 1]; if (v == null || v.startsWith('--')) fail(`${a} needs a value`); o[a.slice(2)] = v; i++; }
    else o._.push(a);
  }
  return o;
}

export function run(cmd, o, env = process.env, now = Date.now()) {
  const decisions = readJson(decisionsFile(env), { fingerprints: {} });
  decisions.fingerprints ||= {};
  if (cmd === 'record') {
    if (!['repo', 'core', 'org'].includes(o.scope)) fail('--scope must be repo, core or org');
    const fp = normalizeFingerprint(o.fingerprint);
    if (!fp) fail('--fingerprint is required');
    if (!o.summary) fail('--summary is required');
    if (o.status && !STATUSES.includes(o.status)) fail(`--status must be ${STATUSES.join(', ')}`);
    const ctx = o.project ? { project: { name: o.project, root: o.root }, stateRoot: o['state-root'] } : context();
    if (ctx.error) fail(ctx.error);
    const entry = { ts: new Date(now).toISOString(), fingerprint: fp, scope: o.scope, summary: o.summary,
      project: ctx.project?.name, root: ctx.project?.root, destination: o.destination || null,
      status: o.status || 'proposed', source: o.source || 'session', ...(o.skill ? { skill: o.skill } : {}),
      session: o.session || env.CLAUDE_CODE_SESSION_ID || env.CODEX_THREAD_ID || null }; // the session that saw it, the id metrics.mjs files its row under
    const local = join(ctx.stateRoot, 'lessons.jsonl');
    mkdirSync(dirname(local), { recursive: true });
    appendFileSync(local, JSON.stringify(entry) + '\n');
    if (o.scope === 'repo') {
      mkdirSync(home(env), { recursive: true });
      const shared = repoLessonsFile(env);
      entry.main = mainOf(entry.root);
      // Keep the shared file small: drop lines past the expiry when appending.
      const kept = readJsonl(shared).filter((e) => now - Date.parse(e.ts) <= EXPIRY_DAYS * DAY);
      writeFileSync(shared, [...kept, entry].map((e) => JSON.stringify(e)).join('\n') + '\n');
      return { recorded: local, fingerprint: fp, scope: 'repo', status: entry.status,
        pending: pendingRepoLessons([...kept, entry], [entry.root, entry.main].filter(Boolean), now).length };
    }
    mkdirSync(home(env), { recursive: true });
    appendFileSync(indexFile(env), JSON.stringify(entry) + '\n');
    const s = summarize(readJsonl(indexFile(env)), decisions, now).find((x) => x.fingerprint === fp);
    return { recorded: local, index: indexFile(env), ...s, ...(s.reason === 'never' ? { note: 'marked never: drop it, or ask the user before handing it upstream' } : {}) };
  }
  if (cmd === 'decide') {
    const fp = normalizeFingerprint(o.fingerprint);
    if (!fp) fail('--fingerprint is required');
    if (o.decision !== 'never') fail('--decision must be never (triage decides the rest; a cluster\'s size is the count)');
    decisions.fingerprints[fp] = { decision: 'never', at: new Date(now).toISOString(), ...(o.summary ? { summary: o.summary } : {}), ...(o.scope ? { scope: o.scope } : {}) };
    writeJson(decisionsFile(env), decisions);
    return { fingerprint: fp, decision: 'never' };
  }
  if (cmd === 'pending') {
    let root = o.root && resolve(o.root);
    if (!root) { const ctx = context(); if (ctx.error) fail(ctx.error); root = ctx.project?.root; }
    return { root, pending: pendingRepoLessons(readJsonl(repoLessonsFile(env)), [root, mainOf(root)].filter(Boolean), now) };
  }
  if (cmd === 'known') {
    // The denominator: metrics.mjs files one row per session, with the skills it used. A lesson
    // about a skill is judged against the sessions inside the expiry window that used that skill.
    const rows = readRows(env).filter((r) => now - Date.parse(r.at) <= EXPIRY_DAYS * DAY);
    return summarize(readJsonl(indexFile(env)), decisions, now)
      .filter((s) => (!o.scope || s.scope === o.scope) && (!o.never || s.reason === 'never'))
      .map(({ fingerprint, scope, summary, occurrences, projects, sessions, skills = [], reason }) => {
        const skillSessions = skills.length ? new Set(rows.filter((r) => (r.skills || []).some((k) => skills.includes(k))).map((r) => r.session)).size : null;
        const rate = skillSessions ? Math.round((occurrences / skillSessions) * 100) / 100 : null;
        return { fingerprint, scope, summary, occurrences, projects, sessions, skills, skillSessions, rate, reason };
      });
  }
  if (cmd === 'target') {
    if (!o.skill) fail('--skill is required');
    const ctx = context();
    if (ctx.error) fail(ctx.error);
    // The lock sits at the project root (committed install) or the main checkout (local-only);
    // stateRoot is <that root>/.agents/factory-metadata/state/<worktree>.
    const roots = [ctx.project?.root, dirname(dirname(dirname(dirname(ctx.stateRoot || ''))))].filter(Boolean);
    const lockPath = roots.map((r) => join(r, '.agents/factory-metadata', 'skills-lock.json')).find(existsSync);
    const s = lockPath ? readJson(lockPath, { skills: {} }).skills?.[o.skill] : null;
    if (!s) return { skill: o.skill, installed: false, note: 'not installed by factory: the skill belongs to this repo, so edit it here (repo scope)' };
    // Bundle source paths are machine-specific, so factory keeps them in ~/.agents/factory/installs.json.
    const srcs = readJson(join(home(env), 'installs.json'), {}).sources || {};
    const inHome = srcs.home && join(srcs.home, '.agents', 'skills', o.skill);
    const sourceDir = inHome && existsSync(inHome) ? inHome : srcs[s.bundle] && join(srcs[s.bundle], o.skill);
    if (!sourceDir || !existsSync(sourceDir)) return { skill: o.skill, installed: true, bundle: s.bundle, note: `the ${s.bundle} bundle's source isn't on this machine; record the lesson and hand it over where that bundle lives` };
    const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: sourceDir, encoding: 'utf8' }).stdout.trim();
    return { skill: o.skill, installed: true, bundle: s.bundle, sourceDir, repo: top || null,
      next: 'a session started in that repo edits the skill on a lesson branch, reviews and lands it; consumers pull the change at their next session start' };
  }
  if (cmd === 'start') return start({ repo: o.repo || process.cwd(), slug: o.slug, date: o.date, rolling: !!o.rolling, trunk: o.trunk, home: home(env) });
  if (cmd === 'open') {
    const repos = o.repo ? o.repo.split(',') : Object.values(readJson(join(home(env), 'installs.json'), {}).sources || {});
    return { branches: open({ repos }) };
  }
  if (cmd === 'land') return land({ repo: o.repo || process.cwd(), branch: o.branch, reviewed: o.reviewed, trunk: o.trunk });
  if (cmd === 'candidate') {
    const json = (k) => { if (o[k] === undefined) return undefined; try { return JSON.parse(o[k]); } catch { throw new LandingError('usage', `--${k} is not valid JSON`); } };
    const ctx = o.project ? { project: { name: o.project, root: o.root }, adapters: {} } : context();
    if (ctx.error) fail(ctx.error);
    const from = { project: ctx.project?.name, root: ctx.project?.root, ...(o.session ? { session: o.session } : {}), ...(sessionAgent(env) ? { agent: sessionAgent(env) } : {}) };
    const own = o.scope === 'repo' ? mainOf(from.root) : undefined;
    const w = writeCandidate({ home: home(env), kind: o.kind, scope: o.scope, skill: o.skill, summary: o.summary, evidence: json('evidence') ?? [],
      draft: o.draft, fixedWhen: json('fixed-when'), from, repo: own, slug: o.slug, now: o.now, queue: o.queue, at: now });
    const sources = readJson(join(home(env), 'installs.json'), {}).sources || {};
    const repo = o.scope === 'repo' ? own : sourceRepo(o.scope, sources);
    const out = { file: w.file, lane: w.lane, kind: w.candidate.kind, scope: w.candidate.scope, repo };
    if (!repo) return { ...out, note: `the ${o.scope} source repo isn't on this machine; the candidate waits until a session there runs factory-triage` };
    const machine = readJson(join(home(env), 'config.json'), {});
    const agent = pickAgent(machine, { repoAdapters: readJson(join(repo, '.agents/factory-metadata', 'project.json'), {}).adapters, env });
    const prompt = triagePrompt(repo, w.file, sources, agent);
    if (from.root && (repo === from.root || repo === mainOf(from.root))) {
      return { ...out, home: true, next: w.lane === 'now' ? `you are in the owner repo: ${prompt}` : `queued here: a factory-triage session in this repo takes it when its queue is due` };
    }
    // Fast lane: start the source repo's session now. Queue: the status hook there names it.
    if (w.lane === 'now') {
      const launcher = pickLauncher(ctx.adapters, machine);
      const bundle = sources.launchers || (sources.core && join(dirname(sources.core), 'launchers'));
      return { ...out, launch: launchFor({ launcher, skillsDirs: [o['skills-dir'] || SKILLS_DIR, bundle], repo, prompt, agent, title: `lesson · ${o.skill || basename(repo)}` }) };
    }
    return { ...out, next: `queued: the next factory-triage session in ${repo} takes it` };
  }
  if (cmd === 'queue') {
    const sources = readJson(join(home(env), 'installs.json'), {}).sources || {};
    const scopes = o.scope ? [o.scope] : ['core', 'org', 'repo'];
    const machine = readJson(join(home(env), 'config.json'), {});
    const owners = scopes.flatMap((sc) => (sc === 'repo' ? (o.repo ? [mainOf(resolve(o.repo))] : repoOwners(home(env))).map((r) => [sc, r]) : [[sc, null]]));
    const repos = owners.map(([sc, own]) => {
      const items = queue(home(env), sc, now, own || undefined).filter((c) => !o.skill || c.skill === o.skill);
      const repo = own || sourceRepo(sc, sources);
      const agent = pickAgent(machine, { repoAdapters: repo && readJson(join(repo, '.agents/factory-metadata', 'project.json'), {}).adapters, env });
      return { scope: sc, repo, queued: items.length, oldestDays: items.length ? Math.max(...items.map((c) => c.ageDays)) : null,
        candidates: items.map(({ file, kind, skill, summary, lane, ageDays }) => ({ file, kind, skill, summary, lane, ageDays,
          ...(isMapSkill(skill, [...Object.values(sources), repo && join(repo, '.agents/skills')]) ? { map: true } : {}) })),
        ...(repo && items.length ? { start: `cd ${repo} && ${agent.configured ? agent.bin : '<your agent CLI>'}`, prompt: triagePrompt(repo, '', sources, agent) } : {}) };
    });
    const branches = open({ repos: Object.values(sources) }).map(({ repo, branch, commits, worktree }) => ({ repo, branch, commits: commits.length, worktree }));
    return { repos, branches };
  }
  if (cmd === 'done') {
    if (!['landed', 'dropped', 'merged'].includes(o.outcome)) fail('--outcome must be landed, dropped or merged');
    if (!o.file) fail('--file is required');
    if (o.commit && !/^[0-9a-f]{7,40}$/.test(o.commit)) fail('--commit must be a commit id');
    return markDone(home(env), o.file, o.outcome, now, o.commit);
  }
  if (cmd === 'cadence') {
    if (o.scope && !['core', 'org', 'repo'].includes(o.scope)) fail('--scope must be core, org or repo');
    const repo = o.scope === 'repo' ? mainOf(resolve(o.repo || process.cwd())) : undefined;
    try {
      return { scopes: (o.scope ? [o.scope] : ['core', 'org']).map((scope) => cadence({ home: home(env), scope, repo, pin: o.pin, ran: o.ran, clusterMax: o.clusters, env, now })) };
    } catch (e) { fail(e.message); }
  }
  if (cmd === 'report') return report({ days: o.days ? Number(o.days) : 90, out: o.out }, env, now);
  if (cmd === 'classify') {
    if (o.text === undefined && !o.file) fail('classify needs --text or --file');
    return classify({ text: o.text ?? readFileSync(o.file, 'utf8'), skillsDir: o['skills-dir'] });
  }
  fail('usage: lessons.mjs record|pending|decide|known|target|candidate|queue|done|cadence|report|start|open|land|classify (see the header of this file)');
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(import.meta.filename)) {
  const [cmd, ...rest] = process.argv.slice(2);
  try {
    process.stdout.write(JSON.stringify(run(cmd, parse(rest)), null, 2) + '\n');
  } catch (e) {
    if (!(e instanceof LandingError)) throw e;
    process.stdout.write(JSON.stringify({ error: e.code, message: e.message, ...(e.fix ? { fix: e.fix } : {}) }, null, 2) + '\n');
    process.exit(e.code === 'usage' ? 2 : 1);
  }
}
