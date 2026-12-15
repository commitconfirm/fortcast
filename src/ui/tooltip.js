// The "unconfirmed" badge with its pop-up explanation. The badge is a button described by a role="tooltip" element.
// The pop-up opens on mouse hover, on keyboard focus and on a tap or click, and closes on Escape, on moving away,
// on tabbing away and on a press anywhere else. Only one is open at a time. No inline styles: visibility is the
// `hidden` attribute and the position comes from classes in style.css.

import { h } from './dom.js';

let openTip = null; // the one pop-up that is open
const listening = new WeakSet(); // documents that already have the outside-press listener

function closeOnOutsidePress(event) {
  if (openTip && !openTip.root.contains(event.target)) openTip.close();
}

/**
 * Wire up show and hide for one badge. Exported for tests (elements are passed in).
 * @param {{ root: HTMLElement, button: HTMLElement, tip: HTMLElement, doc?: Document }} parts
 * @returns {{ root: HTMLElement, open: () => void, close: () => void, isOpen: () => boolean }}
 */
export function attachTooltip({ root, button, tip, doc = document }) {
  let pointerType = 'mouse';
  const self = {
    root,
    isOpen: () => !tip.hidden,
    open() {
      if (openTip && openTip !== self) openTip.close();
      tip.hidden = false;
      button.setAttribute('aria-expanded', 'true');
      openTip = self;
      if (!listening.has(doc)) {
        doc.addEventListener('pointerdown', closeOnOutsidePress);
        listening.add(doc);
      }
    },
    close() {
      tip.hidden = true;
      button.setAttribute('aria-expanded', 'false');
      if (openTip === self) openTip = null;
    },
  };
  button.addEventListener('pointerdown', (e) => {
    pointerType = e.pointerType || 'mouse';
  });
  root.addEventListener('pointerenter', (e) => {
    if (e.pointerType === 'mouse' || e.pointerType === 'pen') self.open();
  });
  root.addEventListener('pointerleave', (e) => {
    if (e.pointerType === 'mouse' || e.pointerType === 'pen') self.close();
  });
  button.addEventListener('focus', () => {
    // A tap also focuses the button; only keyboard focus opens here, a tap is handled by the click.
    if (button.matches(':focus-visible')) self.open();
  });
  button.addEventListener('blur', () => self.close());
  button.addEventListener('click', () => {
    if (pointerType === 'mouse' && self.isOpen()) return; // hover already opened it; a click must not hide it
    if (self.isOpen()) self.close();
    else self.open();
  });
  button.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && self.isOpen()) {
      self.close();
      e.stopPropagation();
    }
  });
  return self;
}

/**
 * The badge and its pop-up.
 * @param {{ id: string, label: string, text: string }} options id: unique id for the pop-up; label: badge text
 * @returns {HTMLElement}
 */
export function unconfirmedBadge({ id, label, text }) {
  const button = h('button', { className: 'badge badge--tip', text: label, attrs: { type: 'button', 'aria-describedby': id, 'aria-expanded': 'false' } });
  const tip = h('span', { className: 'tooltip', text, attrs: { id, role: 'tooltip' }, hidden: true });
  const root = h('span', { className: 'tip' }, button, tip);
  attachTooltip({ root, button, tip });
  return root;
}
