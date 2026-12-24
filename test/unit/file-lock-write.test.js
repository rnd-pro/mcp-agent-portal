import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import { writeJsonAtomic } from '../../src/node/ops/file-lock.js';

test('a failed atomic write leaves no temporary file and keeps its error', (t) => {
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atomic-write-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let target = path.join(dir, 'records.json');
  fs.mkdirSync(path.join(target, 'occupied'), { recursive: true });
  assert.throws(() => writeJsonAtomic(target, []), error => /^E/.test(error.code));
  assert.deepEqual(fs.readdirSync(dir), ['records.json']);
});
