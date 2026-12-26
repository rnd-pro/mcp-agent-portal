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
globalThis.MutationObserver ??= class {
  observe() {}
  disconnect() {}
};
globalThis.getComputedStyle ??= () => ({
  getPropertyValue: () => '',
  transitionDuration: '0s',
  transitionDelay: '0s',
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
    await import('../../web/panels/Marketplace/Marketplace.js');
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

  it('shows the provisioning retry only on managed cards that need recovery', async () => {
    let catalogCard = await mount('mp-server-card', {
      name: 'catalog-server',
      managed: false,
    });
    let installedCard = await mount('mp-server-card', {
      name: 'installed-server',
      managed: false,
    });
    let managedCard = await mount('mp-server-card', {
      name: 'playwright',
      managed: true,
      managedProvisionRetry: true,
    });
    let ordinaryCard = await mount('mp-server-card', {
      name: 'playwright',
      managed: true,
      managedProvisionRetry: false,
    });
    assert.equal(catalogCard.querySelector('[data-managed-action="provision"]').hidden, true);
    assert.equal(installedCard.querySelector('[data-managed-action="provision"]').hidden, true);
    assert.equal(managedCard.querySelector('[data-managed-action="provision"]').hidden, false);
    assert.equal(ordinaryCard.querySelector('[data-managed-action="provision"]').hidden, true);
    assert.equal(
      managedCard.querySelector('[data-managed-action="provision"]').textContent.trim(),
      'Retry provisioning',
    );
  });

  it('shows managed removal for installed and damaged settings, but not ordinary or pending cards', async () => {
    let ordinaryCard = await mount('mp-server-card', {
      name: 'ordinary-server',
      managed: false,
      managedRemoval: false,
    });
    let installedCard = await mount('mp-server-card', {
      name: 'playwright',
      managed: true,
      managedRemoval: true,
      managedRemoveLabel: 'Remove managed browser',
    });
    let damagedCard = await mount('mp-server-card', {
      name: 'playwright-damaged',
      managed: true,
      managedRemoval: true,
      managedRemoveLabel: 'Remove managed browser',
    });
    let pendingCard = await mount('mp-server-card', {
      name: 'playwright-pending',
      managed: true,
      managedRemoval: false,
    });
    assert.equal(ordinaryCard.querySelector('[data-managed-action="remove"]').hidden, true);
    assert.equal(installedCard.querySelector('[data-managed-action="remove"]').hidden, false);
    assert.equal(damagedCard.querySelector('[data-managed-action="remove"]').hidden, false);
    assert.equal(pendingCard.querySelector('[data-managed-action="remove"]').hidden, true);
    assert.equal(
      installedCard.querySelector('[data-managed-action="remove"]').textContent.trim(),
      'Remove managed browser',
    );
  });

  it('allows the same rendered browser card to disable and enable again', async () => {
    let marketplace;
    let previousFetch = globalThis.fetch;
    let actions = [];
    let enabled = true;
    globalThis.fetch = async (url, options = {}) => {
      if (url === '/api/marketplace') {
        let playwright = { supported: true, installed: true, healthy: true, enabled, settingsValid: true };
        return { ok: true, json: async () => ({ installed: {}, managed: { playwright } }) };
      }
      let { action } = JSON.parse(options.body);
      actions.push(action);
      enabled = action === 'enable';
      return { ok: true, json: async () => ({ ok: true }) };
    };
    try {
      marketplace = await mount('pg-marketplace', {});
      await marketplace.loadServers();
      await tick();
      for (let expected of [false, true]) {
        let toggle = marketplace.querySelector('[data-action="managed-toggle"]');
        toggle.click();
        await tick();
        assert.equal(enabled, expected);
        assert.equal(toggle.disabled, false);
      }
      assert.deepEqual(actions, ['disable', 'enable']);
    } finally {
      globalThis.fetch = previousFetch;
      marketplace?.remove();
    }
  });

  it('confirms managed removal, preserves a leased installation, then exposes pending retry', async () => {
    let requests = [];
    let previousAlert = globalThis.alert;
    let previousFetch = globalThis.fetch;
    globalThis.alert = () => {};
    globalThis.fetch = async (url, options = {}) => {
      if (url === '/api/marketplace') {
        return {
          ok: true,
          async json() {
            return {
              installed: {},
              available: [],
              categories: {},
              managed: {
                playwright: requests.length >= 2
                  ? {
                    supported: true,
                    installed: false,
                    healthy: false,
                    enabled: false,
                    settingsValid: true,
                    removalPending: true,
                  }
                  : {
                    supported: true,
                    installed: true,
                    healthy: true,
                    enabled: true,
                    settingsValid: true,
                    removalPending: false,
                  },
              },
            };
          },
        };
      }
      requests.push({ url, body: JSON.parse(options.body) });
      if (requests.length === 1) {
        return {
          ok: false,
          async json() {
            return {
              error: 'Managed Playwright is in use. Stop its browser operation before removing it.',
            };
          },
        };
      }
      return {
        ok: true,
        async json() {
          return requests.length === 2
            ? { ok: true, removalPending: true, warning: 'Managed Playwright removal cleanup is still pending.' }
            : { ok: true, removalPending: false };
        },
      };
    };
    try {
      let marketplace = await mount('pg-marketplace', {});
      await marketplace.loadServers();
      await tick();
      let card = marketplace.querySelector('mp-server-card');
      let remove = card.querySelector('[data-managed-action="remove"]');
      assert.equal(remove.hidden, false,
        `${JSON.stringify(card.$)} ${card.outerHTML}`);

      remove.click();
      await tick();
      document.querySelector('.sn-dialog-confirm [data-dialog-action="cancel"]').click();
      await tick();
      assert.equal(requests.length, 0);

      remove.click();
      await tick();
      document.querySelector('.sn-dialog-confirm [data-dialog-action="confirm"]').click();
      await new Promise(resolve => setTimeout(resolve, 5));
      assert.deepEqual(requests[0], {
        url: '/api/marketplace/playwright',
        body: { action: 'remove' },
      });
      assert.equal(marketplace.querySelector('mp-server-card'), card);
      assert.equal(remove.disabled, false);

      remove.click();
      await tick();
      document.querySelector('.sn-dialog-confirm [data-dialog-action="confirm"]').click();
      await new Promise(resolve => setTimeout(resolve, 5));
      let retry = card.querySelector('.mp-card-toggle');
      assert.equal(retry.dataset.action, 'managed-cleanup');
      assert.equal(card.querySelector('[data-managed-action="remove"]').hidden, true);
      assert.equal(requests[1].body.action, 'remove');

      retry.click();
      await tick();
      document.querySelector('.sn-dialog-confirm [data-dialog-action="confirm"]').click();
      await new Promise(resolve => setTimeout(resolve, 5));
      assert.equal(requests.length, 3);
      assert.equal(requests[2].body.action, 'remove');
    } finally {
      globalThis.fetch = previousFetch;
      globalThis.alert = previousAlert;
    }
  });

  it('keeps ordinary and managed Playwright cards separate through removal', async () => {
    let requests = [];
    let previousAlert = globalThis.alert;
    let previousFetch = globalThis.fetch;
    globalThis.alert = () => {};
    globalThis.fetch = async (url, options = {}) => {
      if (url === '/api/marketplace') {
        return {
          ok: true,
          async json() {
            return {
              installed: {
                playwright: { command: 'custom-playwright' },
              },
              available: [{
                name: 'playwright',
                managedInstaller: 'playwright',
              }],
              categories: {
                official: [{
                  name: 'playwright',
                  managedInstaller: 'playwright',
                }],
              },
              managed: {
                playwright: {
                  supported: true,
                  installed: true,
                  healthy: true,
                  enabled: true,
                  settingsValid: true,
                  removalPending: false,
                  version: '1.66.1',
                  browserRevision: '1260',
                },
              },
            };
          },
        };
      }
      requests.push({ url, body: JSON.parse(options.body) });
      return {
        ok: true,
        async json() {
          return { ok: true, removalPending: false };
        },
      };
    };
    try {
      let marketplace = await mount('pg-marketplace', {});
      await marketplace.loadServers();
      await tick();
      let cards = [...marketplace.querySelectorAll('mp-server-card')];
      assert.equal(cards.length, 2);
      let ordinary = cards.find(card => !card.$.managed);
      let managed = cards.find(card => card.$.managed);
      assert.ok(ordinary);
      assert.ok(managed);
      assert.equal(ordinary.$.name, managed.$.name);
      assert.notEqual(ordinary.$.itemKey, managed.$.itemKey);
      assert.equal(marketplace.$.serverCount, 2);

      ordinary.querySelector('.mp-card-toggle').click();
      await tick();
      document.querySelector('.sn-dialog-confirm [data-dialog-action="confirm"]').click();
      await new Promise(resolve => setTimeout(resolve, 320));
      let remaining = [...marketplace.querySelectorAll('mp-server-card')];
      assert.equal(remaining.length, 1);
      assert.equal(remaining[0].$.managed, true);
      assert.deepEqual(requests[0], {
        url: '/api/marketplace/remove',
        body: { name: 'playwright' },
      });

      remaining[0].querySelector('[data-managed-action="remove"]').click();
      await tick();
      document.querySelector('.sn-dialog-confirm [data-dialog-action="confirm"]').click();
      await new Promise(resolve => setTimeout(resolve, 320));
      assert.deepEqual(requests[1], {
        url: '/api/marketplace/playwright',
        body: { action: 'remove' },
      });
      assert.equal(marketplace.$.installedItems.some(item => item.name === 'playwright'), false);
    } finally {
      globalThis.fetch = previousFetch;
      globalThis.alert = previousAlert;
    }
  });
});
