// Logging: verbose in development, silent in production except for errors. Its own module so that any module can
// import it without a cycle through main.js.
export const log = {
  info: (...args) => import.meta.env.DEV && console.log('[fortcast]', ...args),
  warn: (...args) => import.meta.env.DEV && console.warn('[fortcast]', ...args),
  error: (...args) => console.error('[fortcast]', ...args), // errors always log
};
