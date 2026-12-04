// The scope revision describes what the user approved. A prerequisite can become ready
// without changing its owner, evidence, or place in the approved scope.
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export function scopeRevision({ intake, plan, ticket }) {
  if (!intake) return null;
  const { slice, owner, overlap, disposition, evidence, exclusions, dependencies } = intake;
  return createHash('sha256').update(JSON.stringify([
    plan, slice, owner, overlap, disposition, disposition === 'reuse' ? ticket : null, evidence, exclusions,
    dependencies.map(({ item, owner, evidence, gate }) => [item, owner, evidence, gate]),
  ])).digest('hex');
}

function scopeApproved(state, revision) {
  if (!state.decisions) return false;
  const file = resolve(state.worktree, state.decisions);
  let log;
  try { log = readFileSync(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  const decision = log.split(/\r?\n/).map((line) => line.split('\t')).findLast(
    ([, phase, action, , evidence]) => phase === 'intake' && evidence === revision
      && ['approve-scope', 'revoke-scope'].includes(action),
  );
  return decision?.[2] === 'approve-scope';
}

// The first row of the plan's "Decisions to settle" table still marked open, as its decision text.
export function openDecision(state) {
  const file = state.plan && resolve(state.worktree, state.plan);
  if (!file || !existsSync(file)) return null;
  const lines = readFileSync(file, 'utf8').split(/\r?\n/);
  const start = lines.findIndex((l) => /^##\s+Decisions to settle\s*$/i.test(l));
  if (start < 0) return null;
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,2}\s/.test(line)) break;
    const cells = line.trim().replace(/^\||\|$/g, '').split('|').map((c) => c.trim());
    if (!line.trim().startsWith('|') || cells.length < 2 || /^:?-+:?$/.test(cells[0])) continue;
    if (/^open\b/i.test(cells.at(-1).replace(/`/g, ''))) return cells[0];
  }
  return null;
}

export function intakeBlocker(state, gate) {
  const proposal = state.intake;
  if (!proposal) return 'Record the intake proposal before approving scope';
  if (!proposal.evidence.length) return 'Record evidence for the intake proposal';
  const routed = ['existing-work', 'defer'].includes(proposal.disposition);
  if (routed && gate !== 'completion') {
    return `Intake routes this slice to ${proposal.disposition}: ${proposal.owner}`;
  }
  if (!scopeApproved(state, scopeRevision(state))) return 'Approve this intake scope revision in the decision log';
  if (routed) return null;
  const decision = openDecision(state);
  if (decision) return `Open decision in the plan: ${decision} (settle it with who confirms, or mark it unconfirmed)`;
  const dependency = proposal.dependencies.find((d) => d.status === 'pending' && (gate === 'work' || d.gate === 'filing'));
  if (dependency) return `Pending prerequisite: ${dependency.item} (owner: ${dependency.owner})`;
  if ((gate === 'work' || proposal.disposition === 'reuse') && proposal.disposition !== 'untracked' && !state.ticket) {
    return 'Link the approved ticket before proceeding';
  }
  return null;
}

export function workBlocker(state) {
  const last = state.phases.intake?.runs.at(-1);
  if (state.blocked?.phase === 'intake') return state.blocked.question;
  // States created before the structured gate retain prior approvals and direct starts.
  if (!Object.hasOwn(state, 'intake') && (!last || last.outcome === 'pass')) return null;
  if (last?.outcome !== 'pass') return 'Complete intake before starting work';
  return intakeBlocker(state, 'work');
}
