import { describe, it, expect } from 'vitest';
import {
  AppleMusicError, ARTIST_CAP, PAGE_LIMIT, WEIGHT_FAVOURITE, WEIGHT_LIBRARY, createAppleApi, importAppleLibrary, libraryArtistItem, libraryArtistsPath,
} from '../src/sources/apple-music.js';

const noSleep = async () => {};
const artist = (i, { catalog = true, fav = false } = {}) => ({
  id: `r.${i}`,
  type: 'library-artists',
  attributes: { name: `Artist ${i}`, inFavorites: fav },
  relationships: { catalog: { data: catalog ? [{ id: String(1000 + i), type: 'artists' }] : [] } },
});

/** A fake library of `size` artists served by offset; `total` is what meta.total says. Records every path asked for. */
function fakeLibrary(size, { total = size, nextLink = true } = {}) {
  const paths = [];
  const all = Array.from({ length: size }, (_, i) => artist(i, { catalog: i % 10 !== 0 }));
  const api = {
    paths,
    async get(path) {
      paths.push(path);
      const q = new URL(path, 'https://api.music.apple.com/v1/').searchParams;
      const offset = Number(q.get('offset'));
      const limit = Number(q.get('limit'));
      const data = all.slice(offset, offset + limit);
      // Apple's next link drops limit and include; the importer must not follow it as given.
      const next = nextLink && offset + limit < size ? `/v1/me/library/artists?offset=${offset + 25}` : undefined;
      return { data, ...(next ? { next } : {}), ...(total === null ? {} : { meta: { total } }) };
    },
  };
  return api;
}

describe('libraryArtistsPath', () => {
  it('builds every page with limit 100, the catalogue relationship and its own offset', () => {
    expect(PAGE_LIMIT).toBe(100);
    expect(libraryArtistsPath(300)).toBe('me/library/artists?limit=100&include=catalog&offset=300');
  });
});

describe('libraryArtistItem', () => {
  it('takes the name and the catalogue artist id', () => {
    expect(libraryArtistItem(artist(3))).toEqual({ name: 'Artist 3', ids: { appleMusic: '1003' }, weight: WEIGHT_LIBRARY });
  });
  it('has no id without a catalogue artist, weighs favourites higher, and drops nameless items', () => {
    expect(libraryArtistItem(artist(4, { catalog: false }))).toEqual({ name: 'Artist 4', ids: {}, weight: WEIGHT_LIBRARY });
    expect(libraryArtistItem(artist(5, { fav: true })).weight).toBe(WEIGHT_FAVOURITE);
    expect(libraryArtistItem({ attributes: { name: '  ' } })).toBeNull();
    expect(libraryArtistItem(null)).toBeNull();
    expect(libraryArtistItem({ attributes: { name: 'X' }, relationships: { catalog: { data: [{ id: 'r.123' }] } } }).ids).toEqual({});
  });
});

describe('importAppleLibrary', () => {
  it('reads a library in pages of 100 built from offsets, never following next', async () => {
    const api = fakeLibrary(1204);
    const progress = [];
    const r = await importAppleLibrary(api, { onProgress: (p) => progress.push(p) });
    expect(r.read).toBe(1204);
    expect(r.items).toHaveLength(1204);
    expect(r.items[0].name).toBe('Artist 0'); // in library order whatever order pages arrived in
    expect(r.items[1203].name).toBe('Artist 1203');
    expect(r.withoutCatalog).toBe(121);
    expect(r.capped).toBe(false);
    expect(api.paths).toHaveLength(13);
    expect(api.paths.every((p) => p.startsWith('me/library/artists?limit=100&include=catalog&offset='))).toBe(true);
    expect(new Set(api.paths).size).toBe(13);
    expect(progress.at(-1)).toEqual({ phase: 'artists', done: 1204, total: 1204 });
  });

  it('keeps at most 4 requests in flight', async () => {
    const base = fakeLibrary(2000);
    let inFlight = 0;
    let peak = 0;
    const api = {
      async get(path) {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 1));
        inFlight--;
        return base.get(path);
      },
    };
    await importAppleLibrary(api, { concurrency: 10 });
    expect(peak).toBeLessThanOrEqual(4);
  });

  it('stops after one request when the first page is short', async () => {
    const api = fakeLibrary(37);
    const r = await importAppleLibrary(api);
    expect(r.read).toBe(37);
    expect(api.paths).toHaveLength(1);
  });

  it('reads one page at a time when Apple gives no total, stopping at the first short page or missing next', async () => {
    const api = fakeLibrary(250, { total: null });
    const r = await importAppleLibrary(api);
    expect(r.read).toBe(250);
    expect(api.paths).toHaveLength(3);
    const noNext = fakeLibrary(300, { total: null, nextLink: false });
    expect((await importAppleLibrary(noNext)).read).toBe(100);
  });

  it('carries on past an understated total while pages come back full', async () => {
    const api = fakeLibrary(450, { total: 200 });
    const r = await importAppleLibrary(api);
    expect(r.read).toBe(450);
  });

  it('stops at the cap and says so', async () => {
    expect(ARTIST_CAP).toBe(10000);
    const api = fakeLibrary(1000);
    const r = await importAppleLibrary(api, { cap: 300 });
    expect(r.read).toBe(300);
    expect(r.items).toHaveLength(300);
    expect(r.capped).toBe(true);
    expect(api.paths).toHaveLength(3);
    const exact = await importAppleLibrary(fakeLibrary(300), { cap: 300 });
    expect(exact.capped).toBe(false);
  });

  it('stops everything once one middle page has failed for good: no new requests, no progress, the page’s error', async () => {
    const all = Array.from({ length: 1200 }, (_, i) => artist(i));
    const started = [];
    const progressAfter = [];
    let rejected = false;
    const pageError = new AppleMusicError('gateway', { kind: 'http', status: 502 });
    const tick = () => new Promise((r) => setTimeout(r, 2));
    // A real client over a fake fetch: offset 300 answers 502 twice (its one retry included); the others answer slowly.
    const fetch = async (url, init) => {
      const offset = Number(new URL(url).searchParams.get('offset'));
      started.push(offset);
      await tick();
      if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError');
      if (offset === 300) return { ok: false, status: 502, json: async () => ({}) };
      return { ok: true, status: 200, json: async () => ({ data: all.slice(offset, offset + 100), next: 'x', meta: { total: 1200 } }) };
    };
    const api = createAppleApi({ developerToken: 'D', userToken: 'U', fetch, sleep: noSleep });
    const run = importAppleLibrary(api, { onProgress: () => rejected && progressAfter.push(1) });
    let reason;
    await run.catch((err) => {
      reason = err;
      rejected = true;
    });
    const countAtRejection = started.length;
    await new Promise((r) => setTimeout(r, 30)); // let any stray worker run
    expect(reason).toMatchObject({ kind: 'http', status: 502 });
    expect(started.filter((o) => o === 300)).toHaveLength(2);
    expect(started.length).toBe(countAtRejection);
    expect(started.length).toBeLessThan(12 + 1); // never all 12 pages
    expect(Math.max(...started)).toBeLessThan(1200);
    expect(progressAfter).toEqual([]);
  });

  it('does not retry a request whose import was already stopped', async () => {
    const calls = [];
    const controller = new AbortController();
    const fetch = async () => {
      calls.push(1);
      controller.abort();
      throw new TypeError('network');
    };
    const api = createAppleApi({ developerToken: 'D', userToken: 'U', fetch, sleep: noSleep });
    await expect(api.get('x', { signal: controller.signal })).rejects.toBeTruthy();
    expect(calls).toHaveLength(1);
  });

  it('fails the whole import when a page fails', async () => {
    const api = { get: async (p) => (p.endsWith('offset=0') ? { data: Array.from({ length: 100 }, (_, i) => artist(i)), next: 'x', meta: { total: 300 } } : Promise.reject(new AppleMusicError('busy', { kind: 'rate' }))) };
    await expect(importAppleLibrary(api)).rejects.toMatchObject({ kind: 'rate' });
  });
});

describe('createAppleApi', () => {
  const res = (status, body = {}) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const make = (answers) => {
    const calls = [];
    const fetch = async (url, init) => {
      calls.push({ url, init });
      const a = answers.shift();
      if (a instanceof Error) throw a;
      return a;
    };
    return { api: createAppleApi({ developerToken: 'DEV', userToken: 'USER', fetch, sleep: noSleep }), calls };
  };

  it('sends both tokens to the API host only', async () => {
    const { api, calls } = make([res(200, { data: [] })]);
    await api.get('me/library/artists?limit=1');
    expect(calls[0].url).toBe('https://api.music.apple.com/v1/me/library/artists?limit=1');
    expect(calls[0].init.headers).toEqual({ Authorization: 'Bearer DEV', 'Music-User-Token': 'USER' });
    await expect(make([]).api.get('https://evil.example/x')).rejects.toThrow(/unexpected host/);
    await expect(make([]).api.get('//evil.example/v1/x')).rejects.toThrow(/unexpected host/);
  });

  it('retries a network error or a 5xx once, and never a 4xx other than 429', async () => {
    let t = make([new TypeError('offline'), res(200, { ok: 1 })]);
    expect(await t.api.get('x')).toEqual({ ok: 1 });
    t = make([res(503), res(200, { ok: 2 })]);
    expect(await t.api.get('x')).toEqual({ ok: 2 });
    t = make([new TypeError('a'), new TypeError('b')]);
    await expect(t.api.get('x')).rejects.toMatchObject({ kind: 'network' });
    t = make([res(500), res(502)]);
    await expect(t.api.get('x')).rejects.toMatchObject({ kind: 'http', status: 502 });
    for (const [status, kind] of [[400, 'http'], [401, 'auth'], [403, 'forbidden'], [404, 'http']]) {
      t = make([res(status), res(200)]);
      await expect(t.api.get('x'), String(status)).rejects.toMatchObject({ kind, status });
      expect(t.calls).toHaveLength(1);
    }
  });

  it('waits and tries again after a 429, with a growing pause, and gives up after three retries', async () => {
    const pauses = [];
    const sleep = async (ms) => void pauses.push(ms);
    const run = (answers) => {
      const calls = [];
      const fetch = async () => (calls.push(1), answers.shift());
      return { api: createAppleApi({ developerToken: 'D', userToken: 'U', fetch, sleep }), calls };
    };
    let t = run([res(429), res(429), res(200, { ok: 1 })]);
    expect(await t.api.get('x')).toEqual({ ok: 1 });
    expect(pauses).toEqual([2000, 4000]);
    pauses.length = 0;
    t = run([res(429), res(429), res(429), res(429), res(200)]);
    await expect(t.api.get('x')).rejects.toMatchObject({ kind: 'rate', status: 429 });
    expect(t.calls).toHaveLength(4);
    expect(pauses).toEqual([2000, 4000, 8000]);
    // a rate-limit wait leaves the one retry for a 5xx
    t = run([res(429), res(503), res(200, { ok: 2 })]);
    expect(await t.api.get('x')).toEqual({ ok: 2 });
  });
});
