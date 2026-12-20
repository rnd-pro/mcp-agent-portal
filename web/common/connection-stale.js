import { stateSync } from '../state-sync.js';

// A reconnect inside this time marks nothing (the same grace as the shell banner in pg-live-status).
const GRACE_MS = 1000;

/**
 * Marks a view fed by live updates (/ws/state) as stale while they are disconnected: the `stale` attribute and
 * the host's text as the element's title and accessible description. Both go when live updates reconnect.
 * @param {HTMLElement} el
 * @param {() => string} describe Host text, read when the mark is set
 * @param {{ onStatus?: (callback: (status: string) => void) => () => void }} [source] Connection status source
 * @returns {() => void} Stops following the connection and clears the mark
 */
export function markStaleWhileDisconnected(el, describe, { onStatus = stateSync.onStatus } = {}) {
  let timer = null;

  let mark = (stale) => {
    el.toggleAttribute('stale', stale);
    if (stale) {
      let text = describe();
      el.setAttribute('title', text);
      el.setAttribute('aria-description', text);
    } else {
      el.removeAttribute('title');
      el.removeAttribute('aria-description');
    }
  };

  let unsubscribe = onStatus((status) => {
    if (status === 'open' || status === 'idle') {
      clearTimeout(timer);
      timer = null;
      if (el.hasAttribute('stale')) mark(false);
      return;
    }
    if (timer || el.hasAttribute('stale')) return;
    timer = setTimeout(() => {
      timer = null;
      mark(true);
    }, GRACE_MS);
  });

  return () => {
    clearTimeout(timer);
    unsubscribe();
    if (el.hasAttribute('stale')) mark(false);
  };
}
