import { describe, it, expect } from 'vitest';
import { addBatch, addTyped, emptyPool } from '../src/core/pool.js';
import {
  APPLE_NOT_AVAILABLE, APPLE_READY_NOTE, APPLE_REFRESH_NOTE, APPLE_UNAVAILABLE_NOTE, appleFailure, appleStartBlock, appleImportSummary, appleProgressText, libraryCount, poolChips,
} from '../src/app/state.js';

describe('Apple Music chip', () => {
  it('is one summary chip, "Apple Music · N artists", beside the other libraries, with no logo or service link', () => {
    let pool = addBatch(emptyPool(), 'apple', [{ name: 'A', ids: { appleMusic: '1' }, weight: 0.6 }, { name: 'B', weight: 0.6 }]);
    pool = addBatch(pool, 'youtube', [{ name: 'B', weight: 0.6 }]);
    pool = addTyped(pool, 'C');
    const chips = poolChips(pool);
    expect(chips.libraries).toEqual([
      { sourceId: 'apple', label: 'Apple Music', count: 2, text: 'Apple Music · 2 artists', brand: null, link: null },
      { sourceId: 'youtube', label: 'YouTube Music', count: 1, text: 'YouTube Music · 1 artist', brand: null, link: null },
    ]);
    expect(libraryCount(pool, 'apple')).toBe(2);
  });
});

describe('appleStartBlock', () => {
  it('says why Continue or Sign in must not start: the token has run out, a playlist, or an import', () => {
    expect(appleStartBlock({ available: true, playlistBusy: false, importing: false })).toBe('');
    expect(appleStartBlock({ available: false, playlistBusy: false, importing: false })).toBe(APPLE_NOT_AVAILABLE);
    expect(appleStartBlock({ available: false, playlistBusy: true, importing: true })).toBe(APPLE_NOT_AVAILABLE);
    expect(appleStartBlock({ available: true, playlistBusy: true, importing: false })).toMatch(/playlist is being made/);
    expect(appleStartBlock({ available: true, playlistBusy: false, importing: true })).toMatch(/library is being read/);
    expect(APPLE_NOT_AVAILABLE).toBe('The Apple Music import is not available right now.');
    expect(APPLE_UNAVAILABLE_NOTE.startsWith(APPLE_NOT_AVAILABLE)).toBe(true);
  });
});

describe('appleProgressText', () => {
  it('counts artists read', () => {
    expect(appleProgressText({})).toBe('Connecting to Apple Music…');
    expect(appleProgressText({ phase: 'artists', done: 300, total: 1204 })).toBe('Reading your Apple Music library… 300 of 1,204 artists');
    expect(appleProgressText({ phase: 'artists', done: 1, total: 0 })).toBe('Reading your Apple Music library… 1 of 1 artist');
  });
});

describe('appleImportSummary', () => {
  it('says how many, how many matched by id, any cap, and that the sign-in stays in this page', () => {
    expect(appleImportSummary({ count: 1204, read: 1204, byId: 3 })).toBe(
      'Imported 1,204 artists from your Apple Music library. 3 of them were matched to the lineup by Apple Music id. Your Apple Music sign-in stays in this page until you close or reload it.'
    );
    expect(appleImportSummary({ count: 0, read: 0 })).toBe('Your Apple Music library had no artists to add. Your Apple Music sign-in stays in this page until you close or reload it.');
    const capped = appleImportSummary({ count: 5000, read: 10000, capped: true, poolFull: true });
    expect(capped).toMatch(/reads at most 10,000 artists in one import, so only the first 10,000 were read/);
    expect(capped).toMatch(/keeps at most 5,000 artists in all/);
    expect(appleImportSummary({ count: 2, read: 2, byId: 1 })).toMatch(/1 of them was matched/);
  });
});

describe('appleFailure', () => {
  it('has a plain message for every way it can fail, and says nothing was imported', () => {
    for (const kind of ['load', 'config', 'popup', 'declined', 'subscription', 'forbidden', 'auth', 'rate', 'network', 'http', undefined]) {
      const f = appleFailure(kind ? { kind } : null);
      expect(f.text, String(kind)).toMatch(/nothing was imported/);
    }
    expect(appleFailure({ kind: 'popup' })).toMatchObject({ reconnect: true, text: expect.stringMatching(/allow pop-ups/) });
    expect(appleFailure({ kind: 'auth' }).reconnect).toBe(true);
    expect(appleFailure({ kind: 'subscription' }).text).toMatch(/Apple Music subscription/);
    expect(appleFailure({ kind: 'forbidden' }).text).toMatch(/Apple Music subscription/);
    expect(appleFailure({ kind: 'rate' }).text).toMatch(/busy right now.*Try again later/);
    expect(appleFailure({ kind: 'load' }).text).toMatch(/content blocker/);
    expect(appleFailure({ kind: 'toString' }).reconnect).toBe(false); // no prototype keys
  });

  it('keeps the visible site name and says only what the import does', () => {
    for (const t of [APPLE_READY_NOTE, APPLE_REFRESH_NOTE, APPLE_UNAVAILABLE_NOTE, appleImportSummary({ count: 1, read: 1 })]) {
      expect(t).not.toMatch(/Spotifort/);
    }
    expect(APPLE_REFRESH_NOTE).toMatch(/until you close or reload this page/);
    for (const t of [APPLE_REFRESH_NOTE, appleImportSummary({ count: 1, read: 1 })]) {
      expect(t).not.toMatch(/signs? out of Apple Music (as soon|after|again)|has signed out/);
    }
  });
});
