// Apple Music sign-in for the read-only Apple Music import, through MusicKit JS v3. Apple documents no other way to get
// a Music User Token on the web, and MusicKit JS may not be bundled or re-hosted, so it is loaded from Apple's CDN, and
// only when the visitor presses Continue in the Apple Music panel: no ordinary visit loads any Apple code.
//
// authorize() opens Apple's sign-in window (a popup). Browsers allow a popup only straight from a click, and loading and
// configuring MusicKit takes a moment, so it is two clicks: Continue loads MusicKit, then "Sign in to Apple Music" calls
// authorizeAppleMusic(), which calls MusicKit's authorize() before anything else (no await in between).
//
// Tokens and storage. MusicKit keeps the Music User Token in localStorage by itself (keys music.<team id>.media-user-token,
// .itua and .itre, seen live). This site never keeps an access token in storage, so the user token is used for one
// import only: as soon as the import finishes or fails, signOutAppleMusic() calls MusicKit's unauthorize() and then
// removes every remaining "music." key from localStorage and sessionStorage (this site has no keys of its own with that
// prefix). Remove on the Apple Music chip and "Forget my data" do the same, and so does every page load (a tab closed
// mid-import could leave keys behind); when MusicKit is not loaded they remove the keys directly and never load it just
// for that. So Refresh always signs in again. The user token itself is held only in the caller's memory during the import.

import { log } from './log.js';

export const MUSICKIT_URL = 'https://js-cdn.music.apple.com/musickit/v3/musickit.js';
/** The name and build MusicKit shows Apple (the Media ID's description is what the sign-in window shows visitors). */
export const APP = { name: 'Fortcast', build: '1' };
export const STORAGE_PREFIX = 'music.';
export const LOAD_TIMEOUT_MS = 20000;

/** Sign-in failed. kind: 'load' (MusicKit did not load), 'popup' (the window was blocked or closed), 'declined',
 * 'subscription', 'config', 'other'. */
export class AppleAuthError extends Error {
  constructor(message, { kind } = {}) {
    super(message);
    this.name = 'AppleAuthError';
    this.kind = kind;
  }
}

let instance = null; // the configured MusicKit instance, once Continue has loaded it
let loading = null;
let preparing = null; // the in-flight prepareMusicKit, so two quick Continue clicks configure MusicKit once

/**
 * Keys MusicKit wrote to a storage (by name; this site's own keys never start with "music.").
 * @param {Iterable<string>} keys
 * @returns {string[]}
 */
export function musicKitStorageKeys(keys) {
  return [...keys].filter((k) => typeof k === 'string' && k.startsWith(STORAGE_PREFIX));
}

const storageKeys = (s) => {
  const out = [];
  for (let i = 0; i < s.length; i++) out.push(s.key(i));
  return out;
};

const browserStorages = () => {
  const out = [];
  for (const name of ['localStorage', 'sessionStorage']) {
    try {
      if (globalThis[name]) out.push(globalThis[name]);
    } catch { /* blocked site data */ }
  }
  return out;
};

/**
 * Remove every MusicKit key from the given storages, then check that none is left.
 * @param {Storage[]} [storages] defaults to this page's localStorage and sessionStorage
 * @returns {{ removed: number, left: number }} left: keys that could not be removed (should be 0)
 */
export function clearMusicKitStorage(storages = browserStorages()) {
  let removed = 0;
  let left = 0;
  for (const s of storages) {
    try {
      for (const k of musicKitStorageKeys(storageKeys(s))) {
        s.removeItem(k);
        removed++;
      }
      left += musicKitStorageKeys(storageKeys(s)).length;
    } catch {
      left++; // unreadable storage: nothing more can be done from here
    }
  }
  if (left) log.warn(`MusicKit storage: ${left} key(s) could not be removed`);
  return { removed, left };
}

/**
 * What kind of failure a rejected authorize() was. MusicKit's error codes are not documented for v3; these follow its
 * MKError reasons and plain words, and anything else is treated as a sign-in window that did not finish.
 * @param {unknown} err
 * @returns {'popup'|'declined'|'subscription'|'other'}
 */
export function authFailureKind(err) {
  if (err instanceof AppleAuthError && err.kind) return err.kind;
  const text = `${err?.errorCode ?? ''} ${err?.reason ?? ''} ${err?.name ?? ''} ${err?.message ?? (typeof err === 'string' ? err : '')}`.toUpperCase();
  if (/SUBSCRIPTION/.test(text)) return 'subscription';
  if (/ACCESS_DENIED|UNAUTHORIZED|DENIED|DECLINED/.test(text)) return 'declined';
  if (/POPUP|POP-UP|BLOCKED|CLOSED|CANCEL|AUTHORIZATION_ERROR|USER_INTERACTION/.test(text)) return 'popup';
  return 'other';
}

/**
 * Add MusicKit's script to the page (once) and wait for it.
 * @param {{ doc?: Document, win?: Window, timeoutMs?: number }} [env] injectable for tests
 * @returns {Promise<object>} the MusicKit global
 */
export function loadMusicKit({ doc = document, win = window, timeoutMs = LOAD_TIMEOUT_MS } = {}) {
  if (win.MusicKit?.configure) return Promise.resolve(win.MusicKit);
  if (loading) return loading;
  loading = new Promise((resolve, reject) => {
    const script = doc.createElement('script');
    let timer = null;
    const finish = (ok) => {
      clearTimeout(timer);
      doc.removeEventListener('musickitloaded', onLoaded);
      if (ok && win.MusicKit?.configure) return resolve(win.MusicKit);
      script.remove();
      loading = null; // a later Continue tries again
      reject(new AppleAuthError('MusicKit did not load', { kind: 'load' }));
    };
    const onLoaded = () => finish(true);
    doc.addEventListener('musickitloaded', onLoaded);
    script.addEventListener('load', () => {
      // v3 announces itself with the musickitloaded event; take the global at once if it is already there.
      if (win.MusicKit?.configure) finish(true);
    });
    script.addEventListener('error', () => finish(false));
    timer = setTimeout(() => finish(false), timeoutMs);
    script.src = MUSICKIT_URL;
    script.async = true;
    doc.head.append(script);
  });
  return loading;
}

/**
 * Load and configure MusicKit (Continue). Resolves once the sign-in can be opened.
 * @param {string} developerToken
 * @param {{ doc?: Document, win?: Window, timeoutMs?: number }} [env]
 */
export function prepareMusicKit(developerToken, env) {
  if (instance) return Promise.resolve(instance);
  if (!preparing) preparing = configureMusicKit(developerToken, env).finally(() => { preparing = null; });
  return preparing;
}

async function configureMusicKit(developerToken, env) {
  const MusicKit = await loadMusicKit(env);
  try {
    // suppressErrorDialog: MusicKit would otherwise add its own dialog markup to the page (with inline styles the CSP refuses).
    instance = await MusicKit.configure({ developerToken, app: APP, suppressErrorDialog: true });
  } catch (err) {
    log.error('MusicKit configure failed:', err?.message ?? String(err));
    throw new AppleAuthError('MusicKit could not be configured', { kind: 'config' });
  }
  if (!instance) instance = MusicKit.getInstance?.() ?? null;
  if (!instance) throw new AppleAuthError('MusicKit could not be configured', { kind: 'config' });
  return instance;
}

/** @returns {boolean} whether MusicKit is loaded and configured in this page (the sign-in can open at once) */
export function musicKitReady() {
  return Boolean(instance);
}

/**
 * Open Apple's sign-in. Call it straight from a click handler: authorize() runs before any await, so the browser lets
 * its popup open. Resolves with the Music User Token, which the caller keeps in memory for one import only.
 * @returns {Promise<string>}
 */
export function authorizeAppleMusic() {
  if (!instance) return Promise.reject(new AppleAuthError('MusicKit is not ready', { kind: 'other' }));
  let pending;
  try {
    pending = instance.authorize();
  } catch (err) {
    return Promise.reject(new AppleAuthError('authorize failed', { kind: authFailureKind(err) }));
  }
  return Promise.resolve(pending).then(
    (token) => {
      const t = typeof token === 'string' && token ? token : instance.musicUserToken;
      if (typeof t !== 'string' || !t) throw new AppleAuthError('no user token', { kind: 'popup' });
      return t;
    },
    (err) => {
      log.warn('Apple Music sign-in failed:', err?.errorCode ?? err?.message ?? String(err));
      throw new AppleAuthError('authorize failed', { kind: authFailureKind(err) });
    }
  );
}

/**
 * End the Apple Music session: MusicKit's unauthorize() when it is loaded, then remove every MusicKit key from storage
 * whatever happened. Never rejects and never loads MusicKit.
 * @param {{ storages?: Storage[] }} [options]
 * @returns {Promise<{ removed: number, left: number }>}
 */
export async function signOutAppleMusic({ storages } = {}) {
  if (instance) {
    try {
      await instance.unauthorize();
    } catch (err) {
      log.warn('MusicKit unauthorize failed:', err?.message ?? String(err));
    }
  }
  return storages ? clearMusicKitStorage(storages) : clearMusicKitStorage();
}

/** Tests only: forget the configured instance. */
export function resetAppleAuthForTests() {
  instance = null;
  loading = null;
  preparing = null;
}
