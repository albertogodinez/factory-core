// candidates.mjs: the handoff from a downstream session to the source repo that owns a lesson.
// lessons.mjs is the CLI; these are its candidate and queue commands.
//
// A candidate is one JSON file at <home>/candidates/<core|org|repo>/<ts>-<slug>.json, machine-local and
// untracked. A repo candidate is a lesson for the repo the session ran in; its `repo` field (that repo's
// main checkout) owns it, and a triage session there lands it. It points at evidence; it never carries pasted transcript content. Its kind sets the
// lane: a fact is wrong today, so it launches a session in the source repo now; a pattern or a
// harness lesson waits in the queue for triage, which batches it with its family. The queue is the
// files still in the folder; triage moves each one to done/ when it lands or is dropped.
import { readFileSync, readdirSync, existsSync, mkdirSync, writeFileSync, copyFileSync, renameSync, statSync, rmSync } from 'node:fs';
import { join, basename, dirname } from 'node:path';
import { spawnSync } from 'node:child_process';
import { LandingError, slugify } from './landing.mjs';

export const KINDS = ['fact', 'pattern', 'harness'];
export const SCOPES = ['core', 'org', 'repo'];
export const DONE_DAYS = 90;
const EVIDENCE_KEYS = ['transcript', 'grep', 'pr', 'thread', 'commit', 'file', 'line', 'url', 'note'];
const DAY = 86400000;

// The lane comes from the kind, in code. --now / --queue override it for a one-off.
export function laneOf(kind, { now, queue } = {}) {
  if (now && queue) throw new LandingError('usage', '--now and --queue are exclusive');
  if (now) return 'now';
  if (queue) return 'queue';
  return kind === 'fact' ? 'now' : 'queue';
}

// Evidence is pointers: short strings under known keys. A pasted transcript fails here.
export function checkEvidence(list) {
  if (!Array.isArray(list)) return 'evidence must be a JSON array of objects';
  for (const [i, e] of list.entries()) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) return `evidence[${i}] must be an object`;
    for (const [k, v] of Object.entries(e)) {
      if (!EVIDENCE_KEYS.includes(k)) return `evidence[${i}].${k}: use one of ${EVIDENCE_KEYS.join(', ')}`;
      if (typeof v !== 'string' && typeof v !== 'number') return `evidence[${i}].${k} must be a string or number`;
      if (String(v).length > 300 || /\n/.test(String(v))) return `evidence[${i}].${k} is a pointer, not content: one line, at most 300 chars`;
    }
  }
  return null;
}

const dirOf = (home, scope) => join(home, 'candidates', scope);
const stamp = (t) => new Date(t).toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

export function writeCandidate({ home, kind, scope, skill, summary, evidence = [], draft, fixedWhen, from = {}, repo, slug, now: nowFlag, queue, at = Date.now() }) {
  if (!KINDS.includes(kind)) throw new LandingError('usage', `--kind must be ${KINDS.join(', ')}`);
  if (!SCOPES.includes(scope)) throw new LandingError('usage', `--scope must be ${SCOPES.join(', ')}`);
  if (scope === 'repo' && !repo) throw new LandingError('usage', 'a repo candidate needs the repo that owns it (run it inside that repo)');
  if (!summary) throw new LandingError('usage', '--summary is required');
  const problem = checkEvidence(evidence);
  if (problem) throw new LandingError('bad-evidence', problem);
  if (fixedWhen !== undefined && (!fixedWhen || typeof fixedWhen !== 'object' || typeof fixedWhen.metric !== 'string')) throw new LandingError('usage', '--fixed-when must be a JSON object with a "metric"');
  const lane = laneOf(kind, { now: nowFlag, queue });
  const name = `${stamp(at)}-${slugify(slug || summary) || 'lesson'}`;
  const dir = dirOf(home, scope);
  mkdirSync(dir, { recursive: true });
  let draftRel;
  if (draft) {
    if (!existsSync(draft)) throw new LandingError('usage', `--draft ${draft} does not exist`);
    copyFileSync(draft, join(dir, `${name}.patch`));
    draftRel = `candidates/${scope}/${name}.patch`;
  }
  const candidate = { kind, scope, ...(scope === 'repo' ? { repo } : {}), ...(skill ? { skill } : {}), summary, evidence, ...(draftRel ? { draft: draftRel } : {}),
    ...(fixedWhen ? { fixedWhen } : {}), from, lane, at: new Date(at).toISOString() };
  const file = join(dir, `${name}.json`);
  writeFileSync(file, JSON.stringify(candidate, null, 2) + '\n');
  return { file, lane, candidate };
}

// The queue: candidates not yet done, oldest first, optionally for one scope (and, for repo, one repo).
export function queue(home, scope, at = Date.now(), repo) {
  const out = [];
  for (const s of scope ? [scope] : SCOPES) {
    let names = [];
    try { names = readdirSync(dirOf(home, s)); } catch { continue; }
    for (const n of names.filter((x) => x.endsWith('.json')).sort()) {
      const file = join(dirOf(home, s), n);
      let c;
      try { c = JSON.parse(readFileSync(file, 'utf8')); } catch { continue; }
      if (repo && c.repo !== repo) continue;
      out.push({ file, ...c, ageDays: Math.floor((at - (Date.parse(c.at) || at)) / DAY) });
    }
  }
  return out.sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

// Triage moves a candidate (and its draft) to done/ with what happened to it, and prunes done/. A landed
// one records the commit that carried it, so the report can split sessions by revision.
export function markDone(home, file, outcome, at = Date.now(), commit) {
  if (!existsSync(file)) throw new LandingError('usage', `${file} is not a queued candidate`);
  const c = JSON.parse(readFileSync(file, 'utf8'));
  const done = join(dirname(file), 'done');
  mkdirSync(done, { recursive: true });
  const target = join(done, basename(file));
  writeFileSync(target, JSON.stringify({ ...c, done: { outcome, at: new Date(at).toISOString(), ...(commit ? { commit } : {}) } }, null, 2) + '\n');
  rmSync(file);
  const patch = file.replace(/\.json$/, '.patch');
  if (existsSync(patch)) renameSync(patch, join(done, basename(patch)));
  prune(done, at);
  return { done: target, outcome };
}
export function prune(done, at = Date.now()) {
  let removed = 0;
  try {
    for (const n of readdirSync(done)) {
      const p = join(done, n);
      if (at - statSync(p).mtimeMs > DONE_DAYS * DAY) { rmSync(p, { force: true }); removed++; }
    }
  } catch {}
  return removed;
}

// The repos with repo candidates queued, for the status hook and the schedule.
export function repoOwners(home) {
  return [...new Set(queue(home, 'repo').map((c) => c.repo).filter(Boolean))].sort();
}

// The source repo a scope's lessons land in: the home repo when the machine names one (sources.home:
// core and org skills are edited there, whatever repo they are copied from), else core's bundle repo,
// or the first other repo holding bundles. A repo lesson lands in its own repo, which the candidate names.
export function sourceRepo(scope, sources) {
  const rootOf = (d) => {
    if (!d || !existsSync(d)) return null;
    const r = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: d, encoding: 'utf8' });
    if (r.status !== 0) return null;
    const c = r.stdout.trim();
    return basename(c) === '.git' ? dirname(c) : c;
  };
  if (sources?.home && (scope === 'core' || scope === 'org')) return rootOf(sources.home);
  const core = rootOf(sources?.core);
  if (scope === 'core') return core;
  for (const [b, d] of Object.entries(sources || {})) {
    if (b === 'core' || b === 'home') continue;
    const r = rootOf(d);
    if (r && r !== core) return r;
  }
  return null;
}

// The agent CLIs a launcher can start, and how each is told to run a skill. adapters.agentCLI (repo or
// machine config) names one; the machine config's `agents` map adds one or overrides a built-in.
// {skill} is the skill's name, {skillPath} its SKILL.md, {target} what it runs on, and {forTarget}
// " for <target>" or nothing.
export const AGENT_CLIS = {
  claude: { bin: 'claude', skill: '/{skill} {target}' },
  codex: { bin: 'codex', skill: 'Read {skillPath} and follow it{forTarget}.' },
};
const BY_PATH = 'Read {skillPath} and follow it{forTarget}.';

// The arguments that start an agent with no MCP servers, for a session that needs none (scheduled
// triage): every server's tool list costs context on every turn, and a session can't load one later,
// so a run that needs an outside system uses its CLI instead. Claude: an empty strict config, which
// drops the claude.ai connectors too. Codex merges -c tables instead of replacing them, so each server
// config.toml defines is turned off by name; a plugin's server isn't in config.toml, and naming one
// breaks the config, so those stay. Any other agent: none.
export function noMcpArgs(agent = {}, { codexHome = process.env.CODEX_HOME || join(process.env.HOME || '', '.codex') } = {}) {
  if (agent.bin === 'claude') return ['--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}'];
  if (agent.bin !== 'codex') return [];
  let toml = ''; try { toml = readFileSync(join(codexHome, 'config.toml'), 'utf8'); } catch {}
  const names = new Set();
  for (const m of toml.matchAll(/^\s*\[mcp_servers\.("[^"]+"|[A-Za-z0-9_-]+)\]\s*$/gm)) names.add(m[1]);
  return [...names].flatMap((n) => ['-c', `mcp_servers.${n}.enabled=false`]);
}

// The agent a session runs in, from the marker each one leaves in its commands' environment.
export function sessionAgent(env = process.env) {
  if (env.CLAUDECODE) return 'claude';
  if (env.CODEX_THREAD_ID) return 'codex';
  return null;
}

// Which agent a launch opens, first match wins: the repo's adapters.agentCLI, the agent of the session
// doing the handoff, the machine's adapters.agentCLI, then claude. A scheduled job has no session, so
// it lands on the machine's.
export function pickAgent(machine = {}, { repoAdapters = {}, env = {} } = {}) {
  const from = repoAdapters?.agentCLI ? 'repo' : sessionAgent(env) ? 'session' : machine?.adapters?.agentCLI ? 'machine' : 'default';
  const name = { repo: repoAdapters?.agentCLI, session: sessionAgent(env), machine: machine?.adapters?.agentCLI, default: 'claude' }[from];
  const a = { ...AGENT_CLIS, ...(machine?.agents || {}) }[name];
  return { name, bin: a?.bin || name, skill: a?.skill || BY_PATH, from, configured: from !== 'default' };
}

// The prompt that starts triage in the source repo, in the agent's own way of running a skill. A skill
// the repo doesn't install (a bundle repo, where core isn't installed) can only be reached by path.
export function triagePrompt(repo, target, sources = {}, agent = AGENT_CLIS.claude) {
  const installed = join(repo, '.agents', 'skills', 'factory-triage', 'SKILL.md');
  const bundled = sources.core && join(sources.core, 'factory-triage', 'SKILL.md');
  const path = existsSync(installed) ? installed : (bundled && existsSync(bundled) ? bundled : null);
  let t = path === installed ? agent.skill : path ? BY_PATH : agent.skill;
  if (!path && t.includes('{skillPath}')) t = 'Use the {skill} skill{forTarget}.';
  return t.replaceAll('{skill}', 'factory-triage').replaceAll('{skillPath}', path || '').replaceAll('{target}', target || '')
    .replaceAll('{forTarget}', target ? ` for ${target}` : '').trim();
}

export const sh = (s) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${String(s).replace(/'/g, `'\\''`)}'`);

// Which launcher: the repo's adapters.sessionLauncher when its config sets one (null turns it off),
// else the machine's (~/.agents/factory/config.json), since what's installed is a fact of the machine.
export function pickLauncher(repoAdapters = {}, machine = {}) {
  if (repoAdapters && Object.hasOwn(repoAdapters, 'sessionLauncher')) return repoAdapters.sessionLauncher || null;
  return machine?.adapters?.sessionLauncher || null;
}

// How to start the source repo's session: the launcher's argv, read from the first of `skillsDirs`
// holding <launcher>/launcher.json (the repo's installed skills, then the launchers bundle itself, so
// no repo has to install it), else a command for the user to run (with ! in their own session).
// An argv element "{place}" expands to the arguments the launcher's `place` script prints for the
// repo (a JSON array, such as the label that shows the session in a terminal app), or to nothing.
function placeFor(dir, script, repo, parent) {
  if (!script) return [];
  const args = parent ? ['--parent', parent] : [];
  const r = spawnSync(process.execPath, [join(dir, script), '--repo', repo, ...args], { encoding: 'utf8', timeout: 10000 });
  try { const a = JSON.parse(r.stdout); return Array.isArray(a) ? a.map(String) : []; } catch { return []; }
}

// An element that is exactly `{tag}` expands to the file's `"tag"` array with `{tag}` replaced by the tag
// the caller gives, or to nothing: that marks the session so `liveTags` can tell it is still open.
function readLauncher(launcher, skillsDirs) {
  const files = skillsDirs.filter(Boolean).map((d) => join(d, launcher, 'launcher.json'));
  for (const f of files) { try { return { spec: JSON.parse(readFileSync(f, 'utf8')), f, files }; } catch {} }
  return { files };
}

// An element that is exactly `{name}` expands to the file's `"name"` array with `{what}` replaced by the few
// words the caller gave on what the session is doing ("fix page-view reset") and `{role}` by its role
// ("worker"), or to nothing when the caller gave no words. How a terminal app shows them is the launcher's.
// An element that is exactly `{agent}` expands to the agent CLI followed by `agentArgs` (noMcpArgs, say),
// behind `env K=V ...` when the caller gives `agentEnv` (a PATH with node on it, say).
export function launchFor({ launcher, skillsDir, skillsDirs = [skillsDir], repo, prompt, agent = AGENT_CLIS.claude, place = placeFor, parent, tag, title, role, what, agentArgs = [], agentEnv = {}, requireAgentArgs = false }) {
  const manualAgent = agentArgs.length ? [agent.bin, ...agentArgs, prompt].map(sh).join(' ')
    : agent.configured ? sh(agent.bin) : '<your agent CLI>';
  const manual = { via: 'print', command: `cd ${sh(repo)} && ${manualAgent}`, prompt };
  if (!launcher) return manual;
  const { spec, f, files } = readLauncher(launcher, skillsDirs);
  if (!spec) return { ...manual, note: `sessionLauncher is ${launcher}, but no valid launcher.json in ${files.join(', ')}` };
  if (!Array.isArray(spec.argv) || !spec.argv.length) return { ...manual, note: `${f} needs an "argv" array` };
  const wantsPlace = spec.argv.includes('{place}');
  if (requireAgentArgs && agentArgs.length && !spec.argv.includes('{agent}')) {
    return { ...manual, note: `${f} needs a standalone {agent} to apply session arguments` };
  }
  const placed = wantsPlace ? place(dirname(f), spec.place, repo, spec.placeParent === true ? parent : undefined) : [];
  const tagged = tag && Array.isArray(spec.tag) ? spec.tag.map((a) => String(a).replaceAll('{tag}', tag)) : [];
  const named = what && Array.isArray(spec.name) ? spec.name.map((a) => String(a).replaceAll('{what}', what).replaceAll('{role}', role || '')) : [];
  const envArgs = Object.keys(agentEnv).length ? ['env', ...Object.entries(agentEnv).map(([k, v]) => `${k}=${v}`)] : [];
  const argv = spec.argv.flatMap((a) => (a === '{place}' ? placed : a === '{tag}' ? tagged : a === '{name}' ? named : a === '{agent}' ? [...envArgs, agent.bin, ...agentArgs] : [String(a).replaceAll('{repo}', repo).replaceAll('{agent}', agent.bin).replaceAll('{prompt}', prompt)]));
  // A caller that runs the argv itself (a handoff) gets the command that names the tab, to run on the argv's stdout.
  const after = title && spec.after ? [process.execPath, join(dirname(f), spec.after), '--title', title] : null;
  return { via: launcher, argv, command: argv.map(sh).join(' '), prompt, ...(wantsPlace ? { placed: placed.length > 0 } : {}),
    ...(after ? { after: { argv: after, command: after.map(sh).join(' ') } } : {}) };
}

export function closeSession({ launcher, skillsDirs, tag }) {
  const { spec, f } = launcher ? readLauncher(launcher, skillsDirs) : {};
  if (!spec?.close) return null;
  const r = spawnSync(process.execPath, [join(dirname(f), spec.close), '--tag', tag], { encoding: 'utf8', timeout: 15000 });
  if (r.status !== 0) return 'unknown';
  const outcome = r.stdout.trim();
  return ['closed', 'absent', 'busy', 'unowned'].includes(outcome) ? outcome : 'unknown';
}

// The tags of sessions the launcher started that are still open: the JSON array its `"live"` script
// prints. null when the launcher can't say (no script, or it failed), so the caller falls back to time.
export function liveTags({ launcher, skillsDirs, tag }) {
  const { spec, f } = launcher ? readLauncher(launcher, skillsDirs) : {};
  if (!spec?.live) return null;
  const args = tag && spec.liveExact === true ? ['--tag', tag] : [];
  const r = spawnSync(process.execPath, [join(dirname(f), spec.live), ...args], { encoding: 'utf8', timeout: 15000 });
  if (r.status !== 0) return null;
  try {
    const a = JSON.parse(r.stdout);
    return Array.isArray(a) ? a.map(String).filter((t) => !tag || t === tag) : null;
  } catch { return null; }
}

// One session's status in the terminal app (working, blocked, idle, done, error): the `"live"` script run with
// `--tag <tag> --status` prints {"status": ...} when the file sets "liveStatus": true. null when it can't say.
export function sessionStatus({ launcher, skillsDirs, tag }) {
  const { spec, f } = launcher ? readLauncher(launcher, skillsDirs) : {};
  if (!spec?.live || spec.liveStatus !== true || !tag) return null;
  const r = spawnSync(process.execPath, [join(dirname(f), spec.live), '--tag', tag, '--status'], { encoding: 'utf8', timeout: 15000 });
  if (r.status !== 0) return null;
  try { const s = JSON.parse(r.stdout)?.status; return typeof s === 'string' ? s : null; } catch { return null; }
}

// After a launch, the file's `"after"` script gets the launch's stdout (hc prints the new terminal's
// address) and a title for it: `node <script> --title <title>` with the output on stdin. That is how a
// terminal app's tab gets a name instead of a number. Best effort: a note, never a failed launch.
export function afterLaunch({ launcher, skillsDirs, output, title }) {
  const { spec, f } = launcher ? readLauncher(launcher, skillsDirs) : {};
  if (!spec?.after || !title) return null;
  const r = spawnSync(process.execPath, [join(dirname(f), spec.after), '--title', title], { input: output || '', encoding: 'utf8', timeout: 40000 });
  return r.status === 0 ? null : `titling the session failed: ${(r.stderr || r.error?.message || `exit ${r.status}`).trim().split('\n')[0]}`;
}
