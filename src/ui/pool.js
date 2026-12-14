// "My artists": one chip per hand-added artist (with a remove button) and one summary chip per library source.

import { h, clear, externalLink } from './dom.js';
import { spotifyLogo } from './brand.js';

/**
 * @param {HTMLElement} list the <ul> for chips
 * @param {{ manual: { key: string, name: string }[], libraries: { sourceId: string, label: string, text: string,
 *   brand?: string|null, link?: { url: string, text: string, label: string }|null }[] }} chips from poolChips: a Spotify
 *   library chip shows the Spotify logo before its count and an "Open Spotify" link back to the library
 * @param {{ onRemove: (key: string) => void, onRemoveLibrary: (sourceId: string) => void, onRefreshLibrary: (sourceId: string) => void, busy?: boolean }} handlers
 */
export function renderPoolChips(list, chips, { onRemove, onRemoveLibrary, onRefreshLibrary, busy = false }) {
  clear(list);
  for (const lib of chips.libraries) {
    list.append(
      h(
        'li',
        { className: `chip chip--library${lib.brand ? ` chip--${lib.brand}` : ''}`, attrs: { 'data-source': lib.sourceId } },
        lib.brand === 'spotify' ? spotifyLogo() : null,
        h('span', { className: 'chip-text', text: lib.text }),
        lib.link ? externalLink(lib.link.url, lib.link.text, { className: 'chip-action chip-link', label: lib.link.label }) : null,
        h('button', {
          className: 'chip-action',
          text: `Refresh`,
          attrs: { type: 'button', 'aria-label': `Refresh from ${lib.label.replace(/ library$/, '')}`, disabled: busy },
          on: { click: () => onRefreshLibrary(lib.sourceId) },
        }),
        h('button', {
          className: 'chip-remove',
          text: '×',
          attrs: { type: 'button', 'aria-label': `Remove ${lib.label}`, disabled: busy },
          on: { click: () => onRemoveLibrary(lib.sourceId) },
        })
      )
    );
  }
  for (const m of chips.manual) {
    list.append(
      h(
        'li',
        { className: 'chip', attrs: { 'data-key': m.key } },
        h('span', { className: 'chip-text', text: m.name }),
        h('button', {
          className: 'chip-remove',
          text: '×',
          attrs: { type: 'button', 'aria-label': `Remove ${m.name}` },
          on: { click: () => onRemove(m.key) },
        })
      )
    );
  }
}

/**
 * After a chip is removed, move focus to the chip that took its place (or the one before), else to `fallback`.
 * @param {HTMLElement} list
 * @param {number} index position of the removed chip
 * @param {HTMLElement} fallback
 */
export function focusAfterRemoval(list, index, fallback) {
  const buttons = [...list.querySelectorAll('.chip-remove')];
  const target = buttons[Math.min(index, buttons.length - 1)];
  (target ?? fallback).focus();
}
