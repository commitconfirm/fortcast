// The two Spotify modes: each visitor brings their own Client ID ('own', the default), or the site ships one
// ('shared'). The predicate takes its value injected; the login, the store and the build checks are run here with a
// shipped Client ID mocked in, whatever src/spotify.config.js holds.
import { readFileSync } from 'node:fs';
import { describe, it, expect, vi, afterEach } from 'vitest';

const SHIPPED = vi.hoisted(() => '0123456789abcdef0123456789abcdef');
vi.mock('../src/spotify.config.js', () => ({ SPOTIFY_CLIENT_ID: SHIPPED }));

import { isValidClientId, sharedSpotifyClientId, spotifyMode, SPOTIFY_NOT_OPEN_MESSAGE } from '../src/core/spotify-client.js';
import { clearAuth, completeAuth, startAuth, hasScopes, LIBRARY_SCOPES, PLAYLIST_SCOPE } from '../src/auth.js';
import { createStore, CLIENT_ID_KEY, LEGACY_KEYS, POOL_KEY } from '../src/store.js';
import { applySpotifyMode } from '../scripts/lib/spotify-mode-html.js';
import { checkHtml, checkSecrets, checkSpotifyMode } from '../scripts/lib/check-dist.js';
import { playlistFailure, playlistOutcome, releasesStopText, searchStopText, spotifyImportFailureText } from '../src/app/state.js';

const OWN_ID = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';

describe('sharedSpotifyClientId / spotifyMode', () => {
  it('an empty value means each visitor brings their own Client ID', () => {
    for (const v of ['', '   ', undefined, null]) {
      expect(sharedSpotifyClientId(v ?? '')).toBe(null);
      expect(spotifyMode(v ?? '')).toBe('own');
    }
  });
  it('a valid Client ID turns shared mode on (surrounding spaces ignored)', () => {
    expect(sharedSpotifyClientId(OWN_ID)).toBe(OWN_ID);
    expect(sharedSpotifyClientId(` ${OWN_ID}\n`)).toBe(OWN_ID);
    expect(spotifyMode(OWN_ID)).toBe('shared');
  });
  it('a value that is set but not a Client ID throws, so the build stops', () => {
    for (const bad of ['abc', `${OWN_ID}0`, 'g'.repeat(32)]) {
      expect(() => sharedSpotifyClientId(bad)).toThrow(/spotify\.config\.js/);
      expect(() => spotifyMode(bad)).toThrow();
    }
  });
  it('defaults to the shipped value', () => {
    expect(sharedSpotifyClientId()).toBe(SHIPPED);
    expect(spotifyMode()).toBe('shared');
    expect(isValidClientId(SHIPPED)).toBe(true);
  });
});

// --- the login ---------------------------------------------------------------------------------------

function stubBrowser({ search = '' } = {}) {
  const store = new Map();
  vi.stubGlobal('sessionStorage', {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  });
  const clicked = [];
  vi.stubGlobal('document', { title: 't', body: { appendChild: () => {} }, createElement: () => ({ click() { clicked.push(this.href); }, remove() {} }) });
  vi.stubGlobal('window', { location: { search, origin: 'https://fortcast.app' }, history: { replaceState: vi.fn() } });
  return { store, clicked };
}

/** Start a login with `passed` as the caller's Client ID, come back to /callback, and finish it with `fetchImpl`. */
async function roundTrip(purpose, fetchImpl, passed = OWN_ID) {
  const first = stubBrowser();
  await startAuth(passed, purpose);
  const url = new URL(first.clicked[0]);
  const back = stubBrowser({ search: `?code=c&state=${encodeURIComponent(url.searchParams.get('state'))}` });
  for (const [k, v] of first.store) back.store.set(k, v);
  vi.stubGlobal('fetch', fetchImpl);
  return { url, result: completeAuth(passed) };
}

afterEach(() => {
  clearAuth();
  vi.unstubAllGlobals();
});

describe('login with a shipped Client ID', () => {
  it('sends the shipped id for a library login, with the read-only scopes, whatever the caller passes', async () => {
    for (const passed of [OWN_ID, null, '']) {
      const { clicked } = stubBrowser();
      await startAuth(passed, 'library');
      const url = new URL(clicked[0]);
      expect(url.searchParams.get('client_id')).toBe(SHIPPED);
      expect(url.searchParams.get('scope')).toBe(LIBRARY_SCOPES);
    }
  });
  it('sends the shipped id for a playlist login, with playlist-modify-private only', async () => {
    const { clicked } = stubBrowser();
    await startAuth(null, 'playlist');
    const url = new URL(clicked[0]);
    expect(url.searchParams.get('client_id')).toBe(SHIPPED);
    expect(url.searchParams.get('scope')).toBe(PLAYLIST_SCOPE);
  });
  it('exchanges the code with the shipped id, even when the caller has none', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: true, json: async () => ({ access_token: 'tok', scope: PLAYLIST_SCOPE }) }));
    const { result } = await roundTrip('playlist', fetchImpl, null);
    await expect(result).resolves.toEqual({ token: 'tok', purpose: 'playlist' });
    expect(new URLSearchParams(fetchImpl.mock.calls[0][1].body).get('client_id')).toBe(SHIPPED);
    expect(hasScopes(PLAYLIST_SCOPE)).toBe(true);
  });
  it('a 403 on the token exchange says the connection is not open to everyone yet, not anything about a Client ID', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 403, json: async () => ({ error: 'access_denied' }) }));
    const { result } = await roundTrip('library', fetchImpl);
    await expect(result).rejects.toMatchObject({ purpose: 'library', message: SPOTIFY_NOT_OPEN_MESSAGE });
  });
  it('"user not registered" on the token exchange says the same', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 400, json: async () => ({ error: 'invalid_request', error_description: 'User not registered in the Developer Dashboard' }) }));
    const { result } = await roundTrip('playlist', fetchImpl);
    await expect(result).rejects.toMatchObject({ purpose: 'playlist', message: SPOTIFY_NOT_OPEN_MESSAGE });
  });
  it('any other refused exchange asks to try again, without mentioning a Client ID or the setup guide', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 400, json: async () => ({ error: 'invalid_grant' }) }));
    const { result } = await roundTrip('library', fetchImpl);
    const err = await result.catch((e) => e);
    expect(err.message).toBe('Spotify did not accept the login. Please try again.');
  });
});

// --- storage -----------------------------------------------------------------------------------------

const memStorage = (initial = {}) => {
  const data = { ...initial };
  return { data, getItem: (k) => (k in data ? data[k] : null), setItem: (k, v) => void (data[k] = String(v)), removeItem: (k) => void delete data[k] };
};

describe('store with a shipped Client ID', () => {
  it('removes a Client ID saved earlier, under the current and the old names, from both storages', () => {
    const local = memStorage({ [CLIENT_ID_KEY]: OWN_ID, [POOL_KEY]: 'x' });
    const session = memStorage({ [LEGACY_KEYS[CLIENT_ID_KEY]]: OWN_ID });
    const s = createStore({ local, session });
    expect(local.data[CLIENT_ID_KEY]).toBeUndefined();
    expect(session.data[CLIENT_ID_KEY]).toBeUndefined();
    expect(session.data[LEGACY_KEYS[CLIENT_ID_KEY]]).toBeUndefined();
    expect(local.data[POOL_KEY]).toBe('x'); // nothing else is touched
    expect(s.loadClientId()).toBe(null);
  });
  it('stores no Client ID', () => {
    const local = memStorage(), session = memStorage();
    const s = createStore({ local, session });
    expect(s.saveClientId(OWN_ID, { remember: true })).toBe(false);
    expect(s.saveClientId(OWN_ID)).toBe(false);
    expect(local.data).toEqual({});
    expect(session.data).toEqual({});
    expect(s.loadClientId()).toBe(null);
  });
  it('"shared: false" keeps the bring-your-own behaviour', () => {
    const local = memStorage({ [CLIENT_ID_KEY]: OWN_ID });
    const s = createStore({ local, session: memStorage(), shared: false });
    expect(s.loadClientId()).toBe(OWN_ID);
  });
  it('Forget my data still clears everything', () => {
    const local = memStorage(), session = memStorage();
    const s = createStore({ local, session });
    s.saveService('tidal');
    s.saveYouTubeImportedAt(5);
    s.forgetAll();
    expect(local.data).toEqual({});
    expect(session.data).toEqual({});
  });
});

// --- wording -----------------------------------------------------------------------------------------

describe('view-model wording', () => {
  const shared = { shared: true };
  it('no shared-mode message mentions a Client ID', () => {
    const texts = [
      searchStopText('quota', shared),
      releasesStopText('quota', shared),
      ...['auth', 'forbidden', 'scope', 'quota', 'rate', 'http', 'network', 'data', 'other'].map((kind) => playlistFailure({ kind }, shared).text),
      ...['auth', 'forbidden', 'quota'].map((kind) => spotifyImportFailureText({ kind, message: 'Spotify’s daily limit for your Client ID has been reached.' }, shared)),
      SPOTIFY_NOT_OPEN_MESSAGE,
    ];
    for (const t of texts) expect(t).not.toMatch(/client id/i);
  });
  it('the daily limit is Fortcast’s in shared mode, the visitor’s Client ID’s otherwise', () => {
    expect(searchStopText('quota', shared)).toMatch(/for Fortcast/);
    expect(releasesStopText('quota', shared)).toMatch(/for Fortcast/);
    expect(playlistFailure({ kind: 'quota' }, shared).text).toMatch(/for Fortcast/);
    expect(searchStopText('quota')).toMatch(/your Client ID/);
    expect(releasesStopText('quota')).toMatch(/your Client ID/);
    expect(playlistFailure({ kind: 'quota' }).text).toMatch(/your Client ID/);
  });
  it('the other stop reasons read the same in both modes', () => {
    for (const r of ['rate', 'errors', 'network']) expect(searchStopText(r, shared)).toBe(searchStopText(r));
    expect(releasesStopText('rate', shared)).toBe(releasesStopText('rate'));
  });
  it('a refused playlist request says the connection may not be open to this account yet', () => {
    expect(playlistFailure({ kind: 'forbidden' }, shared).text).toMatch(/not open to everyone yet/);
    expect(playlistFailure({ kind: 'forbidden' }).text).toMatch(/Client ID belongs to/);
  });
  it('playlistOutcome passes the mode to its notes', () => {
    const result = { status: 'created', name: 'P', url: 'https://open.spotify.com/playlist/x', trackCount: 3, artistCount: 1, plannedTracks: 3, searchStopReason: 'quota', releasesStopReason: 'quota', newestReleases: [], leftOut: [] };
    expect(playlistOutcome(result, shared).notes).toEqual([searchStopText('quota', shared), releasesStopText('quota', shared)]);
    expect(playlistOutcome(result).notes).toEqual([searchStopText('quota'), releasesStopText('quota')]);
  });
  it('a failed library import', () => {
    expect(spotifyImportFailureText({ kind: 'forbidden', message: 'Spotify did not allow this request.' }, shared)).toMatch(/may not be open to everyone yet/);
    expect(spotifyImportFailureText({ kind: 'forbidden', message: 'Spotify did not allow this request.' }, shared)).not.toBe(SPOTIFY_NOT_OPEN_MESSAGE);
    expect(spotifyImportFailureText({ kind: 'forbidden', message: 'Spotify did not allow this request.' })).toBe('Spotify did not allow this request.');
    expect(spotifyImportFailureText({ kind: 'auth' })).toBe('Your Spotify login has expired. Use Refresh to connect again.');
    expect(spotifyImportFailureText({ kind: 'auth' }, shared)).toBe('Your Spotify login has expired. Use Refresh to connect again.');
    expect(spotifyImportFailureText({ kind: 'http' })).toBe('Reading your Spotify library failed. Please try again.');
    expect(spotifyImportFailureText({ kind: 'quota', message: 'm' }, shared)).toMatch(/daily limit for Fortcast/);
  });
});

// --- build-time page variants ------------------------------------------------------------------------

describe('applySpotifyMode', () => {
  const page = ['<a>', '<!--spotify:own-->', '  own', '<!--spotify:shared-->', '  shared', '<!--spotify:end-->', '<b>', '  <!--spotify:shared-->', 'only shared', '  <!--spotify:end-->', ''].join('\n');
  it('keeps the branch for the mode and removes every marker line whole', () => {
    expect(applySpotifyMode(page, 'own')).toBe('<a>\n  own\n<b>\n');
    expect(applySpotifyMode(page, 'shared')).toBe('<a>\n  shared\n<b>\nonly shared\n');
  });
  it('keeps CRLF line breaks and a page without markers as is', () => {
    expect(applySpotifyMode('a\r\n<!--spotify:own-->\r\nb\r\n<!--spotify:end-->\r\nc', 'own')).toBe('a\r\nb\r\nc');
    expect(applySpotifyMode('x\ny', 'shared')).toBe('x\ny');
  });
  it('accepts spaces inside a marker comment', () => {
    const html = '<!-- spotify:own -->\na\n<!--  spotify:shared  -->\nb\n<!-- spotify:end -->\n';
    expect(applySpotifyMode(html, 'own')).toBe('a\n');
    expect(applySpotifyMode(html, 'shared')).toBe('b\n');
  });
  it('names an unknown marker kind', () => {
    expect(() => applySpotifyMode('<!--spotify:both-->\nx\n<!--spotify:end-->', 'own')).toThrow(/unknown spotify mode marker "both"/);
    expect(() => applySpotifyMode('<!-- spotify:Own -->', 'own')).toThrow(/alone on its line|unknown/);
  });
  it('refuses malformed blocks and unknown modes', () => {
    expect(() => applySpotifyMode('<!--spotify:end-->', 'own')).toThrow(/without a branch/);
    expect(() => applySpotifyMode('<!--spotify:own-->\nx', 'own')).toThrow(/not closed/);
    expect(() => applySpotifyMode('<!--spotify:own-->\n<!--spotify:own-->\n<!--spotify:end-->', 'own')).toThrow(/twice/);
    expect(() => applySpotifyMode('<p>x <!--spotify:own--></p>', 'own')).toThrow(/alone on its line/);
    expect(() => applySpotifyMode('x', 'mine')).toThrow(/Unknown/);
  });
});

describe('the pages in each mode', () => {
  const NAMES = ['index.html', 'setup.html', 'faq.html', 'privacy.html', 'terms.html', 'lineup.html', '404.html'];
  const source = Object.fromEntries(NAMES.map((n) => [n, readFileSync(new URL(`../src/${n}`, import.meta.url), 'utf8')]));
  const build = (mode) => Object.fromEntries(NAMES.map((n) => [n, applySpotifyMode(source[n], mode)]));
  const own = build('own');
  const shared = build('shared');
  const stripMarkers = (html) => html.replace(/^[ \t]*<!--spotify:(?:own|shared|end)-->[ \t]*\r?\n/gm, '');

  it('bring-your-own mode: each page is its source without the marker lines and the shared-only lines', () => {
    for (const n of NAMES) {
      expect(own[n]).not.toMatch(/spotify:(own|shared|end)/);
      expect(stripMarkers(source[n]).length).toBeGreaterThanOrEqual(own[n].length);
    }
    expect(checkSpotifyMode(own, null)).toEqual([]);
    expect(own['index.html']).toContain('id="client-id"');
    expect(own['index.html']).toContain('href="/faq#client-id"');
    expect(own['faq.html']).toContain('id="client-id"');
    expect(own['faq.html']).toContain('href="/setup"');
    expect(own['setup.html']).toContain('Step-by-Step Instructions');
  });
  it('shared mode: no Client ID field and no link to /setup or /why anywhere; /setup says no Client ID is needed and /faq has no Client ID question', () => {
    expect(checkSpotifyMode(shared, SHIPPED)).toEqual([]);
    for (const n of NAMES) expect(shared[n]).not.toMatch(/spotify:(own|shared|end)/);
    expect(shared['index.html']).toContain('id="connect-btn"');
    expect(shared['index.html']).not.toMatch(/Remember my Client ID|paste its Client ID|Spotify Premium/);
    expect(shared['setup.html']).toMatch(/You no longer need a Client ID/);
    expect(shared['setup.html']).not.toContain('Step-by-Step Instructions');
    expect(shared['faq.html']).not.toContain('id="client-id"');
    expect(shared['faq.html']).not.toMatch(/Why do I need a Spotify Client ID/);
    expect(shared['faq.html']).not.toMatch(/client id/i);
    expect(shared['faq.html']).not.toMatch(/need no setup|nothing for you to set up/);
    expect(own['faq.html']).toMatch(/Remember my Client ID on this device/);
    expect(own['faq.html']).toMatch(/needs no Client ID either/);
    expect(shared['faq.html']).toMatch(/Use at your own risk/);
    expect(shared['index.html']).toContain('href="/faq"');
    expect(shared['index.html']).not.toContain('/faq#client-id');
  });
  it('shared mode: the privacy policy describes the shared app and stores no Client ID', () => {
    const p = shared['privacy.html'];
    expect(p).toMatch(/using Fortcast's own Spotify\s+app/);
    expect(p).toMatch(/no client secret/);
    expect(p).not.toMatch(/your own Spotify Client ID|your own Spotify developer app|Remember my Client ID/);
    expect(own['privacy.html']).toMatch(/your own Spotify developer app/);
  });
  it('both modes pass the HTML checks (CSP: no inline script, no leftover marker)', () => {
    const filled = (html) => html.replace(/%FESTIVAL_[A-Z_]*%/g, 'x'); // the build fills these in a later step
    for (const pages of [own, shared]) for (const n of NAMES) expect(checkHtml(n, filled(pages[n]))).toEqual([]);
    expect(checkHtml('x.html', '<p>a</p>\n<!--spotify:own-->\n')).toEqual(['x.html: leftover <!--spotify:…--> mode marker']);
  });
});

describe('check-dist in each mode', () => {
  it('a page built for the wrong mode is reported', () => {
    const ownIndex = '<input id="client-id"><a href="/why">w</a>';
    expect(checkSpotifyMode({ 'index.html': ownIndex }, null)).toEqual([]);
    expect(checkSpotifyMode({ 'index.html': ownIndex }, SHIPPED)).toEqual([
      'index.html: has a Client ID field, but the site ships its own Client ID',
      'index.html: links to /why, which is not needed when the site ships its own Client ID',
    ]);
    expect(checkSpotifyMode({ 'index.html': '<p>no field</p>' }, null)).toHaveLength(1);
    expect(checkSpotifyMode({ 'why.html': '<a href="/setup">s</a>' }, SHIPPED)).toHaveLength(1);
    expect(checkSpotifyMode({ 'faq.html': '<div class="why-section" id="client-id">q</div>' }, SHIPPED)).toHaveLength(1);
    expect(checkSpotifyMode({ 'index.html': '<a href="/faq#client-id">q</a>' }, SHIPPED)).toHaveLength(1);
    expect(checkSpotifyMode({ 'faq.html': '<p>The import needs no Client ID either.</p>' }, SHIPPED)).toEqual(['faq.html: mentions a Client ID, but the site ships its own Client ID']);
    expect(checkSpotifyMode({ 'faq.html': '<!-- a Client ID note --><p>ok</p>' }, SHIPPED)).toEqual([]);
    expect(checkSpotifyMode({ 'faq.html': '<p>needs no Client ID</p>' }, null)).toEqual([]);
  });
  it('the shipped Client ID is not reported as a secret, any other hard-coded one is', () => {
    const text = `const a={client_id:"${SHIPPED}"}`;
    expect(checkSecrets('a.js', text)).toHaveLength(1);
    expect(checkSecrets('a.js', text, SHIPPED)).toEqual([]);
    expect(checkSecrets('a.js', `${text};b={clientId:"${OWN_ID}"}`, SHIPPED)).toHaveLength(1);
  });
});
