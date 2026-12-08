#!/usr/bin/env node
// state.mjs: the one file a ticket's phases hand over through. The conductor creates it, starts each
// phase (in its own launcher session when the machine has one), and reads back only what a phase
// left in state.json and its notes, never the phase's transcript. node: imports only. Prints JSON,
// except `status`, which prints one line.
//
//   init   --worktree <path> (--ticket <key> | --plan p | both) [--recipe skill] [--test-cmd c] [--state-root dir]
//          [--harness name] [--approval auto-review|user]
//   show   --state <file> [--field a.b]
//   set    --state <file> key=value ...           (value parsed as JSON when it parses)
//   start  --state <file> <phase> [--what words]
//                                                 (records a run; prints its n, tag, role, what and title)
//   intake-revision --state <file>
//   intake-check --state <file> filing|work
//   launch --state <file> <phase|conductor> [--task text] [--what words] [--model id] [--effort level] [--run] [--timing]
//          [--require check ...]                  (start + the session to open it in; --run opens it)
//                                                 --require: a check the run's pass must record as passed
//                                                 --what: a few words naming the run ("fix page-view reset");
//                                                 the session's name where the launcher shows it
//   receipt --state <file> <phase|conductor> --run-number <n>
//   end    --state <file> <phase> --notes <file|-> [--run-number <n>]  (validates the notes, applies their handoff; measures the
//                                                 run from its session log, see usage.mjs)
//   kill   --state <file> <phase> --why <text>    (the conductor's notes for a phase it stopped)
//   wait   --state <file> <phase> --run-number <n> [--seconds <n>]   (1–600, default 300; exits 3 while the run is
//                                                 open, 4 when its session sits idle or errored without ending it)
//   live   --state <file> [--tag <tag>]           (tags of this ticket's phase sessions still open)
//   context [--window <tokens>]                 (this session's latest measured input budget)
//   status --state <file>
//   digest --state <file>                         (every run's notes and metrics, for factory-reflect)
//
// The state lives at <stateRoot>/conductor/state.json, where stateRoot is the factory-context
// resolver's for the ticket's worktree. One worktree holds one ticket's state: init refuses another.
import { readFileSync, writeFileSync, mkdirSync, existsSync, renameSync, realpathSync, rmdirSync } from 'node:fs';
import { join, dirname, resolve, basename } from 'node:path';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { validate } from '../../factory-context/scripts/validate.mjs';
import { launchFor, afterLaunch, closeSession, liveTags, sessionStatus, pickLauncher, pickAgent, sessionAgent, sh } from '../../factory-reflect/scripts/candidates.mjs';
import { contextBudget, measure, readSessionReceipt } from './usage.mjs';
import { intakeBlocker, scopeRevision, workBlocker } from './intake.mjs';
import { compareReceipt, sessionOptions, sessionPath } from './session.mjs';
import { branchBlocker, passBlocker, pushedBlocker, reviewBlocker, reviewStale } from './handoff.mjs';
import { missingInstall } from '../../factory-dev-slot/scripts/preflight.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SKILL = dirname(HERE);
const RESOLVER = join(SKILL, '..', 'factory-context', 'scripts', 'resolve.mjs');
export const PHASES = ['intake', 'work', 'review', 'deploy', 'ci-monitor', 'close'];
const schema = (n) => JSON.parse(readFileSync(join(SKILL, 'schemas', `${n}.schema.json`), 'utf8'));

export class StateError extends Error {}
class StateBusy extends StateError {}
const fail = (m) => { throw new StateError(m); };
const now = () => new Date().toISOString();
const readJson = (f, d) => { try { return JSON.parse(readFileSync(f, 'utf8')); } catch { return d; } };

export function resolveWorktree(worktree) {
  const r = spawnSync(process.execPath, [RESOLVER, '--cwd', worktree], { encoding: 'utf8', timeout: 20000 });
  if (r.status !== 0) fail(`resolver failed for ${worktree}: ${(r.stderr || '').trim().split('\n')[0]}`);
  return JSON.parse(r.stdout);
}

function save(file, state) {
  const errs = validate(schema('state'), state);
  if (errs.length) fail(`state would be invalid: ${errs.join('; ')}`);
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2) + '\n');
  renameSync(tmp, file);
  return state;
}

// In particular, the conductor can see a terminal exit while its final end command is
// saving notes. Serialize state updates so the exact-run recheck and write are atomic.
function edit(file, change) {
  if (!existsSync(file)) fail(`no state at ${file}; run init first`);
  const lock = `${file}.lock`;
  try { mkdirSync(lock); }
  catch (error) {
    if (error.code === 'EEXIST') throw new StateBusy(`state update in progress at ${lock}; retry`);
    throw error;
  }
  try { return change(load(file)); }
  finally { rmdirSync(lock); }
}

export function load(file) {
  if (!existsSync(file)) fail(`no state at ${file}; run init first`);
  return JSON.parse(readFileSync(file, 'utf8'));
}

// What a ticket's status line and default tab names call it: its key, or the plan's name until intake files the ticket.
export const label = (state) => state.ticket || (state.plan ? basename(state.plan).replace(/\.md$/, '') : state.slug);

export function init({ worktree, ticket, plan = null, recipe = null, testCmd, stateRoot, ctx, session }) {
  if (!worktree || (!ticket && !plan)) fail('init needs --worktree, and --ticket or --plan (a plan-first run gets its ticket at intake)');
  worktree = resolve(worktree);
  ctx = ctx || (stateRoot ? {} : resolveWorktree(worktree));
  const root = stateRoot || ctx.stateRoot;
  if (!root) fail('no stateRoot: pass --state-root, or run inside a registered project');
  const file = join(root, 'conductor', 'state.json');
  if (existsSync(file)) {
    const old = load(file);
    if (ticket ? old.ticket !== ticket : old.plan !== plan) fail(`${file} holds ${label(old)}, not ${ticket || plan}: finish or remove it, or use a worktree of its own`);
    return { file, state: old, existed: true };
  }
  const git = (args) => spawnSync('git', ['-C', worktree, ...args], { encoding: 'utf8' }).stdout?.trim() || null;
  const state = {
    // The slug tags this ticket's sessions. stateRoot's basename alone ("main") repeats across repos.
    version: 1, slug: `${basename(root)}-${createHash('sha1').update(file).digest('hex').slice(0, 8)}`, ticket: ticket || null, plan, repo: ctx.project?.root ? mainCheckout(worktree) : null, worktree,
    branch: git(['branch', '--show-current']), trunk: ctx.project?.trunk || null, base: null, recipe, feature_entry: null,
    pr: null, head_sha: git(['rev-parse', 'HEAD']), reviewed_range: null,
    automation: {
      review: ctx.adapters?.conductor?.review === true,
      ci_monitor: ctx.adapters?.conductor?.ci_monitor === true,
    },
    test_cmd: testCmd ?? ctx.project?.commands?.test ?? null, ci: null,
    decisions: null, intake: null, ...(session ? { session } : {}), phase: null, blocked: null, findings: [], phases: {},
  };
  return { file, state: save(file, state), existed: false };
}

function mainCheckout(worktree) {
  const common = spawnSync('git', ['-C', worktree, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8' }).stdout?.trim();
  return common ? dirname(common) : worktree;
}

function parseValue(v) { try { return JSON.parse(v); } catch { return v; } }

export function set(file, pairs) {
  return edit(file, (state) => {
    for (const p of pairs) {
      const i = p.indexOf('=');
      if (i < 1) fail(`set takes key=value, got "${p}"`);
      const keys = p.slice(0, i).split('.');
      if (keys.some((k) => ['__proto__', 'prototype', 'constructor'].includes(k))) fail('invalid state key');
      let o = state;
      for (const k of keys.slice(0, -1)) o = o[k] ??= {};
      o[keys.at(-1)] = parseValue(p.slice(i + 1));
    }
    return save(file, state);
  });
}

// Who a phase session is, for wherever the launcher shows it: a role, and a few words on what this run
// does. The words are only ever the conductor's own (--what): a session given none keeps its default name.
export const ROLES = { conductor: 'conductor', intake: 'intake', work: 'worker', review: 'reviewer', deploy: 'deploy', 'ci-monitor': 'monitor', close: 'close' };
const WHAT_CHARS = 60;

export function describe(what) {
  const t = String(what ?? '').replace(/\s+/g, ' ').trim();
  return t ? t.slice(0, WHAT_CHARS) : null;
}

export function start(file, phase, at = now(), { what } = {}) {
  if (phase === 'conductor') fail('use launch to start a conductor session');
  return edit(file, (state) => {
    checkStart(state, phase);
    return recordStart(file, state, runDescription(state, phase, what), at);
  });
}

function checkStart(state, phase) {
  if (!PHASES.includes(phase) && phase !== 'conductor') fail('start needs a valid phase');
  if (phase === 'conductor') return;
  if (state.phase && state.phase !== phase) fail(`${state.phase} is still running; end or kill it before starting ${phase}`);
  if (phase === 'work') {
    const blocker = workBlocker(state);
    if (blocker) fail(`work held: ${blocker}`);
  }
  const optIn = phase === 'ci-monitor' ? 'ci_monitor' : phase;
  if (['review', 'ci-monitor'].includes(phase) && state.automation?.[optIn] !== true) {
    fail(`${phase} is opt-in; enable automation.${optIn}=true for this ticket when requested`);
  }
  const open = state.phases[phase]?.runs.find((r) => !r.ended);
  if (open) fail(`${phase} run ${open.n} is still open; end or kill it first`);
}

function runDescription(state, phase, what) {
  const n = (state.phases[phase]?.runs.length ?? 0) + 1;
  const desc = describe(what);
  return { phase, n, tag: `conductor:${state.slug}:${phase}:${n}`, role: ROLES[phase],
    what: desc, title: desc || `${label(state)} · ${phase}${n > 1 ? ` ${n}` : ''}` };
}

function recordStart(file, state, run, at, { settings, launcher, require } = {}) {
  const { phase } = run;
  const runs = (state.phases[phase] ??= { runs: [] }).runs;
  runs.push({ n: run.n, started: at, tag: run.tag, role: run.role, ...(run.what && { what: run.what }),
    ...(settings && { settings }), ...(launcher && { launcher }), ...(require?.length && { require }) });
  if (phase !== 'conductor') {
    state.phase = phase;
    state.blocked = null;
  }
  save(file, state);
  return run;
}

// macOS ships BSD tools: they cost phases silent no-op edits and polls that never ended.
const SHELL = ' Shell: on macOS there is no `timeout` and BSD `sed -i` needs a suffix argument; edit files with your edit tool or node, and cap every poll loop with a count.';

// The prompt a phase session starts with. A recipe skill's phases/<phase>.md replaces the default.
export function phasePrompt(state, phase, file, n, task) {
  const recipe = state.recipe && join(state.worktree, '.agents', 'skills', state.recipe, 'phases', `${phase}.md`);
  const own = join(SKILL, 'references', 'phases', `${phase}.md`);
  const path = recipe && existsSync(recipe) ? recipe : own;
  if (!existsSync(path)) fail(`no prompt for phase ${phase} (looked in ${[recipe, own].filter(Boolean).join(', ')})`);
  const entry = state.feature_entry ? ` Feature map entry: ${state.feature_entry}.` : '';
  return { path, prompt: `Read ${path} and follow it.${SHELL} State file: ${file}. Phase run: ${n}.${entry}${task ? ` Task: ${task}` : ''}` };
}

// The repo's adapters, raw so a `sessionLauncher: null` survives. A linked worktree without its own
// project.json inherits the main checkout's, as the resolver does.
function repoAdaptersFor(worktree) {
  for (const root of [worktree, mainCheckout(worktree)]) {
    const p = join(root, '.agents', 'factory-metadata', 'project.json');
    if (existsSync(p)) return readJson(p, {}).adapters || {};
  }
  return {};
}

const factoryHome = (env) => (env.FACTORY_HOME ? resolve(env.FACTORY_HOME) : join(homedir(), '.agents/factory'));

function launcherSetup(state, env) {
  const home = factoryHome(env);
  const machine = readJson(join(home, 'config.json'), {});
  const sources = readJson(join(home, 'installs.json'), {}).sources || {};
  const repoAdapters = repoAdaptersFor(state.worktree);
  const skillsDirs = [join(state.worktree, '.agents', 'skills'), sources.launchers || (sources.core && join(dirname(sources.core), 'launchers'))];
  const selected = state.session?.harness ? { ...repoAdapters, agentCLI: state.session.harness } : repoAdapters;
  return { launcher: pickLauncher(repoAdapters, machine), agent: pickAgent(machine, { repoAdapters: selected, env }), skillsDirs };
}

// A phase's commands run `.agents/skills/...` in the ticket's worktree, and a new worktree of a local
// install has none until `factory link`. Fail before the session starts instead of in its first command.
function missingSkills(worktree, env) {
  if (existsSync(join(worktree, '.agents', 'skills', 'factory-conductor', 'SKILL.md'))) return null;
  const core = readJson(join(factoryHome(env), 'installs.json'), {}).sources?.core;
  const cli = core && join(core, '..', '..', 'bin', 'factory.mjs');
  const link = `${cli && existsSync(cli) ? `node ${sh(cli)}` : 'factory'} link --to ${sh(worktree)}`;
  return `${worktree} has no factory skills in .agents/skills: run \`${link}\`, then launch again`;
}

// What a phase would trip on first in a fresh worktree but can fix itself: dependencies not installed yet.
function launchWarning(worktree) {
  const install = missingInstall(worktree);
  return install ? `no node_modules in ${worktree}: the phase runs \`${install}\` before building` : null;
}

// A Claude session started without --model inherits the shell's CLAUDE_CODE_SUBAGENT_MODEL: every phase of one
// ticket ran on it unnoticed. Name it so the conductor passes --model or accepts it.
function inheritedModel(agent, options, env) {
  const inherited = env.CLAUDE_CODE_SUBAGENT_MODEL;
  if (agent.name !== 'claude' || options.requested.model || !inherited) return null;
  return `CLAUDE_CODE_SUBAGENT_MODEL=${inherited} is set, so this session may run on ${inherited}: pass --model to choose`;
}

// Start a phase run and say how to open it: in its own launcher session (a terminal tab named by --what,
// such as "CI on #1029", else "<ticket> · <phase>") when the machine has a launcher, else as a subagent of the conductor.
export function launch(file, phase, { task, what, model, effort, require = [], run = false, timing = false, env = process.env } = {}) {
  let started = performance.now();
  const timing_ms = {};
  const mark = (stage) => {
    if (!timing) return;
    const at = performance.now();
    timing_ms[stage] = Math.round(at - started);
    started = at;
  };
  const conductor = phase === 'conductor';
  const { r, path, prompt, launcher, skillsDirs, l, manual, warning } = edit(file, (state) => {
    checkStart(state, phase);
    const unlinked = missingSkills(state.worktree, env);
    if (unlinked) fail(unlinked);
    const at = now();
    const { launcher, agent, skillsDirs } = launcherSetup(state, env);
    let options, path;
    try {
      options = sessionOptions({ agent, selection: state.session, conductor, model, effort, env });
      path = sessionPath(state.worktree, { env });
    } catch (error) { fail(error.message); }
    const runInfo = runDescription(state, phase, what);
    const { n, role, what: description, title, tag } = runInfo;
    const base = conductor
      ? { path: join(SKILL, 'SKILL.md'), prompt: `Read ${join(SKILL, 'SKILL.md')} and adopt this conductor state: ${file}. Conductor session: ${n}. Check status and live sessions before dispatching.${task ? ` Task: ${task}` : ''}` }
      : phasePrompt(state, phase, file, n, task);
    if (require.length) base.prompt += ` Required checks: ${require.map((c) => JSON.stringify(c)).join('; ')}. Record each in the notes' checks.`;
    const explicit = conductor || options.argv.length > 0 || Boolean(state.session?.harness && state.session.harness !== sessionAgent(env));
    const prompt = explicit || launcher
      ? `${base.prompt} At startup run \`node ${sh(join(HERE, 'state.mjs'))} receipt --state ${sh(file)} ${phase} --run-number ${n}\`. Report a settings mismatch before proceeding.`
      : base.prompt;
    const l = launchFor({ launcher, skillsDirs, repo: state.worktree, prompt, agent: explicit ? { ...agent, configured: true } : agent,
      tag, title, role, what: description, agentArgs: options.argv, requireAgentArgs: true, parent: env.HC_TERMINAL_ID,
      agentEnv: process.platform === 'win32' ? {} : { PATH: path } });
    const freshSession = l.via !== 'print' || explicit;
    if (freshSession) state.session = { ...state.session, harness: agent.name };
    const r = recordStart(file, state, runInfo, at, {
      settings: freshSession ? options.requested : undefined, launcher: l.via !== 'print' ? launcher : undefined, require });
    return { r, path: base.path, prompt: freshSession ? prompt : base.prompt, launcher, skillsDirs, l, manual: explicit,
      warning: [launchWarning(state.worktree), inheritedModel(agent, options, env)].filter(Boolean).join('; ') || null };
  });
  mark('prepare');
  const result = { ...r, via: l.via, prompt, promptFile: path, ...(warning ? { warning } : {}), ...(timing ? { timing_ms } : {}) };
  if (l.via === 'print') return { ...result, via: manual ? 'manual' : 'subagent',
    ...(manual ? { command: l.command } : {}), ...(l.note ? { note: l.note } : {}) };
  const out = { ...result, command: l.command };
  if (!run) return { ...out, after: l.after?.command };
  const p = spawnSync(l.argv[0], l.argv.slice(1), { encoding: 'utf8', timeout: 60000 });
  mark('process_start');
  if (p.status !== 0) return { ...out, opened: false, error: (p.stderr || p.error?.message || `exit ${p.status}`).trim().split('\n')[0] };
  const note = afterLaunch({ launcher, skillsDirs, output: p.stdout, title: r.title });
  if (l.after) mark('tab_registration');
  return { ...out, opened: true, ...(note ? { note } : {}) };
}

export function live(file, env = process.env, tag) {
  const state = load(file);
  const prefix = `conductor:${state.slug}:`;
  if (tag !== undefined && (typeof tag !== 'string' || !tag.startsWith(prefix) || tag === prefix)) {
    fail('--tag needs a phase run tag for this ticket');
  }
  const { launcher, skillsDirs } = launcherSetup(state, env);
  const tags = liveTags({ launcher, skillsDirs, tag });
  return tags === null ? null : tags.filter((t) => t.startsWith(prefix));
}

function exactRun(state, phase, n) {
  const run = state.phases[phase]?.runs.find((r) => r.n === n);
  if (!run) fail(`no ${phase} run ${n}`);
  return run;
}

// A run whose session reported other settings than the launch asked for says so in its handoff.
function handoff(phase, run, cleanup) {
  return { phase, n: run.n, outcome: run.outcome, notes: run.notes,
    ...(run.missing_handoff ? { missing_handoff: true } : {}), ...(cleanup ? { cleanup } : {}),
    ...(run.receipt?.status === 'mismatch' ? { settings_mismatch: Object.fromEntries(run.receipt.mismatched
      .map((k) => [k, { requested: run.settings[k], effective: run.receipt.effective[k] }])) } : {}) };
}

export function receipt(file, phase, n, env = process.env) {
  const run = exactRun(load(file), phase, n);
  if (!run.settings) fail(`no requested settings for ${phase} run ${n}`);
  const result = compareReceipt(run.settings, readSessionReceipt(env, run.started));
  if (!Object.keys(result.effective).length) return run.receipt ?? result;
  return edit(file, (state) => {
    exactRun(state, phase, n).receipt = result;
    save(file, state);
    return result;
  });
}

// While the run is open, wait asks the launcher about its session every checkMs and at the deadline. A session
// that exited is a missing handoff. One that sits finished (done or idle) or errored without ending its run is
// reported at once instead of after the whole wait. A run still open prints `waiting`, never an `outcome`.
const STALLED = ['done', 'idle', 'error'];
export async function waitForRun(file, phase, n, { seconds = 300, env = process.env, checkMs = 10000, graceMs = 60000 } = {}) {
  if (!Number.isSafeInteger(n) || n < 1) fail('wait needs a positive --run-number');
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 600) fail('--seconds must be 1–600; for longer, repeat wait while it exits 3');
  if (!PHASES.includes(phase)) fail('wait needs a phase');
  const deadline = performance.now() + seconds * 1000;
  let nextCheck = performance.now() + checkMs;
  const waiting = (liveness, extra) => ({ phase, n, waiting: true, ...(liveness ? { liveness } : {}), ...extra });
  let adapter;
  for (;;) {
    const state = load(file);
    const run = exactRun(state, phase, n);
    if (run.launcher && !adapter) adapter = { launcher: run.launcher, skillsDirs: launcherSetup(state, env).skillsDirs, tag: run.tag };
    const remaining = deadline - performance.now();
    if (run.ended) {
      // Every handed-off outcome closes, a conductor kill too; a missing handoff stays open for inspection.
      const cleanup = adapter && !run.missing_handoff && run.notes && existsSync(run.notes) ? closeSession(adapter) : null;
      if (cleanup !== 'busy' || remaining <= 0) return handoff(phase, run, cleanup);
    } else if (remaining <= 0 || performance.now() >= nextCheck) {
      nextCheck = performance.now() + checkMs;
      const tags = adapter ? liveTags(adapter) : null;
      if (tags?.length) {
        const status = Date.now() - Date.parse(run.started) >= graceMs ? sessionStatus(adapter) : null;
        if (STALLED.includes(status)) return waiting('idle', { status });
        if (remaining <= 0) return waiting('live');
      } else if (tags) {
        try {
          const exited = edit(file, (current) => {
            const exact = exactRun(current, phase, n);
            if (exact.ended) return false;
            const why = `Missing handoff: ${exact.tag} exited before saving phase notes`;
            exact.missing_handoff = true;
            recordEnd(file, current, phase, killedNotes(phase, why), now(), { n });
            return true;
          });
          if (exited) return handoff(phase, exactRun(load(file), phase, n));
          continue;
        } catch (error) {
          if (!(error instanceof StateBusy)) throw error;
          if (remaining <= 0) return waiting('exited');
        }
      } else if (remaining <= 0) return waiting(adapter ? 'unknown' : undefined);
    }
    await delay(Math.min(1000, Math.max(0, remaining)));
  }
}

function mergeFindings(old = [], next = []) {
  const byId = new Map(old.map((f) => [f.id, f]));
  for (const f of next) byId.set(f.id, { ...byId.get(f.id), ...f });
  return [...byId.values()];
}

// The run's metrics from its own session log, over the phase's self-report: measured values win, and
// what a log can't show (rounds, user_interventions) stays as the phase wrote it. No log, no change.
export function withMeasured(notes, measured) {
  if (!measured) return notes.metrics ? { ...notes, metrics: { ...notes.metrics, source: 'self' } } : notes;
  const merged = { ...notes, metrics: { ...notes.metrics, ...measured, source: 'measured' } };
  return validate(schema('phase-notes'), merged).length ? notes : merged;
}

// `env` is the environment of the session ending the run, which names its session log. The CLI passes
// its own; a caller that passes none measures nothing.
export function end(file, phase, notes, at = now(), { env = {}, n } = {}) {
  if (!PHASES.includes(phase)) fail('end needs a phase');
  return edit(file, (state) => recordEnd(file, state, phase, notes, at, { env, n }));
}

function recordEnd(file, state, phase, notes, at, { env = {}, n } = {}) {
  const errs = validate(schema('phase-notes'), notes);
  if (errs.length) fail(`notes are invalid: ${errs.join('; ')}`);
  if (notes.phase !== phase) fail(`notes are for ${notes.phase}, not ${phase}`);
  if (notes.outcome === 'blocked' && !notes.question) fail('a blocked phase names its question');
  const run = state.phases[phase]?.runs.find((r) => !r.ended && (n === undefined || r.n === n));
  if (!run) fail(`no open ${phase} run to end`);
  const unproven = passBlocker(state, phase, notes, run);
  if (unproven) fail(`pass refused: ${unproven}`);
  const forged = reviewBlocker(state, phase, notes) ?? branchBlocker(state, phase, notes) ?? pushedBlocker(state, phase, notes);
  if (forged) fail(`handoff refused: ${forged}`);
  if (phase === 'intake' && notes.outcome === 'pass' && Object.hasOwn(state, 'intake')) {
    const next = { ...state, ...notes.handoff };
    const blocker = intakeBlocker(next, 'completion');
    if (blocker) fail(`intake held: ${blocker}`);
    if (next.intake.disposition === 'file' && !next.ticket) fail('intake held: link the approved ticket before ending intake');
  }
  notes = withMeasured(notes, measure(env, { since: Date.parse(run.started), until: Date.parse(at) }));
  if (run.settings && !run.receipt) {
    const effective = readSessionReceipt(env, run.started);
    if (Object.keys(effective).length) run.receipt = compareReceipt(run.settings, effective);
  }
  const notesFile = join(dirname(file), 'notes', `${phase}-${run.n}.json`);
  mkdirSync(dirname(notesFile), { recursive: true });
  writeFileSync(notesFile, JSON.stringify(notes, null, 2) + '\n');
  Object.assign(run, { ended: at, wall_ms: Math.max(0, Date.parse(at) - Date.parse(run.started)), outcome: notes.outcome, notes: notesFile,
    ...(notes.metrics?.source === 'measured' && notes.metrics.model ? { model: notes.metrics.model } : {}) });
  const { findings, ...rest } = notes.handoff || {};
  Object.assign(state, rest);
  if (findings) state.findings = mergeFindings(state.findings, findings);
  const unreviewed = reviewStale(state);
  if (unreviewed) state.reviewed_range = null;
  state.phase = null;
  state.blocked = notes.outcome === 'blocked' ? { phase, question: notes.question } : null;
  save(file, state);
  return { phase, n: run.n, outcome: notes.outcome, notes: notesFile, ...(unreviewed && { reviewed_range: 'reset: head_sha no longer contains it' }), status: status(state) };
}

// The conductor stopped the run, so its owned session closes now if idle; `busy` means wait for that run again.
export function kill(file, phase, why, at, env = process.env) {
  if (!why) fail('kill needs --why: the reason is the lesson');
  const out = end(file, phase, killedNotes(phase, why), at);
  const state = load(file);
  const run = exactRun(state, phase, out.n);
  if (!run.launcher) return out;
  return { ...out, cleanup: closeSession({ launcher: run.launcher, skillsDirs: launcherSetup(state, env).skillsDirs, tag: run.tag }) };
}

const killedNotes = (phase, why) => ({ phase, outcome: 'killed', summary: `stopped by the conductor: ${why}`, friction: [why] });

export function status(state) {
  const open = state.findings.filter((f) => f.status === 'open').length;
  const parts = [label(state), `phase=${state.phase ?? '-'}`];
  parts.push(`review=${state.automation?.review ? 'on' : 'off'}`, `ci-monitor=${state.automation?.ci_monitor ? 'on' : 'off'}`);
  if (state.pr) parts.push(`pr=${state.pr}`);
  if (state.base && state.base !== state.trunk) parts.push(`stacked-on=${state.base}`);
  if (state.head_sha) parts.push(`head=${state.head_sha.slice(0, 8)}`);
  if (state.ci) parts.push(`ci=${state.ci}`);
  parts.push(`findings=${open} open/${state.findings.length}`);
  const done = PHASES.filter((p) => state.phases[p]?.runs.some((r) => r.outcome === 'pass'));
  parts.push(`done=${done.join(',') || '-'}`);
  if (state.blocked) parts.push(`BLOCKED(${state.blocked.phase}): ${state.blocked.question}`);
  return parts.join(' ');
}

const TOKEN_KEYS = ['input', 'cache_read', 'cache_write', 'output'];
const addTokens = (into, t = {}) => { for (const k of TOKEN_KEYS) if (t[k]) into[k] = (into[k] || 0) + t[k]; };

// What factory-reflect reads instead of transcripts: each run's notes and the per-phase totals.
// `measured` counts the runs whose numbers came from a session log, not the phase's own count, and
// by_model splits each phase by the model its runs ran on, so a tier change can be compared.
export function digest(file) {
  const state = load(file);
  const phases = {};
  const runs = [];
  for (const [phase, { runs: rs }] of Object.entries(state.phases)) {
    if (phase === 'conductor') continue;
    const p = phases[phase] = { runs: rs.length, wall_ms: rs.reduce((a, r) => a + (r.wall_ms || 0), 0),
      outcomes: rs.map((r) => r.outcome || 'open'), rounds: 0, turns: 0, agents: 0, user_interventions: 0, peak_ctx: 0,
      measured: 0, model_ms: 0, tokens: {}, by_model: {} };
    for (const r of rs) {
      const notes = r.notes ? readJson(r.notes, null) : null;
      const m = notes?.metrics;
      if (m) for (const k of ['rounds', 'turns', 'agents', 'user_interventions']) p[k] += m[k] || 0;
      if (m?.peak_ctx) p.peak_ctx = Math.max(p.peak_ctx, m.peak_ctx);
      if (m?.source === 'measured') {
        p.measured++;
        p.model_ms += m.model_ms || 0;
        addTokens(p.tokens, m.tokens);
        const b = p.by_model[m.model || 'unknown'] ??= { runs: 0, wall_ms: 0, model_ms: 0, turns: 0, tokens: {} };
        b.runs++; b.wall_ms += r.wall_ms || 0; b.model_ms += m.model_ms || 0; b.turns += m.turns || 0;
        addTokens(b.tokens, m.tokens);
      }
      runs.push({ phase, n: r.n, started: r.started, ended: r.ended ?? null, notes });
    }
  }
  return { ticket: state.ticket, slug: state.slug, pr: state.pr, worktree: state.worktree, decisions: state.decisions, phases, runs };
}

function args(argv) {
  const o = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) { const k = a.slice(2); const v = argv[i + 1]; if (v === undefined || v.startsWith('--')) o[k] = true; else { o[k] = k === 'require' ? [...(o[k] ?? []), v] : v; i++; } }
    else o._.push(a);
  }
  return o;
}

export function main(argv, env = process.env) {
  const [cmd, ...rest] = argv;
  const o = args(rest);
  const file = o.state && resolve(o.state);
  const need = () => { if (!file) fail(`${cmd} needs --state <file>`); return file; };
  switch (cmd) {
    case 'init': {
      const session = o.harness || o.approval ? { ...(o.harness && { harness: o.harness }), ...(o.approval && { approval: o.approval }) } : undefined;
      const r = init({ worktree: o.worktree, ticket: o.ticket, plan: o.plan || null, recipe: o.recipe || null,
        testCmd: o['test-cmd'], stateRoot: o['state-root'] || env.FACTORY_STATE_ROOT, session });
      return { file: r.file, existed: r.existed, status: status(r.state) };
    }
    case 'show': { const s = load(need()); return o.field ? o.field.split('.').reduce((v, k) => v?.[k], s) ?? null : s; }
    case 'intake-revision': return scopeRevision(load(need()));
    case 'intake-check': {
      const [gate] = o._;
      if (gate !== 'filing' && gate !== 'work') fail('intake-check needs filing or work');
      const s = load(need());
      const blocker = gate === 'work' ? workBlocker(s) : intakeBlocker(s, gate);
      if (blocker) fail(`${gate} held: ${blocker}`);
      const disposition = s.intake?.disposition ?? null;
      const action = disposition === 'untracked' ? 'none' : s.ticket ? 'reuse' : 'file';
      return { gate, revision: scopeRevision(s), disposition, ticket: s.ticket, ...(gate === 'filing' && { action }) };
    }
    case 'set': return { status: status(set(need(), o._)) };
    case 'start': return start(need(), o._[0], now(), { what: o.what });
    case 'launch':
      if (o.require === true) fail('--require needs a check');
      return launch(need(), o._[0], { task: o.task, what: o.what, model: o.model, effort: o.effort, require: o.require, run: !!o.run, timing: !!o.timing, env });
    case 'receipt': {
      const n = Number(o['run-number']);
      if (o['run-number'] === true || !Number.isSafeInteger(n) || n < 1) fail('receipt needs a positive --run-number');
      return receipt(need(), o._[0], n, env);
    }
    case 'wait':
      if (o['run-number'] === true || o.seconds === true) fail('wait options need numeric values');
      return waitForRun(need(), o._[0], Number(o['run-number']), { seconds: Number(o.seconds ?? 300), env });
    case 'end': {
      if (!o.notes) fail('end needs --notes <file|->');
      const notes = JSON.parse(o.notes === '-' ? readFileSync(0, 'utf8') : readFileSync(o.notes, 'utf8'));
      const n = o['run-number'] === undefined ? undefined : Number(o['run-number']);
      if (o['run-number'] === true || (n !== undefined && (!Number.isSafeInteger(n) || n < 1))) fail('--run-number must be positive');
      return end(need(), o._[0], notes, now(), { env, n });
    }
    case 'kill': return kill(need(), o._[0], o.why, now(), env);
    case 'live': return live(need(), env, o.tag);
    case 'context': {
      const window = o.window === undefined ? undefined : Number(o.window);
      if (o.window === true || (window !== undefined && (!Number.isSafeInteger(window) || window < 1))) {
        fail('--window needs a positive token count');
      }
      return contextBudget(env, window);
    }
    case 'status': return status(load(need()));
    case 'digest': return digest(need());
    default: fail(`unknown command "${cmd ?? ''}"; see the header of state.mjs`);
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try {
    const out = await main(process.argv.slice(2));
    console.log(typeof out === 'string' ? out : JSON.stringify(out, null, 2));
    // wait: 3 while the run is open, so `until S wait ...; do [ $? -eq 3 ] || break; done` waits past 600s; 4 for a stalled session.
    if (out?.waiting) process.exitCode = out.liveness === 'idle' ? 4 : 3;
  } catch (e) {
    if (!(e instanceof StateError)) throw e;
    console.error(JSON.stringify({ error: 'conductor', message: e.message }));
    process.exit(1);
  }
}
