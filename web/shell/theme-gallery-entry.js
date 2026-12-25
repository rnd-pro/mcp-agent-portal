import { BUILT_IN_ENTRIES } from '../common/theme-catalog.js';
import { tPortal } from '../common/localization.js';
import { modePictureUrls } from '../components/ThemeGalleryPanel/ThemeGalleryFacts.js';

/**
 * Adds the gallery block to the top of the Theme menu: one thumbnail per built-in look, then the browse control.
 * @param {any} widget
 * @returns {() => void} stop function
 */
export function bindThemeGalleryEntry(widget) {
  if (!widget) return () => {};
  /** @type {HTMLElement | null} */
  let block = null;
  /** @type {{ entry: Record<string, any>, button: HTMLButtonElement, picture: HTMLImageElement }[]} */
  let looks = [];
  /** @type {HTMLElement | null} */
  let current = null;
  let sync = () => {
    let popover = /** @type {HTMLElement | undefined} */ (widget.ref?.popover);
    if (!popover) return;
    if (!block) {
      block = buildBlock(popover);
      looks = [...block.querySelectorAll('[data-theme-gallery-entry]')].map((button) => ({
        entry: BUILT_IN_ENTRIES.find((item) => item.id === /** @type {HTMLElement} */ (button).dataset.themeGalleryEntry),
        button: /** @type {HTMLButtonElement} */ (button),
        picture: /** @type {HTMLImageElement} */ (button.querySelector('img')),
      }));
      current = block.querySelector('[data-theme-gallery-look]');
    }
    let variant = widget.state?.themeVariant;
    let mode = widget.state?.mode ?? null;
    let inUse = null;
    for (let { entry, button, picture } of looks) {
      let isCurrent = entry.apply.variant === variant;
      if (isCurrent) inUse = entry;
      if (isCurrent) button.setAttribute('aria-current', 'true');
      else button.removeAttribute('aria-current');
      let [first] = modePictureUrls(entry, mode);
      picture.hidden = !first;
      if (first && picture.getAttribute('src') !== first.url) picture.src = first.url;
    }
    if (current) current.textContent = inUse ? `${inUse.name} · ${tPortal('themeGallery.stateInUse')}` : '';
  };
  /**
   * @param {HTMLElement} popover
   * @returns {HTMLElement}
   */
  let buildBlock = (popover) => {
    let section = document.createElement('section');
    section.className = 'theme-gallery-entry';
    let heading = document.createElement('div');
    heading.className = 'theme-gallery-entry-head';
    let title = document.createElement('span');
    title.textContent = tPortal('themeGallery.entryTitle');
    let inUse = document.createElement('span');
    inUse.dataset.themeGalleryLook = '';
    heading.append(title, inUse);
    let row = document.createElement('div');
    row.className = 'theme-gallery-entry-looks';
    row.append(...BUILT_IN_ENTRIES.map((entry) => buildLook(entry, popover)));
    let browse = document.createElement('button');
    browse.type = 'button';
    browse.dataset.themeGalleryOpen = '';
    browse.textContent = tPortal('themeGallery.entryBrowse');
    browse.addEventListener('click', () => closePopover(popover));
    section.append(heading, row, browse);
    popover.prepend(section);
    return section;
  };
  let onTrigger = (event) => {
    if (event.target instanceof Element && event.target.closest('.ctw-trigger')) sync();
  };
  widget.addEventListener('cascade-theme-change', sync);
  widget.addEventListener('click', onTrigger);
  sync();
  return () => {
    widget.removeEventListener('cascade-theme-change', sync);
    widget.removeEventListener('click', onTrigger);
    block?.remove();
    block = null;
    looks = [];
    current = null;
  };
}

/**
 * @param {Record<string, any>} entry
 * @param {HTMLElement} popover
 * @returns {HTMLButtonElement}
 */
function buildLook(entry, popover) {
  let button = document.createElement('button');
  button.type = 'button';
  button.className = 'theme-gallery-entry-look';
  button.dataset.themeGalleryEntry = entry.id;
  let picture = document.createElement('img');
  picture.alt = '';
  picture.decoding = 'async';
  let name = document.createElement('span');
  name.textContent = entry.name;
  button.append(picture, name);
  button.addEventListener('click', () => closePopover(popover));
  return button;
}

/** @param {HTMLElement} popover */
function closePopover(popover) {
  /** @type {HTMLElement | null} */ (popover.querySelector('[data-action="close"]'))?.click();
}
