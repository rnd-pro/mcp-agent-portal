// Prints the bindings that portal component templates leave inside a nested custom element that owns them (see
// nested-binding-ownership.test.js). Runs in its own process: the web modules it imports keep the test runner alive.

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseHTML } from 'linkedom';

const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));

class TestCSSStyleSheet {
  replaceSync(text) {
    this.cssText = text;
  }
}

function installDom() {
  let { window } = parseHTML('<!doctype html><html><body></body></html>');
  let defined = [];
  let define = window.customElements.define.bind(window.customElements);
  window.customElements.define = (name, component, options) => {
    defined.push([
      name,
      component,
    ]);
    return define(name, component, options);
  };
  Object.assign(globalThis, {
    window,
    document: window.document,
    HTMLElement: window.HTMLElement,
    Element: window.Element,
    customElements: window.customElements,
    Node: window.Node,
    Event: window.Event,
    CustomEvent: window.CustomEvent,
    MutationObserver: window.MutationObserver,
    CSSStyleSheet: TestCSSStyleSheet,
  });
  window.document.adoptedStyleSheets = [];
  return defined;
}

/**
 * @param {Element} element
 */
function hasBinding(element) {
  return element.hasAttribute('bind')
    || element.hasAttribute('ref')
    || element.hasAttribute('itemize')
    || [...element.attributes].some((attribute) => /\{\{.+?\}\}/.test(attribute.value));
}

/**
 * A text token belongs to the nearest custom element around it, including its direct parent.
 * @param {Element} element
 */
function hasTextToken(element) {
  return [...element.childNodes].some((node) => node.nodeType === 3 && /\{\{.+?\}\}/.test(node.textContent));
}

/**
 * @param {Element | null} start
 */
function owningCustomElement(start) {
  for (let parent = start; parent; parent = parent.parentElement) {
    if (parent.localName.includes('-') && parent.getAttribute('process-inner-html') !== 'false') return parent;
  }
  return null;
}

function strandedBindings(template) {
  let found = [];
  let holder = document.createElement('template');
  holder.innerHTML = template;
  let walk = (fragment) => {
    for (let element of fragment.querySelectorAll('*')) {
      let label = `${element.localName} ${element.getAttribute('bind') ?? element.getAttribute('ref') ?? ''}`;
      let bindingOwner = hasBinding(element) ? owningCustomElement(element.parentElement) : null;
      if (bindingOwner) found.push(`<${bindingOwner.localName}> holds <${label}>`);
      let textOwner = hasTextToken(element) ? owningCustomElement(element) : null;
      if (textOwner) found.push(`<${textOwner.localName}> holds the text of <${label}>`);
    }
    for (let inner of fragment.querySelectorAll('template')) walk(inner.content);
  };
  walk(holder.content);
  return found;
}

let defined = installDom();
let files = execFileSync('git', ['ls-files', 'web/*.js'], { cwd: repoRoot, encoding: 'utf8' })
  .split('\n')
  .filter(Boolean);
let templates = [];
for (let file of files) {
  let module;
  try {
    module = await import(new URL(file, `file://${repoRoot}`).href);
  } catch {
    continue;
  }
  for (let [key, value] of Object.entries(module)) {
    if (typeof value === 'string' && /bind=|\{\{/.test(value)) {
      templates.push([
        `${file}#${key}`,
        value,
      ]);
    }
  }
}
for (let [name, component] of defined) {
  if (typeof component.template === 'string') {
    templates.push([
      name,
      component.template,
    ]);
  }
}
let findings = templates.flatMap(([where, template]) => strandedBindings(template).map((finding) => `${where}: ${finding}`));
process.stdout.write(JSON.stringify({
  scanned: defined.map(([name]) => name),
  findings: [...new Set(findings)],
}));
process.exit(0);
