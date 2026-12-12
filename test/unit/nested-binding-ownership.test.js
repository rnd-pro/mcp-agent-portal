// Since Symbiote 3.9 a nested custom element owns the bindings in its light-DOM children. A template that binds the
// host's state inside such an element must mark that element process-inner-html="false", or the bindings are never
// processed.

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const scanScript = fileURLToPath(new URL('./fixtures/nested-binding-scan.js', import.meta.url));

test('portal templates leave no host binding inside a nested custom element that owns it', () => {
  let { scanned, findings } = JSON.parse(execFileSync(process.execPath, [scanScript], {
    encoding: 'utf8',
    stdio: [
      'ignore',
      'pipe',
      'ignore',
    ],
  }));
  assert.ok(scanned.includes('app-shell'), 'app-shell was scanned');
  assert.ok(scanned.includes('pg-settings-panel'), 'pg-settings-panel was scanned');
  assert.deepEqual(findings, []);
});
