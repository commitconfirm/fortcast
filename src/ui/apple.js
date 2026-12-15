// The Apple Music panel's buttons: Continue (loads Apple's sign-in), then "Sign in to Apple Music" (opens Apple's pop-up
// from its own click). Rendering only; the wording comes from src/app/state.js.

/**
 * @param {{ continueBtn: HTMLButtonElement, signInBtn: HTMLButtonElement, note: HTMLElement }} els
 * @param {'intro'|'loading'|'ready'|'waiting'} step waiting: Apple's sign-in window is open
 * @param {string} [text] the line above the buttons
 */
export function showAppleStep({ continueBtn, signInBtn, note }, step, text = '') {
  const ready = step === 'ready' || step === 'waiting';
  continueBtn.hidden = ready;
  continueBtn.disabled = step === 'loading';
  continueBtn.textContent = step === 'loading' ? 'Loading…' : 'Continue';
  signInBtn.hidden = !ready;
  signInBtn.disabled = step === 'waiting';
  note.textContent = text;
}
