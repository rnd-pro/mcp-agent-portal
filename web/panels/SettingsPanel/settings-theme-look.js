import { BUILT_IN_ENTRIES } from '../../common/theme-catalog.js';

/**
 * Shows the look in use in the Settings card. Reads the cascade theme widget's own state; no store of its own.
 * @param {HTMLElement} element
 * @returns {() => void} stop function
 */
export function bindThemeLookName(element) {
  let widget = /** @type {any} */ (document.querySelector('cascade-theme-widget'));
  if (!widget) return () => {};
  let show = () => {
    let variant = widget.state?.themeVariant ?? '';
    let entry = BUILT_IN_ENTRIES.find((item) => item.apply.variant === variant);
    element.textContent = entry?.name ?? variant;
  };
  widget.addEventListener('cascade-theme-change', show);
  show();
  return () => widget.removeEventListener('cascade-theme-change', show);
}
