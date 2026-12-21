import { afterEach, describe, it, expect } from 'vitest';
import {
  APP, AppleAuthError, MUSICKIT_URL, authFailureKind, authorizeAppleMusic, clearMusicKitStorage, loadMusicKit, musicKitReady, musicKitStorageKeys,
  prepareMusicKit, resetAppleAuthForTests, signOutAppleMusic, appleUserToken, hasAppleSignIn,
} from '../src/apple-auth.js';

/** A minimal Storage. */
function fakeStorage(init = {}) {
  const m = new Map(Object.entries(init));
  return {
    get length() { return m.size; },
    key: (i) => [...m.keys()][i] ?? null,
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => m.set(k, String(v)),
    removeItem: (k) => m.delete(k),
    keys: () => [...m.keys()],
  };
}

/** A minimal document and window: appending the script "loads" it according to `behaviour`. */
function fakePage(behaviour) {
  const listeners = new Map();
  const win = {};
  const appended = [];
  const doc = {
    addEventListener: (t, f) => listeners.set(t, f),
    removeEventListener: (t) => listeners.delete(t),
    createElement: () => {
      const handlers = {};
      return { handlers, addEventListener: (t, f) => (handlers[t] = f), remove() { this.removed = true; } };
    },
    head: {
      append: (s) => {
        appended.push(s);
        queueMicrotask(() => behaviour({ script: s, win, fire: (t) => listeners.get(t)?.() }));
      },
    },
  };
  return { doc, win, appended };
}

afterEach(() => resetAppleAuthForTests());

describe('musicKitStorageKeys and clearMusicKitStorage', () => {
  it('finds only MusicKit keys', () => {
    expect(musicKitStorageKeys(['music.TEAM.media-user-token', 'fortcast:v1:pool', 'musicx', 'music.TEAM.itua'])).toEqual(['music.TEAM.media-user-token', 'music.TEAM.itua']);
  });
  it('removes MusicKit keys from both storages, keeps the site’s own, and reports what is left', () => {
    const local = fakeStorage({ 'music.T.media-user-token': 'secret', 'music.T.itua': '1', 'music.T.itre': '2', 'fortcast:v1:pool': '{}' });
    const session = fakeStorage({ 'music.T.x': 'y', fortcast_youtube_oauth_state: 's' });
    expect(clearMusicKitStorage([local, session])).toEqual({ removed: 4, left: 0 });
    expect(local.keys()).toEqual(['fortcast:v1:pool']);
    expect(session.keys()).toEqual(['fortcast_youtube_oauth_state']);
  });
  it('counts a key that would not go, and survives a throwing storage', () => {
    const stuck = fakeStorage({ 'music.T.media-user-token': 'x' });
    stuck.removeItem = () => {};
    const broken = { get length() { throw new Error('blocked'); } };
    expect(clearMusicKitStorage([stuck, broken])).toEqual({ removed: 1, left: 2 });
  });
});

describe('authFailureKind', () => {
  it('classifies MusicKit’s errors', () => {
    expect(authFailureKind({ errorCode: 'SUBSCRIPTION_ERROR' })).toBe('subscription');
    expect(authFailureKind({ errorCode: 'ACCESS_DENIED' })).toBe('declined');
    expect(authFailureKind({ errorCode: 'UNAUTHORIZED_ERROR' })).toBe('declined');
    expect(authFailureKind({ errorCode: 'AUTHORIZATION_ERROR' })).toBe('popup');
    expect(authFailureKind(new Error('Popup was blocked'))).toBe('popup');
    expect(authFailureKind('USER_INTERACTION_REQUIRED')).toBe('popup');
    expect(authFailureKind(new Error('something else'))).toBe('other');
    expect(authFailureKind(undefined)).toBe('other');
    expect(authFailureKind(new AppleAuthError('x', { kind: 'load' }))).toBe('load');
  });
});

describe('loadMusicKit', () => {
  it('adds Apple’s script once, and resolves on musickitloaded', async () => {
    const page = fakePage(({ win, fire }) => {
      win.MusicKit = { configure: () => {} };
      fire('musickitloaded');
    });
    const a = loadMusicKit({ doc: page.doc, win: page.win });
    const b = loadMusicKit({ doc: page.doc, win: page.win });
    expect(a).toBe(b);
    expect(await a).toBe(page.win.MusicKit);
    expect(page.appended).toHaveLength(1);
    expect(page.appended[0].src).toBe(MUSICKIT_URL);
  });
  it('rejects with kind load on a script error, removes the script, and can try again', async () => {
    const page = fakePage(({ script }) => script.handlers.error());
    await expect(loadMusicKit({ doc: page.doc, win: page.win })).rejects.toMatchObject({ kind: 'load' });
    expect(page.appended[0].removed).toBe(true);
    const again = fakePage(({ win, script }) => {
      win.MusicKit = { configure: () => {} };
      script.handlers.load();
    });
    const mk = await loadMusicKit({ doc: again.doc, win: again.win });
    expect(mk).toBe(again.win.MusicKit);
  });
  it('rejects when the script loads but MusicKit never appears (a blocker), after the timeout', async () => {
    const page = fakePage(({ script }) => script.handlers.load());
    await expect(loadMusicKit({ doc: page.doc, win: page.win, timeoutMs: 5 })).rejects.toMatchObject({ kind: 'load' });
  });
});

describe('prepareMusicKit, authorizeAppleMusic and signOutAppleMusic', () => {
  const setup = (instance) => {
    const page = fakePage(({ win, fire }) => {
      win.MusicKit = { configure: async (opts) => ((instance.opts = opts), instance) };
      fire('musickitloaded');
    });
    return page;
  };

  it('configures with the developer token, the app name and no error dialog', async () => {
    const inst = {};
    const page = setup(inst);
    expect(musicKitReady()).toBe(false);
    await prepareMusicKit('DEV', { doc: page.doc, win: page.win });
    expect(musicKitReady()).toBe(true);
    expect(inst.opts).toEqual({ developerToken: 'DEV', app: APP, suppressErrorDialog: true });
    expect(APP.name).toBe('Fortcast');
  });

  it('configures MusicKit once when Continue is pressed twice quickly', async () => {
    let configured = 0;
    const inst = {};
    const page = fakePage(({ win, fire }) => {
      win.MusicKit = { configure: async () => { configured++; await new Promise((r) => setTimeout(r, 5)); return inst; } };
      fire('musickitloaded');
    });
    const env = { doc: page.doc, win: page.win };
    const [a, b] = await Promise.all([prepareMusicKit('DEV', env), prepareMusicKit('DEV', env)]);
    expect(a).toBe(b);
    expect(configured).toBe(1);
  });

  it('calls authorize synchronously and resolves with the user token', async () => {
    let called = false;
    const inst = { authorize: () => ((called = true), Promise.resolve('USER-TOKEN')) };
    const page = setup(inst);
    await prepareMusicKit('DEV', { doc: page.doc, win: page.win });
    const p = authorizeAppleMusic();
    expect(called).toBe(true); // before any await
    await expect(p).resolves.toBe('USER-TOKEN');
  });

  it('turns a missing token or a rejection into a kind', async () => {
    const inst = { authorize: async () => undefined };
    const page = setup(inst);
    await prepareMusicKit('DEV', { doc: page.doc, win: page.win });
    await expect(authorizeAppleMusic()).rejects.toMatchObject({ kind: 'popup' });
    inst.authorize = async () => { throw { errorCode: 'ACCESS_DENIED' }; };
    await expect(authorizeAppleMusic()).rejects.toMatchObject({ kind: 'declined' });
  });

  it('refuses to authorize before MusicKit is ready', async () => {
    await expect(authorizeAppleMusic()).rejects.toBeInstanceOf(AppleAuthError);
  });

  it('signs out and clears storage even when unauthorize fails, and clears without MusicKit loaded', async () => {
    const local = fakeStorage({ 'music.T.media-user-token': 'x' });
    expect(await signOutAppleMusic({ storages: [local] })).toEqual({ removed: 1, left: 0 });
    let unauth = 0;
    const inst = { unauthorize: async () => { unauth++; throw new Error('csp'); } };
    const page = setup(inst);
    await prepareMusicKit('DEV', { doc: page.doc, win: page.win });
    local.setItem('music.T.itua', '1');
    expect(await signOutAppleMusic({ storages: [local] })).toEqual({ removed: 1, left: 0 });
    expect(unauth).toBe(1);
  });

  it('keeps the token in memory after sign-in and clears MusicKit storage at once, without unauthorize', async () => {
    const local = fakeStorage({});
    let unauth = 0;
    const inst = {
      authorize: async () => { local.setItem('music.T.media-user-token', 'x'); return 'USER-TOKEN'; },
      unauthorize: async () => { unauth++; },
    };
    const page = setup(inst);
    await prepareMusicKit('DEV', { doc: page.doc, win: page.win });
    expect(hasAppleSignIn()).toBe(false);
    expect(await authorizeAppleMusic({ storages: [local] })).toBe('USER-TOKEN');
    expect(local.getItem('music.T.media-user-token')).toBeNull();
    expect(hasAppleSignIn()).toBe(true);
    expect(appleUserToken()).toBe('USER-TOKEN');
    expect(unauth).toBe(0);
  });

  it('keeps no token after a failed sign-in', async () => {
    const inst = { authorize: async () => { throw { errorCode: 'ACCESS_DENIED' }; } };
    const page = setup(inst);
    await prepareMusicKit('DEV', { doc: page.doc, win: page.win });
    await expect(authorizeAppleMusic()).rejects.toMatchObject({ kind: 'declined' });
    expect(hasAppleSignIn()).toBe(false);
  });

  it('drops the token on sign-out and calls unauthorize there', async () => {
    let unauth = 0;
    const inst = { authorize: async () => 'T', unauthorize: async () => { unauth++; } };
    const page = setup(inst);
    await prepareMusicKit('DEV', { doc: page.doc, win: page.win });
    await authorizeAppleMusic({ storages: [fakeStorage({})] });
    await signOutAppleMusic({ storages: [fakeStorage({})] });
    expect(hasAppleSignIn()).toBe(false);
    expect(appleUserToken()).toBe(null);
    expect(unauth).toBe(1);
  });

  it('forgets the token on a reset (a reload starts with none)', async () => {
    const inst = { authorize: async () => 'T' };
    const page = setup(inst);
    await prepareMusicKit('DEV', { doc: page.doc, win: page.win });
    await authorizeAppleMusic({ storages: [fakeStorage({})] });
    resetAppleAuthForTests();
    expect(hasAppleSignIn()).toBe(false);
  });
});
