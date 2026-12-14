// Host attributes that give the library shell controls their localized text (attribute name -> tPortal key).
import { tPortal } from './localization.js';

const SIDEBAR_LABEL_KEYS = Object.freeze({
  'pinned-label': 'workspace.globalGroup',
  'edit-label': 'chrome.sidebar.edit',
  'reset-label': 'chrome.sidebar.reset',
  'toggle-label': 'chrome.sidebar.toggle',
  'visibility-label': 'chrome.sidebar.visibility',
  'close-panel-label': 'chrome.sidebar.closePanel',
});

const THEME_LABEL_KEYS = Object.freeze({
  'theme-label': 'text.theme',
  'controls-label': 'chrome.theme.controls',
  'copy-label': 'chrome.theme.copy',
  'share-label': 'chrome.theme.share',
  'reset-label': 'chrome.theme.reset',
  'open-full-label': 'chrome.theme.openFull',
  'close-label': 'text.close',
  'mode-label': 'chrome.theme.mode',
  'dark-label': 'chrome.theme.dark',
  'light-label': 'chrome.theme.light',
  'variant-label': 'chrome.theme.variant',
  'default-label': 'chrome.theme.default',
  'modern-label': 'chrome.theme.modern',
  'classic-label': 'chrome.theme.classic',
  'tab-shape-label': 'chrome.theme.tabShape',
  'frame-label': 'chrome.theme.frame',
  'ear-label': 'chrome.theme.ear',
  'classic-ear-label': 'chrome.theme.classicEar',
  'target-label': 'chrome.theme.target',
  'pick-target-label': 'chrome.theme.pickTarget',
  'apply-all-label': 'chrome.theme.applyAll',
  'language-label': 'chrome.theme.language',
  'register-label': 'chrome.theme.register',
  'product-label': 'chrome.theme.product',
  'tool-label': 'chrome.theme.tool',
  'spacious-label': 'chrome.theme.spacious',
  'brightness-label': 'chrome.theme.brightness',
  'contrast-label': 'chrome.theme.contrast',
  'chroma-label': 'chrome.theme.chroma',
  'hue-label': 'chrome.theme.hue',
  'pattern-label': 'chrome.theme.pattern',
});

/**
 * @param {Element | null | undefined} element
 * @param {Readonly<Record<string, string>>} keys
 */
function applyLabels(element, keys) {
  for (let [name, key] of Object.entries(keys)) {
    element?.setAttribute(name, tPortal(key));
  }
}

/** @param {Element | null | undefined} sidebar */
export function applySidebarLabels(sidebar) {
  applyLabels(sidebar, SIDEBAR_LABEL_KEYS);
}

/** @param {Element | null | undefined} element a cascade-theme-widget or cascade-theme-editor */
export function applyThemeLabels(element) {
  applyLabels(element, THEME_LABEL_KEYS);
}
