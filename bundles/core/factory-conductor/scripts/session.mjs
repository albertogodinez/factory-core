import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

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
