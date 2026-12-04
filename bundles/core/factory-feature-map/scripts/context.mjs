// Project facts for the feature-map scripts, taken from factory-context's resolver.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const MAP_PREFIX = 'factory-features-';
const RESOLVER = resolve(HERE, '../../factory-context/scripts/resolve.mjs');

/** Run the resolver for `cwd`. Throws with its message when it fails. */
export function resolveContext({ cwd = process.cwd() } = {}) {
  if (!existsSync(RESOLVER)) throw new Error('factory-context is not installed next to this skill; install it with the same bundle');
  const run = spawnSync(process.execPath, [RESOLVER, '--cwd', cwd], { encoding: 'utf8' });
  if (run.status !== 0) throw new Error((run.stderr || run.stdout || 'factory-context failed').trim());
  return JSON.parse(run.stdout);
}

/** Where the map for this project lives: an explicit directory, or the default inside the repo. */
export function mapDirFor(ctx, explicit) {
  if (explicit) return resolve(explicit);
  return join(ctx.project.root, '.agents/skills', MAP_PREFIX + ctx.project.name);
}

/** The app a map directory is named for (`factory-features-<app>`), or undefined. */
export function mapApp(mapDir) {
  const name = basename(resolve(mapDir));
  return name.startsWith(MAP_PREFIX) ? name.slice(MAP_PREFIX.length) : undefined;
}

// Neighbors are siblings of the main checkout. From a worktree, project.root is the worktree, so resolve
// neighbor paths from the directory that holds the shared git dir.
const mainCheckouts = new Map();
function mainCheckout(root) {
  if (!mainCheckouts.has(root)) {
    let main = root;
    try {
      const common = execFileSync('git', ['-C', root, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (basename(common) === '.git') main = dirname(common);
    } catch { /* not a git checkout: keep root */ }
    mainCheckouts.set(root, main);
  }
  return mainCheckouts.get(root);
}

/**
 * The checkout an anchor's `repo` names. Omitted means the app the map is for (`app`, from its directory
 * name) when that app is a neighbor, which is the case for a map installed from a bundle into another repo;
 * otherwise, and for the project's own name, the project root. Anything else must be a neighbor.
 * Returns null for an unknown name.
 */
export function anchorRepo(ctx, name, { app } = {}) {
  const { project, neighbors = [] } = ctx;
  const wanted = name || (app && app !== project.name && neighbors.some((x) => x.name === app) ? app : undefined);
  if (!wanted || wanted === project.name) return { name: project.name, root: project.root, trunk: project.trunk, own: true };
  const n = neighbors.find((x) => x.name === wanted);
  if (!n) return null;
  return { name: wanted, root: resolve(mainCheckout(project.root), n.root ?? `../${wanted}`), trunk: n.trunk, own: false };
}
