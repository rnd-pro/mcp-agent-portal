// Storage keys of saved layouts. Present keys are the owner's retained layouts and never change; a theme scope
// adds its own key space that cannot collide with them.
const THEME_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,39}$/;

/**
 * @param {unknown} themeId
 * @returns {string}
 */
export function assertThemeScope(themeId) {
  if (typeof themeId !== 'string' || !THEME_ID_PATTERN.test(themeId)) {
    throw new Error(`Invalid interface theme id "${themeId}". Use 1-40 lower-case letters, digits or hyphens, starting with a letter or digit.`);
  }
  return themeId;
}

/**
 * @param {string|null|undefined} projectId
 * @param {string} section
 * @param {string|null} [themeId]
 * @returns {string}
 */
export function layoutStorageKey(projectId, section, themeId = null) {
  let project = projectId || 'global';
  if (!themeId) return `pg-layout-v4-${project}-${section}`;
  return `pg-theme-layout-v1-${assertThemeScope(themeId)}-${project}-${section}`;
}

/**
 * @param {string|null} [themeId]
 * @returns {string}
 */
export function monitoringLayoutKey(themeId = null) {
  if (!themeId) return 'pg-monitoring-v1';
  return `pg-theme-monitoring-v1-${assertThemeScope(themeId)}`;
}
