import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import { prepareLineup } from '../src/core/lineup-index.js';
import {
  APPLE_PLAYLIST_DESCRIPTION, LEFT_OUT, MAX_PLAYLIST_ARTISTS, applePlaylistPlan, chooseAppleSongs, isAppleId, playlistName,
} from '../src/core/playlist.js';
import { applePlaylistOpen, applePlaylistPreviewRequested } from '../src/core/site.js';
import { AppleMusicError, RATE_RETRIES, createAppleApi } from '../src/sources/apple-music.js';
import { ADD_BATCH_SIZE, DEFAULT_STOREFRONT, SONGS_VIEW_LIMIT, createApplePlaylist } from '../src/sources/apple-playlist.js';
import {
  APPLE_PLAYLIST_BUTTON, APPLE_PLAYLIST_NOT_OFFERED, applePlaylistPanelShouldClose, applePlaylistFailure, applePlaylistIntro, applePlaylistOffered, applePlaylistOutcome, applePlaylistProgressText,
  leftOutGroups,
} from '../src/app/state.js';

// --- fixtures (no Apple data, no network) ------------------------------------------------------------------------

const lineup = prepareLineup({
  year: 2030,
  artists: [
    { n: 1, name: 'Bully', ids: { appleMusic: '1001' } },
    { n: 2, name: 'Shaky', ids: { appleMusic: '1002' }, unverified: true },
    { n: 3, name: 'No Apple', ids: {} },
    { n: 4, name: 'Junk', ids: { appleMusic: 'r.123' } },
    { n: 5, name: 'Fine', ids: { appleMusic: '1005' } },
    { n: 6, name: 'Missing' },
  ],
});

const res = (body, status = 200) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => (body === undefined ? '' : JSON.stringify(body)),
});
const noBody = (status = 204) => ({ ok: true, status, json: async () => { throw new SyntaxError('no body'); }, text: async () => '' });
const song = (id, name) => ({ id: String(id), type: 'songs', attributes: { name } });

/** Songs for artist id `A`: ids A0, A1, A2, A3 as numbers (A * 10 + k). */
const songsOf = (artistId, count = 4) => Array.from({ length: count }, (_, k) => song(Number(artistId) * 10 + k, `Song ${artistId} ${k}`));

const mkPlan = (count, leftOut = []) => ({
  artists: Array.from({ length: count }, (_, i) => ({ n: i + 1, name: `Artist ${i}`, appleIds: [String(100 + i)] })),
  leftOut,
});

/**
 * A fake Apple Music. `top(artistId)` -> songs array | Response-like; `storefront` -> Response-like; `create` and `add`
 * -> Response-like or a function of the call index. Records every call as { method, path, body, headers }.
 */
function fakeApple({ top = (id) => songsOf(id), storefront = () => res({ data: [{ id: 'gb' }] }), create = () => res({ data: [{ id: 'p.NEW123' }] }, 201), add = () => noBody(204) } = {}) {
  const calls = [];
  let adds = 0;
  const fetch = async (url, init = {}) => {
    const path = new URL(url).pathname.replace('/v1/', '') + new URL(url).search;
    const call = { method: init.method ?? 'GET', path, body: init.body ? JSON.parse(init.body) : undefined, headers: init.headers };
    calls.push(call);
    if (path === 'me/storefront') return storefront();
    const m = /^catalog\/[a-z]+\/artists\/(\d+)\/view\/top-songs/.exec(path);
    if (m) {
      const r = top(m[1]);
      return Array.isArray(r) ? res({ data: r }) : r;
    }
    if (path === 'me/library/playlists') return create(call);
    if (/^me\/library\/playlists\/[^/]+\/tracks$/.test(path)) return add(call, adds++);
    throw new Error(`unexpected request ${call.method} ${path}`);
  };
  return { calls, fetch };
}
const sleeps = [];
const noSleep = async (ms) => { sleeps.push(ms); };
const apiOf = (f) => createAppleApi({ developerToken: 'DEV', userToken: 'USER', fetch: f.fetch, sleep: noSleep });
const run = (f, plan, extra = {}) => createApplePlaylist({ api: apiOf(f), plan, year: 2030, now: new Date(2026, 10, 23), concurrency: 2, ...extra });

// --- the plan -------------------------------------------------------------------------------------------------------

describe('applePlaylistPlan', () => {
  it('uses ids.appleMusic, leaves out unverified, no-id and junk-id picks, and keeps pick order', () => {
    const plan = applePlaylistPlan({ matches: [{ n: 5 }, { n: 2 }], recommendations: [{ n: 1 }, { n: 3 }, { n: 4 }, { n: 6 }] }, lineup);
    expect(plan.artists).toEqual([{ n: 5, name: 'Fine', appleIds: ['1005'] }, { n: 1, name: 'Bully', appleIds: ['1001'] }]);
    expect(plan.leftOut).toEqual([
      { n: 2, name: 'Shaky', reason: LEFT_OUT.UNVERIFIED },
      { n: 3, name: 'No Apple', reason: 'no-apple' },
      { n: 4, name: 'Junk', reason: 'no-apple' },
      { n: 6, name: 'Missing', reason: 'no-apple' },
    ]);
    expect(plan.beyondCap).toBe(0);
  });
  it('caps at 100 artists after the left-out rules and counts the rest as beyond the cap', () => {
    const artists = Array.from({ length: 130 }, (_, i) => ({ n: i + 1, name: `A${i}`, ids: i === 0 ? {} : { appleMusic: String(500 + i) } }));
    const big = prepareLineup({ year: 2030, artists });
    const plan = applePlaylistPlan({ matches: artists.map((a) => ({ n: a.n })), recommendations: [] }, big);
    expect(MAX_PLAYLIST_ARTISTS).toBe(100);
    expect(plan.artists).toHaveLength(100);
    expect(plan.leftOut).toEqual([{ n: 1, name: 'A0', reason: 'no-apple' }]); // the left-out pick used no place
    expect(plan.beyondCap).toBe(29);
    expect(plan.artists[99].n).toBe(101);
  });
  it('isAppleId accepts digits only', () => {
    expect(isAppleId('1772778195')).toBe(true);
    for (const v of ['', 'r.1', '12a', '../1', 12, null, undefined, '1'.repeat(21)]) expect(isAppleId(v)).toBe(false);
  });
});

describe('chooseAppleSongs', () => {
  it('takes three songs in popularity order, one per song, plain titles over versions, nothing excluded', () => {
    const picks = chooseAppleSongs([song(1, 'Hit - Live'), song(2, 'Hit'), song(3, 'Other'), song(4, 'Third'), song(5, 'Fourth')], { exclude: new Set(['4']) });
    expect(picks).toEqual(['2', '3', '5']);
  });
  it('skips junk and repeated ids', () => {
    expect(chooseAppleSongs([null, { id: 'x', attributes: { name: 'A' } }, song(1, 'A'), song(1, 'A'), { id: '2' }, song(3, 'B')])).toEqual(['1', '3']);
    expect(chooseAppleSongs(undefined)).toEqual([]);
  });
});

describe('constants', () => {
  it('has the agreed values and names no visibility', () => {
    expect(APPLE_PLAYLIST_DESCRIPTION).toBe('Made with fortcast.app. Not affiliated with Treefort Music Fest or Apple Music.');
    expect(SONGS_VIEW_LIMIT).toBe(10);
    expect(ADD_BATCH_SIZE).toBe(25);
    expect(DEFAULT_STOREFRONT).toBe('us');
  });
});

// --- the client: writes ---------------------------------------------------------------------------------------------

describe('createAppleApi.post', () => {
  it('sends JSON with both tokens, accepts 201 with a body and 204 without one', async () => {
    const f = fakeApple();
    const api = apiOf(f);
    expect(await api.post('me/library/playlists', { attributes: { name: 'x' } })).toEqual({ data: [{ id: 'p.NEW123' }] });
    expect(await api.post('me/library/playlists/p.NEW123/tracks', { data: [] })).toBeNull();
    const [create] = f.calls;
    expect(create.method).toBe('POST');
    expect(create.headers).toMatchObject({ Authorization: 'Bearer DEV', 'Music-User-Token': 'USER', 'Content-Type': 'application/json' });
  });
  it('retries a 429 (nothing was written) after the usual pauses, then gives up as rate', async () => {
    sleeps.length = 0;
    let n = 0;
    const api = createAppleApi({ developerToken: 'D', userToken: 'U', sleep: noSleep, fetch: async () => (++n <= 2 ? res({}, 429) : noBody()) });
    expect(await api.post('me/library/playlists/p.1/tracks', { data: [] })).toBeNull();
    expect(n).toBe(3);
    expect(sleeps).toEqual([2000, 4000]);
    let m = 0;
    const stuck = createAppleApi({ developerToken: 'D', userToken: 'U', sleep: noSleep, fetch: async () => { m++; return res({}, 429); } });
    await expect(stuck.post('x', {})).rejects.toMatchObject({ kind: 'rate' });
    expect(m).toBe(RATE_RETRIES + 1);
  });
  it('never retries a write after a network error or a 5xx', async () => {
    let n = 0;
    const net = createAppleApi({ developerToken: 'D', userToken: 'U', sleep: noSleep, fetch: async () => { n++; throw new TypeError('offline'); } });
    await expect(net.post('x', {})).rejects.toMatchObject({ kind: 'network' });
    expect(n).toBe(1);
    n = 0;
    const five = createAppleApi({ developerToken: 'D', userToken: 'U', sleep: noSleep, fetch: async () => { n++; return res({}, 503); } });
    await expect(five.post('x', {})).rejects.toMatchObject({ kind: 'http', status: 503 });
    expect(n).toBe(1);
  });
  it('still retries a GET once after a 5xx, and refuses another host', async () => {
    let n = 0;
    const api = createAppleApi({ developerToken: 'D', userToken: 'U', sleep: noSleep, fetch: async () => (++n === 1 ? res({}, 500) : res({ data: [] })) });
    expect(await api.get('me/storefront')).toEqual({ data: [] });
    expect(n).toBe(2);
    await expect(api.post('https://evil.example/v1/x', {})).rejects.toThrow(/unexpected host/);
  });
});

// --- the engine ------------------------------------------------------------------------------------------------------

describe('createApplePlaylist: the request sequence', () => {
  it('reads the storefront, looks up each artist in it, creates the playlist empty, then adds in batches', async () => {
    const f = fakeApple();
    const plan = mkPlan(10); // 30 songs: two batches of 25 and 5
    const progress = [];
    const r = await run(f, plan, { onProgress: (p) => progress.push(p) });
    expect(f.calls[0].path).toBe('me/storefront');
    const lookups = f.calls.filter((c) => c.path.startsWith('catalog/'));
    expect(lookups).toHaveLength(10);
    expect(lookups[0].path).toBe(`catalog/gb/artists/100/view/top-songs?limit=${SONGS_VIEW_LIMIT}`);
    const posts = f.calls.filter((c) => c.method === 'POST');
    expect(posts.map((c) => c.path)).toEqual(['me/library/playlists', 'me/library/playlists/p.NEW123/tracks', 'me/library/playlists/p.NEW123/tracks']);
    expect(posts[0].body).toEqual({ attributes: { name: playlistName(2030, new Date(2026, 10, 23)), description: APPLE_PLAYLIST_DESCRIPTION } });
    expect(JSON.stringify(posts[0].body)).not.toMatch(/isPublic|relationships/); // no visibility, no songs in the create
    expect(posts[1].body.data).toHaveLength(ADD_BATCH_SIZE);
    expect(posts[2].body.data).toHaveLength(5);
    expect(posts[1].body.data[0]).toEqual({ id: '1000', type: 'songs' });
    expect(r).toMatchObject({ status: 'created', playlistId: 'p.NEW123', playlistUrl: 'https://music.apple.com/library/playlist/p.NEW123', songCount: 30, artistCount: 10, plannedSongs: 30, leftOut: [], error: null });
    expect(progress.map((p) => p.phase)).toEqual(['lookup', ...Array(10).fill('lookup'), 'create', 'add', 'add']);
    expect(progress.at(-1)).toEqual({ phase: 'add', done: 30, total: 30 });
  });
  it('sends the tokens only to Apple and nothing is written to storage', async () => {
    const f = fakeApple();
    await run(f, mkPlan(2));
    for (const c of f.calls) expect(c.headers['Music-User-Token']).toBe('USER');
    const source = readFileSync(new URL('../src/sources/apple-playlist.js', import.meta.url), 'utf8');
    expect(source).not.toMatch(/localStorage|sessionStorage|document\./); // nothing about a playlist is stored
  });
  it('falls back to the default storefront when it cannot be read', async () => {
    const f = fakeApple({ storefront: () => res({}, 500) });
    await run(f, mkPlan(1));
    expect(f.calls.find((c) => c.path.startsWith('catalog/')).path).toContain(`catalog/${DEFAULT_STOREFRONT}/`);
  });
  it('looks up two artists at a time at most', async () => {
    let live = 0;
    let peak = 0;
    const f = fakeApple();
    const inner = f.fetch;
    f.fetch = async (...a) => {
      if (String(a[0]).includes('top-songs')) { live++; peak = Math.max(peak, live); await new Promise((r) => setTimeout(r, 1)); live--; }
      return inner(...a);
    };
    await run(f, mkPlan(8), { concurrency: 9 });
    expect(peak).toBe(2);
  });
});

describe('createApplePlaylist: choosing songs and leaving artists out', () => {
  it('takes three songs per artist and shares a duet with the earlier artist only', async () => {
    const duet = song(9999, 'Duet');
    const f = fakeApple({ top: (id) => [duet, ...songsOf(id, 4)] });
    const r = await run(f, mkPlan(2));
    const added = f.calls.filter((c) => c.path.endsWith('/tracks')).flatMap((c) => c.body.data.map((d) => d.id));
    expect(added).toEqual(['9999', '1000', '1001', '1010', '1011', '1012']);
    expect(r.songCount).toBe(6);
  });
  it('reports an artist with no songs, a 404 and a failed lookup as left out and still makes the playlist', async () => {
    const f = fakeApple({
      top: (id) => (id === '100' ? [] : id === '101' ? res({ errors: [] }, 404) : id === '102' ? res({}, 500) : songsOf(id)),
    });
    const r = await run(f, mkPlan(4, [{ n: 40, name: 'Plan Left', reason: 'no-apple' }]));
    expect(r.status).toBe('created');
    expect(r.leftOut).toEqual([
      { n: 40, name: 'Plan Left', reason: 'no-apple' },
      { n: 1, name: 'Artist 0', reason: 'no-tracks' },
      { n: 2, name: 'Artist 1', reason: 'no-tracks' },
      { n: 3, name: 'Artist 2', reason: 'lookup-failed' },
    ]);
    expect(r.songCount).toBe(3);
    expect(r.artistCount).toBe(1);
  });
  it('makes nothing when no artist has songs', async () => {
    const f = fakeApple({ top: () => [] });
    const r = await run(f, mkPlan(3));
    expect(r.status).toBe('empty');
    expect(f.calls.some((c) => c.method === 'POST')).toBe(false);
  });
  it('retries a 429 on a lookup and goes on', async () => {
    sleeps.length = 0;
    let first = true;
    const f = fakeApple({ top: (id) => (id === '100' && first ? ((first = false), res({}, 429)) : songsOf(id)) });
    const r = await run(f, mkPlan(2));
    expect(r.status).toBe('created');
    expect(sleeps).toContain(2000);
    expect(r.leftOut).toEqual([]);
  });
  it('a 429 that survives its retries stops the lookups, leaves the unread artists out as quota and still makes the playlist', async () => {
    const f = fakeApple({ top: (id) => (Number(id) >= 102 ? res({}, 429) : songsOf(id)) });
    const r = await run(f, mkPlan(6), { concurrency: 1 });
    expect(r.status).toBe('created');
    expect(r.stopReason).toBe('rate');
    expect(r.songCount).toBe(6);
    expect(r.leftOut.map((l) => [l.n, l.reason])).toEqual([[3, 'quota'], [4, 'quota'], [5, 'quota'], [6, 'quota']]);
    expect(f.calls.filter((c) => c.path.includes('/artists/10') && /\/10[3-5]\//.test(c.path))).toHaveLength(0);
  });
});

describe('createApplePlaylist: failures', () => {
  it('rejects with nothing created on a 401 or 403 during lookups, or when the storefront is refused', async () => {
    for (const status of [401, 403]) {
      const f = fakeApple({ top: () => res({}, status) });
      await expect(run(f, mkPlan(3))).rejects.toMatchObject({ kind: status === 401 ? 'auth' : 'forbidden' });
      expect(f.calls.some((c) => c.method === 'POST')).toBe(false);
    }
    const g = fakeApple({ storefront: () => res({}, 401) });
    await expect(run(g, mkPlan(1))).rejects.toMatchObject({ kind: 'auth' });
  });
  it('rejects when the create request is refused (nothing was made)', async () => {
    for (const status of [401, 403, 400]) {
      const f = fakeApple({ create: () => res({}, status) });
      await expect(run(f, mkPlan(2))).rejects.toBeInstanceOf(AppleMusicError);
    }
    const f = fakeApple({ create: () => res({}, 429) });
    await expect(run(f, mkPlan(2))).rejects.toMatchObject({ kind: 'rate' });
  });
  it('a 5xx or no answer on create is unconfirmed, never retried, and adds nothing', async () => {
    for (const create of [() => res({}, 502), () => { throw new TypeError('offline'); }, () => res({ data: [] }, 201)]) {
      const f = fakeApple({ create });
      const r = await run(f, mkPlan(2));
      expect(r.status).toBe('unconfirmed');
      expect(f.calls.filter((c) => c.path === 'me/library/playlists')).toHaveLength(1);
      expect(f.calls.some((c) => c.path.endsWith('/tracks'))).toBe(false);
    }
  });
  it('a failure on a later add batch is incomplete, says how far it got, and is not retried', async () => {
    const f = fakeApple({ add: (c, i) => (i === 1 ? res({}, 500) : noBody()) });
    const r = await run(f, mkPlan(20)); // 60 songs: 25, 25, 10
    expect(r.status).toBe('incomplete');
    expect(r.songCount).toBe(25);
    expect(r.playlistId).toBe('p.NEW123');
    expect(r.artistCount).toBe(9); // 8 artists in full and the first song of the ninth
    expect(f.calls.filter((c) => c.path.endsWith('/tracks'))).toHaveLength(2);
    expect(r.error).toMatchObject({ kind: 'incomplete' });
  });
  it('a 429 on an add is retried (Apple refused it) and the run completes', async () => {
    let n = 0;
    const f = fakeApple({ add: () => (n++ === 0 ? res({}, 429) : noBody()) });
    const r = await run(f, mkPlan(2));
    expect(r.status).toBe('created');
    expect(f.calls.filter((c) => c.path.endsWith('/tracks'))).toHaveLength(2); // the refused try and the one that worked
  });
  it('an onProgress that throws does not break the run', async () => {
    const r = await run(fakeApple(), mkPlan(2), { onProgress: () => { throw new Error('ui'); } });
    expect(r.status).toBe('created');
  });
});

// --- when it is offered ---------------------------------------------------------------------------------------------

describe('applePlaylistOffered', () => {
  const ok = { appleCount: 12, spotifyCount: 0, importAvailable: true, open: true, sharedView: false };
  it('is offered only when all four conditions hold and the page is not the shared view', () => {
    expect(applePlaylistOffered(ok)).toBe(true);
    expect(applePlaylistOffered({ ...ok, appleCount: 0 })).toBe(false); // no Apple library
    expect(applePlaylistOffered({ ...ok, spotifyCount: 1 })).toBe(false); // a Spotify library is in the pool
    expect(applePlaylistOffered({ ...ok, importAvailable: false })).toBe(false); // import not available on this page
    expect(applePlaylistOffered({ ...ok, open: false })).toBe(false); // feature not open
    expect(applePlaylistOffered({ ...ok, sharedView: true })).toBe(false); // read-only Shared picks view
  });
  it('is not fooled by junk', () => {
    expect(applePlaylistOffered({ ...ok, importAvailable: 'yes' })).toBe(false);
    expect(applePlaylistOffered({ ...ok, open: 1 })).toBe(false);
    expect(applePlaylistOffered({ ...ok, spotifyCount: undefined })).toBe(true);
  });
});

describe('applePlaylistPanelShouldClose', () => {
  const open = { offered: false, panelOpen: true, busy: false, outcomeShowing: false };
  it('closes by itself only when nothing needs the visitor to see it', () => {
    expect(applePlaylistPanelShouldClose(open)).toBe(true);
    expect(applePlaylistPanelShouldClose({ ...open, offered: true })).toBe(false);
    expect(applePlaylistPanelShouldClose({ ...open, panelOpen: false })).toBe(false);
    expect(applePlaylistPanelShouldClose({ ...open, busy: true })).toBe(false);
    expect(applePlaylistPanelShouldClose({ ...open, outcomeShowing: true })).toBe(false); // an unconfirmed or incomplete outcome stays
  });
  it('has wording for a feature that stopped being offered', () => {
    expect(APPLE_PLAYLIST_NOT_OFFERED).toBe('Making an Apple Music playlist is not available right now.');
  });
});

describe('the review flag', () => {
  it('reads only ?appleplaylist=1', () => {
    expect(applePlaylistPreviewRequested('?appleplaylist=1')).toBe(true);
    expect(applePlaylistPreviewRequested('?a=b&appleplaylist=1')).toBe(true);
    for (const v of ['', '?appleplaylist=0', '?applePlaylist=1', '?spotify=1', '?youtube=1', undefined]) expect(applePlaylistPreviewRequested(v)).toBe(false);
  });
  it('is open to everyone only when public, else only with the flag', () => {
    expect(applePlaylistOpen({ isPublic: true, requested: false })).toBe(true);
    expect(applePlaylistOpen({ isPublic: false, requested: true })).toBe(true);
    expect(applePlaylistOpen({ isPublic: false, requested: false })).toBe(false);
  });
});

// --- wording ---------------------------------------------------------------------------------------------------------

const allStrings = (value) => {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(allStrings);
  if (value && typeof value === 'object') return Object.values(value).flatMap(allStrings);
  return [];
};
const NAME = 'Fortcast: Treefort 2030 · Nov 23, 2026';
const base = { status: 'created', playlistId: 'p.1', name: NAME, songCount: 6, artistCount: 2, plannedSongs: 6, leftOut: [], stopReason: null, error: null };
const planOf = (artists, leftOut = 0, beyondCap = 0) => ({
  artists: Array.from({ length: artists }, (_, i) => ({ n: i + 1, name: `A${i}`, appleIds: ['1'] })),
  leftOut: Array.from({ length: leftOut }, (_, i) => ({ n: 1000 + i, name: `L${i}`, reason: 'no-apple' })),
  beyondCap,
});

describe('Apple Music playlist wording', () => {
  it('names the button in full', () => {
    expect(APPLE_PLAYLIST_BUTTON).toBe('Make an Apple Music playlist');
  });
  it('the intro says what will be made and that nothing else changes', () => {
    expect(applePlaylistIntro(planOf(2))).toEqual({
      status: 'ready',
      summary: 'Fortcast will make one new playlist in your Apple Music library, with about 6 songs: up to 3 each from 2 of your Treefort picks, in the order they are listed. Nothing else in your library is changed.',
      notes: [],
      buttonText: 'Continue',
    });
    const capped = applePlaylistIntro(planOf(100, 3, 47), { madeBefore: true });
    expect(capped.summary).toContain('the first 100 of your 150 Treefort picks');
    expect(capped.notes).toEqual([
      'A playlist takes songs from 100 picks at most, so the 47 further down your lists are not included.',
      '3 of your picks have no Apple Music artist page we are sure of and will be left out. You will see which afterwards.',
      'You already made a playlist in this visit. This makes another one; it does not replace the first.',
    ]);
    expect(applePlaylistIntro(planOf(0, 2)).summary).toBe('None of your Treefort picks has an Apple Music artist page we are sure of, so there is nothing to put in a playlist.');
    expect(applePlaylistIntro(planOf(0)).status).toBe('none');
  });
  it('progress lines', () => {
    expect(applePlaylistProgressText({ phase: 'lookup', done: 3, total: 100 })).toBe('Looking up songs… 3 of 100 artists');
    expect(applePlaylistProgressText({ phase: 'create' })).toBe('Creating the playlist…');
    expect(applePlaylistProgressText({ phase: 'add', done: 25, total: 300 })).toBe('Adding songs… 25 of 300');
    expect(applePlaylistProgressText({})).toBe('Getting your picks ready…');
  });
  it('left-out labels name Apple Music', () => {
    const g = leftOutGroups([{ n: 1, name: 'A', reason: 'no-apple' }, { n: 2, name: 'B', reason: 'no-tracks' }, { n: 3, name: 'C', reason: 'quota' }], 'apple');
    expect(g.map((x) => x.label)).toEqual(['No Apple Music artist page that we know of:', 'No songs found on Apple Music:', 'Apple Music stopped answering lookups before we got to them:']);
  });
  it('created: counts, a plain link to the playlist, then where to look; no visibility, no song titles', () => {
    const vm = applePlaylistOutcome(base, { beyondCap: 2 });
    expect(vm.heading).toBe('Your playlist is ready');
    expect(vm.lines).toEqual([`6 songs from 2 artists are in “${NAME}”.`]);
    expect(vm.link).toMatchObject({ url: 'https://music.apple.com/library/playlist/p.1', text: 'Open the playlist in Apple Music' });
    expect(vm.afterLink).toEqual(['It can take a moment to appear. If the link does not open it, look under Playlists in your Apple Music library.']);
    expect(vm.visibility).toBe(false);
    expect(vm.capNote).toContain('2 of your picks were further down');
    expect(vm.announce).toBe('Your playlist is ready: 6 songs from 2 artists.');
  });
  it('without a playlist id the wording stays as before and there is no link', () => {
    for (const playlistId of [null, undefined, 'p.bad/../x', '']) {
      const vm = applePlaylistOutcome({ ...base, playlistId });
      expect(vm.link).toBeNull();
      expect(vm.afterLink).toEqual([]);
      expect(vm.lines).toEqual([`6 songs from 2 artists are in “${NAME}”.`, 'Look for it under Playlists in your Apple Music library. It can take a moment to appear.']);
    }
  });
  it('incomplete and unconfirmed carry the link when an id is known, empty never does', () => {
    const inc = applePlaylistOutcome({ ...base, status: 'incomplete', songCount: 25, plannedSongs: 60 });
    expect(inc.link.url).toBe('https://music.apple.com/library/playlist/p.1');
    expect(inc.lines).toHaveLength(1);
    expect(inc.afterLink[0]).toContain('Making a playlist again would create a second one');
    expect(applePlaylistOutcome({ ...base, status: 'unconfirmed' }).link).not.toBeNull();
    expect(applePlaylistOutcome({ ...base, status: 'empty' }).link).toBeNull();
    expect(applePlaylistOutcome(undefined).link).toBeNull();
  });
  it('a playlist that may exist never says to try again', () => {
    const outcomes = [
      applePlaylistOutcome({ ...base, status: 'incomplete', songCount: 25, plannedSongs: 60, error: { kind: 'incomplete' } }),
      applePlaylistOutcome({ ...base, status: 'incomplete', songCount: 0 }),
      applePlaylistOutcome({ ...base, status: 'unconfirmed', error: { kind: 'unconfirmed' } }),
      applePlaylistOutcome(undefined),
    ];
    for (const vm of outcomes) {
      const text = allStrings(vm).join(' ');
      expect(text).not.toMatch(/try again|retry/i);
    }
    expect(outcomes[0].lines[0]).toBe(`Apple Music stopped accepting songs part-way. At least 25 of 60 songs are in “${NAME}”.`);
    expect(outcomes[2].heading).toBe('We cannot tell whether your playlist was made');
  });
  it('empty and the rate-limit note', () => {
    const vm = applePlaylistOutcome({ ...base, status: 'empty', stopReason: 'rate', leftOut: [{ n: 1, name: 'A', reason: 'quota' }] });
    expect(vm.heading).toBe('No playlist was made');
    expect(vm.notes).toEqual(['Apple Music started refusing lookups part-way through (too many requests), so the artists not yet looked up were left out.']);
    expect(vm.leftOut[0].label).toBe('Apple Music stopped answering lookups before we got to them:');
  });
  it('failures say nothing was created', () => {
    for (const kind of ['load', 'config', 'popup', 'declined', 'subscription', 'forbidden', 'auth', 'rate', 'network', 'data', 'other', 'toString']) {
      const f = applePlaylistFailure({ kind });
      expect(f.heading).toBe('No playlist was made');
      expect(f.text).toMatch(/nothing was created/);
    }
    expect(applePlaylistFailure(undefined).kind).toBe('other');
  });
  it('never calls the playlist private or public, never says Apple alone or Spotify, never promises anything about visibility', () => {
    const strings = [
      ...allStrings([APPLE_PLAYLIST_BUTTON, applePlaylistIntro(planOf(100, 3, 47), { madeBefore: true }), applePlaylistIntro(planOf(0, 2))]),
      ...['created', 'incomplete', 'unconfirmed', 'empty'].flatMap((status) => allStrings(applePlaylistOutcome({ ...base, status, stopReason: 'rate' }, { beyondCap: 3 }))),
      ...['load', 'config', 'popup', 'declined', 'subscription', 'forbidden', 'auth', 'rate', 'network', 'data', 'other'].flatMap((kind) => allStrings(applePlaylistFailure({ kind }))),
      ...allStrings(leftOutGroups(['unverified', 'no-apple', 'no-tracks', 'quota', 'lookup-failed'].map((reason, n) => ({ n, name: 'x', reason })), 'apple')),
    ].join('\n');
    expect(strings).not.toMatch(/\b(private|public|visib)/i);
    expect(strings).not.toMatch(/spotif/i);
    expect(strings.replace(/Apple Music/g, '').replace(/Apple’s sign-in/g, '').replace(/Apple Account/g, '')).not.toMatch(/\bApple\b/);
  });
});
