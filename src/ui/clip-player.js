// The clip player: one shared <audio> element for the whole page and the play button on each artist row.
// Starting a clip stops any other; pressing the playing row's button pauses; at the end the button resets.
// Nothing plays until the visitor presses a button. Rows are rebuilt on every change, so the state lives here,
// keyed by Apple artist id, and each new button subscribes to it.

import { h } from './dom.js';
import { appleArtistId, createClipLookup } from '../sources/itunes-clips.js';
import { cleanPlatformUrl } from '../core/links.js';

export const ATTRIBUTION = 'Preview provided courtesy of iTunes';

/**
 * @typedef {'idle'|'loading'|'playing'|'paused'|'none'|'error'} Phase
 * @typedef {{ phase: Phase, clip: object|null, played: boolean, message: string }} ClipState
 */

const IDLE = Object.freeze({ phase: 'idle', clip: null, played: false, message: '' });

/**
 * The player's state machine, with the audio element and the lookup injected.
 * @param {{ lookup: (artistId: string) => Promise<object>, audio: HTMLAudioElement }} deps
 */
export function createClipPlayer({ lookup, audio }) {
  const states = new Map();
  const views = new Map();
  let current = null; // artist id whose clip is loaded in the audio element
  let attempt = 0;

  const stateOf = (id) => states.get(id) ?? IDLE;

  function set(id, patch) {
    const next = { ...stateOf(id), ...patch };
    states.set(id, next);
    const list = views.get(id);
    if (!list) return;
    for (const view of [...list]) {
      if (view.alive()) view.render(next);
      else list.delete(view);
    }
  }

  function stopCurrent() {
    if (current === null) return;
    const id = current;
    current = null;
    audio.pause();
    if (['playing', 'paused', 'loading'].includes(stateOf(id).phase)) set(id, { phase: 'idle', message: '' });
  }

  async function start(id) {
    const mine = ++attempt;
    stopCurrent();
    // Inside the press: reset the element so the play() after the lookup is still tied to the visitor's gesture.
    audio.removeAttribute('src');
    audio.load();
    current = id;
    set(id, { phase: 'loading', message: '' });
    const answer = await lookup(id);
    if (mine !== attempt) return;
    if (answer.status === 'none') {
      current = null;
      set(id, { phase: 'none', message: 'No clip found.' });
      return;
    }
    if (answer.status !== 'ok') {
      current = null;
      set(id, { phase: 'error', message: answer.limited ? 'Clip unavailable right now. Try again in a minute.' : 'Clip unavailable.' });
      return;
    }
    audio.src = answer.clip.previewUrl;
    try {
      await audio.play();
    } catch (err) {
      if (mine !== attempt) return;
      current = null;
      set(id, { phase: 'error', clip: answer.clip, message: err?.name === 'NotAllowedError' ? 'Press play again to listen.' : 'Clip unavailable.' });
      return;
    }
    if (mine !== attempt) return;
    set(id, { phase: 'playing', clip: answer.clip, played: true, message: '' });
  }

  audio.addEventListener('ended', () => {
    if (current === null) return;
    const id = current;
    current = null;
    set(id, { phase: 'idle' });
  });
  // Paused or resumed from outside the page (media keys, the system's player controls).
  audio.addEventListener('pause', () => {
    if (current !== null && audio.paused && !audio.ended && stateOf(current).phase === 'playing') set(current, { phase: 'paused' });
  });
  audio.addEventListener('play', () => {
    if (current !== null && stateOf(current).phase === 'paused') set(current, { phase: 'playing' });
  });
  audio.addEventListener('error', () => {
    if (current === null || stateOf(current).phase === 'loading' || !audio.getAttribute('src')) return;
    const id = current;
    current = null;
    attempt++;
    set(id, { phase: 'error', message: 'Clip unavailable.' });
  });

  return {
    stateOf,

    /** What a press on the artist's button does. */
    toggle(id) {
      const { phase } = stateOf(id);
      if (phase === 'none' || phase === 'loading') return;
      if (current === id && phase === 'playing') {
        audio.pause();
        set(id, { phase: 'paused' });
        return;
      }
      if (current === id && phase === 'paused') {
        set(id, { phase: 'playing' });
        audio.play().catch(() => {
          if (current === id) set(id, { phase: 'paused' });
        });
        return;
      }
      start(id);
    },

    /**
     * Show the artist's state in a view now and on every change, while view.alive() is true.
     * @param {string} id
     * @param {{ render: (s: ClipState) => void, alive: () => boolean }} view
     */
    subscribe(id, view) {
      if (!views.has(id)) views.set(id, new Set());
      const list = views.get(id);
      for (const old of [...list]) if (!old.alive()) list.delete(old); // rows from earlier renders
      list.add(view);
      view.render(stateOf(id));
    },
  };
}

// ---------------------------------------------------------------------------------------------
// The button and the line under the row

const SVG_NS = 'http://www.w3.org/2000/svg';

function svgEl(tag, attrs) {
  const el = document.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
  return el;
}

/** Simple play, pause and spinner icons, drawn in currentColor. */
function icon(kind) {
  const svg = svgEl('svg', { viewBox: '0 0 24 24', width: '20', height: '20', 'aria-hidden': 'true', focusable: 'false', class: `clip-icon clip-icon--${kind}` });
  if (kind === 'play') svg.append(svgEl('path', { d: 'M7 4.5v15l12.5-7.5z', fill: 'currentColor' }));
  else if (kind === 'pause') {
    svg.append(svgEl('rect', { x: '6', y: '4.5', width: '4', height: '15', fill: 'currentColor' }));
    svg.append(svgEl('rect', { x: '14', y: '4.5', width: '4', height: '15', fill: 'currentColor' }));
  } else {
    svg.append(svgEl('circle', { cx: '12', cy: '12', r: '8', fill: 'none', stroke: 'currentColor', 'stroke-width': '2.5', opacity: '0.25' }));
    svg.append(svgEl('path', { d: 'M12 4a8 8 0 0 1 8 8', fill: 'none', stroke: 'currentColor', 'stroke-width': '2.5', 'stroke-linecap': 'square' }));
  }
  return svg;
}

/**
 * Button label, icon and text for a state. Pure, so the wording is tested without a DOM.
 * @param {ClipState} state
 * @param {string} name the artist's name
 */
export function buttonView(state, name) {
  switch (state.phase) {
    case 'loading':
      return { icon: 'spinner', text: '', label: `Loading a clip of ${name}`, busy: true, disabled: false };
    case 'playing':
      return { icon: 'pause', text: '', label: `Pause the clip of ${name}`, busy: false, disabled: false };
    case 'none':
      return { icon: null, text: 'No clip', label: `No clip of ${name} found`, busy: false, disabled: true };
    default:
      return { icon: 'play', text: '', label: `Play a clip of ${name}`, busy: false, disabled: false };
  }
}

let shared = null;

/** The page's player, made on first use (the audio element is never in the document and preloads nothing). */
function pagePlayer() {
  if (!shared) {
    const audio = new Audio();
    audio.preload = 'none';
    shared = createClipPlayer({ lookup: createClipLookup(), audio });
  }
  return shared;
}

/**
 * The play button and its line (track, attribution, status) for a lineup artist, or null when the artist has no
 * Apple Music artist id.
 * @param {{ name: string, ids?: object, links?: object }} artist
 * @param {string} idBase the row's id base
 * @param {{ player?: ReturnType<typeof createClipPlayer> }} [deps]
 * @returns {{ button: HTMLButtonElement, info: HTMLElement }|null}
 */
export function clipControls(artist, idBase, { player = pagePlayer() } = {}) {
  const appleId = appleArtistId(artist);
  if (!appleId) return null;
  const infoId = `${idBase}-clip`;
  const button = h('button', { className: 'clip-button', attrs: { type: 'button', 'aria-describedby': infoId } });
  const track = h('p', { className: 'clip-track', hidden: true });
  // Always in the document (an empty paragraph takes no space), so screen readers announce what is written into it.
  const status = h('p', { className: 'clip-status', attrs: { role: 'status' } });
  const info = h('div', { className: 'clip-info', attrs: { id: infoId } }, track, status);
  button.addEventListener('click', () => player.toggle(appleId));

  let shownIcon = '';
  let shownTrack = '';
  const render = (state) => {
    const v = buttonView(state, artist.name);
    button.setAttribute('aria-label', v.label);
    button.dataset.state = state.phase;
    if (v.busy) button.setAttribute('aria-busy', 'true');
    else button.removeAttribute('aria-busy');
    if (v.disabled) button.setAttribute('aria-disabled', 'true');
    else button.removeAttribute('aria-disabled');
    const key = v.icon ?? `text:${v.text}`;
    if (key !== shownIcon) {
      shownIcon = key;
      button.replaceChildren(v.icon ? icon(v.icon) : h('span', { className: 'clip-none', text: v.text }));
    }

    const trackKey = state.played && state.clip ? `${state.phase === 'playing'}|${state.clip.previewUrl}` : '';
    if (trackKey !== shownTrack) {
      shownTrack = trackKey;
      track.replaceChildren();
    }
    if (trackKey && !track.firstChild) {
      const link = state.clip.trackUrl ?? cleanPlatformUrl('appleMusic', artist.links?.appleMusic);
      track.append(
        h('span', { className: 'clip-track-name', text: `${state.phase === 'playing' ? 'Playing' : 'Clip'}: “${state.clip.trackName}”. ` }),
        `${ATTRIBUTION}. `,
        link
          ? h('a', {
              text: 'Open in Apple Music',
              attrs: { href: link, target: '_blank', rel: 'noopener noreferrer', 'aria-label': `Open “${state.clip.trackName}” by ${artist.name} in Apple Music` },
            })
          : null
      );
    }
    track.hidden = !track.firstChild;
    if (status.textContent !== state.message) status.textContent = state.message;
  };
  // A row is built before it is attached (in the same task), so a view counts as alive until that task is over.
  let built = false;
  queueMicrotask(() => {
    built = true;
  });
  player.subscribe(appleId, { render, alive: () => !built || button.isConnected });
  return { button, info };
}
