// Keys no view reads any more: the Changes loading texts replaced by sn-async-state, the old flows loading text, and
// portal.text.edit, whose English value equals the "edit" icon ligature, so the page localizer turned any unmarked
// "edit" icon into a word in ru and es.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';

let { window, document, HTMLElement, Element, Node, NodeFilter } = parseHTML('<!doctype html><html><body></body></html>');
Object.assign(globalThis, {
  window,
  document,
  HTMLElement,
  Element,
  Node,
  NodeFilter,
});

const { PORTAL_LOCALE_MESSAGES } = await import('../../web/common/portal-locales.js');
const { configurePortalLocalization, localizePortalTree } = await import('../../web/common/localization.js');

const REMOVED_KEYS = [
  'portal.text.changesLoading',
  'portal.text.changesDiffLoading',
  'portal.text.changesFailed',
  'portal.text.changesRefreshFailed',
  'portal.text.loadingFlows',
  'portal.text.edit',
];

describe('unused portal locale keys', () => {
  it('are gone from every locale', () => {
    for (let [locale, messages] of Object.entries(PORTAL_LOCALE_MESSAGES)) {
      let left = REMOVED_KEYS.filter((key) => key in messages);
      assert.deepEqual(left, [], `${locale} still has ${left.join(', ')}`);
    }
  });

  it('leave an unmarked "edit" icon ligature alone in ru', () => {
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
    document.body.innerHTML = '<button><span class="material-symbols-outlined">edit</span></button>';
    localizePortalTree(document.body);
    assert.equal(document.body.querySelector('span').textContent, 'edit');
  });
});
