// A project card under linkedom: the name and the path are cut with an ellipsis in a narrow panel, so both carry
// their full text as title.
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

describe('project card titles', () => {
  before(async () => {
    await import('../../web/panels/ProjectItem/ProjectItem.js');
  });

  it('keeps the full project name and path reachable', async () => {
    let item = /** @type {any} */ (document.createElement('pg-project-item'));
    document.body.append(item);
    await tick();
    item.$.projectName = 'storefront-web-with-a-deliberately-long-project-name';
    item.$.projectPath = '/srv/projects/storefront-web-with-a-deliberately-long-project-name';
    await tick();
    assert.equal(item.querySelector('.project-title a').getAttribute('title'), item.$.projectName);
    assert.equal(item.querySelector('.path').getAttribute('title'), item.$.projectPath);
  });
});
