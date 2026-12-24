// A change of MAIN is on record before it is made, so an error after it leaves an undoable entry, and undo opens
// nothing the preview would refuse.
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';

import { createRightsHarness } from './fixtures/main-rights.js';

const COLUMN = 'quality-audit';
const SETTING = Object.freeze({ right: 'settings', key: 'reconcileMinutes', value: 20 });
const TEXT = Object.freeze({ right: 'workflow', columnId: COLUMN, title: 'Review' });

let harness;

beforeEach(() => {
  harness = createRightsHarness();
});

afterEach(async () => {
  mock.restoreAll();
  await harness.close();
});

function minutes() {
  return harness.sg.getSettings().workspaceLifecycle?.reconcileMinutes;
}

function column() {
  return harness.sg.get(`workflowBoards/${harness.board.id}`).columns.find(entry => entry.id === COLUMN);
}

function entry(id) {
  return harness.sg.get(`mainRights/${id}`);
}

/** Replaces a function once: it fails before or after the original has run. */
function failOnce(target, name, { afterChange }) {
  let original = target[name].bind(target);
  mock.method(target, name, (...args) => {
    let result = afterChange ? original(...args) : null;
    mock.restoreAll();
    if (result instanceof Promise) return result.then(() => { throw new Error('synthetic failure'); });
    throw new Error('synthetic failure');
  });
}

for (let [change, target, name, read, before, after] of [
  [SETTING, () => harness.sg, 'setSettings', minutes, 15, 20],
  [TEXT, () => harness.service, 'updateWorkflowColumn', () => column().title, null, 'Review'],
]) {
  describe(`an error in the ${change.right} right`, () => {
    it('after the change names the record, which can be undone', async () => {
      let initial = before ?? read();
      let preview = await harness.call({ action: 'preview', ...change });
      failOnce(target(), name, { afterChange: true });
      let answer = await harness.call({ action: 'apply', previewId: preview.previewId });
      assert.deepEqual([answer.ok, answer.applied], [false, true]);
      assert.equal(read(), after);
      assert.equal(entry(answer.recordId).failed, false);
      assert.equal(harness.rows().at(-1).reason, 'error_after_change');
      let undone = await harness.undo(answer.recordId);
      assert.equal(undone.ok, true, undone.error);
      assert.equal(read(), initial);
    });

    it('before the change marks the record failed', async () => {
      let initial = read();
      let preview = await harness.call({ action: 'preview', ...change });
      failOnce(target(), name, { afterChange: false });
      let answer = await harness.call({ action: 'apply', previewId: preview.previewId });
      assert.deepEqual([answer.ok, answer.applied], [false, undefined]);
      assert.equal(read(), initial);
      let { history } = await harness.call({ action: 'list' });
      assert.equal(history[0].failed, true);
      assert.equal((await harness.undo(history[0].id)).ok, false);
    });

    it('in the undo leaves the change open to another undo', async () => {
      let applied = await harness.applied(change);
      failOnce(target(), name, { afterChange: false });
      assert.equal((await harness.undo(applied.recordId)).ok, false);
      assert.equal(read(), after);
      assert.equal(entry(applied.recordId).undoneBy, null);
      assert.equal((await harness.undo(applied.recordId)).ok, true);
    });
  });
}

describe('undo of a record outside the open fields', () => {
  function rewrite(id, patch) {
    harness.sg.commit([{ op: 'set', path: `mainRights/${id}`, value: { ...entry(id), ...patch } }], 'test');
  }

  it('refuses a setting key that is not open', async () => {
    let { recordId } = await harness.applied(SETTING);
    harness.sg.setSettings({ workspaceLifecycle: { ...harness.sg.getSettings().workspaceLifecycle, foreignKey: 2 } }, 'test');
    rewrite(recordId, { change: { key: 'foreignKey' }, before: 1, after: 2 });
    assert.equal((await harness.undo(recordId)).ok, false);
    assert.equal(harness.rows().at(-1).reason, 'setting_not_open');
    assert.equal(harness.sg.getSettings().workspaceLifecycle.foreignKey, 2);
  });

  it('refuses a column field other than the title and the description', async () => {
    let { recordId } = await harness.applied(TEXT);
    let stored = structuredClone(column());
    rewrite(recordId, { before: { ...entry(recordId).before, wipLimit: 99 } });
    assert.equal((await harness.undo(recordId)).ok, false);
    assert.equal(harness.rows().at(-1).reason, 'field_not_open');
    assert.deepEqual(column(), stored);
  });
});
