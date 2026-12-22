// Workflows list and detail rows under linkedom: a long workflow name cut by the narrow list column stays reachable
// through the row title, and a step header is a keyboard-reachable disclosure button that reports its state.
import { before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';

let { window, document, HTMLElement, Element, customElements, Node, CustomEvent, Event } = parseHTML('<!doctype html><html><body></body></html>');
Object.assign(globalThis, {
  window,
  document,
  HTMLElement,
  Element,
  customElements,
  Node,
  CustomEvent,
  Event,
  requestAnimationFrame: (callback) => setTimeout(callback, 0),
  cancelAnimationFrame: (handle) => clearTimeout(handle),
});
globalThis.CSSStyleSheet ??= class {
  replaceSync() {}
};
document.adoptedStyleSheets = [];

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

describe('workflow explorer rows', () => {
  before(async () => {
    const { configurePortalLocalization } = await import('../../web/common/localization.js');
    configurePortalLocalization({
      settings: {
        localization: {
          mode: 'en',
        },
      },
      storage: {
        getItem: () => null,
      },
      document,
    });
    await import('../../web/panels/WorkflowExplorer/WorkflowItem.js');
    await import('../../web/panels/WorkflowExplorer/WorkflowStep.js');
  });

  it('gives a workflow row its full name as title', async () => {
    let name = 'quarterly-dependency-audit-with-a-deliberately-long-workflow-name';
    let item = await mount('we-workflow-item', {
      name,
      stepCountText: '0 steps',
    });
    assert.equal(item.title, name);
  });

  it('opens a step from a button that reports whether it is expanded', async () => {
    let step = await mount('we-workflow-step', {
      id: 'wf-prepare',
      name: 'Prepare release notes',
    });
    let header = step.querySelector('.step-header');
    assert.equal(header.localName, 'sn-button');
    assert.equal(header.getAttribute('process-inner-html'), 'false');
    assert.equal(header.getAttribute('aria-expanded'), 'false');
    step.$.isExpanded = true;
    await tick();
    assert.equal(header.getAttribute('aria-expanded'), 'true');
  });
});
