// The Google login for the YouTube Music import: the login URL, the state round trip and reading the fragment on
// /callback. No DOM environment: window.location/history, sessionStorage and document are stubbed per test.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import {
  clearYouTubeAuth, getYouTubeToken, revokeYouTubeToken, isYouTubeCallback, isYouTubeState, parseOAuthFragment, startYouTubeAuth, takeYouTubeCallback, youtubeAuthUrl,
  HANDOFF_PROPERTY, LOGIN_MESSAGES, YOUTUBE_SCOPE, YOUTUBE_STATE_KEY,
} from '../src/youtube-auth.js';

const CLIENT = '123-abc.apps.googleusercontent.com';
const TOKEN = 'ya29.a0AfB_byC-token_value';
const NOW = 1_800_000_000_000;

function stubBrowser({ search = '', hash = '', handoff } = {}) {
  const store = new Map();
  const sessionStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  const clicked = [];
  const document = {
    title: 't',
    body: { appendChild: () => {} },
    createElement: () => ({ click() { clicked.push(this.href); }, remove() {} }),
  };
  const replaceState = vi.fn();
  vi.stubGlobal('sessionStorage', sessionStorage);
  vi.stubGlobal('document', document);
  const win = { location: { search, hash, origin: 'https://spotifort.com', pathname: '/callback' }, history: { replaceState } };
  if (handoff !== undefined) win[HANDOFF_PROPERTY] = handoff;
  vi.stubGlobal('window', win);
  return { store, clicked, replaceState, win };
}

/** Start a login, then come back to /callback with the given fragment (STATE is replaced by the real state). */
function roundTrip(fragment) {
  const first = stubBrowser();
  startYouTubeAuth(CLIENT);
  const state = new URL(first.clicked[0]).searchParams.get('state');
  const saved = new Map(first.store);
  const back = stubBrowser({ hash: fragment.replace('STATE', encodeURIComponent(state)) });
  for (const [k, v] of saved) back.store.set(k, v);
  return { state, back, result: takeYouTubeCallback({ now: NOW }) };
}

afterEach(() => {
  clearYouTubeAuth();
  vi.unstubAllGlobals();
});

describe('youtubeAuthUrl / startYouTubeAuth', () => {
  it('builds an implicit-flow URL with only the read-only scope and no include_granted_scopes', () => {
    const url = new URL(youtubeAuthUrl({ clientId: CLIENT, redirectUri: 'https://spotifort.com/callback', state: 's.youtube' }));
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: CLIENT,
      redirect_uri: 'https://spotifort.com/callback',
      response_type: 'token',
      scope: YOUTUBE_SCOPE,
      state: 's.youtube',
    });
    expect(YOUTUBE_SCOPE).toBe('https://www.googleapis.com/auth/youtube.readonly');
  });
  it('stores a fresh ".youtube" state under its own key and redirects to <origin>/callback', () => {
    const { store, clicked } = stubBrowser();
    startYouTubeAuth(CLIENT);
    const url = new URL(clicked[0]);
    const state = url.searchParams.get('state');
    expect(state).toMatch(/^[A-Za-z0-9_-]{32}\.youtube$/);
    expect(store.get(YOUTUBE_STATE_KEY)).toBe(state);
    expect(store.has('fortcast_oauth_state')).toBe(false); // the Spotify login's key is untouched
    expect(url.searchParams.get('redirect_uri')).toBe('https://spotifort.com/callback');
  });
  it('refuses without a client id, storing nothing', () => {
    const { store, clicked } = stubBrowser();
    expect(() => startYouTubeAuth('')).toThrow();
    expect(store.size).toBe(0);
    expect(clicked).toEqual([]);
  });
});

describe('parseOAuthFragment / isYouTubeCallback', () => {
  it('reads a token answer', () => {
    expect(parseOAuthFragment(`#access_token=${TOKEN}&token_type=Bearer&expires_in=3599&state=x.youtube&scope=${encodeURIComponent(YOUTUBE_SCOPE)}`)).toEqual({
      accessToken: TOKEN, expiresIn: '3599', state: 'x.youtube', error: null, scope: YOUTUBE_SCOPE, tokenType: 'Bearer',
    });
  });
  it('is null for an empty fragment and for a share link, which are never logins', () => {
    for (const hash of ['', '#', '#s=2027.AbC', '#s=access_token', '#foo=bar', null, 5]) expect(parseOAuthFragment(hash)).toBeNull();
    expect(isYouTubeCallback({ search: '', hash: '#s=2027.AbC' })).toBe(false);
  });
  it('never takes a Spotify answer (?code= in the query) for YouTube, whatever the fragment holds', () => {
    expect(isYouTubeCallback({ search: '?code=c&state=abc.library', hash: '#access_token=t&state=x.youtube' })).toBe(false);
    expect(isYouTubeCallback({ search: '?code=c&state=x.youtube', hash: '' })).toBe(false);
  });
  it('tells a Spotify answer (?code=) from a YouTube one', () => {
    expect(isYouTubeCallback({ search: '?code=c&state=abc.library', hash: '' })).toBe(false);
    expect(isYouTubeCallback({ search: '?error=access_denied&state=abc.playlist', hash: '' })).toBe(false);
    expect(isYouTubeCallback({ search: '', hash: '#access_token=t&state=x.youtube' })).toBe(true);
    expect(isYouTubeCallback({ search: '', hash: '#error=access_denied&state=x.youtube' })).toBe(true);
    expect(isYouTubeCallback({ search: '?error=access_denied&state=x.youtube', hash: '' })).toBe(true);
  });
  it('isYouTubeState wants the suffix after something', () => {
    expect(isYouTubeState('abc.youtube')).toBe(true);
    for (const s of ['.youtube', 'abc.library', 'abc.playlist', 'youtube', null, 3]) expect(isYouTubeState(s)).toBe(false);
  });
});

describe('takeYouTubeCallback', () => {
  it('keeps the token in memory with its expiry, removes the state and cleans the URL first', () => {
    const { back, result } = roundTrip(`#access_token=${TOKEN}&token_type=Bearer&expires_in=3600&state=STATE&scope=${encodeURIComponent(YOUTUBE_SCOPE)}`);
    expect(result).toEqual({ ok: true });
    expect(back.replaceState).toHaveBeenCalledWith(null, 't', '/');
    expect(back.store.has(YOUTUBE_STATE_KEY)).toBe(false);
    expect(getYouTubeToken(NOW)).toBe(TOKEN);
    expect(getYouTubeToken(NOW + 58 * 60 * 1000)).toBe(TOKEN);
    expect(getYouTubeToken(NOW + 59 * 60 * 1000 + 1)).toBeNull(); // a minute's margin before Google's hour is up
  });
  it('writes the token to no storage', () => {
    const { back } = roundTrip(`#access_token=${TOKEN}&expires_in=3600&state=STATE`);
    expect([...back.store.values()].some((v) => v.includes(TOKEN))).toBe(false);
  });
  it('runs once: a replayed answer is rejected because the state is gone', () => {
    const { state, back } = roundTrip(`#access_token=${TOKEN}&state=STATE`);
    clearYouTubeAuth();
    const again = stubBrowser({ hash: `#access_token=${TOKEN}&state=${state}` });
    for (const [k, v] of back.store) again.store.set(k, v);
    expect(takeYouTubeCallback({ now: NOW })).toEqual({ ok: false, message: LOGIN_MESSAGES.mismatch });
    expect(getYouTubeToken(NOW)).toBeNull();
    expect(again.replaceState).toHaveBeenCalled();
  });
  it('rejects a state mismatch (forged answer), keeping the stored state for the login in progress', () => {
    const first = stubBrowser();
    startYouTubeAuth(CLIENT);
    const stored = first.store.get(YOUTUBE_STATE_KEY);
    const back = stubBrowser({ hash: `#access_token=${TOKEN}&state=forged.youtube` });
    back.store.set(YOUTUBE_STATE_KEY, stored);
    expect(takeYouTubeCallback({ now: NOW })).toEqual({ ok: false, message: LOGIN_MESSAGES.mismatch });
    expect(back.store.get(YOUTUBE_STATE_KEY)).toBe(stored);
    expect(back.replaceState).toHaveBeenCalledWith(null, 't', '/');
    expect(getYouTubeToken(NOW)).toBeNull();
  });
  it('rejects an answer with no stored state at all', () => {
    const back = stubBrowser({ hash: `#access_token=${TOKEN}&state=x.youtube` });
    expect(takeYouTubeCallback({ now: NOW })).toEqual({ ok: false, message: LOGIN_MESSAGES.mismatch });
    expect(back.replaceState).toHaveBeenCalled();
  });
  it('reports access_denied and other errors plainly', () => {
    expect(roundTrip('#error=access_denied&state=STATE').result).toEqual({ ok: false, message: LOGIN_MESSAGES.denied });
    clearYouTubeAuth();
    expect(roundTrip('#error=server_error&state=STATE').result).toEqual({ ok: false, message: LOGIN_MESSAGES.error });
    expect(getYouTubeToken(NOW)).toBeNull();
  });
  it('rejects a missing or malformed token, a non-Bearer token and a missing scope', () => {
    expect(roundTrip('#state=STATE&expires_in=3600').result).toEqual({ ok: false, message: LOGIN_MESSAGES.noToken });
    expect(roundTrip('#access_token=%3Cscript%3E&state=STATE').result).toEqual({ ok: false, message: LOGIN_MESSAGES.noToken });
    expect(roundTrip(`#access_token=${TOKEN}&token_type=mac&state=STATE`).result).toEqual({ ok: false, message: LOGIN_MESSAGES.noToken });
    expect(roundTrip(`#access_token=${TOKEN}&scope=email&state=STATE`).result).toEqual({ ok: false, message: LOGIN_MESSAGES.noScope });
    expect(getYouTubeToken(NOW)).toBeNull();
  });
  it('defaults a missing or junk expires_in to an hour', () => {
    roundTrip(`#access_token=${TOKEN}&expires_in=soon&state=STATE`);
    expect(getYouTubeToken(NOW + 30 * 60 * 1000)).toBe(TOKEN);
    expect(getYouTubeToken(NOW + 60 * 60 * 1000)).toBeNull();
  });
  it('leaves a Spotify answer and a share link alone (no URL change, nothing read)', () => {
    const spotify = stubBrowser({ search: '?code=c&state=abc.library' });
    expect(takeYouTubeCallback({ now: NOW })).toBeNull();
    expect(spotify.replaceState).not.toHaveBeenCalled();
    const share = stubBrowser({ hash: '#s=2027.AbC' });
    expect(takeYouTubeCallback({ now: NOW })).toBeNull();
    expect(share.replaceState).not.toHaveBeenCalled();
  });
  it('a login started under the spotifort name (before a deploy) still completes, and both names are removed', () => {
    const first = stubBrowser();
    startYouTubeAuth(CLIENT);
    const state = new URL(first.clicked[0]).searchParams.get('state');
    expect(first.store.has('fortcast_youtube_oauth_state')).toBe(true);
    const back = stubBrowser({ hash: `#access_token=${TOKEN}&state=${encodeURIComponent(state)}` });
    back.store.set('spotifort_youtube_oauth_state', state);
    expect(takeYouTubeCallback({ now: NOW })).toEqual({ ok: true });
    expect(back.store.size).toBe(0);
  });
  it('clearYouTubeAuth forgets the token and a half-finished login', () => {
    const { back } = roundTrip(`#access_token=${TOKEN}&state=STATE`);
    back.store.set(YOUTUBE_STATE_KEY, 'pending.youtube');
    clearYouTubeAuth();
    expect(getYouTubeToken(NOW)).toBeNull();
    expect(back.store.has(YOUTUBE_STATE_KEY)).toBe(false);
  });
});

describe('the handoff from public/oauth-handoff.js', () => {
  const source = readFileSync(new URL('../public/oauth-handoff.js', import.meta.url), 'utf8');
  /** Run the classic script as a browser would, in its own global scope. */
  function runHandoff({ pathname = '/callback', search = '', hash = '' } = {}) {
    const replaceState = vi.fn();
    const window = { location: { pathname, search, hash }, history: { replaceState } };
    runInNewContext(source, { window, document: { title: 't' }, URLSearchParams });
    return { window, replaceState };
  }

  it('uses the fortcast property name, in the script and in the reader', () => {
    expect(HANDOFF_PROPERTY).toBe('__fortcastOAuthFragment');
    expect(source).toContain('window.__fortcastOAuthFragment');
    expect(source).not.toMatch(/spotifort/i);
  });
  it('moves an OAuth fragment into memory and drops it from the address bar, keeping path and query', () => {
    for (const hash of [`#access_token=${TOKEN}&state=x.youtube`, '#error=access_denied&state=x.youtube', '#state=x.youtube']) {
      const { window, replaceState } = runHandoff({ hash, search: '?a=1' });
      expect(window[HANDOFF_PROPERTY]).toBe(hash);
      expect(replaceState).toHaveBeenCalledWith(null, 't', '/callback?a=1');
    }
  });
  it('does nothing for a share link, an empty fragment, another page or a Spotify answer', () => {
    for (const loc of [
      { hash: '#s=2027.AbC' },
      { hash: '' },
      { hash: '#' },
      { pathname: '/', hash: `#access_token=${TOKEN}&state=x.youtube` },
      { search: '?code=c&state=abc.library', hash: `#access_token=${TOKEN}&state=x.youtube` },
    ]) {
      const { window, replaceState } = runHandoff(loc);
      expect(window[HANDOFF_PROPERTY]).toBeUndefined();
      expect(replaceState).not.toHaveBeenCalled();
    }
  });
  it('takeYouTubeCallback reads the handed-over fragment once and deletes it', () => {
    const first = stubBrowser();
    startYouTubeAuth(CLIENT);
    const state = new URL(first.clicked[0]).searchParams.get('state');
    const saved = new Map(first.store);
    const back = stubBrowser({ hash: '', handoff: `#access_token=${TOKEN}&state=${encodeURIComponent(state)}` });
    for (const [k, v] of saved) back.store.set(k, v);
    expect(takeYouTubeCallback({ now: NOW })).toEqual({ ok: true });
    expect(HANDOFF_PROPERTY in back.win).toBe(false);
    expect(getYouTubeToken(NOW)).toBe(TOKEN);
  });
  it('falls back to location.hash when nothing was handed over', () => {
    expect(roundTrip(`#access_token=${TOKEN}&state=STATE`).result).toEqual({ ok: true });
  });
});

describe('revokeYouTubeToken', () => {
  const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
  const login = () => roundTrip(`#access_token=${TOKEN}&expires_in=3600&state=STATE`);
  const answer = (ok, status = ok ? 200 : 400) => vi.fn(async () => ({ ok, status }));

  it('posts the token form-encoded in the body to Google, and forgets it', async () => {
    login();
    const fetchFn = answer(true);
    expect(await revokeYouTubeToken({ fetch: fetchFn, now: NOW })).toBe('revoked');
    expect(fetchFn).toHaveBeenCalledTimes(1);
    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe(REVOKE_URL);
    expect(init.method).toBe('POST');
    expect(init.headers['Content-Type']).toBe('application/x-www-form-urlencoded');
    expect(init.body).toBe(`token=${encodeURIComponent(TOKEN)}`);
    expect(url).not.toContain(TOKEN);
    expect(getYouTubeToken(NOW)).toBeNull();
  });
  it('sends nothing without a token, or with an expired one', async () => {
    const fetchFn = answer(true);
    expect(await revokeYouTubeToken({ fetch: fetchFn, now: NOW })).toBe('none');
    login();
    expect(await revokeYouTubeToken({ fetch: fetchFn, now: NOW + 2 * 3600 * 1000 })).toBe('none');
    expect(fetchFn).not.toHaveBeenCalled();
    expect(getYouTubeToken(NOW)).toBeNull();
  });
  it('forgets the token when Google refuses', async () => {
    login();
    expect(await revokeYouTubeToken({ fetch: answer(false), now: NOW })).toBe('failed');
    expect(getYouTubeToken(NOW)).toBeNull();
  });
  it('treats a rejected fetch (network or CORS) as unconfirmed, does not throw, and forgets the token', async () => {
    login();
    const fetchFn = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    await expect(revokeYouTubeToken({ fetch: fetchFn, now: NOW })).resolves.toBe('unconfirmed');
    expect(getYouTubeToken(NOW)).toBeNull();
  });
  it('drops the token at once, before the request has finished', async () => {
    login();
    let release;
    const fetchFn = vi.fn(() => new Promise((r) => { release = r; }));
    const pending = revokeYouTubeToken({ fetch: fetchFn, now: NOW });
    expect(getYouTubeToken(NOW)).toBeNull();
    release({ ok: true });
    expect(await pending).toBe('revoked');
  });
});
