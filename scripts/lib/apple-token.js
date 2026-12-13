// The Apple Music developer token, signed at build time. Apple requires a JWT signed with ES256 by a Media Services
// private key on every Apple Music API request and for MusicKit JS. The key must stay secret, so it never enters the
// repository or dist/: the build reads it from its environment, signs a token that is valid for a limited time and only
// for the site's origins (Apple's `origin` claim), and the token alone is compiled into the bundle. A scheduled rebuild
// (.github/workflows/redeploy.yml) signs a fresh one before the old one runs out. Pure functions plus one small glue
// function for vite.config.js; tested in tests/apple-token.test.js. Nothing here prints the key or the token.

import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto';
import { SITE_ORIGINS } from '../../src/core/site.js';

/** Days a token is valid for when APPLE_MUSIC_TOKEN_DAYS is not set. */
export const DEFAULT_TOKEN_DAYS = 45;
/** The longest lifetime allowed here (Apple's own limit is 15777000 seconds, about 182 days). */
export const MAX_TOKEN_DAYS = 180;
/** The only origin a token signed for the dev server is good for (the dev server listens there). */
export const DEV_ORIGIN = 'http://127.0.0.1:9090';

/** The build variables. Either APPLE_MUSIC_PRIVATE_KEY (PEM text) or APPLE_MUSIC_PRIVATE_KEY_PATH (a file) supplies the key. */
export const ENV = {
  teamId: 'APPLE_MUSIC_TEAM_ID',
  keyId: 'APPLE_MUSIC_KEY_ID',
  privateKey: 'APPLE_MUSIC_PRIVATE_KEY',
  privateKeyPath: 'APPLE_MUSIC_PRIVATE_KEY_PATH',
  days: 'APPLE_MUSIC_TOKEN_DAYS',
};

const APPLE_ID = /^[A-Z0-9]{10}$/;
const DAY_S = 86400;

/** A token could not be made from variables that were set. Its message never holds the key or the token. */
export class AppleTokenError extends Error {
  constructor(message) {
    super(`Apple Music developer token: ${message}`);
    this.name = 'AppleTokenError';
  }
}

const b64u = (value) => Buffer.from(value).toString('base64url');

/**
 * PEM text as it may arrive in an environment variable: newlines escaped as "\n", surrounding quotes or spaces.
 * @param {string} text
 * @returns {string}
 */
export function normalisePem(text) {
  return String(text).trim().replace(/^["']|["']$/g, '').replace(/\\n/g, '\n').trim();
}

/**
 * @param {string|undefined} value APPLE_MUSIC_TOKEN_DAYS
 * @returns {number} whole days, DEFAULT_TOKEN_DAYS when unset
 * @throws {AppleTokenError} for anything that is not a whole number from 1 to MAX_TOKEN_DAYS
 */
export function parseTokenDays(value) {
  if (value === undefined || String(value).trim() === '') return DEFAULT_TOKEN_DAYS;
  const text = String(value).trim();
  const days = /^\d+$/.test(text) ? Number(text) : NaN;
  if (!Number.isInteger(days) || days < 1 || days > MAX_TOKEN_DAYS) {
    throw new AppleTokenError(`${ENV.days} must be a whole number of days from 1 to ${MAX_TOKEN_DAYS}.`);
  }
  return days;
}

/**
 * Sign a developer token (JWT, ES256). Header { alg, kid }; claims { iss, iat, exp, origin }.
 * @param {{ privateKey: string|import('node:crypto').KeyObject, teamId: string, keyId: string, origins: string[],
 *   issuedAt: number, lifetimeSeconds: number }} p issuedAt in seconds since the epoch
 * @returns {{ token: string, exp: number }} exp in seconds since the epoch
 * @throws {AppleTokenError}
 */
export function signDeveloperToken({ privateKey, teamId, keyId, origins, issuedAt, lifetimeSeconds }) {
  if (!APPLE_ID.test(String(teamId))) throw new AppleTokenError(`${ENV.teamId} must be 10 capital letters and digits.`);
  if (!APPLE_ID.test(String(keyId))) throw new AppleTokenError(`${ENV.keyId} must be 10 capital letters and digits.`);
  if (!Array.isArray(origins) || !origins.length || !origins.every((o) => typeof o === 'string' && /^https?:\/\/[^/]+$/.test(o))) {
    throw new AppleTokenError('the origin claim needs at least one origin such as https://example.com.');
  }
  if (!Number.isInteger(issuedAt) || issuedAt <= 0) throw new AppleTokenError('the issue time is not valid.');
  if (!Number.isInteger(lifetimeSeconds) || lifetimeSeconds <= 0 || lifetimeSeconds > MAX_TOKEN_DAYS * DAY_S) {
    throw new AppleTokenError(`the lifetime must be from 1 second to ${MAX_TOKEN_DAYS} days.`);
  }
  let key;
  try {
    key = typeof privateKey === 'string' ? createPrivateKey(normalisePem(privateKey)) : privateKey;
  } catch (err) {
    // Node's message names the decoder failure only, but say nothing of the input either way.
    throw new AppleTokenError(`the private key could not be read (${err?.code ?? 'not a PEM private key'}).`);
  }
  if (key?.type !== 'private' || key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new AppleTokenError('the private key must be an EC P-256 key (Apple’s .p8 file).');
  }
  const exp = issuedAt + lifetimeSeconds;
  const header = { alg: 'ES256', kid: keyId };
  const claims = { iss: teamId, iat: issuedAt, exp, origin: [...origins] };
  const input = `${b64u(JSON.stringify(header))}.${b64u(JSON.stringify(claims))}`;
  // A JWT's ES256 signature is raw r||s (64 bytes), not the DER form Node gives by default.
  const signature = sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' });
  // Check it before it can ship: a token that does not verify must fail the build, never reach visitors.
  if (signature.length !== 64 || !verify('sha256', Buffer.from(input), { key: createPublicKey(key), dsaEncoding: 'ieee-p1363' }, signature)) {
    throw new AppleTokenError('the signature did not verify.');
  }
  return { token: `${input}.${b64u(signature)}`, exp };
}

/**
 * Decide from the build environment whether the Apple Music import is on, and sign its token if so.
 * @param {{ env: Record<string, string|undefined>, origins: string[], now: number, readFile: (path: string) => string }} p
 *   now in milliseconds; readFile reads APPLE_MUSIC_PRIVATE_KEY_PATH
 * @returns {{ status: 'off' } | { status: 'on', token: string, exp: number, origins: string[] }}
 *   off: none of the signing variables is set (APPLE_MUSIC_TOKEN_DAYS alone does not count)
 * @throws {AppleTokenError} when some signing variables are set but not all (the message names the missing ones, by
 *   name only), or all are set but no good token can be made
 */
export function appleMusicBuildConfig({ env, origins, now, readFile }) {
  const value = (name) => (typeof env[name] === 'string' && env[name].trim() ? env[name] : undefined);
  const signing = [ENV.teamId, ENV.keyId, ENV.privateKey, ENV.privateKeyPath];
  if (!signing.some(value)) return { status: 'off' };
  // Some are set: a half-configured build is a mistake, never a quiet "off".
  const missing = [ENV.teamId, ENV.keyId].filter((n) => !value(n));
  if (!value(ENV.privateKey) && !value(ENV.privateKeyPath)) missing.push(`${ENV.privateKey} or ${ENV.privateKeyPath}`);
  if (missing.length) throw new AppleTokenError(`some of its build variables are set but these are not set: ${missing.join(', ')}.`);
  const days = parseTokenDays(env[ENV.days]);
  let pem = value(ENV.privateKey);
  if (!pem) {
    try {
      pem = readFile(value(ENV.privateKeyPath).trim());
    } catch (err) {
      throw new AppleTokenError(`the file in ${ENV.privateKeyPath} could not be read (${err?.code ?? 'error'}).`);
    }
  }
  const { token, exp } = signDeveloperToken({
    privateKey: pem,
    teamId: value(ENV.teamId).trim(),
    keyId: value(ENV.keyId).trim(),
    origins,
    issuedAt: Math.floor(now / 1000),
    lifetimeSeconds: days * DAY_S,
  });
  return { status: 'on', token, exp, origins: [...origins] };
}

/**
 * The build-time constants for vite.config.js. A production build signs for the site origins, the dev server for
 * DEV_ORIGIN only. Prints one line saying whether the import is on (never the key or the token).
 * @param {{ env: Record<string, string|undefined>, command: 'build'|'serve', now?: number, readFile: (path: string) => string,
 *   log?: (line: string) => void }} p
 * @returns {{ __APPLE_MUSIC_TOKEN__: string, __APPLE_MUSIC_TOKEN_EXP__: string, __APPLE_MUSIC_ORIGINS__: string }} JSON text for `define`
 * @throws {AppleTokenError} variables are set but signing failed: the build must stop
 */
export function appleMusicDefines({ env, command, now = Date.now(), readFile, log = (line) => console.log(line) }) {
  const origins = command === 'build' ? SITE_ORIGINS : [DEV_ORIGIN];
  const r = appleMusicBuildConfig({ env, origins, now, readFile });
  if (r.status === 'off') {
    log(`Apple Music import: off (none of ${ENV.teamId}, ${ENV.keyId}, ${ENV.privateKey}, ${ENV.privateKeyPath} is set).`);
    return { __APPLE_MUSIC_TOKEN__: '""', __APPLE_MUSIC_TOKEN_EXP__: '0', __APPLE_MUSIC_ORIGINS__: '[]' };
  }
  log(`Apple Music import: on; developer token valid until ${new Date(r.exp * 1000).toISOString()} for ${r.origins.join(', ')}.`);
  return {
    __APPLE_MUSIC_TOKEN__: JSON.stringify(r.token),
    __APPLE_MUSIC_TOKEN_EXP__: JSON.stringify(r.exp),
    __APPLE_MUSIC_ORIGINS__: JSON.stringify(r.origins),
  };
}
