import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { git, makeRepo } from '../../../../tests/fixtures/make.mjs';
import { init, load, set, start, end, kill, status, digest, launch, live, waitForRun, describe, phasePrompt, main, StateError } from './state.mjs';

// A worktree with the factory skills installed, as `factory link` leaves it.
const linkSkills = (worktree) => {
  mkdirSync(join(worktree, '.agents', 'skills', 'factory-conductor'), { recursive: true });
  writeFileSync(join(worktree, '.agents', 'skills', 'factory-conductor', 'SKILL.md'), '');
};

// Most state-machine tests exercise established tickets that can start work directly.
const fixture = ({ legacy = true } = {}) => {
  const root = mkdtempSync(join(tmpdir(), 'factory-conductor-test-'));
  const worktree = join(root, 'wt');
  mkdirSync(worktree);
  linkSkills(worktree);
  const home = join(root, 'home');
  mkdirSync(home);
  const r = init({ worktree, ticket: 'PROJ-1', stateRoot: join(root, 'state', 'PROJ-1-thing') });
  if (legacy) {
    delete r.state.intake;
    writeFileSync(r.file, JSON.stringify(r.state));
  }
  return { root, worktree, file: r.file, env: { FACTORY_HOME: home }, dispose: () => rmSync(root, { recursive: true, force: true }) };
};

test('init writes a valid state under <stateRoot>/conductor and is idempotent', () => {
  const f = fixture({ legacy: false }); try {
    assert.ok(f.file.endsWith(join('PROJ-1-thing', 'conductor', 'state.json')));
    const s = load(f.file);
    assert.match(s.slug, /^PROJ-1-thing-[0-9a-f]{8}$/);
    assert.equal(s.phase, null);
    assert.equal(s.intake, null);
    assert.equal(init({ worktree: f.worktree, ticket: 'PROJ-1', stateRoot: join(f.root, 'state', 'PROJ-1-thing') }).existed, true);
  } finally { f.dispose(); }
});

test('init refuses a worktree whose state holds another ticket', () => {
  const f = fixture(); try {
    assert.throws(() => init({ worktree: f.worktree, ticket: 'PROJ-2', stateRoot: join(f.root, 'state', 'PROJ-1-thing') }), /holds PROJ-1, not PROJ-2/);
  } finally { f.dispose(); }
});

test('two state roots with the same basename get different session tags', () => {
  const f = fixture(); try {
    const a = init({ worktree: f.worktree, ticket: 'A-1', stateRoot: join(f.root, 'repo-a', 'main') });
    const b = init({ worktree: f.worktree, ticket: 'B-1', stateRoot: join(f.root, 'repo-b', 'main') });
    assert.notEqual(start(a.file, 'intake').tag, start(b.file, 'intake').tag);
  } finally { f.dispose(); }
});

test('a phase run hands over only through its notes', () => {
  const f = fixture(); try {
    const r = start(f.file, 'work', '2026-01-01T00:00:00.000Z');
    assert.deepEqual([r.n, r.tag, r.title], [1, `conductor:${load(f.file).slug}:work:1`, 'PROJ-1 · work']);
    assert.throws(() => start(f.file, 'review'), /work is still running/);
    const out = end(f.file, 'work', { phase: 'work', outcome: 'pass', live: 'skipped: 4: no UI', metrics: { turns: 40, peak_ctx: 120000 },
      handoff: { head_sha: 'abcdef0123', test_cmd: 'npm test', findings: [{ id: 'F1', summary: 'x', status: 'open' }] } }, '2026-01-01T00:10:00.000Z');
    assert.equal(out.n, 1);
    const s = load(f.file);
    assert.equal(s.phase, null);
    assert.equal(s.head_sha, 'abcdef0123');
    assert.equal(s.phases.work.runs[0].wall_ms, 600000);
    assert.ok(existsSync(s.phases.work.runs[0].notes));
    assert.match(status(s), /findings=1 open\/1 done=work/);
  } finally { f.dispose(); }
});

test('later rounds merge findings by id and number their tabs', () => {
  const f = fixture(); try {
    set(f.file, ['automation.review=true']);
    start(f.file, 'review'); end(f.file, 'review', { phase: 'review', outcome: 'pass', handoff: { findings: [{ id: 'F1', summary: 'a', status: 'open' }, { id: 'F2', summary: 'b', status: 'open' }] } });
    const r2 = start(f.file, 'review');
    assert.equal(r2.title, 'PROJ-1 · review 2');
    end(f.file, 'review', { phase: 'review', outcome: 'pass', handoff: { findings: [{ id: 'F1', summary: 'a', status: 'fixed' }] } });
    assert.deepEqual(load(f.file).findings.map((x) => `${x.id}:${x.status}`), ['F1:fixed', 'F2:open']);
  } finally { f.dispose(); }
});

test('a run is named only by the words the conductor gives (--what); without them it keeps the default', () => {
  assert.equal(describe('  fix   page-view reset '), 'fix page-view reset');
  assert.equal(describe(''), null);
  assert.equal(describe(undefined), null);
  const f = fixture(); try {
    set(f.file, ['automation.ci_monitor=true']);
    const r = start(f.file, 'ci-monitor', undefined, { what: 'CI on #1029' });
    assert.deepEqual([r.role, r.what, r.title], ['monitor', 'CI on #1029', 'CI on #1029']);
    assert.equal(load(f.file).phases['ci-monitor'].runs[0].what, 'CI on #1029');
    end(f.file, 'ci-monitor', { phase: 'ci-monitor', outcome: 'pass' });
    const d = start(f.file, 'ci-monitor');
    assert.deepEqual([d.what, d.title], [null, 'PROJ-1 · ci-monitor 2']);
    assert.equal(load(f.file).phases['ci-monitor'].runs[1].what, undefined);
  } finally { f.dispose(); }
});

test('invalid notes, a blocked phase without a question, and wrong-phase notes are refused', () => {
  const f = fixture(); try {
    start(f.file, 'deploy');
    assert.throws(() => end(f.file, 'deploy', { phase: 'deploy', outcome: 'done' }), StateError);
    assert.throws(() => end(f.file, 'deploy', { phase: 'deploy', outcome: 'pass', extra: 1 }), /unknown property/);
    assert.throws(() => end(f.file, 'deploy', { phase: 'deploy', outcome: 'blocked' }), /names its question/);
    assert.throws(() => end(f.file, 'deploy', { phase: 'work', outcome: 'pass' }), /not deploy/);
    end(f.file, 'deploy', { phase: 'deploy', outcome: 'blocked', question: 'stack on the open PR?' });
    assert.match(status(load(f.file)), /BLOCKED\(deploy\): stack on the open PR\?/);
  } finally { f.dispose(); }
});

test('kill records the reason as friction, so reflect sees the failed run', () => {
  const f = fixture(); try {
    set(f.file, ['automation.ci_monitor=true']);
    start(f.file, 'ci-monitor');
    assert.throws(() => kill(f.file, 'ci-monitor'), /needs --why/);
    kill(f.file, 'ci-monitor', 'looped on the same red check');
    const d = digest(f.file);
    assert.deepEqual(d.phases['ci-monitor'].outcomes, ['killed']);
    assert.deepEqual(d.runs[0].notes.friction, ['looped on the same red check']);
  } finally { f.dispose(); }
});

test('digest totals metrics per phase', () => {
  const f = fixture(); try {
    set(f.file, ['automation.review=true']);
    for (const [t, p] of [[10, 50000], [5, 90000]]) { start(f.file, 'review'); end(f.file, 'review', { phase: 'review', outcome: 'pass', metrics: { turns: t, peak_ctx: p, rounds: 1 } }); }
    const d = digest(f.file).phases.review;
    assert.deepEqual([d.runs, d.turns, d.peak_ctx, d.rounds], [2, 15, 90000, 2]);
    assert.equal(d.measured, 0);
  } finally { f.dispose(); }
});

// A Claude Code session log for the run, as the harness writes it: one line per content block.
function sessionLog(root, id, startedAt, model = 'claude-haiku-5-5') {
  const dir = join(root, 'claude', 'projects', '-wt');
  mkdirSync(dir, { recursive: true });
  const t = (s) => new Date(Date.parse(startedAt) + s * 1000).toISOString();
  const a = (s, mid, u) => JSON.stringify({ type: 'assistant', timestamp: t(s), message: { id: mid, model, usage: u, content: [] } });
  const u1 = { input_tokens: 10, cache_read_input_tokens: 80000, cache_creation_input_tokens: 5000, output_tokens: 300 };
  const u2 = { input_tokens: 5, cache_read_input_tokens: 90000, cache_creation_input_tokens: 0, output_tokens: 200 };
  writeFileSync(join(dir, `${id}.jsonl`), [a(5, 'm1', u1), a(5, 'm1', u1),
    JSON.stringify({ type: 'user', timestamp: t(20), message: { content: [{ type: 'tool_result' }] } }), a(26, 'm2', u2)].join('\n') + '\n');
  return { CLAUDE_CODE_SESSION_ID: id, CLAUDE_CONFIG_DIR: join(root, 'claude') };
}

test('end measures the run from its session log, over the phase\'s own count', () => {
  const f = fixture(); try {
    set(f.file, ['automation.ci_monitor=true']);
    const r = start(f.file, 'ci-monitor', '2026-01-01T00:00:00.000Z');
    const env = sessionLog(f.root, 'SID', '2026-01-01T00:00:01.000Z');
    end(f.file, 'ci-monitor', { phase: 'ci-monitor', outcome: 'pass', metrics: { turns: 99, peak_ctx: 0, user_interventions: 1 } }, '2026-01-01T00:05:00.000Z', { env });
    const run = load(f.file).phases['ci-monitor'].runs[r.n - 1];
    assert.equal(run.model, 'claude-haiku-5-5');
    const m = JSON.parse(readFileSync(run.notes, 'utf8')).metrics;
    assert.deepEqual([m.source, m.turns, m.peak_ctx, m.user_interventions, m.model_ms], ['measured', 2, 90005, 1, 6000]);
    assert.deepEqual(m.tokens, { input: 15, cache_read: 170000, cache_write: 5000, output: 500 });
    const d = digest(f.file).phases['ci-monitor'];
    assert.equal(d.measured, 1);
    assert.deepEqual(d.by_model['claude-haiku-5-5'], { runs: 1, wall_ms: 300000, model_ms: 6000, turns: 2, tokens: m.tokens });
  } finally { f.dispose(); }
});

test('a run with no session log of its own keeps its self-report, marked as such; kill measures nothing', () => {
  const f = fixture(); try {
    start(f.file, 'work', '2026-01-01T00:00:00.000Z');
    const env = sessionLog(f.root, 'OLD', '2025-12-31T20:00:00.000Z'); // started hours before the run: not this run's
    end(f.file, 'work', { phase: 'work', outcome: 'pass', live: 'skipped: 4: no UI', metrics: { turns: 7, source: 'measured' } }, '2026-01-01T00:10:00.000Z', { env });
    const run = load(f.file).phases.work.runs[0];
    assert.equal(run.model, undefined);
    assert.deepEqual(JSON.parse(readFileSync(run.notes, 'utf8')).metrics, { turns: 7, source: 'self' });
    start(f.file, 'work');
    kill(f.file, 'work', 'looping');
    assert.equal(JSON.parse(readFileSync(load(f.file).phases.work.runs[1].notes, 'utf8')).metrics, undefined);
  } finally { f.dispose(); }
});

test('a stacked PR records its base and the status line names the parent', () => {
  const f = fixture(); try {
    assert.equal(load(f.file).base, null);
    set(f.file, ['trunk=main', 'base=feat/PROJ-0-parent', 'pr=12']);
    assert.match(status(load(f.file)), /pr=12 stacked-on=feat\/PROJ-0-parent/);
    set(f.file, ['base=main']);
    assert.doesNotMatch(status(load(f.file)), /stacked-on/, 'a PR on trunk is not stacked');
  } finally { f.dispose(); }
});

test('deploy hands over the PR\'s base through its notes', () => {
  const f = fixture(); try {
    start(f.file, 'deploy');
    end(f.file, 'deploy', { phase: 'deploy', outcome: 'pass', handoff: { pr: 12, base: 'feat/PROJ-0-parent', ci: 'pending' } });
    assert.equal(load(f.file).base, 'feat/PROJ-0-parent');
  } finally { f.dispose(); }
});

test('intake hands over the feature map entry, and every later prompt names it', () => {
  const f = fixture(); try {
    assert.doesNotMatch(phasePrompt(load(f.file), 'work', f.file, 1).prompt, /Feature map entry/);
    start(f.file, 'intake');
    const entry = '/state/feature-map/app/features/compare.md';
    end(f.file, 'intake', { phase: 'intake', outcome: 'pass', handoff: { plan: 'plans/p.md', feature_entry: entry } });
    const s = load(f.file);
    assert.equal(s.feature_entry, entry);
    assert.match(phasePrompt(s, 'work', f.file, 2, 'fix F1').prompt, /Phase run: 2\. Feature map entry: \/state\/feature-map\/app\/features\/compare\.md\. Task: fix F1$/);
  } finally { f.dispose(); }
});

test('set parses JSON values and the result must still be valid', () => {
  const f = fixture(); try {
    set(f.file, ['pr=42', 'ci=green']);
    assert.equal(load(f.file).pr, 42);
    assert.throws(() => set(f.file, ['ci=purple']), /invalid/);
  } finally { f.dispose(); }
});

test('a recipe phase prompt replaces the default one', () => {
  const f = fixture(); try {
    const s = load(f.file);
    assert.match(phasePrompt(s, 'work', f.file, 1).path, /factory-conductor[\\/]references[\\/]phases[\\/]work\.md$/);
    const dir = join(f.worktree, '.agents', 'skills', 'my-recipe', 'phases');
    mkdirSync(dir, { recursive: true }); writeFileSync(join(dir, 'work.md'), '# work');
    const p = phasePrompt({ ...s, recipe: 'my-recipe' }, 'work', f.file, 2, 'fix F1');
    assert.equal(p.path, join(dir, 'work.md'));
    assert.match(p.prompt, /Phase run: 2\. Task: fix F1$/);
  } finally { f.dispose(); }
});

test('launch refuses a worktree without the factory skills and names the link command; warns on missing node_modules', () => {
  const f = fixture(); try {
    const core = join(f.root, 'src', 'bundles', 'core');
    mkdirSync(join(f.root, 'src', 'bin'), { recursive: true });
    writeFileSync(join(f.root, 'src', 'bin', 'factory.mjs'), '');
    writeFileSync(join(f.env.FACTORY_HOME, 'installs.json'), JSON.stringify({ sources: { core } }));
    rmSync(join(f.worktree, '.agents'), { recursive: true });
    assert.throws(() => launch(f.file, 'work', { env: f.env }),
      (e) => e.message.includes(`link --to ${f.worktree}`) && e.message.includes(join(f.root, 'src', 'bin', 'factory.mjs')));
    assert.equal(load(f.file).phase, null, 'no run recorded');
    linkSkills(f.worktree);
    writeFileSync(join(f.worktree, 'package.json'), '{"dependencies":{"x":"1"}}');
    writeFileSync(join(f.worktree, 'package-lock.json'), '{}');
    assert.match(launch(f.file, 'work', { env: f.env }).warning, /no node_modules .*npm ci/);
  } finally { f.dispose(); }
});

test('with no launcher a phase runs as a subagent, with the prompt to give it', () => {
  const f = fixture(); try {
    const r = launch(f.file, 'intake', { env: f.env });
    assert.equal(r.via, 'subagent');
    assert.match(r.prompt, /phases[\\/]intake\.md/);
    assert.equal(load(f.file).phase, 'intake');
  } finally { f.dispose(); }
});

test('existing tickets default to work and deploy with review and monitoring independently opt-in', () => {
  const f = fixture(); try {
    const legacy = load(f.file);
    delete legacy.automation;
    writeFileSync(f.file, JSON.stringify(legacy));
    start(f.file, 'work');
    end(f.file, 'work', { phase: 'work', outcome: 'pass', live: 'skipped: 4: no UI' });
    assert.match(status(load(f.file)), /review=off ci-monitor=off/);
    assert.throws(() => launch(f.file, 'review', { env: f.env }), /review is opt-in/);
    start(f.file, 'deploy');
    end(f.file, 'deploy', { phase: 'deploy', outcome: 'pass', handoff: { pr: 42, ci: 'pending' } });
    assert.throws(() => launch(f.file, 'ci-monitor', { env: f.env }), /ci-monitor is opt-in/);
    assert.deepEqual(Object.keys(load(f.file).phases), ['work', 'deploy']);
    assert.equal(load(f.file).pr, 42);

    set(f.file, ['automation.ci_monitor=true']);
    assert.equal(launch(f.file, 'ci-monitor', { env: f.env }).phase, 'ci-monitor');
    end(f.file, 'ci-monitor', { phase: 'ci-monitor', outcome: 'pass' });
    assert.throws(() => start(f.file, 'review'), /review is opt-in/);
    set(f.file, ['automation.ci_monitor=false', 'automation.review=true']);
    assert.equal(launch(f.file, 'review', { env: f.env }).phase, 'review');
  } finally { f.dispose(); }
});

test('with a launcher, the session is tagged and titled for the phase', () => {
  const f = fixture(); try {
    const lp = join(f.root, 'launchers', 'fake-launcher');
    mkdirSync(lp, { recursive: true });
    writeFileSync(join(lp, 'launcher.json'), JSON.stringify({ argv: ['term', '{tag}', '--cwd', '{repo}', '{agent}', '{prompt}'], tag: ['--label', 't={tag}'], after: 'after.mjs' }));
    writeFileSync(join(f.env.FACTORY_HOME, 'config.json'), JSON.stringify({ adapters: { sessionLauncher: 'fake-launcher', agentCLI: 'claude' } }));
    writeFileSync(join(f.env.FACTORY_HOME, 'installs.json'), JSON.stringify({ sources: { core: join(f.root, 'core') } }));
    const r = launch(f.file, 'work', { env: f.env });
    assert.equal(r.via, 'fake-launcher');
    assert.ok(r.command.includes(`t=conductor:${load(f.file).slug}:work:1`));
    assert.match(r.command, new RegExp(`--cwd ${f.worktree.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));
    assert.match(r.after, /--title 'PROJ-1 · work'/);
    end(f.file, 'work', { phase: 'work', outcome: 'pass', live: 'skipped: 4: no UI' });
    set(f.file, ['automation.review=true']);
    writeFileSync(join(lp, 'launcher.json'), JSON.stringify({ argv: ['term', '{name}', '{prompt}'], name: ['--label', 'role={role}', '--label', 'what={what}'] }));
    assert.ok(!launch(f.file, 'review', { task: 'a long task the conductor wrote', env: f.env }).command.includes('--label'), 'no --what: no name labels');
    end(f.file, 'review', { phase: 'review', outcome: 'pass' });
    const n = launch(f.file, 'deploy', { what: 'open the PR', env: f.env });
    assert.ok(n.command.includes("--label role=deploy --label 'what=open the PR'"), n.command);
  } finally { f.dispose(); }
});

test('a linked worktree without its own project.json keeps the main checkout\'s sessionLauncher: null', () => {
  const f = fixture(); try {
    const lp = join(f.root, 'launchers', 'fake-launcher');
    mkdirSync(lp, { recursive: true });
    writeFileSync(join(lp, 'launcher.json'), JSON.stringify({ argv: ['term', '{prompt}'] }));
    writeFileSync(join(f.env.FACTORY_HOME, 'config.json'), JSON.stringify({ adapters: { sessionLauncher: 'fake-launcher' } }));
    writeFileSync(join(f.env.FACTORY_HOME, 'installs.json'), JSON.stringify({ sources: { core: join(f.root, 'core') } }));
    const main = makeRepo(join(f.root, 'proj'));
    mkdirSync(join(main, '.agents', 'factory-metadata'), { recursive: true });
    writeFileSync(join(main, '.agents', 'factory-metadata', 'project.json'), JSON.stringify({
      version: 1, adapters: { sessionLauncher: null, conductor: { review: true } },
    }));
    const wt = join(f.root, 'proj-wt');
    git(main, 'worktree', 'add', '-q', '-b', 'feat', wt);
    linkSkills(wt);
    const r = init({ worktree: wt, ticket: 'PROJ-9' });
    assert.deepEqual(r.state.automation, { review: true, ci_monitor: false });
    assert.equal(launch(r.file, 'intake', { env: f.env }).via, 'subagent');
  } finally { f.dispose(); }
});

test('the CLI reports a refused command as an error, not a crash', () => {
  const f = fixture(); try {
    assert.throws(() => main(['end', '--state', f.file, 'work']), /needs --notes/);
    assert.throws(() => main(['bogus']), /unknown command/);
    assert.throws(() => main(['context', '--window']), /positive token count/);
    assert.match(main(['status', '--state', f.file]), /^PROJ-1 phase=-/);
  } finally { f.dispose(); }
});

test('wait returns only the named run handoff, even after a retry starts', async () => {
  const f = fixture(); try {
    const first = start(f.file, 'work');
    const pending = waitForRun(f.file, 'work', first.n, { seconds: 2 });
    const ended = end(f.file, 'work', { phase: 'work', outcome: 'blocked', question: 'Which base?' });
    const second = start(f.file, 'work');
    assert.deepEqual(await pending, { phase: 'work', n: first.n, outcome: 'blocked', notes: ended.notes });
    assert.deepEqual(await waitForRun(f.file, 'work', second.n, { seconds: 1 }), {
      phase: 'work', n: second.n, waiting: true,
    });
  } finally { f.dispose(); }
});

test('launch timings are opt-in and exact liveness works with both launcher protocols', () => {
  const f = fixture(); try {
    const lp = join(f.worktree, '.agents', 'skills', 'fake-launcher');
    mkdirSync(lp, { recursive: true });
    const spec = {
      argv: [process.execPath, '-e', 'console.log("terminal")'],
      after: 'after.mjs',
      live: 'live.mjs',
      liveExact: true,
    };
    const configure = () => writeFileSync(join(lp, 'launcher.json'), JSON.stringify(spec));
    configure();
    writeFileSync(join(lp, 'after.mjs'), 'process.stdin.resume()');
    writeFileSync(join(f.env.FACTORY_HOME, 'config.json'), JSON.stringify({ adapters: { sessionLauncher: 'fake-launcher' } }));
    const plain = launch(f.file, 'work', { env: f.env });
    assert.equal(plain.timing_ms, undefined);
    end(f.file, 'work', { phase: 'work', outcome: 'pass', live: 'skipped: 4: no UI' });
    const r = launch(f.file, 'work', { run: true, timing: true, env: f.env });
    assert.equal(r.opened, true);
    assert.deepEqual(Object.keys(r.timing_ms), ['prepare', 'process_start', 'tab_registration']);
    assert.ok(Object.values(r.timing_ms).every((v) => Number.isInteger(v) && v >= 0));
    writeFileSync(join(lp, 'live.mjs'),
      'if (process.argv[2] === "--tag") console.log(JSON.stringify([process.argv[3]]))');
    assert.throws(() => live(f.file, f.env, 'other:work:1'), /for this ticket/);
    assert.deepEqual(live(f.file, f.env, r.tag), [r.tag]);
    delete spec.liveExact;
    configure();
    writeFileSync(join(lp, 'live.mjs'),
      `if (process.argv.length === 2) console.log(JSON.stringify(${JSON.stringify([plain.tag, r.tag])}))`);
    assert.deepEqual(live(f.file, f.env, r.tag), [r.tag]);
  } finally { f.dispose(); }
});

test('a plan-first run starts without a ticket, named after its plan, and intake files the ticket', () => {
  const root = mkdtempSync(join(tmpdir(), 'factory-conductor-plan-'));
  try {
    const worktree = join(root, 'wt'); mkdirSync(worktree);
    const stateRoot = join(root, 'state', 'feat-x');
    assert.throws(() => init({ worktree, stateRoot }), /--ticket or --plan/);
    const { file } = init({ worktree, plan: 'plans/feat-clickstream.md', stateRoot });
    assert.equal(load(file).ticket, null);
    assert.equal(init({ worktree, plan: 'plans/feat-clickstream.md', stateRoot }).existed, true);
    assert.throws(() => init({ worktree, plan: 'plans/other.md', stateRoot }), /holds feat-clickstream/);
    const r = start(file, 'intake');
    assert.equal(r.title, 'feat-clickstream · intake');
    assert.match(status(load(file)), /^feat-clickstream phase=intake/);
    approve(file, root, proposal({ disposition: 'file' }));
    end(file, 'intake', { phase: 'intake', outcome: 'pass', handoff: { ticket: 'PROJ-9' } });
    assert.equal(load(file).ticket, 'PROJ-9');
    assert.equal(start(file, 'work').title, 'PROJ-9 · work');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

const proposal = (overrides = {}) => ({
  slice: 'Implement the remaining control', owner: 'UI team', overlap: 'PR 17 owns the earlier controls',
  disposition: 'reuse', evidence: ['src/control.js:42'], exclusions: ['Backfill is out of scope'], dependencies: [],
  ...overrides,
});

function approve(file, root, intake) {
  const log = join(root, 'decisions.tsv');
  set(file, [`intake=${JSON.stringify(intake)}`, `decisions=${log}`]);
  const revision = main(['intake-revision', '--state', file]);
  writeFileSync(log, `ts\tphase\tdecision\twhy\tevidence\tresult\n2026-01-01\tintake\tapprove-scope\tUser approved\t${revision}\tapproved\n`);
  return revision;
}

test('work start and launch preserve the exact blocked intake question, including on legacy runs', () => {
  for (const legacy of [true, false]) {
    const f = fixture({ legacy }); try {
      start(f.file, 'intake');
      end(f.file, 'intake', { phase: 'intake', outcome: 'blocked', question: 'Who owns this gap?' });
      const before = readFileSync(f.file, 'utf8');
      assert.throws(() => start(f.file, 'work'), /Who owns this gap\?/);
      assert.throws(() => launch(f.file, 'work', { env: f.env }), /Who owns this gap\?/);
      assert.equal(readFileSync(f.file, 'utf8'), before);
    } finally { f.dispose(); }
  }
});

test('approved filing can precede ready work and a changed owner invalidates approval', () => {
  const f = fixture({ legacy: false }); try {
    const call = (cmd, ...args) => main([cmd, '--state', f.file, ...args]);
    assert.throws(() => start(f.file, 'work'), /Complete intake/);
    start(f.file, 'intake');
    const intake = proposal({ dependencies: [{ item: 'Parent branch', owner: 'API team', evidence: 'PR 17', gate: 'work', status: 'pending' }] });
    set(f.file, [`intake=${JSON.stringify(intake)}`]);
    assert.throws(() => call('intake-check', 'filing'), /Approve this intake scope revision/);
    assert.throws(() => end(f.file, 'intake', { phase: 'intake', outcome: 'pass' }), /Approve this intake scope revision/);
    const revision = approve(f.file, f.root, intake);
    assert.equal(call('intake-check', 'filing').revision, revision);
    end(f.file, 'intake', { phase: 'intake', outcome: 'pass' });
    assert.throws(() => start(f.file, 'work'), /Pending prerequisite: Parent branch/);
    set(f.file, ['intake.dependencies.0.status=ready']);
    assert.equal(call('intake-revision'), revision);
    assert.equal(call('intake-check', 'work').revision, revision);
    set(f.file, ['plan=plans/other.md']);
    assert.throws(() => start(f.file, 'work'), /Approve this intake scope revision.*plan path plans\/other\.md, so edit the approved plan in place/);
    set(f.file, ['plan=null']);
    set(f.file, ['intake.owner=Platform team']);
    assert.notEqual(call('intake-revision'), revision);
    assert.throws(() => launch(f.file, 'work', { env: f.env }), /Approve this intake scope revision/);
  } finally { f.dispose(); }
});

test('intake holds filing for existing work and filing prerequisites', () => {
  const f = fixture({ legacy: false }); try {
    const check = () => main(['intake-check', '--state', f.file, 'filing']);
    approve(f.file, f.root, proposal({ disposition: 'existing-work' }));
    assert.throws(check, /routes this slice to existing-work/);
    approve(f.file, f.root, proposal({ dependencies: [{ item: 'Ownership decision', owner: 'API team', evidence: 'PR 32', gate: 'filing', status: 'pending' }] }));
    assert.throws(check, /Pending prerequisite: Ownership decision/);
  } finally { f.dispose(); }
});

test('an open row in the plan\'s decisions table holds filing until it is settled or marked unconfirmed', () => {
  const f = fixture({ legacy: false }); try {
    const plan = join(f.worktree, 'plan.md');
    const table = (status) => `# feat\n\n## Decisions to settle\n\n| Decision | Spec says | Assumption | Who confirms | If wrong | Status |\n|---|---|---|---|---|---|\n| Position base | 1-based | All days is 1 | Analytics owner | Shift by one | ${status} |\n\n## Manual Test Plan\n`;
    writeFileSync(plan, table('open'));
    set(f.file, [`plan=${plan}`]);
    approve(f.file, f.root, proposal({ disposition: 'file' }));
    assert.throws(() => main(['intake-check', '--state', f.file, 'filing']), /Open decision in the plan: Position base/);
    writeFileSync(plan, table('unconfirmed: Analytics owner'));
    assert.equal(main(['intake-check', '--state', f.file, 'filing']).action, 'reuse');
  } finally { f.dispose(); }
});

function testLauncher(f, spec) {
  const path = join(f.worktree, '.agents', 'skills', 'fake-launcher');
  mkdirSync(path, { recursive: true });
  writeFileSync(join(path, 'launcher.json'), JSON.stringify(spec));
  writeFileSync(join(f.env.FACTORY_HOME, 'config.json'), JSON.stringify({
    adapters: { agentCLI: 'claude', sessionLauncher: 'fake-launcher' },
  }));
  return path;
}

test('launch pins the selected harness and approval for intake, replacement and later phases', () => {
  const f = fixture(); try {
    testLauncher(f, { argv: ['term', '--cwd', '{repo}', '--', '{agent}', '{prompt}'] });
    set(f.file, ['session={"harness":"codex","approval":"auto-review"}']);
    const codexHome = join(f.root, 'codex');
    mkdirSync(codexHome);
    const entry = (slug, priority, visibility = 'list') => ({ slug, priority, visibility, supported_reasoning_levels: [{ effort: 'medium' }] });
    writeFileSync(join(codexHome, 'models_cache.json'), JSON.stringify({
      models: [entry('fallback', 3), entry('test-sol', 1), entry('hidden', 0, 'hide')],
    }));
    const env = { ...f.env, CODEX_HOME: codexHome, CLAUDECODE: '1' };
    const intake = launch(f.file, 'intake', { env });
    assert.match(intake.command, /-- env PATH=\S+ codex --approve-for-me /);
    assert.doesNotMatch(intake.command, /model_reasoning_effort|--model /);
    const replacement = launch(f.file, 'conductor', { env, task: 'Adopt the current phase' });
    assert.match(replacement.command, /codex --model test-sol -c 'model_reasoning_effort="medium"' --approve-for-me/);
    assert.equal(load(f.file).phase, 'intake');
    assert.deepEqual(load(f.file).phases.conductor.runs[0].settings, {
      harness: 'codex', approval: 'auto-review', model: 'test-sol', effort: 'medium',
    });
    end(f.file, 'intake', { phase: 'intake', outcome: 'pass' });
    const work = launch(f.file, 'work', { env, model: 'worker-small', effort: 'low' });
    assert.match(work.command, /codex --model worker-small -c 'model_reasoning_effort="low"' --approve-for-me/);
    end(f.file, 'work', { phase: 'work', outcome: 'pass', live: 'skipped: 4: no UI' });
    const deploy = launch(f.file, 'deploy', { env });
    assert.match(deploy.command, /-- env PATH=\S+ codex --approve-for-me /);
    assert.doesNotMatch(deploy.command, /--model /);
  } finally { f.dispose(); }
});

test('a launched session gets the worktree .nvmrc node first on its PATH, or launch says what to install', () => {
  const f = fixture(); try {
    testLauncher(f, { argv: ['term', '--', '{agent}', '{prompt}'] });
    const nvm = join(f.root, 'nvm');
    for (const v of ['v18.20.1', 'v18.9.0', 'v20.1.0']) mkdirSync(join(nvm, 'versions', 'node', v, 'bin'), { recursive: true });
    const env = { ...f.env, NVM_DIR: nvm, PATH: '/usr/bin:/bin' };
    writeFileSync(join(f.worktree, '.nvmrc'), 'v18\n');
    const r = launch(f.file, 'work', { env });
    assert.ok(r.command.includes(`-- env PATH=${join(nvm, 'versions', 'node', 'v18.20.1', 'bin')}:/usr/bin:/bin claude `), r.command);
    assert.match(r.prompt, /no `timeout`.*sed -i/);
    end(f.file, 'work', { phase: 'work', outcome: 'pass', live: 'skipped: 4: no UI' });
    writeFileSync(join(f.worktree, '.nvmrc'), '16');
    assert.throws(() => launch(f.file, 'deploy', { env }), /\.nvmrc wants node 16.*nvm install 16/);
    rmSync(join(f.worktree, '.nvmrc'));
    assert.ok(launch(f.file, 'deploy', { env }).command.includes(`env PATH=${dirname(process.execPath)}:/usr/bin:/bin `));
  } finally { f.dispose(); }
});

test('explicit approval survives the printable fallback and a launcher without an argv slot', () => {
  const f = fixture(); try {
    set(f.file, ['session={"harness":"codex","approval":"user"}']);
    testLauncher(f, { argv: ['term', 'agent={agent}', '{prompt}'] });
    const intake = launch(f.file, 'intake', { env: f.env });
    assert.equal(intake.via, 'manual');
    assert.match(intake.note, /standalone \{agent\}/);
    assert.match(intake.command, /codex --ask-for-approval on-request -c 'approvals_reviewer="user"'/);
  } finally { f.dispose(); }
});

test('Claude uses its own session arguments and a model selected for the account', () => {
  const f = fixture(); try {
    testLauncher(f, { argv: ['term', '--', '{agent}', '{prompt}'] });
    set(f.file, ['session={"harness":"claude","approval":"user"}']);
    assert.throws(() => launch(f.file, 'conductor', { env: f.env }), /highest available claude model/);
    assert.equal(load(f.file).phases.conductor, undefined);
    const r = launch(f.file, 'conductor', { env: f.env, model: 'claude-test' });
    assert.match(r.command, /claude --model claude-test --effort medium --permission-mode manual/);
  } finally { f.dispose(); }
});

test('a session receipt verifies effective model, effort and approval routing', () => {
  const f = fixture(); try {
    set(f.file, ['session={"harness":"codex","approval":"auto-review"}']);
    const r = launch(f.file, 'conductor', { model: 'test-sol', env: f.env });
    const cli = ['receipt', '--state', f.file, 'conductor', '--run-number', String(r.n)];
    assert.equal(main(cli, f.env).status, 'unverified');
    const codex = join(f.root, 'codex'), dir = join(codex, 'sessions', '2026', '11', '24');
    mkdirSync(dir, { recursive: true });
    const file = join(dir, 'rollout-test-abc.jsonl');
    const env = { ...f.env, CODEX_HOME: codex, CODEX_THREAD_ID: 'abc' };
    const context = (approvals_reviewer, timestamp = new Date().toISOString()) => JSON.stringify({
      type: 'turn_context', timestamp, payload: {
        model: 'test-sol', effort: 'medium', approval_policy: 'on-request', approvals_reviewer, sandbox_policy: { type: 'workspace-write' },
      },
    });
    writeFileSync(file, context('auto_review', '2000-01-01T00:00:00.000Z'));
    assert.equal(main(cli, env).status, 'unverified', 'an older parent session does not verify this run');
    writeFileSync(file, context('user'));
    assert.deepEqual(main(cli, env).mismatched, ['approval']);
    writeFileSync(file, context('auto_review'));
    assert.equal(main(cli, env).status, 'verified');
    assert.equal(load(f.file).phases.conductor.runs[0].receipt.status, 'verified');
  } finally { f.dispose(); }
});

test('wait distinguishes unknown from exit, then records only the missing handoff for the exact run', async () => {
  const f = fixture(); try {
    const path = testLauncher(f, { argv: ['term', '{agent}', '{prompt}'], live: 'live.mjs', liveExact: true, close: 'close.mjs' });
    const r = launch(f.file, 'work', { env: f.env });
    writeFileSync(join(path, 'close.mjs'), 'throw new Error("must never close without a handoff")');
    const liveScript = join(path, 'live.mjs');
    writeFileSync(liveScript, 'process.exit(1)');
    const wait = () => waitForRun(f.file, 'work', r.n, { env: f.env, seconds: 1 });
    assert.equal((await wait()).liveness, 'unknown');
    assert.equal(load(f.file).phase, 'work');
    writeFileSync(liveScript, 'console.log(JSON.stringify([process.argv[3]]))');
    assert.equal((await wait()).liveness, 'live');
    writeFileSync(liveScript, 'console.log("[]")');
    const missing = await wait();
    assert.equal(missing.outcome, 'killed');
    assert.equal(missing.missing_handoff, true);
    assert.equal(missing.cleanup, undefined);
    assert.match(readFileSync(missing.notes, 'utf8'), /Missing handoff/);
    const next = launch(f.file, 'work', { env: f.env });
    assert.throws(() => end(f.file, 'work', { phase: 'work', outcome: 'pass' }, undefined, { n: r.n }), /no open work run/);
    assert.equal((await wait()).n, r.n);
    assert.equal(load(f.file).phases.work.runs.at(-1).n, next.n);
    assert.equal(load(f.file).phase, 'work');
  } finally { f.dispose(); }
});

test('wait rechecks after an exit signal and sends cleanup only the handed-off tag', async () => {
  const f = fixture(); try {
    const path = testLauncher(f, { argv: ['term', '{agent}', '{prompt}'], live: 'live.mjs', liveExact: true, close: 'close.mjs' });
    const r = launch(f.file, 'work', { env: f.env });
    const closed = join(f.root, 'closed');
    const cli = new URL('./state.mjs', import.meta.url).pathname;
    const notes = join(f.root, 'handoff.json');
    writeFileSync(notes, JSON.stringify({ phase: 'work', outcome: 'pass', live: 'skipped: 4: no UI' }));
    writeFileSync(join(path, 'live.mjs'), `
      import { execFileSync } from 'node:child_process';
      execFileSync(process.execPath, ${JSON.stringify([cli, 'end', '--state', f.file, 'work', '--run-number', String(r.n), '--notes', notes])});
      console.log('[]');
    `);
    writeFileSync(join(path, 'close.mjs'), `
      import { writeFileSync } from 'node:fs';
      writeFileSync(${JSON.stringify(closed)}, process.argv[3]);
      console.log('closed');
    `);
    const result = await waitForRun(f.file, 'work', r.n, { env: f.env, seconds: 1 });
    assert.equal(result.outcome, 'pass');
    assert.equal(result.cleanup, 'closed');
    assert.equal(readFileSync(closed, 'utf8'), r.tag);
  } finally { f.dispose(); }
});

test('kill closes the killed run\'s owned session, and wait retries a busy close', async () => {
  const f = fixture(); try {
    const path = testLauncher(f, { argv: ['term', '{agent}', '{prompt}'], live: 'live.mjs', liveExact: true, close: 'close.mjs' });
    const r = launch(f.file, 'work', { env: f.env });
    const answer = join(f.root, 'answer');
    writeFileSync(answer, 'busy');
    writeFileSync(join(path, 'close.mjs'), `import { readFileSync } from 'node:fs'; console.log(readFileSync(${JSON.stringify(answer)}, 'utf8'))`);
    const killed = kill(f.file, 'work', 'looping on the same test', undefined, f.env);
    assert.equal(killed.cleanup, 'busy');
    setTimeout(() => writeFileSync(answer, 'closed'), 300);
    const waited = await waitForRun(f.file, 'work', r.n, { env: f.env, seconds: 3 });
    assert.deepEqual([waited.outcome, waited.cleanup], ['killed', 'closed']);
  } finally { f.dispose(); }
});

test('wait reports a session that went idle without ending its run at once, and exits 3 or 4 from the CLI', async () => {
  const f = fixture(); try {
    const path = testLauncher(f, { argv: ['term', '{agent}', '{prompt}'], live: 'live.mjs', liveExact: true, liveStatus: true });
    const r = launch(f.file, 'work', { env: f.env });
    const status = join(f.root, 'status');
    writeFileSync(status, 'working');
    writeFileSync(join(path, 'live.mjs'), `
      import { readFileSync } from 'node:fs';
      if (process.argv[4] === '--status') console.log(JSON.stringify({ status: readFileSync(${JSON.stringify(status)}, 'utf8') }));
      else console.log(JSON.stringify([process.argv[3]]));
    `);
    const wait = (seconds) => waitForRun(f.file, 'work', r.n, { env: f.env, seconds, checkMs: 200, graceMs: 0 });
    assert.deepEqual(await wait(1), { phase: 'work', n: r.n, waiting: true, liveness: 'live' });
    writeFileSync(status, 'done');
    const t0 = Date.now();
    assert.deepEqual(await wait(30), { phase: 'work', n: r.n, waiting: true, liveness: 'idle', status: 'done' });
    assert.ok(Date.now() - t0 < 5000, 'reported before the deadline');
    assert.equal(load(f.file).phase, 'work', 'reported, not recorded: the conductor reads the tab');
    const cli = new URL('./state.mjs', import.meta.url).pathname;
    const run = (seconds) => spawnSync(process.execPath, [cli, 'wait', '--state', f.file, 'work', '--run-number', String(r.n), '--seconds', String(seconds)],
      { env: { ...process.env, ...f.env }, encoding: 'utf8' });
    writeFileSync(status, 'working');
    assert.equal(run(1).status, 3);
    assert.match(run(601).stderr, /repeat wait while it exits 3/);
  } finally { f.dispose(); }
});

test('a Claude launch without --model names an inherited subagent model, and wait reports a settings mismatch', async () => {
  const f = fixture(); try {
    testLauncher(f, { argv: ['term', '--', '{agent}', '{prompt}'] });
    const env = { ...f.env, CLAUDE_CODE_SUBAGENT_MODEL: 'small' };
    const r = launch(f.file, 'work', { env });
    assert.match(r.warning, /CLAUDE_CODE_SUBAGENT_MODEL=small .*pass --model/);
    end(f.file, 'work', { phase: 'work', outcome: 'pass', live: 'skipped: 4: no UI' });
    const d = launch(f.file, 'deploy', { env, model: 'big' });
    assert.equal(d.warning, undefined);
    const s = load(f.file);
    s.phases.deploy.runs[0].receipt = { status: 'mismatch', mismatched: ['model'], effective: { harness: 'claude', model: 'small' } };
    writeFileSync(f.file, JSON.stringify(s));
    end(f.file, 'deploy', { phase: 'deploy', outcome: 'pass' });
    assert.deepEqual((await waitForRun(f.file, 'deploy', d.n, { env: f.env, seconds: 1 })).settings_mismatch,
      { model: { requested: 'big', effective: 'small' } });
  } finally { f.dispose(); }
});
