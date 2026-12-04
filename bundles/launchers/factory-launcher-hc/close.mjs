// Close one launcher-owned phase tab only after its caller has found a durable handoff.
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const json = (bin, argv) => {
  const result = spawnSync(bin, argv, { encoding: 'utf8', timeout: 3000 });
  if (result.status !== 0) return null;
  try { return JSON.parse(result.stdout); } catch { return null; }
};

const idle = (status) => status === 'done' || status === 'idle';

export function closeOwnedTab(tag, {
  hc = (argv) => json('hc', [...argv, '--json']),
  app = (argv) => json('herdr-app', argv),
  caller = process.env.HC_TERMINAL_ID,
  rm = (address) => spawnSync('hc', ['rm', address], { encoding: 'utf8', timeout: 3000 }).status === 0,
} = {}) {
  if (!/^conductor:.+:(intake|work|review|deploy|ci-monitor|close):[1-9]\d*$/.test(tag)) return 'unowned';
  const matches = hc(['ls', '--all', '--label', `factory.tag=${tag}`])?.terminals;
  if (!Array.isArray(matches)) return 'unknown';
  if (!matches.length) return 'absent';
  const address = matches[0]?.address;
  if (matches.length !== 1 || !address || address === caller) return 'unowned';
  const detail = hc(['get', address]);
  if (!detail) return 'unknown';
  const labels = detail.labels;
  const space = labels?.['herdr.space'];
  const id = labels?.['herdr.tab'];
  if (labels?.['factory.tag'] !== tag || !space || !/^tb[\da-f]{32}$/.test(id)) return 'unowned';
  if (detail.state !== 'finished' && (detail.state !== 'live' || !idle(detail.status?.state))) return 'busy';

  // Closing the parent could also end a background process with no pane of its own.
  const terminals = hc(['ls'])?.terminals;
  if (!Array.isArray(terminals)) return 'unknown';
  for (const t of terminals) {
    if (t.address === address) continue;
    const other = hc(['get', t.address]);
    if (!other) return 'unknown';
    if (other.parent === address && other.state === 'live') return 'busy';
  }

  // A finished terminal does no work, so when its tab can't be closed whole (Herdr closed, the tab gone, or
  // shared with other panes) remove the terminal itself: Herdr drops its pane.
  const finished = detail.state === 'finished';
  const remove = () => (rm(address) ? 'closed' : 'unknown');
  const view = app(['ls']);
  if (!Array.isArray(view?.spaces)) return finished ? remove() : 'unknown';
  const tab = view.spaces.find((s) => s.id === space)?.tabs?.find((t) => t.id === id);
  if (!tab) return finished ? remove() : 'absent';
  if (tab.terminals?.length !== 1 || tab.terminals[0].terminal !== address) return finished ? remove() : 'unowned';
  const pane = tab.terminals[0];
  if (pane.sub_agents?.length || (detail.state === 'live' && !idle(pane.status))) return 'busy';
  const result = app(['do', 'tab.close', JSON.stringify({ id, confirmed: true })]);
  return result && !result.error && result.ok !== false ? 'closed' : 'unknown';
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const [flag, tag] = process.argv.slice(2);
  if (flag !== '--tag' || !tag) process.exit(2);
  console.log(closeOwnedTab(tag));
}
