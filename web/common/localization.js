import {
  configureLocalization,
  getLocalization,
  normalizeLocaleMode,
  resolveLocaleForMode,
  translate,
} from 'symbiote-ui/locale';
import { PORTAL_LOCALE_MESSAGES } from './portal-locales.js';
import { REVIEW_LOCALE_MESSAGES } from './review-locales.js';
import { ARTIFACT_LOCALE_MESSAGES } from './artifact-locales.js';
import { PROPOSAL_LOCALE_MESSAGES } from './proposal-locales.js';
import { NAVIGATION_LOCALE_MESSAGES } from './navigation-locales.js';
import { CHROME_LOCALE_MESSAGES } from './chrome-locales.js';
import { PANE_HEADER_LOCALE_MESSAGES } from './pane-header-locales.js';
import { SHELL_STATUS_LOCALE_MESSAGES } from './shell-status-locales.js';
import { PANEL_LOCALE_MESSAGES } from './panel-locales.js';
import { HOST_RESOURCES_LOCALE_MESSAGES } from './host-resources-locales.js';
import { WORKSPACES_LOCALE_MESSAGES } from './workspaces-locales.js';
import { CAPABILITY_LOCALE_MESSAGES } from './capability-locales.js';
import { RESOURCE_SETTINGS_LOCALE_MESSAGES } from './resource-settings-locales.js';
import { CAPABILITY_GRANT_LOCALE_MESSAGES } from './capability-grant-locales.js';
import { POLICY_EDITOR_LOCALE_MESSAGES } from './policy-editor-locales.js';

export const PORTAL_LOCALE_STORAGE_KEY = 'agentPortal.localeMode';

const LOCALE_QUERY_KEYS = ['locale', 'lang'];
const TRANSLATABLE_ATTRIBUTES = [
  'placeholder',
  'title',
  'aria-label',
  'filter-placeholder',
  'empty-label',
];
const PORTAL_MESSAGES = Object.freeze(Object.fromEntries(Object.entries(PORTAL_LOCALE_MESSAGES).map(([locale, messages]) => [
  locale,
  {
    ...messages,
    ...REVIEW_LOCALE_MESSAGES[locale],
    ...ARTIFACT_LOCALE_MESSAGES[locale],
    ...PROPOSAL_LOCALE_MESSAGES[locale],
    ...NAVIGATION_LOCALE_MESSAGES[locale],
    ...CHROME_LOCALE_MESSAGES[locale],
    ...PANE_HEADER_LOCALE_MESSAGES[locale],
    ...SHELL_STATUS_LOCALE_MESSAGES[locale],
    ...PANEL_LOCALE_MESSAGES[locale],
    ...HOST_RESOURCES_LOCALE_MESSAGES[locale],
    ...WORKSPACES_LOCALE_MESSAGES[locale],
    ...CAPABILITY_LOCALE_MESSAGES[locale],
    ...RESOURCE_SETTINGS_LOCALE_MESSAGES[locale],
    ...CAPABILITY_GRANT_LOCALE_MESSAGES[locale],
    ...POLICY_EDITOR_LOCALE_MESSAGES[locale],
  },
])));
const SKIP_TEXT_TAGS = new Set(['SCRIPT', 'STYLE', 'CODE', 'PRE', 'TEXTAREA']);
const observedLocalizationRoots = new WeakSet();

function getStorage(options = {}) {
  return options.storage || globalThis.localStorage || null;
}

function getNavigatorPreferences(source = globalThis.navigator) {
  if (!source) return ['en'];
  let languages = Array.isArray(source.languages) ? source.languages : [];
  return languages.length > 0 ? languages : [source.language];
}

function getSearchLocaleMode(search = '') {
  let searchParams = new URLSearchParams(search || '');
  for (let key of LOCALE_QUERY_KEYS) {
    let value = searchParams.get(key);
    if (value) return normalizeLocaleMode(value);
  }
  return '';
}

function getStoredLocaleMode(storage) {
  try {
    return normalizeLocaleMode(storage?.getItem(PORTAL_LOCALE_STORAGE_KEY), { fallback: '' });
  } catch {
    return '';
  }
}

function getPathLocaleMode(pathname = '') {
  let path = String(pathname || '');
  if (path === '/ru' || path.startsWith('/ru/')) return 'ru';
  if (path === '/es' || path.startsWith('/es/')) return 'es';
  return '';
}

export function resolvePortalLocaleMode(options = {}) {
  let locationObj = options.location || globalThis.location;
  let queryMode = getSearchLocaleMode(locationObj?.search);
  if (queryMode) return queryMode;

  let settingsMode = normalizeLocaleMode(options.settings?.localization?.mode, { fallback: '' });
  if (settingsMode) return settingsMode;

  let storedMode = getStoredLocaleMode(getStorage(options));
  if (storedMode) return storedMode;

  let pathMode = getPathLocaleMode(locationObj?.pathname);
  return pathMode || 'auto';
}

export function configurePortalLocalization(options = {}) {
  let mode = resolvePortalLocaleMode(options);
  let preferences = options.preferences || getNavigatorPreferences(options.navigator);
  let locale = resolveLocaleForMode(mode, preferences);
  let localization = configureLocalization({
    mode,
    preferences,
    messages: PORTAL_MESSAGES,
    explicit: mode !== 'auto',
  });
  let doc = options.document || globalThis.document;
  if (doc?.documentElement) {
    doc.documentElement.lang = locale;
    doc.documentElement.dir = 'ltr';
    doc.documentElement.dataset.locale = locale;
    doc.documentElement.dataset.localeMode = mode;
  }
  return localization;
}

export function setPortalLocaleMode(mode, options = {}) {
  let nextMode = normalizeLocaleMode(mode);
  let storage = getStorage(options);
  try {
    storage?.setItem(PORTAL_LOCALE_STORAGE_KEY, nextMode);
  } catch {
    // Storage may be unavailable in private or embedded browser contexts.
  }
  let localization = configurePortalLocalization({
    ...options,
    settings: { localization: { mode: nextMode } },
  });
  let eventTarget = options.eventTarget || globalThis;
  eventTarget.dispatchEvent?.(new CustomEvent('portal-localization-changed', {
    detail: localization,
  }));
  return localization;
}

export function getPortalLocaleOptions() {
  return [
    { value: 'auto', label: tPortal('settings.language.auto') },
    { value: 'en', label: tPortal('settings.language.en') },
    { value: 'ru', label: tPortal('settings.language.ru') },
    { value: 'es', label: tPortal('settings.language.es') },
  ];
}

export function tPortal(key, params = {}) {
  return translate(`portal.${key}`, params);
}

/**
 * @param {string} role
 * @returns {string}
 */
export function portalRoleLabel(role) {
  if (role === 'main') return tPortal('workflow.enum.main');
  if (role === 'orchestrator') return tPortal('inspector.orchestrator');
  return role;
}

// Feature catalogs take part too, so library text the Portal cannot pass can be matched by a feature portal.text.* key.
let englishTextLookup = null;
function getEnglishTextLookup() {
  if (englishTextLookup) return englishTextLookup;
  let lookup = new Map();
  for (let [key, value] of Object.entries(PORTAL_MESSAGES.en)) {
    if (
      !key.startsWith('portal.text.')
      && !key.startsWith('portal.settings.')
      && key !== 'portal.topbar.workspaceNotSelected'
    ) {
      continue;
    }
    lookup.set(value, key);
  }
  lookup.set(PORTAL_LOCALE_MESSAGES.en['portal.chat.placeholder.ready'], 'portal.chat.placeholder.ready');
  englishTextLookup = lookup;
  return englishTextLookup;
}

function translateExactText(value) {
  let text = String(value || '');
  let match = text.match(/^(\s*)(.*?)(\s*)$/s);
  let normalized = match?.[2]?.replace(/\s+/g, ' ').trim();
  if (!normalized) return text;
  let key = getEnglishTextLookup().get(normalized);
  if (!key) return text;
  let translated = translate(key);
  return `${match[1]}${translated}${match[3]}`;
}

function shouldSkipTextNode(node) {
  let parent = node.parentElement;
  while (parent) {
    if (SKIP_TEXT_TAGS.has(parent.tagName)) return true;
    if (parent.matches?.('[data-no-localize], .no-localize')) return true;
    parent = parent.parentElement;
  }
  return false;
}

function localizeTextNodes(root) {
  let doc = root.ownerDocument || globalThis.document;
  if (!doc?.createTreeWalker) return;
  let walker = doc.createTreeWalker(root, 4);
  let node = walker.nextNode();
  while (node) {
    if (!shouldSkipTextNode(node)) {
      node.nodeValue = translateExactText(node.nodeValue);
    }
    node = walker.nextNode();
  }
}

function localizeNodeAttributes(node, attributeName = '') {
  if (!node?.getAttribute || node.matches?.('[data-no-localize], .no-localize')) return;
  if (attributeName && !TRANSLATABLE_ATTRIBUTES.includes(attributeName)) return;
  for (let attr of attributeName ? [attributeName] : TRANSLATABLE_ATTRIBUTES) {
    let value = node.getAttribute(attr);
    if (!value) continue;
    let translated = translateExactText(value);
    if (translated !== value) node.setAttribute(attr, translated);
  }
}

function localizeAttributes(root) {
  let nodes = root.querySelectorAll ? [root, ...root.querySelectorAll('*')] : [root];
  for (let node of nodes) {
    localizeNodeAttributes(node);
  }
}

function getShadowRoots(root) {
  let roots = [];
  let nodes = root.querySelectorAll ? [root, ...root.querySelectorAll('*')] : [root];
  for (let node of nodes) {
    if (node.shadowRoot) roots.push(node.shadowRoot);
  }
  return roots;
}

export function localizePortalTree(root = globalThis.document?.body) {
  if (!root || getLocalization().locale === 'en') return;
  localizeTextNodes(root);
  localizeAttributes(root);
  for (let shadowRoot of getShadowRoots(root)) {
    localizePortalTree(shadowRoot);
  }
}

// English text is the source text: nothing to translate, so nothing watches the document. A locale change reloads the page.
export function installPortalDomLocalization(options = {}) {
  let doc = options.document || globalThis.document;
  if (getLocalization().locale === 'en') return null;
  if (!doc?.body || !globalThis.MutationObserver) {
    localizePortalTree(doc?.body);
    return null;
  }

  let pending = false;
  let pendingRecords = [];

  let observeLocalizationRoots = (root) => {
    if (!root || observedLocalizationRoots.has(root)) return;
    observedLocalizationRoots.add(root);
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: TRANSLATABLE_ATTRIBUTES,
    });
    for (let shadowRoot of getShadowRoots(root)) {
      observeLocalizationRoots(shadowRoot);
    }
  };

  let localizeAddedNodes = (record) => {
    for (let node of record.addedNodes) {
      if (node.nodeType === 3) {
        if (!shouldSkipTextNode(node)) node.nodeValue = translateExactText(node.nodeValue);
        continue;
      }
      if (node.nodeType !== 1) continue;
      localizeTextNodes(node);
      localizeAttributes(node);
      for (let shadowRoot of getShadowRoots(node)) localizePortalTree(shadowRoot);
      for (let shadowRoot of getShadowRoots(node)) observeLocalizationRoots(shadowRoot);
    }
  };

  let observer = new MutationObserver((records) => {
    pendingRecords.push(...records);
    if (pending) return;
    pending = true;
    queueMicrotask(() => {
      pending = false;
      let batch = pendingRecords;
      pendingRecords = [];
      for (let record of batch) {
        if (record.type === 'attributes') {
          localizeNodeAttributes(record.target, record.attributeName);
        } else if (record.type === 'childList') {
          localizeAddedNodes(record);
        }
      }
    });
  });

  observeLocalizationRoots(doc.body);
  localizePortalTree(doc.body);
  return observer;
}

configurePortalLocalization();

if (globalThis.document?.readyState === 'loading') {
  globalThis.document.addEventListener('DOMContentLoaded', () => installPortalDomLocalization(), {
    once: true,
  });
} else {
  installPortalDomLocalization();
}
