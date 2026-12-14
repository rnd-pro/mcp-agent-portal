import assert from 'node:assert/strict';
import test from 'node:test';

import {
  compareCounts,
  countErrors,
  isOwnedDiagnostic,
  parseDiagnostics,
} from '../../scripts/check-web-types.js';

let output = [
  'web/app.js(10,5): error TS2339: Property \'x\' does not exist on type \'Element\'.',
  'web/app.js(12,5): error TS2339: Property \'y\' does not exist on type \'Element\'.',
  '  Continuation of the previous message.',
  'packages/symbiote-ui/ui/index.js(3,1): error TS2304: Cannot find name \'z\'.',
  'web/state.js(1,1): error TS2554: Expected 1 arguments, but got 0.',
].join('\n');

test('parses tsc diagnostics and keeps workspace packages out of the count', () => {
  let { diagnostics, unparsed } = parseDiagnostics(output);
  assert.equal(diagnostics.length, 4);
  assert.deepEqual(unparsed, []);
  let counts = countErrors(diagnostics.filter(isOwnedDiagnostic));
  assert.deepEqual(counts, {
    'web/app.js': {
      TS2339: 2,
    },
    'web/state.js': {
      TS2554: 1,
    },
  });
});

test('reports a report line it cannot read instead of dropping it', () => {
  let { unparsed } = parseDiagnostics('error TS5083: Cannot read file \'jsconfig.json\'.');
  assert.equal(unparsed.length, 1);
});

test('a new error fails even when another error of the same file was fixed', () => {
  let baseline = {
    'web/app.js': {
      TS2339: 2,
    },
  };
  let current = {
    'web/app.js': {
      TS2339: 1,
      TS2322: 1,
    },
  };
  let { added, removed } = compareCounts(baseline, current);
  assert.deepEqual(added, [
    {
      file: 'web/app.js',
      code: 'TS2322',
      before: 0,
      after: 1,
    },
  ]);
  assert.deepEqual(removed, [
    {
      file: 'web/app.js',
      code: 'TS2339',
      before: 2,
      after: 1,
    },
  ]);
});

test('an unchanged report passes', () => {
  let counts = {
    'web/app.js': {
      TS2339: 2,
    },
  };
  assert.deepEqual(compareCounts(counts, counts), {
    added: [],
    removed: [],
  });
});
