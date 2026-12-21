import { describe, it, expect } from 'vitest';
import { prepareLineup } from '../src/core/lineup-index.js';
import { emptyPool, addTyped, addPicked, addBatch, clearSource } from '../src/core/pool.js';
import { keepLineupIds, matchPool } from '../src/core/match.js';
import { deserialise, serialise } from '../src/core/pool.js';

describe('Apple Music library items (keepLineupIds, then matchPool)', () => {
  const apple = prepareLineup({
    year: 2030,
    artists: [
      { n: 1, name: 'All Them Witches', spotifyIds: ['sp1'], ids: { appleMusic: '534924603' } },
      { n: 2, name: 'Bully', spotifyIds: ['sp2'], ids: { appleMusic: '222' } },
      { n: 3, name: 'Shaky', spotifyIds: ['sp3'], ids: { appleMusic: '333' }, unverified: true },
      { n: 4, name: 'Built to Spill', spotifyIds: ['sp4'] },
    ],
  });
  const items = [
    { name: 'Built To Spill', ids: {}, weight: 0.6 }, // no catalogue artist: by name
    { name: 'All Them Witches (band)', ids: { appleMusic: '534924603' }, weight: 0.6 }, // by id, though the name differs
    { name: 'Bully', ids: { appleMusic: '999' }, weight: 0.6 }, // a catalogue id that is not the lineup's: by name
    { name: 'Somebody Else', ids: { appleMusic: '12345' }, weight: 0.6 }, // not on the lineup: id dropped
    { name: 'Shaky', ids: { appleMusic: '333' }, weight: 0.6 },
  ];

  it('keeps an id only when it names a lineup artist, and puts those first', () => {
    const r = keepLineupIds(items, apple, 'appleMusic');
    expect(r.byId).toBe(2);
    expect(r.items.map((i) => [i.name, i.ids])).toEqual([
      ['All Them Witches (band)', { appleMusic: '534924603' }],
      ['Shaky', { appleMusic: '333' }],
      ['Built To Spill', {}],
      ['Bully', {}],
      ['Somebody Else', {}],
    ]);
    expect(keepLineupIds(null, apple, 'appleMusic')).toEqual({ items: [], byId: 0 });
  });

  it('matches by Apple Music id as confirmed, by name as unconfirmed, and keeps ids through storage', () => {
    const pool = deserialise(serialise(addBatch(emptyPool(), 'apple', keepLineupIds(items, apple, 'appleMusic').items)));
    const byName = Object.fromEntries(matchPool(pool, apple).map((m) => [m.name, m]));
    expect(byName['All Them Witches']).toMatchObject({ confirmed: true, entries: [{ via: 'id' }] });
    expect(byName.Bully).toMatchObject({ confirmed: false, entries: [{ via: 'name' }] });
    expect(byName['Built to Spill']).toMatchObject({ confirmed: false, entries: [{ via: 'name' }] });
    expect(byName.Shaky).toMatchObject({ confirmed: false, unverified: true, entries: [{ via: 'id' }] });
    expect(Object.keys(byName)).toHaveLength(4);
    expect(pool.entries.find((e) => e.name === 'Somebody Else').ids).toEqual({});
  });
});

const lineup = prepareLineup({
  year: 2030,
  artists: [
    { n: 1, name: 'Bully', spotifyIds: ['spBully'] },
    { n: 2, name: 'Duo & Friends', spotifyIds: ['spDuoA', 'spDuoB'], ids: { tidal: 'td2' } },
    { n: 3, name: 'Shaky Match', spotifyIds: ['spShaky'], unverified: true },
    { n: 4, name: 'No Spotify', spotifyIds: [] },
  ],
});

describe('matchPool', () => {
  it('matches by Spotify id (confirmed) even when the names differ', () => {
    const pool = addBatch(emptyPool(), 'spotify:liked', [{ name: 'BULLY (US)', ids: { spotify: 'spBully' }, weight: 1 }]);
    const [m] = matchPool(pool, lineup);
    expect(m).toMatchObject({ n: 1, confirmed: true, unverified: false });
    expect(m.entries).toEqual([{ key: 'bully us', name: 'BULLY (US)', via: 'id' }]);
  });
  it('matches on any of the lineup artist Spotify ids', () => {
    const pool = addBatch(emptyPool(), 's', [{ name: 'Member B', ids: { spotify: 'spDuoB' }, weight: 1 }]);
    expect(matchPool(pool, lineup).map((m) => m.n)).toEqual([2]);
  });
  it('matches by other platform ids', () => {
    // platform ids travel in the pool entry ids
    const pool = addBatch(emptyPool(), 's', [{ name: 'Whatever', ids: { tidal: 'td2' }, weight: 1 }]);
    expect(matchPool(pool, lineup)[0]).toMatchObject({ n: 2, confirmed: true });
  });
  it('matches picked lineup artists by n, confirmed', () => {
    const pool = addPicked(emptyPool(), { n: 4, name: 'No Spotify' });
    expect(matchPool(pool, lineup)[0]).toMatchObject({ n: 4, confirmed: true });
  });
  it('matches by normalised name, unconfirmed', () => {
    const pool = addTyped(emptyPool(), 'duo and friends');
    const [m] = matchPool(pool, lineup);
    expect(m).toMatchObject({ n: 2, confirmed: false });
    expect(m.entries[0].via).toBe('name');
  });
  it('falls back to the name when the id matches nobody', () => {
    const pool = addBatch(emptyPool(), 's', [{ name: 'Bully', ids: { spotify: 'someOtherBully' }, weight: 1 }]);
    expect(matchPool(pool, lineup)[0]).toMatchObject({ n: 1, confirmed: false });
  });
  it('is unconfirmed when the lineup record is unverified, even by id', () => {
    const pool = addBatch(emptyPool(), 's', [{ name: 'Shaky Match', ids: { spotify: 'spShaky' }, weight: 1 }]);
    expect(matchPool(pool, lineup)[0]).toMatchObject({ n: 3, confirmed: false, unverified: true });
  });
  it('gives one result per lineup artist, collecting every entry that produced it', () => {
    let pool = addBatch(emptyPool(), 's', [{ name: 'Member A', ids: { spotify: 'spDuoA' }, weight: 1 }, { name: 'Member B', ids: { spotify: 'spDuoB' }, weight: 1 }]);
    pool = addTyped(pool, 'Duo and Friends');
    const ms = matchPool(pool, lineup);
    expect(ms).toHaveLength(1);
    expect(ms[0].entries).toHaveLength(3);
    expect(ms[0].confirmed).toBe(true); // an id match outweighs the unconfirmed name match
  });
  it('returns results sorted by name and nothing for an unrelated pool', () => {
    let pool = addTyped(addTyped(emptyPool(), 'No Spotify'), 'Bully');
    expect(matchPool(pool, lineup).map((m) => m.name)).toEqual(['Bully', 'No Spotify']);
    expect(matchPool(addTyped(emptyPool(), 'Metallica'), lineup)).toEqual([]);
  });
});

describe('YouTube Music items (keepLineupIds with dropNameTwins, then matchPool)', () => {
  const CH = 'UCFRUfTbCE21j9xdiDHyNjAQ';
  const NOT = 'UCbbbbbbbbbbbbbbbbbbbbbb';
  const yt = prepareLineup({
    year: 2030,
    artists: [
      { n: 1, name: 'Lip Critic', spotifyIds: ['sp1'], ids: { youtubeMusic: CH } },
      { n: 2, name: 'Bully', spotifyIds: ['sp2'] },
    ],
  });
  const opts = { dropNameTwins: true };

  it('matches by id (confirmed) when the channel is the lineup artist\'s, otherwise by name', () => {
    const items = [
      { name: 'Lip Critic', ids: { youtubeMusic: CH }, weight: 0.6 },
      { name: 'Bully', ids: { youtubeMusic: NOT }, weight: 0.6 }, // a channel the lineup does not have: by name, id not kept
      { name: 'Stranger', ids: { youtubeMusic: NOT }, weight: 0.6 },
      { name: 'Anon', weight: 0.6 },
    ];
    const r = keepLineupIds(items, yt, 'youtubeMusic', opts);
    expect(r.byId).toBe(1);
    expect(r.items.map((i) => [i.name, i.ids])).toEqual([['Lip Critic', { youtubeMusic: CH }], ['Bully', {}], ['Stranger', {}], ['Anon', {}]]);
    const pool = deserialise(serialise(addBatch(emptyPool(), 'youtube', r.items)));
    const byName = Object.fromEntries(matchPool(pool, yt).map((m) => [m.name, m]));
    expect(byName['Lip Critic']).toMatchObject({ confirmed: true, entries: [{ via: 'id' }] });
    expect(byName.Bully).toMatchObject({ confirmed: false, entries: [{ via: 'name' }] });
    expect(pool.entries.find((e) => e.name === 'Stranger').ids).toEqual({});
  });

  it('a same-name artist on another channel is dropped, not counted as the lineup artist', () => {
    const items = [
      { name: 'Lip Critic', ids: { youtubeMusic: NOT }, weight: 1 },
      { name: 'Lip Critic', ids: { youtubeMusic: CH }, weight: 0.6 },
    ];
    const r = keepLineupIds(items, yt, 'youtubeMusic', opts);
    expect(r.items).toEqual([{ name: 'Lip Critic', ids: { youtubeMusic: CH }, weight: 0.6 }]);
    const pool = addBatch(emptyPool(), 'youtube', r.items);
    expect(pool.entries).toHaveLength(1);
    expect(pool.entries[0].weight).toBe(0.6);
    // without the option (Apple Music) nothing is dropped
    expect(keepLineupIds(items, yt, 'youtubeMusic').items).toHaveLength(2);
  });

  it('removing the YouTube source removes its id, even from an entry another source keeps', () => {
    let pool = addTyped(emptyPool(), 'Lip Critic');
    pool = addBatch(pool, 'youtube', keepLineupIds([{ name: 'Lip Critic', ids: { youtubeMusic: CH }, weight: 0.6 }], yt, 'youtubeMusic', opts).items);
    expect(pool.entries[0].ids).toEqual({ youtubeMusic: CH });
    const left = clearSource(pool, 'youtube');
    expect(left.entries[0].ids).toEqual({});
    expect(matchPool(left, yt)[0]).toMatchObject({ confirmed: false, entries: [{ via: 'name' }] });
  });
});
