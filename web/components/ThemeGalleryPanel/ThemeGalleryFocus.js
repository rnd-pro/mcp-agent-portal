/**
 * @param {HTMLElement} root
 * @param {string} key the focus key of the control
 * @returns {boolean} whether an enabled control with this focus key exists and took focus
 */
export function focusByKey(root, key) {
  let target = /** @type {HTMLElement|null} */ (root.querySelector(`[data-focus-key="${CSS.escape(key)}"]:not([disabled])`));
  target?.focus();
  return Boolean(target);
}

/**
 * The view that an Escape press closes first, from the outermost view inwards.
 * @param {{ comparing: boolean, selectedId: string|null, familyId: string|null, filtered: boolean }} state
 * @returns {'compare'|'detail'|'family'|'filters'|null}
 */
export function escapeTarget(state) {
  if (state.comparing) return 'compare';
  if (state.selectedId) return 'detail';
  if (state.familyId) return 'family';
  return state.filtered ? 'filters' : null;
}
