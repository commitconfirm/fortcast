import { describe, it, expect, beforeEach } from 'vitest';
import { buttonView, createClipPlayer } from '../src/ui/clip-player.js';

// No DOM library in this project: a stand-in audio element with real event dispatch.
function fakeAudio() {
  const a = new EventTarget();
  a.paused = true;
  a.ended = false;
  a.attrs = {};
  a.plays = 0;
  a.failNext = null;
  Object.defineProperty(a, 'src', {
    get: () => a.attrs.src ?? '',
    set: (v) => { a.attrs.src = v; },
  });
  a.getAttribute = (k) => a.attrs[k] ?? null;
  a.removeAttribute = (k) => { delete a.attrs[k]; };
  a.load = () => { a.paused = true; };
  a.play = async () => {
    if (a.failNext) {
      const err = a.failNext;
      a.failNext = null;
      throw err;
    }
    a.plays++;
    a.paused = false;
    a.ended = false;
  };
  a.pause = () => { a.paused = true; };
  a.finish = () => {
    a.paused = true;
    a.ended = true;
    a.dispatchEvent(new Event('pause'));
    a.dispatchEvent(new Event('ended'));
  };
  return a;
}

const clip = (n) => ({ previewUrl: `https://audio-ssl.itunes.apple.com/${n}.m4a`, trackName: `Song ${n}`, trackUrl: null });
const flush = () => new Promise((r) => setTimeout(r, 0));

let audio, answers, calls, player, seen;
beforeEach(() => {
  audio = fakeAudio();
  answers = { 1: { status: 'ok', clip: clip(1) }, 2: { status: 'ok', clip: clip(2) }, 3: { status: 'none' } };
  calls = [];
  player = createClipPlayer({
    lookup: async (id) => {
      calls.push(id);
      return answers[id];
    },
    audio,
  });
  seen = {};
  for (const id of ['1', '2', '3']) {
    seen[id] = [];
    player.subscribe(id, { render: (s) => seen[id].push(s.phase), alive: () => true });
  }
});

describe('createClipPlayer', () => {
  it('nothing plays before a press', () => {
    expect(audio.plays).toBe(0);
    expect(calls).toEqual([]);
    expect(player.stateOf('1').phase).toBe('idle');
  });

  it('a press loads, then plays the clip', async () => {
    player.toggle('1');
    expect(player.stateOf('1').phase).toBe('loading');
    await flush();
    expect(player.stateOf('1')).toMatchObject({ phase: 'playing', played: true, clip: clip(1) });
    expect(audio.src).toBe(clip(1).previewUrl);
    expect(seen['1']).toEqual(['idle', 'loading', 'playing']);
  });

  it('pressing the playing row pauses, pressing again resumes', async () => {
    player.toggle('1');
    await flush();
    player.toggle('1');
    expect(player.stateOf('1').phase).toBe('paused');
    expect(audio.paused).toBe(true);
    player.toggle('1');
    await flush();
    expect(player.stateOf('1').phase).toBe('playing');
    expect(calls).toEqual(['1']);
  });

  it('starting another clip stops the first', async () => {
    player.toggle('1');
    await flush();
    player.toggle('2');
    expect(player.stateOf('1').phase).toBe('idle');
    expect(player.stateOf('1').played).toBe(true); // the attribution stays beside a played clip
    await flush();
    expect(player.stateOf('2').phase).toBe('playing');
    expect(audio.src).toBe(clip(2).previewUrl);
  });

  it('a later press wins over a lookup still in flight', async () => {
    player.toggle('1');
    player.toggle('2');
    await flush();
    expect(player.stateOf('1').phase).toBe('idle');
    expect(player.stateOf('2').phase).toBe('playing');
    expect(audio.plays).toBe(1);
  });

  it('the button resets at the end of the clip', async () => {
    player.toggle('1');
    await flush();
    audio.finish();
    expect(player.stateOf('1')).toMatchObject({ phase: 'idle', played: true });
  });

  it('no clip: a quiet state, and further presses do nothing', async () => {
    player.toggle('3');
    await flush();
    expect(player.stateOf('3')).toMatchObject({ phase: 'none', message: 'No clip found.' });
    player.toggle('3');
    await flush();
    expect(calls).toEqual(['3']);
  });

  it('a lookup error says so and the next press tries again', async () => {
    answers[1] = { status: 'error', limited: false };
    player.toggle('1');
    await flush();
    expect(player.stateOf('1')).toMatchObject({ phase: 'error', message: 'Clip unavailable.' });
    answers[1] = { status: 'ok', clip: clip(1) };
    player.toggle('1');
    await flush();
    expect(player.stateOf('1')).toMatchObject({ phase: 'playing', message: '' });
  });

  it('a refused lookup (403/429) asks to wait', async () => {
    answers[1] = { status: 'error', limited: true };
    player.toggle('1');
    await flush();
    expect(player.stateOf('1').message).toMatch(/Try again in a minute/);
  });

  it('a refused play() is an error, not a playing state', async () => {
    audio.failNext = Object.assign(new Error('blocked'), { name: 'NotAllowedError' });
    player.toggle('1');
    await flush();
    expect(player.stateOf('1')).toMatchObject({ phase: 'error', message: 'Press play again to listen.', played: false });
  });

  it('a pause from outside the page (media keys) shows as paused', async () => {
    player.toggle('1');
    await flush();
    audio.pause();
    audio.dispatchEvent(new Event('pause'));
    expect(player.stateOf('1').phase).toBe('paused');
  });

  it('stops rendering into views that are gone', async () => {
    let alive = true;
    const out = [];
    player.subscribe('2', { render: (s) => out.push(s.phase), alive: () => alive });
    alive = false;
    player.toggle('2');
    await flush();
    expect(out).toEqual(['idle']);
  });
});

describe('buttonView', () => {
  const s = (phase) => ({ phase, clip: null, played: false, message: '' });
  it('names the action for the artist', () => {
    expect(buttonView(s('idle'), 'Bully')).toMatchObject({ icon: 'play', label: 'Play a clip of Bully' });
    expect(buttonView(s('paused'), 'Bully')).toMatchObject({ icon: 'play', label: 'Play a clip of Bully' });
    expect(buttonView(s('error'), 'Bully')).toMatchObject({ icon: 'play', label: 'Play a clip of Bully' });
    expect(buttonView(s('playing'), 'Bully')).toMatchObject({ icon: 'pause', label: 'Pause the clip of Bully' });
    expect(buttonView(s('loading'), 'Bully')).toMatchObject({ icon: 'spinner', busy: true });
    expect(buttonView(s('none'), 'Bully')).toMatchObject({ icon: null, text: 'No clip', disabled: true });
  });
});
