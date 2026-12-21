import { describe, it, expect, vi } from 'vitest';

// These tests cover the default mode, where each visitor brings their own Client ID (tests/spotify-mode.test.js covers
// the shared one), whatever src/spotify.config.js holds.
vi.mock('../src/spotify.config.js', () => ({ SPOTIFY_CLIENT_ID: '' }));
import { createStore, isValidClientId, isValidService, POOL_KEY, CLIENT_ID_KEY, SERVICE_KEY, YOUTUBE_IMPORTED_KEY, SPOTIFY_IMPORTED_KEY, LEGACY_KEYS } from '../src/store.js';
import { emptyPool, addTyped, addBatch } from '../src/core/pool.js';
import * as storeModule from '../src/store.js';

const ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
const memStorage = (initial = {}) => {
  const data = { ...initial };
  return { data, getItem: (k) => (k in data ? data[k] : null), setItem: (k, v) => void (data[k] = String(v)), removeItem: (k) => void delete data[k] };
};
const throwing = () => ({ getItem() { throw new Error('blocked'); }, setItem() { throw new Error('quota'); }, removeItem() { throw new Error('blocked'); } });

describe('client id', () => {
  it('validates 32 hex characters', () => {
    expect(isValidClientId(ID)).toBe(true);
    expect(isValidClientId(ID.toUpperCase())).toBe(true);
    for (const bad of [ID + 'a', ID.slice(1), 'g'.repeat(32), '', null, undefined, 5, `${ID}\n`]) expect(isValidClientId(bad)).toBe(false);
  });
  it('remember=true writes to localStorage only; remember=false to sessionStorage only', () => {
    const local = memStorage(), session = memStorage();
    const s = createStore({ local, session });
    expect(s.saveClientId(ID, { remember: true })).toBe(true);
    expect(local.data[CLIENT_ID_KEY]).toBe(ID);
    expect(session.data[CLIENT_ID_KEY]).toBeUndefined();
    s.saveClientId(ID, { remember: false });
    expect(local.data[CLIENT_ID_KEY]).toBeUndefined();
    expect(session.data[CLIENT_ID_KEY]).toBe(ID);
    expect(s.loadClientId()).toBe(ID);
    s.saveClientId(ID, { remember: true });
    expect(session.data[CLIENT_ID_KEY]).toBeUndefined();
  });
  it('refuses to store an invalid id', () => {
    const local = memStorage(), session = memStorage();
    const s = createStore({ local, session });
    expect(s.saveClientId('not-an-id', { remember: true })).toBe(false);
    expect(local.data).toEqual({});
    expect(session.data).toEqual({});
  });
  it('re-validates on every read and discards bad values', () => {
    const local = memStorage({ [CLIENT_ID_KEY]: '<script>' }), session = memStorage({ [CLIENT_ID_KEY]: ID });
    const s = createStore({ local, session });
    expect(s.loadClientId()).toBe(ID);
    expect(local.data[CLIENT_ID_KEY]).toBeUndefined();
    expect(createStore({ local: memStorage({ [CLIENT_ID_KEY]: 'zzz' }), session: memStorage() }).loadClientId()).toBeNull();
  });
  it('keeps the id in memory when storage throws or is missing', () => {
    for (const make of [() => ({ local: throwing(), session: throwing() }), () => ({ local: null, session: null }), () => ({ local: throwing(), session: memStorage() })]) {
      const s = createStore(make());
      expect(() => s.saveClientId(ID, { remember: true })).not.toThrow();
      expect(s.loadClientId()).toBe(ID);
      s.forgetAll();
      expect(s.loadClientId()).toBeNull();
    }
  });
});

describe('pool', () => {
  it('saves and loads through pool serialisation', () => {
    const local = memStorage();
    const s = createStore({ local, session: memStorage() });
    const pool = addTyped(emptyPool(), 'Wilco');
    s.savePool(pool);
    expect(JSON.parse(local.data[POOL_KEY]).v).toBe(1);
    expect(createStore({ local, session: memStorage() }).loadPool()).toEqual(pool);
  });
  it('loads an empty pool when nothing is stored or the data is corrupt', () => {
    expect(createStore({ local: memStorage(), session: memStorage() }).loadPool()).toEqual(emptyPool());
    expect(createStore({ local: memStorage({ [POOL_KEY]: '{{{' }), session: memStorage() }).loadPool()).toEqual(emptyPool());
  });
  it('degrades to memory when storage fails', () => {
    for (const local of [throwing(), null]) {
      const s = createStore({ local, session: null });
      const pool = addTyped(emptyPool(), 'Wilco');
      expect(() => s.savePool(pool)).not.toThrow();
      expect(s.loadPool()).toEqual(pool);
      s.forgetAll();
      expect(s.loadPool()).toEqual(emptyPool());
    }
  });
});

describe('service', () => {
  it('accepts only the five known services', () => {
    for (const ok of ['spotify', 'appleMusic', 'youtubeMusic', 'tidal', 'bandcamp']) expect(isValidService(ok)).toBe(true);
    for (const bad of ['deezer', 'Spotify', '', null, 5, 'lastfm', '__proto__']) expect(isValidService(bad)).toBe(false);
  });
  it('defaults to spotify, remembers a valid choice in localStorage, refuses junk', () => {
    const local = memStorage();
    const s = createStore({ local, session: memStorage() });
    expect(s.loadService()).toBe('spotify');
    expect(s.saveService('tidal')).toBe(true);
    expect(local.data[SERVICE_KEY]).toBe('tidal');
    expect(s.loadService()).toBe('tidal');
    expect(s.saveService('youtubeMusic')).toBe(true);
    expect(createStore({ local, session: memStorage() }).loadService()).toBe('youtubeMusic');
    expect(s.saveService('tidal')).toBe(true);
    expect(s.saveService('<img>')).toBe(false);
    expect(s.loadService()).toBe('tidal');
  });
  it('discards an invalid stored value', () => {
    const local = memStorage({ [SERVICE_KEY]: 'javascript:alert(1)' });
    expect(createStore({ local, session: memStorage() }).loadService()).toBe('spotify');
    expect(local.data[SERVICE_KEY]).toBeUndefined();
  });
  it('keeps the choice in memory when storage throws', () => {
    const s = createStore({ local: throwing(), session: throwing() });
    s.saveService('bandcamp');
    expect(s.loadService()).toBe('bandcamp');
  });
});

describe('hasSavedService', () => {
  it('is false until a service is saved, then true, and false again after forget', () => {
    const local = memStorage();
    const s = createStore({ local, session: memStorage() });
    expect(s.hasSavedService()).toBe(false);
    expect(s.loadService()).toBe('spotify');
    expect(s.hasSavedService()).toBe(false);
    s.saveService('spotify');
    expect(s.hasSavedService()).toBe(true);
    expect(createStore({ local, session: memStorage() }).hasSavedService()).toBe(true);
    s.forgetAll();
    expect(s.hasSavedService()).toBe(false);
  });
  it('ignores an invalid stored value', () => {
    expect(createStore({ local: memStorage({ [SERVICE_KEY]: 'nope' }), session: memStorage() }).hasSavedService()).toBe(false);
  });
  it('counts a choice held in memory when storage throws', () => {
    const s = createStore({ local: throwing(), session: throwing() });
    expect(s.hasSavedService()).toBe(false);
    s.saveService('tidal');
    expect(s.hasSavedService()).toBe(true);
  });
});

describe('YouTube import time', () => {
  const T = 1_800_000_000_000;
  it('remembers a valid time in localStorage and reads it back', () => {
    const local = memStorage();
    const s = createStore({ local, session: memStorage() });
    expect(s.loadYouTubeImportedAt()).toBeNull();
    expect(s.saveYouTubeImportedAt(T)).toBe(true);
    expect(local.data[YOUTUBE_IMPORTED_KEY]).toBe(String(T));
    expect(s.loadYouTubeImportedAt()).toBe(T);
    s.clearYouTubeImportedAt();
    expect(local.data[YOUTUBE_IMPORTED_KEY]).toBeUndefined();
    expect(s.loadYouTubeImportedAt()).toBeNull();
  });
  it('refuses junk and discards a malformed stored value', () => {
    const s = createStore({ local: memStorage(), session: memStorage() });
    for (const bad of [0, -1, 1.5, NaN, '123', null, Number.MAX_VALUE]) expect(s.saveYouTubeImportedAt(bad)).toBe(false);
    const local = memStorage({ [YOUTUBE_IMPORTED_KEY]: '12abc' });
    expect(createStore({ local, session: memStorage() }).loadYouTubeImportedAt()).toBeNull();
    expect(local.data[YOUTUBE_IMPORTED_KEY]).toBeUndefined();
  });
  it('keeps the time in memory when storage throws', () => {
    const s = createStore({ local: throwing(), session: throwing() });
    s.saveYouTubeImportedAt(T);
    expect(s.loadYouTubeImportedAt()).toBe(T);
  });
  it('a pool saved before YouTube existed loads unchanged, and a YouTube pool round-trips with its source', () => {
    const old = JSON.stringify({ v: 1, entries: [{ name: 'Alpha', sw: { typed: 1 } }, { name: 'Beta', sw: { spotify: 0.7 }, ids: { spotify: 'abc' } }] });
    const local = memStorage({ [POOL_KEY]: old });
    const s = createStore({ local, session: memStorage() });
    const pool = s.loadPool();
    expect(pool.entries.map((e) => [e.name, e.sources])).toEqual([['Alpha', ['typed']], ['Beta', ['spotify']]]);
    expect(s.loadYouTubeImportedAt()).toBeNull();
    s.savePool(addBatch(pool, 'youtube', [{ name: 'Beta', weight: 0.6 }, { name: 'Gamma', weight: 0.4 }]));
    const back = s.loadPool();
    expect(back.entries.find((e) => e.name === 'Beta').sources).toEqual(['spotify', 'youtube']);
    expect(back.entries.find((e) => e.name === 'Gamma').sourceWeights).toEqual({ youtube: 0.4 });
  });
});

describe('forgetAll', () => {
  it('clears every key from both storages', () => {
    const local = memStorage({ [POOL_KEY]: 'x', [CLIENT_ID_KEY]: ID, [SERVICE_KEY]: 'tidal', [YOUTUBE_IMPORTED_KEY]: '1800000000000', other: 'keep' });
    const session = memStorage({ [POOL_KEY]: 'x', [CLIENT_ID_KEY]: ID });
    createStore({ local, session }).forgetAll();
    expect(local.data).toEqual({ other: 'keep' });
    expect(session.data).toEqual({});
  });
  it('does not throw on throwing storage', () => {
    expect(() => createStore({ local: throwing(), session: throwing() }).forgetAll()).not.toThrow();
  });
});

describe('keys', () => {
  it('use the fortcast prefix, with the spotifort names as legacy keys', () => {
    expect([POOL_KEY, CLIENT_ID_KEY, SERVICE_KEY, YOUTUBE_IMPORTED_KEY]).toEqual(['fortcast:v1:pool', 'fortcast:v1:clientId', 'fortcast:v1:service', 'fortcast:v1:youtubeImportedAt']);
    expect(LEGACY_KEYS).toEqual({
      'fortcast:v1:pool': 'spotifort:v1:pool', 'fortcast:v1:clientId': 'spotifort:v1:clientId',
      'fortcast:v1:service': 'spotifort:v1:service', 'fortcast:v1:youtubeImportedAt': 'spotifort:v1:youtubeImportedAt',
    });
  });
});

describe('migration from the spotifort names', () => {
  const OLD = { pool: 'spotifort:v1:pool', clientId: 'spotifort:v1:clientId', service: 'spotifort:v1:service', at: 'spotifort:v1:youtubeImportedAt' };
  it('copies each old key to the new one and removes the old, in both storages', () => {
    const local = memStorage({ [OLD.pool]: 'P', [OLD.service]: 'tidal', [OLD.at]: '1800000000000', [OLD.clientId]: ID, other: 'keep' });
    const session = memStorage({ [OLD.clientId]: ID });
    createStore({ local, session });
    expect(local.data).toEqual({ [POOL_KEY]: 'P', [SERVICE_KEY]: 'tidal', [YOUTUBE_IMPORTED_KEY]: '1800000000000', [CLIENT_ID_KEY]: ID, other: 'keep' });
    expect(session.data).toEqual({ [CLIENT_ID_KEY]: ID });
  });
  it('the migrated values are what the store loads', () => {
    const local = memStorage({ [OLD.service]: 'tidal', [OLD.clientId]: ID });
    const s = createStore({ local, session: memStorage() });
    expect(s.loadService()).toBe('tidal');
    expect(s.loadClientId()).toBe(ID);
  });
  it('is idempotent', () => {
    const local = memStorage({ [OLD.service]: 'tidal' });
    createStore({ local, session: memStorage() });
    const after = { ...local.data };
    createStore({ local, session: memStorage() });
    expect(local.data).toEqual(after);
  });
  it('never overwrites an existing new key', () => {
    const local = memStorage({ [OLD.service]: 'tidal', [SERVICE_KEY]: 'bandcamp' });
    createStore({ local, session: memStorage() });
    expect(local.data[SERVICE_KEY]).toBe('bandcamp');
  });
  it('keeps the old key when the new one cannot be written', () => {
    const local = { ...memStorage({ [OLD.service]: 'tidal' }), setItem() { throw new Error('quota'); } };
    createStore({ local, session: memStorage() });
    expect(local.data[OLD.service]).toBe('tidal');
  });
  it('does not throw when storage is missing or throws', () => {
    expect(() => createStore({ local: throwing(), session: throwing() })).not.toThrow();
    expect(() => createStore({ local: null, session: null })).not.toThrow();
  });
  it('forgetAll clears both the old and the new names in both storages', () => {
    const all = { [POOL_KEY]: 'x', [OLD.pool]: 'x', [CLIENT_ID_KEY]: ID, [OLD.clientId]: ID, [SERVICE_KEY]: 'tidal', [OLD.service]: 'tidal', [YOUTUBE_IMPORTED_KEY]: '1', [OLD.at]: '1', other: 'keep' };
    const local = memStorage(all), session = memStorage(all);
    const s = createStore({ local, session });
    Object.assign(local.data, all); Object.assign(session.data, all); // put the old names back after the migration ran
    s.forgetAll();
    expect(local.data).toEqual({ other: 'keep' });
    expect(session.data).toEqual({ other: 'keep' });
  });
});

describe('Spotify import time', () => {
  const T = 1_800_000_000_000;
  it('remembers a valid time in localStorage and reads it back', () => {
    const local = memStorage();
    const s = createStore({ local, session: memStorage() });
    expect(s.loadSpotifyImportedAt()).toBeNull();
    expect(s.saveSpotifyImportedAt(T)).toBe(true);
    expect(SPOTIFY_IMPORTED_KEY).toBe('fortcast:v1:spotifyImportedAt');
    expect(local.data[SPOTIFY_IMPORTED_KEY]).toBe(String(T));
    expect(s.loadSpotifyImportedAt()).toBe(T);
    s.clearSpotifyImportedAt();
    expect(local.data[SPOTIFY_IMPORTED_KEY]).toBeUndefined();
    expect(s.loadSpotifyImportedAt()).toBeNull();
  });
  it('refuses junk and discards a malformed stored value', () => {
    const s = createStore({ local: memStorage(), session: memStorage() });
    for (const bad of [0, -1, 1.5, NaN, '123', null]) expect(s.saveSpotifyImportedAt(bad)).toBe(false);
    const local = memStorage({ [SPOTIFY_IMPORTED_KEY]: '12abc' });
    expect(createStore({ local, session: memStorage() }).loadSpotifyImportedAt()).toBeNull();
    expect(local.data[SPOTIFY_IMPORTED_KEY]).toBeUndefined();
  });
  it('keeps the time in memory when storage throws', () => {
    const s = createStore({ local: throwing(), session: throwing() });
    s.saveSpotifyImportedAt(T);
    expect(s.loadSpotifyImportedAt()).toBe(T);
  });
  it('is independent of the YouTube time and cleared by forgetAll', () => {
    const local = memStorage();
    const s = createStore({ local, session: memStorage() });
    s.saveSpotifyImportedAt(T);
    s.saveYouTubeImportedAt(T + 1);
    s.clearYouTubeImportedAt();
    expect(s.loadSpotifyImportedAt()).toBe(T);
    s.saveYouTubeImportedAt(T + 1);
    s.forgetAll();
    expect(local.data).toEqual({});
    expect(s.loadSpotifyImportedAt()).toBeNull();
  });
});

describe('surface', () => {
  it('has no generic setter and nowhere to put a token', () => {
    expect(Object.keys(storeModule).sort()).toEqual(['CLIENT_ID_KEY', 'DEFAULT_SERVICE', 'LEGACY_KEYS', 'POOL_KEY', 'SERVICES', 'SERVICE_KEY', 'SPOTIFY_IMPORTED_KEY', 'YOUTUBE_IMPORTED_KEY', 'createStore', 'isValidClientId', 'isValidService']);
    const s = createStore({ local: memStorage(), session: memStorage() });
    expect(Object.keys(s).sort()).toEqual([
      'clearSpotifyImportedAt', 'clearYouTubeImportedAt', 'forgetAll', 'hasSavedService', 'loadClientId', 'loadPool', 'loadService', 'loadSpotifyImportedAt', 'loadYouTubeImportedAt', 'saveClientId', 'savePool', 'saveService', 'saveSpotifyImportedAt', 'saveYouTubeImportedAt',
    ]);
  });
  it('falls back safely with no injected storages and no browser globals', () => {
    const s = createStore();
    expect(() => { s.saveClientId(ID); s.savePool(emptyPool()); s.loadPool(); s.loadClientId(); s.forgetAll(); }).not.toThrow();
  });
});
