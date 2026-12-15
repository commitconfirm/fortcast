// The login purpose round trip and the in-memory scopes. No DOM environment: the few browser globals auth.js touches
// (window.location/history, sessionStorage, document for the redirect anchor, fetch) are stubbed per test.
import { describe, it, expect, vi, afterEach } from 'vitest';

// These tests cover the default mode, where each visitor brings their own Client ID (tests/spotify-mode.test.js covers
// the shared one), whatever src/spotify.config.js holds.
vi.mock('../src/spotify.config.js', () => ({ SPOTIFY_CLIENT_ID: '' }));
import { clearAuth, completeAuth, getAccessToken, hasScopes, startAuth, LIBRARY_SCOPES, PLAYLIST_SCOPE } from '../src/auth.js';

const CLIENT = 'a'.repeat(32);

function stubBrowser({ search = '' } = {}) {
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
  vi.stubGlobal('window', { location: { search }, history: { replaceState } });
  return { store, clicked, replaceState };
}

const tokenFetch = (body) => vi.fn(async () => ({ ok: true, json: async () => body }));

/** Start a login, then come back to /callback with the state Spotify returns. */
async function roundTrip(purpose, { tokenBody = { access_token: 'tok' }, returned, fetchImpl } = {}) {
  const first = stubBrowser();
  await startAuth(CLIENT, purpose);
  const url = new URL(first.clicked[0]);
  const state = url.searchParams.get('state');
  const saved = new Map(first.store);
  const back = stubBrowser({ search: `?code=c&state=${encodeURIComponent(returned ?? state)}` });
  for (const [k, v] of saved) back.store.set(k, v);
  vi.stubGlobal('fetch', fetchImpl ?? tokenFetch(tokenBody));
  return { url, state, back, result: completeAuth(CLIENT) };
}

afterEach(() => {
  clearAuth();
  vi.unstubAllGlobals();
});

describe('startAuth', () => {
  it('asks for the read-only library scopes by default, and carries the purpose in state', async () => {
    const { clicked } = stubBrowser();
    await startAuth(CLIENT);
    const url = new URL(clicked[0]);
    expect(url.searchParams.get('scope')).toBe(LIBRARY_SCOPES);
    expect(url.searchParams.get('state')).toMatch(/^[A-Za-z0-9._~-]{32}\.library$/);
  });
  it('asks only for playlist-modify-private for a playlist', async () => {
    const { clicked } = stubBrowser();
    await startAuth(CLIENT, 'playlist');
    const url = new URL(clicked[0]);
    expect(url.searchParams.get('scope')).toBe(PLAYLIST_SCOPE);
    expect(url.searchParams.get('state').endsWith('.playlist')).toBe(true);
  });
  it('throws on an unknown purpose before storing anything', async () => {
    const { store, clicked } = stubBrowser();
    await expect(startAuth(CLIENT, 'admin')).rejects.toThrow(/purpose/);
    expect(store.size).toBe(0);
    expect(clicked).toEqual([]);
  });
});

describe('stored login values', () => {
  it('are kept under the fortcast names', async () => {
    const { store } = stubBrowser();
    await startAuth(CLIENT);
    expect([...store.keys()].sort()).toEqual(['fortcast_oauth_state', 'fortcast_pkce_verifier']);
  });
  it('a login started under the spotifort names (before a deploy) still completes, and both names are removed', async () => {
    const first = stubBrowser();
    await startAuth(CLIENT);
    const legacy = new Map([['spotifort_oauth_state', first.store.get('fortcast_oauth_state')], ['spotifort_pkce_verifier', first.store.get('fortcast_pkce_verifier')]]);
    const back = stubBrowser({ search: `?code=c&state=${encodeURIComponent(legacy.get('spotifort_oauth_state'))}` });
    for (const [k, v] of legacy) back.store.set(k, v);
    vi.stubGlobal('fetch', tokenFetch({ access_token: 'tok' }));
    await expect(completeAuth(CLIENT)).resolves.toEqual({ token: 'tok', purpose: 'library' });
    expect(back.store.size).toBe(0);
  });
  it('clearAuth removes both the old and the new names', () => {
    const { store } = stubBrowser();
    for (const k of ['fortcast_oauth_state', 'fortcast_pkce_verifier', 'spotifort_oauth_state', 'spotifort_pkce_verifier']) store.set(k, 'x');
    clearAuth();
    expect(store.size).toBe(0);
  });
});

describe('completeAuth', () => {
  it('returns the purpose of a playlist login and records the scopes Spotify granted', async () => {
    const { result } = await roundTrip('playlist', { tokenBody: { access_token: 'tok', scope: 'playlist-modify-private' } });
    expect(await result).toEqual({ token: 'tok', purpose: 'playlist' });
    expect(getAccessToken()).toBe('tok');
    expect(hasScopes(PLAYLIST_SCOPE)).toBe(true);
    expect(hasScopes('user-library-read')).toBe(false);
  });
  it('runs once: a finished login removes the state and the verifier and cleans the URL, so a replay is refused', async () => {
    const { state, back, result } = await roundTrip('playlist');
    await result;
    expect(back.store.size).toBe(0);
    expect(back.replaceState).toHaveBeenCalledWith(null, 't', '/');
    // The same callback URL again (reload, back button): there is no stored state to match.
    const again = stubBrowser({ search: `?code=c&state=${encodeURIComponent(state)}` });
    vi.stubGlobal('fetch', tokenFetch({ access_token: 'second' }));
    await expect(completeAuth(CLIENT)).rejects.toMatchObject({ purpose: null });
    expect(getAccessToken()).toBe('tok');
    expect(again.replaceState).toHaveBeenCalledWith(null, 't', '/');
  });
  it('hasScopes needs every scope asked for, not just one', async () => {
    const { result } = await roundTrip('library', { tokenBody: { access_token: 'tok', scope: 'user-library-read user-top-read' } });
    await result;
    expect(hasScopes('user-library-read user-top-read')).toBe(true);
    expect(hasScopes(LIBRARY_SCOPES)).toBe(false);
    expect(hasScopes('user-library-read playlist-modify-private')).toBe(false);
  });
  it('falls back to the requested scopes when Spotify does not list them', async () => {
    const { result } = await roundTrip('library', { tokenBody: { access_token: 'tok', scope: '  ' } });
    expect(await result).toEqual({ token: 'tok', purpose: 'library' });
    expect(hasScopes(LIBRARY_SCOPES)).toBe(true);
    expect(hasScopes(PLAYLIST_SCOPE)).toBe(false);
  });
  it('a mismatched state is rejected with the stored purpose, and nothing is granted', async () => {
    const { back, result } = await roundTrip('playlist', { returned: 'forged.playlist' });
    await expect(result).rejects.toMatchObject({ purpose: 'playlist', message: 'The login could not be verified. Please connect again from this page.' });
    expect(getAccessToken()).toBeNull();
    expect(hasScopes(PLAYLIST_SCOPE)).toBe(false);
    expect(back.store.size).toBe(2); // the login in progress is left intact
    // The purpose comes from the stored state, never from the forged one.
    const lib = await roundTrip('library', { returned: 'forged.playlist' });
    await expect(lib.result).rejects.toMatchObject({ purpose: 'library' });
  });
  /** Start a login, then come back to /callback with an error response carrying `state` (default: the right one). */
  async function errorRoundTrip(purpose, error, { returned } = {}) {
    const first = stubBrowser();
    await startAuth(CLIENT, purpose);
    const state = new URL(first.clicked[0]).searchParams.get('state');
    const saved = new Map(first.store);
    const back = stubBrowser({ search: `?error=${error}&state=${encodeURIComponent(returned ?? state)}` });
    for (const [k, v] of saved) back.store.set(k, v);
    return back;
  }
  it('access_denied words the message by the stored purpose, and removes both stored values', async () => {
    for (const [purpose, message] of [
      ['playlist', 'Spotify access was not allowed, so no playlist was made.'],
      ['library', 'Spotify access was not allowed, so nothing was imported.'],
    ]) {
      const back = await errorRoundTrip(purpose, 'access_denied');
      await expect(completeAuth(CLIENT)).rejects.toMatchObject({ purpose, message });
      expect(back.replaceState).toHaveBeenCalledWith(null, 't', '/');
      expect(back.store.size).toBe(0);
    }
  });
  it('an error response with a wrong or missing state is unverified: the login in progress stays, nothing is logged from the URL', async () => {
    const back = await errorRoundTrip('playlist', 'access_denied', { returned: 'forged.playlist' });
    await expect(completeAuth(CLIENT)).rejects.toMatchObject({ purpose: 'playlist', message: 'The login could not be verified. Please connect again from this page.' });
    expect(back.store.size).toBe(2);
    expect(back.replaceState).toHaveBeenCalledWith(null, 't', '/');
    const bare = stubBrowser({ search: '?error=access_denied' }); // no state at all, nothing stored
    await expect(completeAuth(CLIENT)).rejects.toMatchObject({ purpose: null, message: 'The login could not be verified. Please connect again from this page.' });
    expect(bare.replaceState).toHaveBeenCalled();
  });
  it('never logs the raw error value from the address bar', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      await errorRoundTrip('library', 'evil%3Cb%3Etext');
      await expect(completeAuth(CLIENT)).rejects.toMatchObject({ message: 'Spotify could not complete the login. Please try again.' });
      expect(spy).toHaveBeenCalled();
      expect(JSON.stringify(spy.mock.calls)).not.toMatch(/evil/);
    } finally {
      spy.mockRestore();
    }
  });
  it('cleans the URL before the token request starts', async () => {
    let cleanedBeforeFetch = false;
    const fetchImpl = vi.fn(async () => {
      cleanedBeforeFetch = window.history.replaceState.mock.calls.length > 0;
      return { ok: true, json: async () => ({ access_token: 'tok' }) };
    });
    const { result } = await roundTrip('library', { fetchImpl });
    await result;
    expect(cleanedBeforeFetch).toBe(true);
  });
  it('a lost Client ID ends the login: state and verifier are both removed, the URL is clean', async () => {
    const first = stubBrowser();
    await startAuth(CLIENT, 'library');
    const state = new URL(first.clicked[0]).searchParams.get('state');
    const back = stubBrowser({ search: `?code=c&state=${encodeURIComponent(state)}` });
    for (const [k, v] of first.store) back.store.set(k, v);
    await expect(completeAuth(null)).rejects.toMatchObject({ purpose: 'library', message: expect.stringContaining('Client ID was lost') });
    expect(back.store.size).toBe(0);
    expect(back.replaceState).toHaveBeenCalledTimes(1);
  });
  it('still cleans the URL when the token request fails', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: false, json: async () => ({ error: 'invalid_grant' }) }));
    const { back, result } = await roundTrip('library', { fetchImpl });
    await expect(result).rejects.toMatchObject({ purpose: 'library' });
    expect(back.replaceState).toHaveBeenCalledTimes(1);
  });
  it('returns null when this is not a callback', async () => {
    stubBrowser();
    expect(await completeAuth(CLIENT)).toBeNull();
  });
  it('clearAuth forgets the token and its scopes', async () => {
    const { result } = await roundTrip('playlist');
    await result;
    expect(hasScopes(PLAYLIST_SCOPE)).toBe(true);
    clearAuth();
    expect(hasScopes(PLAYLIST_SCOPE)).toBe(false);
    expect(hasScopes('')).toBe(false);
  });
});
