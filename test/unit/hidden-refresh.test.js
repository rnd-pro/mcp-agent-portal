import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { createHiddenRefresh } from '../../web/common/hidden-refresh.js';

let ROOT = path.resolve(import.meta.dirname, '..', '..');
let nextTask = () => new Promise((resolve) => setTimeout(resolve, 5));

test('a hidden panel postpones background refreshes and refreshes once when shown', async () => {
  let catchUps = 0;
  let refresh = createHiddenRefresh(() => {
    catchUps += 1;
  });
  assert.equal(refresh.postpone(), false, 'a shown panel refreshes');

  refresh.suspend({ reason: 'workspace-inactive' });
  assert.equal(refresh.postpone(), true);
  assert.equal(refresh.postpone(), true);
  assert.equal(refresh.postpone(), true);
  refresh.resume({ reason: 'workspace-active' });
  await nextTask();
  assert.equal(catchUps, 1, 'three skipped refreshes become one');

  refresh.suspend({ reason: 'workspace-inactive' });
  refresh.resume({ reason: 'workspace-active' });
  await nextTask();
  assert.equal(catchUps, 1, 'nothing skipped, nothing owed');
});

test('a refresh in the task that shows the panel settles what was owed', async () => {
  let catchUps = 0;
  let refresh = createHiddenRefresh(() => {
    catchUps += 1;
  });
  refresh.suspend({ reason: 'workspace-inactive' });
  refresh.postpone();
  refresh.resume({ reason: 'workspace-active' });
  assert.equal(refresh.postpone(), false);
  refresh.done();
  await nextTask();
  assert.equal(catchUps, 0);
});

test('a layout move postpones nothing', async () => {
  let catchUps = 0;
  let refresh = createHiddenRefresh(() => {
    catchUps += 1;
  });
  refresh.suspend({ reason: 'layout-move' });
  assert.equal(refresh.postpone(), false);
  refresh.resume({ reason: 'layout-move' });
  await nextTask();
  assert.equal(catchUps, 0);
});

test('the workflow board forwards its layout lifecycle and postpones its background loads', () => {
  let source = fs.readFileSync(path.join(ROOT, 'web/panels/WorkflowBoard/WorkflowBoard.js'), 'utf8');
  assert.match(source, /suspendLayout\(context\) \{\s+this\.#hiddenRefresh\.suspend\(context\);/);
  assert.match(source, /resumeLayout\(context\) \{\s+this\.#hiddenRefresh\.resume\(context\);/);
  for (let reason of ['route-change', 'focus-sync', 'visibility-sync']) {
    assert.match(source, new RegExp(`postpone\\(\\)\\) (?:\\{[^}]*)?this\\.loadBoard\\(\\{[^}]*reason: '${reason}'`), reason);
  }
  assert.equal(source.match(/document\?\.hidden \|\| this\.#hiddenRefresh\.postpone\(\)\) return;/g)?.length, 2, 'realtime and heartbeat');
});
