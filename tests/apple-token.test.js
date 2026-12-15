import { generateKeyPairSync, verify } from 'node:crypto';
import { describe, it, expect } from 'vitest';
import {
  AppleTokenError, DEFAULT_TOKEN_DAYS, DEV_ORIGIN, MAX_TOKEN_DAYS, appleMusicBuildConfig, appleMusicDefines, normalisePem, parseTokenDays, signDeveloperToken,
} from '../scripts/lib/apple-token.js';
import { SITE_ORIGINS } from '../src/core/site.js';

// A throwaway key made for these tests only.
const { privateKey, publicKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });
const TEAM = 'TEAM123456';
const KID = 'KEY1234567';
const NOW_MS = Date.UTC(2026, 11, 13, 12, 0, 0);
const NOW_S = NOW_MS / 1000;

const decode = (part) => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));

describe('signDeveloperToken', () => {
  const sign = (over = {}) =>
    signDeveloperToken({ privateKey: PEM, teamId: TEAM, keyId: KID, origins: ['https://a.example'], issuedAt: NOW_S, lifetimeSeconds: 86400, ...over });

  it('makes an ES256 JWT with kid, iss, iat, exp and origin, verifiable with the public key', () => {
    const { token, exp } = sign({ origins: ['https://a.example', 'https://b.example'] });
    const [h, c, s] = token.split('.');
    expect(decode(h)).toEqual({ alg: 'ES256', kid: KID });
    expect(decode(c)).toEqual({ iss: TEAM, iat: NOW_S, exp: NOW_S + 86400, origin: ['https://a.example', 'https://b.example'] });
    expect(exp).toBe(NOW_S + 86400);
    const sig = Buffer.from(s, 'base64url');
    expect(sig).toHaveLength(64);
    expect(verify('sha256', Buffer.from(`${h}.${c}`), { key: publicKey, dsaEncoding: 'ieee-p1363' }, sig)).toBe(true);
  });

  it('accepts a PEM whose newlines were escaped as \\n, and quotes around it', () => {
    const escaped = `"${PEM.trim().replace(/\n/g, '\\n')}"`;
    expect(() => sign({ privateKey: escaped })).not.toThrow();
    expect(normalisePem(escaped)).toBe(PEM.trim());
  });

  it('refuses bad ids, origins, lifetimes and keys, without echoing the key', () => {
    expect(() => sign({ teamId: 'short' })).toThrow(AppleTokenError);
    expect(() => sign({ keyId: 'lower12345' })).toThrow(/APPLE_MUSIC_KEY_ID/);
    expect(() => sign({ origins: [] })).toThrow(/origin/);
    expect(() => sign({ origins: ['https://a.example/path'] })).toThrow(/origin/);
    expect(() => sign({ lifetimeSeconds: 0 })).toThrow(/lifetime/);
    expect(() => sign({ lifetimeSeconds: (MAX_TOKEN_DAYS + 1) * 86400 })).toThrow(/lifetime/);
    const garbage = '-----BEGIN PRIVATE KEY-----\nnotakeyatall\n-----END PRIVATE KEY-----';
    let message = '';
    try { sign({ privateKey: garbage }); } catch (err) { message = err.message; }
    expect(message).toMatch(/could not be read/);
    expect(message).not.toContain('notakeyatall');
  });

  it('refuses a key that is not EC P-256', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    expect(() => sign({ privateKey: rsa })).toThrow(/P-256/);
    const p384 = generateKeyPairSync('ec', { namedCurve: 'secp384r1' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    expect(() => sign({ privateKey: p384 })).toThrow(/P-256/);
  });
});

describe('parseTokenDays', () => {
  it('defaults to 45 and allows 1 to 180 whole days', () => {
    expect(DEFAULT_TOKEN_DAYS).toBe(45);
    expect(parseTokenDays(undefined)).toBe(45);
    expect(parseTokenDays('')).toBe(45);
    expect(parseTokenDays('30')).toBe(30);
    expect(parseTokenDays('180')).toBe(180);
    for (const bad of ['0', '181', '-3', '1.5', 'ten']) expect(() => parseTokenDays(bad), bad).toThrow(AppleTokenError);
  });
});

describe('appleMusicBuildConfig', () => {
  const base = { APPLE_MUSIC_TEAM_ID: TEAM, APPLE_MUSIC_KEY_ID: KID, APPLE_MUSIC_PRIVATE_KEY: PEM };
  const run = (env, readFile = () => { throw Object.assign(new Error('nope'), { code: 'ENOENT' }); }) =>
    appleMusicBuildConfig({ env, origins: ['https://a.example'], now: NOW_MS, readFile });

  it('is off when none of the signing variables is set (APPLE_MUSIC_TOKEN_DAYS alone does not count)', () => {
    expect(run({})).toEqual({ status: 'off' });
    expect(run({ APPLE_MUSIC_TOKEN_DAYS: '30', APPLE_MUSIC_KEY_ID: '  ' })).toEqual({ status: 'off' });
  });

  it('fails, naming only the missing variables, when some but not all are set', () => {
    const message = (env) => {
      try {
        run(env);
      } catch (err) {
        expect(err).toBeInstanceOf(AppleTokenError);
        return err.message;
      }
      return 'did not throw';
    };
    expect(message({ ...base, APPLE_MUSIC_KEY_ID: '  ' })).toMatch(/not set: APPLE_MUSIC_KEY_ID\./);
    expect(message({ APPLE_MUSIC_TEAM_ID: TEAM })).toMatch(/not set: APPLE_MUSIC_KEY_ID, APPLE_MUSIC_PRIVATE_KEY or APPLE_MUSIC_PRIVATE_KEY_PATH\./);
    expect(message({ APPLE_MUSIC_PRIVATE_KEY_PATH: '/k.p8' })).toMatch(/not set: APPLE_MUSIC_TEAM_ID, APPLE_MUSIC_KEY_ID\./);
    const withKey = message({ APPLE_MUSIC_PRIVATE_KEY: PEM });
    expect(withKey).not.toContain('PRIVATE KEY-----');
    expect(withKey).not.toContain(PEM.split('\n')[1]);
  });

  it('signs with the default lifetime from PEM text', () => {
    const r = run(base);
    expect(r.status).toBe('on');
    expect(r.exp).toBe(NOW_S + 45 * 86400);
    expect(decode(r.token.split('.')[1]).origin).toEqual(['https://a.example']);
  });

  it('reads the key from a file path, and honours APPLE_MUSIC_TOKEN_DAYS', () => {
    const r = run({ APPLE_MUSIC_TEAM_ID: TEAM, APPLE_MUSIC_KEY_ID: KID, APPLE_MUSIC_PRIVATE_KEY_PATH: '/k.p8', APPLE_MUSIC_TOKEN_DAYS: '7' }, (p) => (p === '/k.p8' ? PEM : ''));
    expect(r.exp).toBe(NOW_S + 7 * 86400);
  });

  it('fails loudly when the variables are set but no good token can be made', () => {
    expect(() => run({ ...base, APPLE_MUSIC_PRIVATE_KEY: 'junk' })).toThrow(AppleTokenError);
    expect(() => run({ ...base, APPLE_MUSIC_TOKEN_DAYS: '365' })).toThrow(AppleTokenError);
    expect(() => run({ APPLE_MUSIC_TEAM_ID: TEAM, APPLE_MUSIC_KEY_ID: KID, APPLE_MUSIC_PRIVATE_KEY_PATH: '/missing.p8' })).toThrow(/ENOENT/);
    expect(() => run({ ...base, APPLE_MUSIC_TEAM_ID: 'bad' })).toThrow(AppleTokenError);
  });
});

describe('appleMusicDefines', () => {
  const env = { APPLE_MUSIC_TEAM_ID: TEAM, APPLE_MUSIC_KEY_ID: KID, APPLE_MUSIC_PRIVATE_KEY: PEM };
  const readFile = () => '';

  it('signs for the site origins in a build and for the dev origin only on the dev server', () => {
    const lines = [];
    const build = appleMusicDefines({ env, command: 'build', now: NOW_MS, readFile, log: (l) => lines.push(l) });
    expect(JSON.parse(build.__APPLE_MUSIC_ORIGINS__)).toEqual(SITE_ORIGINS);
    const token = JSON.parse(build.__APPLE_MUSIC_TOKEN__);
    expect(decode(token.split('.')[1]).origin).toEqual(SITE_ORIGINS);
    // One site origin: spotifort.com only redirects to it, so a token for it would never be used.
    expect(decode(token.split('.')[1]).origin).toEqual(['https://fortcast.app']);
    expect(JSON.parse(build.__APPLE_MUSIC_TOKEN_EXP__)).toBe(NOW_S + 45 * 86400);
    const dev = appleMusicDefines({ env, command: 'serve', now: NOW_MS, readFile, log: (l) => lines.push(l) });
    expect(JSON.parse(dev.__APPLE_MUSIC_ORIGINS__)).toEqual([DEV_ORIGIN]);
    // One line each, and neither holds the token or any of the key.
    expect(lines).toHaveLength(2);
    for (const l of lines) {
      expect(l).not.toContain(token.slice(0, 20));
      expect(l).not.toContain('PRIVATE KEY');
    }
  });

  it('turns the feature off with one notice line when no signing variable is set', () => {
    const lines = [];
    const d = appleMusicDefines({ env: { APPLE_MUSIC_TOKEN_DAYS: '30' }, command: 'build', now: NOW_MS, readFile, log: (l) => lines.push(l) });
    expect(d).toEqual({ __APPLE_MUSIC_TOKEN__: '""', __APPLE_MUSIC_TOKEN_EXP__: '0', __APPLE_MUSIC_ORIGINS__: '[]' });
    expect(lines).toEqual([expect.stringMatching(/^Apple Music import: off/)]);
  });

  it('fails the build when only some signing variables are set', () => {
    expect(() => appleMusicDefines({ env: { APPLE_MUSIC_TEAM_ID: TEAM }, command: 'build', readFile, log: () => {} })).toThrow(/not set: APPLE_MUSIC_KEY_ID/);
  });

  it('throws (failing the build) when signing fails', () => {
    expect(() => appleMusicDefines({ env: { ...env, APPLE_MUSIC_PRIVATE_KEY: 'junk' }, command: 'build', readFile, log: () => {} })).toThrow(AppleTokenError);
  });
});
