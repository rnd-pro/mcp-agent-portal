/**
 * Scope inherited colors to avoid restyling every mounted workspace on tab changes.
 * @param {HTMLElement | null} host
 * @param {string | null | undefined} color
 * @returns {void}
 */
export function applyProjectAccent(host, color) {
  if (!host) return;
  for (let token of ['--project-accent', '--sn-composer-send-hover-bg']) {
    if (host.style.getPropertyValue(token) === (color || '')) continue;
    if (color) host.style.setProperty(token, color);
    else host.style.removeProperty(token);
  }
}
