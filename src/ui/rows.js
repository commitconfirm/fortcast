// One lineup artist as a list row: [+] expansion (similar lineup artists), name, optional marker and reason, a
// listen link for the chosen service and a "more" control with the other services, and a play button for a short
// clip when the artist has an Apple Music artist id. Used by every list on the page.

import { listenFor, similarFor, UNCONFIRMED_NOTE } from '../app/state.js';
import { h, externalLink } from './dom.js';
import { listenLink } from './brand.js';
import { unconfirmedBadge } from './tooltip.js';
import { clipControls } from './clip-player.js';

/**
 * Listen link for the chosen service plus the "more" control and its hidden list.
 * @returns {{ links: HTMLElement, more: HTMLElement|null, spotify: boolean }} spotify: the listen link carries the Spotify logo
 */
function listenControls(artist, service, idBase) {
  const { primary, others } = listenFor(artist, service);
  const links = h('span', { className: 'listen' });
  if (primary) links.append(listenLink(primary, artist.name));
  const spotify = primary?.platform === 'spotify';
  if (!others.length) return { links, more: null, spotify };
  const moreId = `${idBase}-more`;
  const list = h(
    'ul',
    { className: 'more-links', attrs: { id: moreId, 'aria-label': `Other services for ${artist.name}` }, hidden: true },
    ...others.map((l) => h('li', {}, listenLink(l, artist.name)))
  );
  const button = h('button', {
    className: 'more-button',
    text: 'more',
    attrs: { type: 'button', 'aria-expanded': 'false', 'aria-controls': moreId, 'aria-label': `More services for ${artist.name}` },
    on: {
      click: () => {
        const open = button.getAttribute('aria-expanded') !== 'true';
        button.setAttribute('aria-expanded', String(open));
        list.hidden = !open;
      },
    },
  });
  links.append(button);
  return { links, more: list, spotify };
}

/** The [+] panel: similar lineup artists with their signal and a listen link. Built on first open. */
function relatedPanel(artist, lineup, service, idBase) {
  const similar = similarFor(artist.n, lineup);
  if (!similar.length) return h('p', { className: 'related-empty', text: 'No similar artists on the lineup.' });
  return h(
    'div',
    {},
    h('p', { className: 'related-header', text: `Also at Treefort, similar to ${artist.name}:` }),
    h(
      'ul',
      { className: 'related-list' },
      ...similar.map((s) => {
        const { primary } = listenFor(s.artist, service);
        return h(
          'li',
          { className: 'related-item' },
          h('span', { className: 'related-name', text: s.name }),
          h('span', { className: 'related-signal', text: ` (${s.label})` }),
          ' ',
          primary ? listenLink(primary, s.name) : null
        );
      })
    )
  );
}

/**
 * The "because you like …" line. A name from a Spotify import links to its Spotify page (Spotify's guidelines ask
 * that Spotify data link back to Spotify); the logo is not put in the sentence, which the guidelines forbid.
 * @param {{ text: string, url?: string }[]} parts from reasonParts
 */
function reasonParagraph(parts) {
  return h(
    'p',
    { className: 'reason' },
    ...parts.map((part) => (part.url ? externalLink(part.url, part.text, { className: 'reason-link', label: `${part.text} on Spotify` }) : part.text))
  );
}

/**
 * @param {{
 *   artist: object, lineup: object, service: string, idBase: string,
 *   reason?: { text: string, url?: string }[], unconfirmed?: boolean, expanded: Set<string>,
 * }} options expanded: ids of rows whose [+] is open (kept across re-renders)
 * @returns {HTMLLIElement}
 */
export function artistRow({ artist, lineup, service, idBase, reason, unconfirmed, expanded }) {
  const relatedId = `${idBase}-related`;
  const related = h('div', { className: 'artist-related', attrs: { id: relatedId }, hidden: true });
  const isOpen = expanded.has(idBase);

  const marker = h('span', { className: 'artist-marker', text: '[+]', attrs: { 'aria-hidden': 'true' } });
  const toggle = h('button', {
    className: 'artist-toggle',
    attrs: { type: 'button', 'aria-expanded': 'false', 'aria-controls': relatedId, 'aria-label': `Similar artists to ${artist.name}` },
  }, marker);

  const setOpen = (open) => {
    toggle.setAttribute('aria-expanded', String(open));
    marker.textContent = open ? '[-]' : '[+]';
    if (open && !related.firstChild) related.append(relatedPanel(artist, lineup, service, idBase));
    related.hidden = !open;
    if (open) expanded.add(idBase);
    else expanded.delete(idBase);
  };
  toggle.addEventListener('click', () => setOpen(toggle.getAttribute('aria-expanded') !== 'true'));

  const { links, more, spotify } = listenControls(artist, service, idBase);
  const clip = clipControls(artist, idBase);
  if (clip) links.prepend(clip.button);
  const name = h('span', { className: 'artist-name', text: artist.name });
  const badges = [];
  const reasonLine = reason?.length ? reasonParagraph(reason) : null;
  if (unconfirmed) badges.push(unconfirmedBadge({ id: `${idBase}-unconfirmed`, label: 'unconfirmed', text: UNCONFIRMED_NOTE }));

  const li = h(
    'li',
    // With the Spotify logo the listen controls need a line of their own, under the name (as on a phone).
    { className: spotify ? 'artist-item artist-item--spotify' : 'artist-item' },
    h('div', { className: 'artist-row' }, toggle, h('div', { className: 'artist-main' }, name, ...badges, reasonLine), links),
    clip?.info ?? null,
    more,
    related
  );
  if (isOpen) setOpen(true);
  return li;
}
