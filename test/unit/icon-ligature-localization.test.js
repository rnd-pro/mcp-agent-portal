// The DOM localizer translates text that equals an English catalog value. The icon ligature "edit" of a modified file
// equals portal.text.edit, so in ru and es the Changes and review rows showed "редактирование" or "edición" in the
// icon font instead of the icon. Rows mounted under linkedom in ru, then localized like the page does.
import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';

let { window, document, HTMLElement, Element, customElements, Node, NodeFilter, CustomEvent, Event } = parseHTML('<!doctype html><html><body></body></html>');
Object.assign(globalThis, {
  window,
  document,
  HTMLElement,
  Element,
  customElements,
  Node,
  NodeFilter,
  CustomEvent,
  Event,
  requestAnimationFrame: (callback) => setTimeout(callback, 0),
  cancelAnimationFrame: (handle) => clearTimeout(handle),
});
globalThis.CSSStyleSheet ??= class {
  replaceSync() {}
};
document.adoptedStyleSheets = [];

const { configurePortalLocalization, localizePortalTree } = await import('../../web/common/localization.js');

let tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/**
 * @param {string} tag
 * @param {Record<string, any>} state
 */
async function mount(tag, state) {
  let element = /** @type {any} */ (document.createElement(tag));
  document.body.append(element);
  await tick();
  Object.assign(element.$, state);
  await tick();
  return element;
}

describe('icon ligatures beside localized rows', () => {
  before(async () => {
    configurePortalLocalization({
      settings: {
        localization: {
          mode: 'ru',
        },
      },
      storage: {
        getItem: () => null,
      },
      document,
    });
    await import('../../web/panels/GitChanges/GitChangeItem.js');
    await import('../../web/panels/GitChanges/ReviewFile.js');
    await import('../../web/panels/Marketplace/McpServerCard.js');
  });

  it('keeps the modified-file icon of a Changes row', async () => {
    let item = await mount('pg-git-change-item', {
      key: 'p1:unstaged:src/config.js',
      name: 'config.js',
      folder: 'src',
      status: 'modified',
    });
    localizePortalTree(document.body);
    assert.equal(item.querySelector('.sn-list-item-icon').textContent, 'edit');
  });

  it('keeps the modified-file icon of a review row', async () => {
    let item = await mount('pg-review-file', {
      key: 'review:src/config.js',
      name: 'config.js',
      folder: 'src',
      status: 'modified',
    });
    localizePortalTree(document.body);
    assert.equal(item.querySelector('.sn-list-item-icon').textContent, 'edit');
  });

  it('keeps the icon of a Marketplace server card', async () => {
    let card = await mount('mp-server-card', {
      name: 'git',
      icon: 'edit',
    });
    localizePortalTree(document.body);
    assert.equal(card.querySelector('.mp-card-icon .material-symbols-outlined').textContent, 'edit');
  });
});
