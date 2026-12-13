import { describe, it, expect } from 'vitest';
import { join, resolve } from 'node:path';
import { cacheRoot, envSetting } from '../scripts/lib/store.js';

const HOME = '/home/someone';
const dirs = (...present) => (p) => present.includes(p);

describe('envSetting', () => {
  it('prefers the FORTCAST_ name and falls back to the SPOTIFORT_ one', () => {
    expect(envSetting('CACHE_DIR', { FORTCAST_CACHE_DIR: 'new', SPOTIFORT_CACHE_DIR: 'old' })).toBe('new');
    expect(envSetting('CACHE_DIR', { SPOTIFORT_CACHE_DIR: 'old' })).toBe('old');
    expect(envSetting('CACHE_DIR', { FORTCAST_CACHE_DIR: '', SPOTIFORT_CACHE_DIR: 'old' })).toBe('old');
    expect(envSetting('CACHE_DIR', {})).toBeUndefined();
  });
});

describe('cacheRoot', () => {
  it('uses FORTCAST_CACHE_DIR, then SPOTIFORT_CACHE_DIR, when set', () => {
    expect(cacheRoot({ FORTCAST_CACHE_DIR: '/x/new', SPOTIFORT_CACHE_DIR: '/x/old' }, HOME, dirs())).toBe(resolve('/x/new'));
    expect(cacheRoot({ SPOTIFORT_CACHE_DIR: '/x/old' }, HOME, dirs())).toBe(resolve('/x/old'));
  });
  it('defaults to ~/.cache/fortcast when neither directory exists', () => {
    expect(cacheRoot({}, HOME, dirs())).toBe(join(HOME, '.cache', 'fortcast'));
  });
  it('keeps using ~/.cache/spotifort when only that one exists, so the cache is not lost', () => {
    expect(cacheRoot({}, HOME, dirs(join(HOME, '.cache', 'spotifort')))).toBe(join(HOME, '.cache', 'spotifort'));
  });
  it('uses ~/.cache/fortcast when it exists, even beside the old one', () => {
    const both = dirs(join(HOME, '.cache', 'spotifort'), join(HOME, '.cache', 'fortcast'));
    expect(cacheRoot({}, HOME, both)).toBe(join(HOME, '.cache', 'fortcast'));
  });
});
