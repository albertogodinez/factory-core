import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';

// The PATH a launched session starts with. A launcher's terminal gets the launcher's environment, where no
// shell profile ran, so node is often missing. Put the worktree's .nvmrc node first (from nvm's install
// dir), else the node running this script. A version nvm should have but doesn't is one message, here.
export function sessionPath(worktree, { env = process.env, execPath = process.execPath, version = process.version } = {}) {
  const own = dirname(execPath);
  let want = null;
  try { want = readFileSync(join(worktree, '.nvmrc'), 'utf8').trim().replace(/^v/, ''); } catch {}
  const fits = (v) => v === want || v.startsWith(`${want}.`);
  let bin = own;
  // An alias (lts/*, node) is nvm's to resolve: keep this node.
  if (want && /^\d+(\.\d+){0,2}$/.test(want) && !fits(version.replace(/^v/, ''))) {
    const dir = join(env.NVM_DIR || join(env.HOME || homedir(), '.nvm'), 'versions', 'node');
    if (existsSync(dir)) {
      const num = (v) => v.replace(/^v/, '').split('.').map(Number);
      const newest = readdirSync(dir).filter((v) => fits(v.replace(/^v/, '')))
        .sort((a, b) => { const [x, y] = [num(a), num(b)]; return y[0] - x[0] || y[1] - x[1] || y[2] - x[2]; })[0];
      if (!newest) throw new Error(`${worktree}/.nvmrc wants node ${want}, this is ${version}, and ${dir} has none: run \`nvm install ${want}\`, then launch again`);
      bin = join(dir, newest, 'bin');
    }
  }
  const rest = (env.PATH ?? process.env.PATH ?? '').split(delimiter).filter((p) => p && p !== bin);
  return [bin, ...new Set(rest)].join(delimiter);
}

function codexModel(env) {
  const file = join(env.CODEX_HOME || join(homedir(), '.codex'), 'models_cache.json');
  let catalog;
  try { catalog = JSON.parse(readFileSync(file, 'utf8')); }
  catch (error) {
    if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    return null;
  }
  return (catalog?.models || [])
    .filter((m) => m.visibility === 'list' && Number.isFinite(m.priority) && typeof m.slug === 'string'
      && m.supported_reasoning_levels?.some(({ effort }) => effort === 'medium'))
    .sort((a, b) => a.priority - b.priority)[0]?.slug ?? null;
}

export function sessionOptions({ agent, selection, conductor, model, effort, env }) {
  const harness = agent.name;
  const approval = selection?.approval;
  if (conductor) {
    model ??= harness === 'codex' ? codexModel(env) : null;
    if (!model) throw new Error(`Choose the highest available ${harness} model for the conductor with --model`);
    if (effort && effort !== 'medium') throw new Error('The conductor runs at medium effort');
    effort = 'medium';
  }
  for (const [key, value] of Object.entries({ model, effort })) {
    if (value != null && (typeof value !== 'string' || !/^[\w./:-]+$/.test(value))) {
      throw new Error(`--${key} needs a value`);
    }
  }
  if ((model || effort || approval) && !['codex', 'claude'].includes(harness)) {
    throw new Error(`Session settings are unsupported for ${harness}`);
  }
  const argv = [];
  if (model) argv.push('--model', model);
  if (effort) argv.push(...(harness === 'codex' ? ['-c', `model_reasoning_effort=${JSON.stringify(effort)}`] : ['--effort', effort]));
  if (approval && harness === 'codex') {
    argv.push(...(approval === 'auto-review'
      ? ['--approve-for-me']
      : ['--ask-for-approval', 'on-request', '-c', 'approvals_reviewer="user"']));
  }
  if (approval && harness === 'claude') argv.push('--permission-mode', approval === 'auto-review' ? 'auto' : 'manual');
  return {
    argv,
    requested: { harness, ...(model && { model }), ...(effort && { effort }), ...(approval && { approval }) },
  };
}

export function compareReceipt(requested, effective) {
  const missing = [];
  const mismatched = [];
  for (const [field, value] of Object.entries(requested)) {
    if (!Object.hasOwn(effective, field)) missing.push(field);
    else if (effective[field] !== value) mismatched.push(field);
  }
  return {
    effective, status: mismatched.length ? 'mismatch' : missing.length ? 'unverified' : 'verified',
    ...(missing.length && { missing }), ...(mismatched.length && { mismatched }),
  };
}
