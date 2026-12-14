import assert from 'node:assert/strict';
import { test } from 'node:test';

import { compareWithBudget, countPortalStyles, countStyleFile, readBudget } from '../../scripts/style-budget.js';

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
