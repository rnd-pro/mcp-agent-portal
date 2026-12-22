import { getRoute, parseQuery, updateParams } from 'symbiote-ui/layout';
import { tPortal } from '../../common/localization.js';

export const SETTINGS_CATEGORIES = [
  {
    id: 'general',
    icon: 'tune',
  },
  {
    id: 'appearance',
    icon: 'palette',
  },
  {
    id: 'voice',
    icon: 'mic',
  },
  {
    id: 'projects',
    icon: 'folder_open',
  },
  {
    id: 'integrations',
    icon: 'hub',
  },
  {
    id: 'googleWorkspace',
    icon: 'cloud',
  },
  {
    id: 'teamMemory',
    icon: 'menu_book',
  },
  {
    id: 'security',
    icon: 'shield',
  },
  {
    id: 'history',
    icon: 'history',
  },
  {
    id: 'advanced',
    icon: 'build',
  },
];

// The panel's Save button stores these categories' fields (voice commands, Telegram, Team Memory paths); the other
// controls save on change or have their own Save.
export const SAVE_BUTTON_CATEGORIES = new Set([
  'voice',
  'integrations',
  'teamMemory',
]);

/** @param {string} text */
export function normalizeSearch(text) {
  return String(text || '').toLocaleLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * The entries a search keeps: every word of the query must appear in the entry's text or its category name.
 * @param {Array<{category: string, text: string}>} entries
 * @param {string} query
 * @param {(category: string) => string} categoryLabel
 * @returns {boolean[]} one flag per entry
 */
export function matchSettings(entries, query, categoryLabel) {
  let words = normalizeSearch(query).split(' ').filter(Boolean);
  return entries.map((entry) => {
    let text = normalizeSearch(`${categoryLabel(entry.category)} ${entry.text}`);
    return words.every((word) => text.includes(word));
  });
}

/**
 * Categories and search of the Settings panel inside a list-detail shell: the list holds the category navigation,
 * the detail shows the cards of the selected category, or the matching cards of every category while searching.
 */
export class SettingsNav {
  /**
   * @param {object} refs
   * @param {HTMLElement} refs.shell the sn-list-detail-shell
   * @param {HTMLElement} refs.nav the sn-nav-list
   * @param {HTMLInputElement} refs.search
   * @param {HTMLElement} refs.body the element holding one section per category
   * @param {HTMLElement} refs.empty the no-match state
   * @param {HTMLElement} [refs.emptyText] the text node inside the no-match state
   * @param {HTMLElement[]} refs.saveControls shown where the Save button applies
   * @param {HTMLElement[]} refs.savedCards the cards whose fields the Save button stores
   * @param {HTMLElement} refs.unsaved the unsaved changes badge
   * @param {(items: Array<{category: string, icon: string, label: string, active: boolean, badge: string, disabled: boolean}>) => void} [refs.onNavItems]
   */
  constructor({ shell, nav, search, body, empty, emptyText, saveControls, savedCards, unsaved, onNavItems }) {
    this.shell = shell;
    this.nav = nav;
    this.search = search;
    this.body = body;
    this.empty = empty;
    this.emptyText = emptyText || empty;
    this.saveControls = saveControls;
    this.savedCards = savedCards;
    this.unsaved = unsaved;
    this.onNavItems = onNavItems || (() => {});
    let requested = parseQuery(getRoute().query || '').category;
    this.active = SETTINGS_CATEGORIES.some((category) => category.id === requested) ? requested : SETTINGS_CATEGORIES[0].id;
    this.dirty = false;
  }

  init() {
    this.nav.setAttribute('aria-label', tPortal('settingsNav.label'));
    this.search.setAttribute('aria-label', tPortal('settingsNav.search'));
    this.search.placeholder = tPortal('settingsNav.search');
    for (let section of this.sections()) {
      section.querySelector(':scope > sn-section-header')?.setAttribute('heading', this.label(section.dataset.category));
    }
    this.nav.addEventListener('sn-nav-select', (event) => {
      let target = /** @type {HTMLElement | null} */ (event.target);
      let category = target?.dataset?.category || target?.closest?.('[data-category]')?.getAttribute('data-category');
      if (category) this.select(category);
    });
    this.search.addEventListener('input', () => this.update());
    this.search.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !this.search.value) return;
      event.preventDefault();
      this.search.value = '';
      this.update();
    });
    for (let card of this.savedCards) {
      card.addEventListener('input', () => this.setDirty(true));
    }
    this.update();
  }

  /** @param {string} id */
  label(id) {
    return tPortal(`settingsNav.category.${id}`);
  }

  sections() {
    return /** @type {HTMLElement[]} */ ([...this.body.querySelectorAll(':scope > section[data-category]')]);
  }

  /** @param {HTMLElement} section */
  entries(section) {
    return /** @type {HTMLElement[]} */ ([...section.children].filter((child) => child.tagName !== 'SN-SECTION-HEADER'));
  }

  /** @param {string} id */
  select(id) {
    if (!id) return;
    this.active = id;
    this.search.value = '';
    updateParams({
      category: id === SETTINGS_CATEGORIES[0].id ? null : id,
    });
    this.update();
    this.body.closest('.sn-list-detail-body')?.scrollTo?.({ top: 0 });
  }

  /** @param {boolean} dirty */
  setDirty(dirty) {
    if (this.dirty === dirty) return;
    this.dirty = dirty;
    this.update();
  }

  update() {
    let query = normalizeSearch(this.search.value);
    let searching = Boolean(query);
    let counts = new Map();
    for (let section of this.sections()) {
      let category = section.dataset.category;
      let entries = this.entries(section);
      let matches = searching
        ? matchSettings(entries.map((entry) => ({
          category,
          text: entry.textContent || '',
        })), query, (id) => this.label(id))
        : entries.map(() => true);
      entries.forEach((entry, index) => {
        entry.hidden = !matches[index];
      });
      let count = matches.filter(Boolean).length;
      counts.set(category, count);
      section.hidden = searching ? count === 0 : category !== this.active;
    }
    let navItems = SETTINGS_CATEGORIES.map(({ id, icon }) => {
      let count = counts.get(id) || 0;
      return {
        category: id,
        icon,
        label: this.label(id),
        active: !searching && id === this.active,
        badge: searching && count ? String(count) : '',
        disabled: searching && !count,
      };
    });
    this.onNavItems(navItems);
    let total = [...counts.values()].reduce((sum, count) => sum + count, 0);
    let category = SETTINGS_CATEGORIES.find((item) => item.id === this.active);
    this.shell.setAttribute('detail-title', searching ? tPortal('settingsNav.results') : this.label(this.active));
    this.shell.setAttribute('detail-icon', searching ? 'search' : category.icon);
    this.shell.toggleAttribute('searching', searching);
    this.empty.hidden = !searching || total > 0;
    this.emptyText.textContent = searching ? tPortal('settingsNav.noMatches', { query: this.search.value.trim() }) : '';
    let saveShown = searching
      ? [...SAVE_BUTTON_CATEGORIES].some((id) => counts.get(id))
      : SAVE_BUTTON_CATEGORIES.has(this.active);
    for (let control of this.saveControls) control.hidden = !saveShown;
    this.unsaved.hidden = !saveShown || !this.dirty;
  }
}
