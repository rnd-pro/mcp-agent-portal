// Since Symbiote 3.9 a nested custom element owns the bindings in its light-DOM children. A template that binds the
// host's state inside such an element must mark that element process-inner-html="false", or the bindings are never
// processed.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scanScript = fileURLToPath(new URL('./fixtures/nested-binding-scan.js', import.meta.url));

let scan = JSON.parse(execFileSync(process.execPath, [scanScript], {
  encoding: 'utf8',
  stdio: [
    'ignore',
    'pipe',
    'ignore',
  ],
}));

test('portal templates leave no host binding inside a nested custom element that owns it', () => {
  assert.ok(scan.scanned.includes('app-shell'), 'app-shell was scanned');
  assert.ok(scan.scanned.includes('pg-settings-panel'), 'pg-settings-panel was scanned');
  assert.deepEqual(scan.findings, []);
});

// A data-* key without `@` sets a DOM property, not the attribute CSS selects on; a binding value is a state key,
// never an expression; rootStyles joined with a CSSStyleSheet object turns into "[object CSSStyleSheet]" text.
test('portal templates bind data attributes and state keys the way Symbiote reads them', () => {
  assert.ok(scan.scanned.includes('mp-server-card'), 'mp-server-card was scanned');
  assert.ok(scan.scanned.includes('pg-peer-review'), 'pg-peer-review was scanned');
  assert.deepEqual(scan.bindingFindings, []);
});
