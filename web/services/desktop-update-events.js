const DESKTOP_UPDATE_CHANGED_EVENT = 'portal-desktop-update-changed';

/** @returns {void} */
export function notifyDesktopUpdateChanged() {
  if (typeof window === 'undefined') return;
  window.dispatchEvent(new CustomEvent(DESKTOP_UPDATE_CHANGED_EVENT));
}

/**
 * @param {() => void} listener
 * @returns {() => void} releases the listener; the subscriber calls it when it is destroyed
 */
export function onDesktopUpdateChanged(listener) {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener(DESKTOP_UPDATE_CHANGED_EVENT, listener);
  return () => window.removeEventListener(DESKTOP_UPDATE_CHANGED_EVENT, listener);
}
