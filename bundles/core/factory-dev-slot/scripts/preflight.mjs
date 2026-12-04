import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const major = (v) => String(v).trim().replace(/^v/, '').split('.')[0];

// The install that fills a fresh worktree's node_modules, from its lockfile; null when it needs none
// (no package.json, no dependencies, or already installed).
const LOCKS = [['pnpm-lock.yaml', 'pnpm install --frozen-lockfile'], ['yarn.lock', 'yarn install --frozen-lockfile'],
  ['bun.lockb', 'bun install --frozen-lockfile'], ['package-lock.json', 'npm ci']];
export function missingInstall(dir) {
  let pkg; try { pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')); } catch { return null; }
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };
  if (!Object.keys(deps).length || existsSync(join(dir, 'node_modules'))) return null;
  return LOCKS.find(([lock]) => existsSync(join(dir, lock)))?.[1] || 'npm install';
}

export function preflight({ dir, nodeVersion = process.version, head, before }) {
  const problems = [];
  const nvmrc = join(dir, '.nvmrc');
  if (existsSync(nvmrc)) {
    const want = readFileSync(nvmrc, 'utf8');
    if (major(want) !== major(nodeVersion)) problems.push(`node ${nodeVersion} does not match .nvmrc ${want.trim()}: switch before running anything`);
  }
  const modules = join(dir, 'node_modules');
  if (existsSync(modules) && lstatSync(modules).isSymbolicLink()) problems.push('node_modules is a symlink: install into this worktree');
  const install = missingInstall(dir);
  if (install) problems.push(`no node_modules in this worktree: run \`${install}\` here`);
  if (before && head === before) problems.push(`HEAD is still ${before}: the commit did not happen, so read the hook output`);
  return problems;
}

function main(argv) {
  const dir = resolve(argv.includes('--dir') ? argv[argv.indexOf('--dir') + 1] : process.cwd());
  const before = argv.includes('--after-commit') ? argv[argv.indexOf('--after-commit') + 1] : undefined;
  const head = before ? execFileSync('git', ['-C', dir, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() : undefined;
  const problems = preflight({ dir, head, before });
  for (const p of problems) console.error(`preflight: ${p}`);
  process.exit(problems.length ? 1 : 0);
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) main(process.argv.slice(2));
