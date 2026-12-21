// Persistence: the artist pool, the visitor's own Spotify Client ID (none when the site ships one), the listen-service preference and the time of the last YouTube
// Music import (YouTube's rules limit how long its data may be kept), nothing else. There is deliberately no generic
// set(key, value): access and refresh tokens must never reach storage. Storage objects are injected so this runs
// (and is tested) without a browser. Every storage call is wrapped: a missing or throwing storage (private mode,
// blocked site data, quota) degrades to in-memory behaviour for this page load instead of breaking.
// localStorage only, never cookies. docs/ARCHITECTURE.md, "Persistence".

import { deserialise, emptyPool, serialise } from './core/pool.js';
import { isValidClientId, sharedSpotifyClientId } from './core/spotify-client.js';

export const POOL_KEY = 'fortcast:v1:pool';
export const CLIENT_ID_KEY = 'fortcast:v1:clientId';
export const SERVICE_KEY = 'fortcast:v1:service';
export const YOUTUBE_IMPORTED_KEY = 'fortcast:v1:youtubeImportedAt';
export const SPOTIFY_IMPORTED_KEY = 'fortcast:v1:spotifyImportedAt'; // no legacy name: it began after the rename
/** The names the same values had before the rename to Fortcast: each current key and the key it replaces. */
export const LEGACY_KEYS = {
  [POOL_KEY]: 'spotifort:v1:pool',
  [CLIENT_ID_KEY]: 'spotifort:v1:clientId',
  [SERVICE_KEY]: 'spotifort:v1:service',
  [YOUTUBE_IMPORTED_KEY]: 'spotifort:v1:youtubeImportedAt',
};
export { isValidClientId };

/** Listen services a visitor can choose; the first is the default. Same ids as LISTEN_PLATFORMS in core/links.js. */
export const SERVICES = ['spotify', 'appleMusic', 'youtubeMusic', 'tidal', 'bandcamp'];
export const DEFAULT_SERVICE = 'spotify';

/**
 * @param {unknown} value
 * @returns {boolean} true for one of the four known listen services
 */
export function isValidService(value) {
  return typeof value === 'string' && SERVICES.includes(value);
}

/** Resolve a browser storage lazily; accessing it can itself throw (blocked site data). */
function browserStorage(name) {
  try {
    return globalThis[name] ?? null;
  } catch {
    return null;
  }
}

/** Run a storage operation; any failure (or missing storage) is reported as `ok: false`. */
function attempt(storage, fn) {
  if (!storage) return { ok: false, value: null };
  try {
    return { ok: true, value: fn(storage) };
  } catch {
    return { ok: false, value: null };
  }
}

/**
 * @param {{ local?: Storage|null, session?: Storage|null, shared?: boolean }} [storages] defaults to the browser's
 *   localStorage and sessionStorage. `shared` (default: whether the site ships a Spotify Client ID) means no Client ID
 *   is ever stored: one saved earlier is removed at once, saving refuses and loading gives null.
 */
export function createStore(storages = {}) {
  const local = 'local' in storages ? storages.local : browserStorage('localStorage');
  const session = 'session' in storages ? storages.session : browserStorage('sessionStorage');
  const shared = 'shared' in storages ? Boolean(storages.shared) : sharedSpotifyClientId() !== null;

  // In-memory copies, used only for a value that could not be written to storage.
  let memClientId = null;
  let memPool = null;
  let memService = null;
  let memYouTubeImportedAt = null;
  let memSpotifyImportedAt = null;

  const read = (storage, key) => attempt(storage, (s) => s.getItem(key));
  const write = (storage, key, value) => attempt(storage, (s) => (s.setItem(key, value), true)).ok;
  const remove = (storage, key) => attempt(storage, (s) => (s.removeItem(key), true)).ok;
  /** Remove a key under both its current and its legacy name. */
  const removeBoth = (storage, key) => {
    remove(storage, key);
    remove(storage, LEGACY_KEYS[key]);
  };

  // One-time, idempotent move from the spotifort names: where the new key is absent and the old one present, copy the
  // value and drop the old key (only once the copy is written). An existing new key is never overwritten.
  for (const storage of [local, session]) {
    for (const [key, legacy] of Object.entries(LEGACY_KEYS)) {
      const current = read(storage, key);
      if (!current.ok || current.value !== null) continue;
      const old = read(storage, legacy);
      if (old.ok && old.value !== null && write(storage, key, old.value)) remove(storage, legacy);
    }
  }

  // The site ships its own Client ID: a visitor's own, saved before, is no longer used, so it is not kept either.
  if (shared) {
    for (const storage of [local, session]) removeBoth(storage, CLIENT_ID_KEY);
  }

  return {
    /**
     * Save the Client ID: localStorage when `remember`, otherwise sessionStorage (and removed from the other).
     * @param {string} id
     * @param {{ remember?: boolean }} [options]
     * @returns {boolean} false if the id is not a valid Client ID, or the site ships its own (nothing is stored)
     */
    saveClientId(id, { remember = false } = {}) {
      if (shared || !isValidClientId(id)) return false;
      const [target, other] = remember ? [local, session] : [session, local];
      removeBoth(other, CLIENT_ID_KEY);
      memClientId = write(target, CLIENT_ID_KEY, id) ? null : id;
      return true;
    },

    /** @returns {string|null} a valid stored Client ID; invalid stored values are discarded; always null when shared */
    loadClientId() {
      if (shared) return null;
      for (const storage of [local, session]) {
        const { ok, value } = read(storage, CLIENT_ID_KEY);
        if (!ok || value === null) continue;
        if (isValidClientId(value)) return value;
        remove(storage, CLIENT_ID_KEY);
      }
      return memClientId;
    },

    /**
     * Remember the pool (localStorage). Failure keeps it in memory for this page load.
     * @param {{ entries: object[] }} pool
     */
    savePool(pool) {
      const text = serialise(pool);
      memPool = write(local, POOL_KEY, text) ? null : text;
    },

    /** @returns {{ entries: object[] }} the stored pool, validated; empty if none or unreadable */
    loadPool() {
      const { ok, value } = read(local, POOL_KEY);
      if (ok && typeof value === 'string') return deserialise(value);
      return memPool ? deserialise(memPool) : emptyPool();
    },

    /**
     * Remember which service the visitor listens on (localStorage). Unknown values are refused.
     * @param {string} service one of SERVICES
     * @returns {boolean} false if the value is not a known service (nothing is stored)
     */
    saveService(service) {
      if (!isValidService(service)) return false;
      memService = write(local, SERVICE_KEY, service) ? null : service;
      return true;
    },

    /** @returns {string} the stored service, or DEFAULT_SERVICE; an invalid stored value is discarded */
    loadService() {
      const { ok, value } = read(local, SERVICE_KEY);
      if (ok && value !== null) {
        if (isValidService(value)) return value;
        remove(local, SERVICE_KEY);
      }
      return memService ?? DEFAULT_SERVICE;
    },

    /** @returns {boolean} true when a valid service choice is stored (or held in memory), so loadService() is not just the default */
    hasSavedService() {
      const { ok, value } = read(local, SERVICE_KEY);
      if (ok && value !== null) return isValidService(value);
      return memService !== null;
    },

    /**
     * Remember when the YouTube Music artists in the pool were imported (localStorage, milliseconds since the epoch).
     * @param {number} time
     * @returns {boolean} false for a value that is not a positive whole number (nothing is stored)
     */
    saveYouTubeImportedAt(time) {
      if (!Number.isSafeInteger(time) || time <= 0) return false;
      memYouTubeImportedAt = write(local, YOUTUBE_IMPORTED_KEY, String(time)) ? null : time;
      return true;
    },

    /** @returns {number|null} the stored import time; a malformed stored value is discarded */
    loadYouTubeImportedAt() {
      const { ok, value } = read(local, YOUTUBE_IMPORTED_KEY);
      if (ok && value !== null) {
        const time = /^\d{1,16}$/.test(value) ? Number(value) : NaN;
        if (Number.isSafeInteger(time) && time > 0) return time;
        remove(local, YOUTUBE_IMPORTED_KEY);
      }
      return memYouTubeImportedAt;
    },

    /** Forget the YouTube Music import time (its artists were removed from the pool). */
    clearYouTubeImportedAt() {
      removeBoth(local, YOUTUBE_IMPORTED_KEY);
      memYouTubeImportedAt = null;
    },

    /**
     * Remember when the Spotify library artists in the pool were imported (localStorage, milliseconds since the epoch).
     * @param {number} time
     * @returns {boolean} false for a value that is not a positive whole number (nothing is stored)
     */
    saveSpotifyImportedAt(time) {
      if (!Number.isSafeInteger(time) || time <= 0) return false;
      memSpotifyImportedAt = write(local, SPOTIFY_IMPORTED_KEY, String(time)) ? null : time;
      return true;
    },

    /** @returns {number|null} the stored import time; a malformed stored value is discarded */
    loadSpotifyImportedAt() {
      const { ok, value } = read(local, SPOTIFY_IMPORTED_KEY);
      if (ok && value !== null) {
        const time = /^\d{1,16}$/.test(value) ? Number(value) : NaN;
        if (Number.isSafeInteger(time) && time > 0) return time;
        remove(local, SPOTIFY_IMPORTED_KEY);
      }
      return memSpotifyImportedAt;
    },

    /** Forget the Spotify import time (its artists were removed from the pool). */
    clearSpotifyImportedAt() {
      removeBoth(local, SPOTIFY_IMPORTED_KEY);
      memSpotifyImportedAt = null;
    },

    /** Clear the pool, the Client ID, the service preference and the import times from both storages and memory. */
    forgetAll() {
      for (const storage of [local, session]) {
        for (const key of Object.keys(LEGACY_KEYS)) removeBoth(storage, key);
        removeBoth(storage, SPOTIFY_IMPORTED_KEY);
      }
      memClientId = null;
      memPool = null;
      memService = null;
      memYouTubeImportedAt = null;
      memSpotifyImportedAt = null;
    },
  };
}
