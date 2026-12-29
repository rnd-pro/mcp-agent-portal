import assert from 'node:assert/strict';
import { test } from 'node:test';

import { compareWithBudget, countLiterals, countPortalStyles, countStyleFile, readBudget } from '../../scripts/style-budget.js';

test('Portal stylesheets stay within the hard-coded style budget', () => {
  let { over } = compareWithBudget(countPortalStyles(), readBudget());
  assert.deepEqual(over, [], 'replace the new literals with tokens or header levels (scripts/style-budget.js)');
});

test('the budget counts validator geometry, numeric weights and uppercase', () => {
  let counts = countStyleFile(`
    .card {
      padding: 13px;
      font-weight: 700;
      text-transform: uppercase;
    }
    .label {
      padding: var(--sn-step-4);
      font-weight: var(--sn-header-section-title-weight);
      text-transform: none;
    }
  `, 'web/example.css.js');
  assert.ok(counts.geometry >= 1);
  assert.equal(counts.weights, 1);
  assert.equal(counts.uppercase, 1);
});

test('the budget counts color literals and font families outside the theme tokens', () => {
  let tokens = countLiterals(`
    // see #117
    .card {
      color: var(--sn-sys-on-surface);
      font-family: var(--sn-font-mono);
    }
    .label {
      font-family: inherit;
    }
    class Example {
      static #feed;
      #add(item) {
        this.#add(item);
      }
      async #face() {
        return document.querySelector('#add') ?? 'Task #117';
      }
    }
  `);
  let literals = countLiterals(`
    .card {
      color: var(--sn-sys-on-surface, #f0f0f0);
      background: rgba(0, 0, 0, 0.4);
      font-family: var(--sn-font, sans-serif);
    }
    .label {
      font-family:
        system-ui, Arial;
    }
  `);
  assert.deepEqual(tokens, {
    colors: 0,
    fonts: 0,
  });
  assert.deepEqual(literals, {
    colors: 2,
    fonts: 2,
  });
});
