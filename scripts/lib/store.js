// File locations and I/O for state, overrides and outputs. Thin wrappers; logic lives in the other lib files.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { config as loadDotenv } from 'dotenv';
import festival from '../../festival.config.js';
import { emptyState } from './state.js';
import { formatPretty } from './json-format.js';
import { validateOverrides } from './overrides.js';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
export const YEAR = festival.year;
export const FESTIVAL = festival;

/** A pipeline setting from the environment: FORTCAST_<name>, else the older SPOTIFORT_<name> (an empty value counts as unset). */
export const envSetting = (name, env = process.env) => env[`FORTCAST_${name}`] || env[`SPOTIFORT_${name}`] || undefined;

/**
 * Raw API answers live outside the repository (which sits in a synced folder): $FORTCAST_CACHE_DIR (or the older
 * $SPOTIFORT_CACHE_DIR), else ~/.cache/fortcast. When only the older ~/.cache/spotifort exists it is kept in use, so
 * the cache (and Spotify's search quota it saves) is not lost to the rename.
 */
export const cacheRoot = (env = process.env, home = homedir(), exists = existsSync) => {
  const set = envSetting('CACHE_DIR', env);
  if (set) return resolve(set);
  const current = join(home, '.cache', 'fortcast');
  const legacy = join(home, '.cache', 'spotifort');
  return !exists(current) && exists(legacy) ? legacy : current;
};

export const paths = {
  state: join(ROOT, 'data', String(YEAR), 'state.json'),
  overrides: join(ROOT, 'data', String(YEAR), 'overrides.json'),
  review: join(ROOT, 'data', String(YEAR), 'review.md'),
  sanity: join(ROOT, 'data', String(YEAR), 'sanity.md'),
  lineupOut: join(ROOT, 'public', 'data', String(YEAR), 'lineup.json'),
  similarityOut: join(ROOT, 'public', 'data', String(YEAR), 'similarity.json'),
  cache: (name) => join(cacheRoot(), name),
};

/** Load .env.local if present. Never prints anything from it. */
export function loadEnv() {
  const p = join(ROOT, '.env.local');
  if (existsSync(p)) loadDotenv({ path: p, quiet: true });
}

/** Write atomically so an interrupted run never leaves half a file. */
export function writeFileAtomic(path, text) {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = path + '.tmp';
  writeFileSync(tmp, text);
  renameSync(tmp, path);
}

export function loadState() {
  if (!existsSync(paths.state)) return emptyState(YEAR);
  const state = JSON.parse(readFileSync(paths.state, 'utf8'));
  if (state.year !== YEAR) throw new Error(`${paths.state} is for ${state.year}, festival.config.js says ${YEAR}`);
  return state;
}

export function saveState(state) {
  writeFileAtomic(paths.state, formatPretty(state));
}

export function loadOverrides() {
  if (!existsSync(paths.overrides)) return {};
  const overrides = JSON.parse(readFileSync(paths.overrides, 'utf8'));
  const problems = validateOverrides(overrides);
  if (problems.length) throw new Error(`${paths.overrides} is invalid:\n  - ${problems.join('\n  - ')}`);
  return overrides;
}

export const today = () => {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
