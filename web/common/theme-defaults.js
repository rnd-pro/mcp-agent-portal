// The Portal's first-visit theme. The theme widget and the full theme editor start from it,
// and Reset returns to it: the default dark look with its borders. User changes are stored
// under the Portal's own key, so states the widget stored by itself before this default
// existed do not replace it.
export const PORTAL_THEME_STORAGE_KEY = 'agentPortal.theme';

// Chroma 54 is the saturation the provider theme showed: its 89% chroma is not a valid value for the
// registered number property, so the browser used the registered initial value. Outline 38 gives the
// 0.1 alpha of the provider borders.
export const PORTAL_THEME_DEFAULT_STATE = Object.freeze({
  themeVariant: 'default',
  mode: 'dark',
  chroma: 54,
  outline: 38,
});

export const PORTAL_THEME_DEFAULT_STATE_ATTRIBUTE = `default-state="${JSON.stringify(PORTAL_THEME_DEFAULT_STATE).replaceAll('"', '&quot;')}"`;

export const PORTAL_THEME_ATTRIBUTES = `storage-key="${PORTAL_THEME_STORAGE_KEY}" ${PORTAL_THEME_DEFAULT_STATE_ATTRIBUTE}`;
