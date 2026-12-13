import { describe, it, expect, beforeEach } from 'vitest';
import { attachTooltip, unconfirmedBadge } from '../src/ui/tooltip.js';
import { UNCONFIRMED_NOTE } from '../src/app/state.js';

// No DOM library in this project: a minimal element stand-in with real event dispatch.
function fakeEl({ focusVisible = true } = {}) {
  const el = new EventTarget();
  el.attrs = {};
  el.hidden = false;
  el.children = [];
  el.className = '';
  el.setAttribute = (k, v) => { el.attrs[k] = String(v); };
  el.append = (...c) => { el.children.push(...c); };
  el.matches = (sel) => sel === ':focus-visible' && focusVisible;
  el.contains = (t) => t === el || el.children.some((c) => c === t);
  return el;
}
const fire = (el, type, props = {}) => {
  const e = new Event(type);
  for (const [k, v] of Object.entries(props)) Object.defineProperty(e, k, { value: v });
  el.dispatchEvent(e);
};

let root, button, tip, doc, api;
function setup(opts) {
  doc = new EventTarget();
  root = fakeEl();
  button = fakeEl(opts);
  tip = fakeEl();
  tip.hidden = true;
  root.children = [button, tip];
  api = attachTooltip({ root, button, tip, doc });
}

describe('attachTooltip', () => {
  beforeEach(() => setup());

  it('opens on keyboard focus and closes on blur', () => {
    fire(button, 'focus');
    expect(tip.hidden).toBe(false);
    expect(button.attrs['aria-expanded']).toBe('true');
    fire(button, 'blur');
    expect(tip.hidden).toBe(true);
    expect(button.attrs['aria-expanded']).toBe('false');
  });

  it('does not open on the focus a tap causes (not focus-visible)', () => {
    setup({ focusVisible: false });
    fire(button, 'focus');
    expect(tip.hidden).toBe(true);
  });

  it('opens on mouse hover and closes on leave; ignores touch pointers entering', () => {
    fire(root, 'pointerenter', { pointerType: 'touch' });
    expect(tip.hidden).toBe(true);
    fire(root, 'pointerenter', { pointerType: 'mouse' });
    expect(tip.hidden).toBe(false);
    fire(root, 'pointerleave', { pointerType: 'mouse' });
    expect(tip.hidden).toBe(true);
  });

  it('a tap toggles it', () => {
    fire(button, 'pointerdown', { pointerType: 'touch' });
    fire(button, 'click');
    expect(tip.hidden).toBe(false);
    fire(button, 'click');
    expect(tip.hidden).toBe(true);
  });

  it('a mouse click while hovering keeps it open', () => {
    fire(root, 'pointerenter', { pointerType: 'mouse' });
    fire(button, 'pointerdown', { pointerType: 'mouse' });
    fire(button, 'click');
    expect(tip.hidden).toBe(false);
  });

  it('Escape closes it', () => {
    api.open();
    fire(button, 'keydown', { key: 'Escape' });
    expect(tip.hidden).toBe(true);
  });

  it('a press outside closes it, a press inside does not', () => {
    api.open();
    fire(doc, 'pointerdown', { target: button });
    expect(tip.hidden).toBe(false);
    fire(doc, 'pointerdown', { target: fakeEl() });
    expect(tip.hidden).toBe(true);
  });
});

describe('unconfirmedBadge markup', () => {
  it('links the button to a role=tooltip element carrying the shared text', () => {
    globalThis.document = Object.assign(new EventTarget(), {
      createElement: (tag) => Object.assign(fakeEl(), { tag }),
    });
    try {
      const rootEl = unconfirmedBadge({ id: 'x-unconfirmed', label: 'unconfirmed', text: UNCONFIRMED_NOTE });
      const [btn, pop] = rootEl.children;
      expect(btn.tag).toBe('button');
      expect(btn.textContent).toBe('unconfirmed');
      expect(btn.attrs['aria-describedby']).toBe('x-unconfirmed');
      expect(pop.attrs.role).toBe('tooltip');
      expect(pop.attrs.id).toBe('x-unconfirmed');
      expect(pop.textContent).toBe(UNCONFIRMED_NOTE);
      expect(pop.hidden).toBe(true);
    } finally {
      delete globalThis.document;
    }
  });
});
