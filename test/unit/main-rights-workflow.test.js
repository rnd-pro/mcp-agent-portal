import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { agentPrincipal } from '../../src/node/server/principal.js';
import { MAIN_CALLER, createRightsHarness } from './fixtures/main-rights.js';

const COLUMN = 'quality-audit';
const TEXTS = Object.freeze({
  right: 'workflow',
  columnId: COLUMN,
  title: 'Review',
  description: 'Independent review',
});

let harness;

beforeEach(() => {
  harness = createRightsHarness();
});

afterEach(() => harness.close());

function board() {
  return harness.sg.get(`workflowBoards/${harness.board.id}`);
}

function column(id = COLUMN) {
  return board().columns.find(entry => entry.id === id);
}

async function refusedReason(change) {
  let answer = await harness.call({ action: 'preview', ...change });
  assert.equal(answer.ok, false, JSON.stringify(change));
  return harness.rows().at(-1).reason;
}

describe('workflow right', () => {
  it('changes the two texts of a column, nothing else, and restores them', async () => {
    let before = structuredClone(column());
    let applied = await harness.applied(TEXTS);
    assert.equal(applied.ok, true, applied.error);
    assert.deepEqual(column(), { ...before, title: 'Review', description: 'Independent review' });
    assert.equal((await harness.undo(applied.recordId)).ok, true);
    assert.deepEqual(column(), { ...before, description: before.description ?? '' });
    assert.deepEqual(harness.rowKeys(), ['main_right.preview:accepted', 'main_right.apply:accepted', 'main_right.undo:accepted']);
    assert.equal(JSON.stringify(harness.rows()).includes('Independent review'), false);
  });

  it('refuses undo after a later edit of the same text, and keeps an edit of the other one', async () => {
    let applied = await harness.applied({ right: 'workflow', columnId: COLUMN, title: 'Review' });
    harness.service.updateWorkflowColumn({ columnId: COLUMN, patch: { description: 'owner text' } });
    assert.equal((await harness.undo(applied.recordId)).ok, true);
    assert.equal(column().description, 'owner text');
    let second = await harness.applied({ right: 'workflow', columnId: COLUMN, title: 'Review' });
    harness.service.updateWorkflowColumn({ columnId: COLUMN, patch: { title: 'owner title' } });
    assert.equal((await harness.undo(second.recordId)).ok, false);
    assert.equal(column().title, 'owner title');
  });

  it('refuses an apply when the board changed after the preview', async () => {
    let preview = await harness.call({ action: 'preview', ...TEXTS });
    harness.service.updateWorkflowColumn({ columnId: 'ready', patch: { title: 'Queue' } });
    assert.equal((await harness.call({ action: 'apply', previewId: preview.previewId })).ok, false);
    assert.notEqual(column().title, 'Review');
  });

  it('treats an answer without ok as a refusal', async () => {
    harness.stubs.boardService = async () => ({ updateWorkflowColumn: () => ({ ok: false, status: 'pendingApproval' }) });
    assert.equal((await harness.applied(TEXTS)).ok, false);
    assert.equal(harness.rowKeys().at(-1), 'main_right.apply:refused');
  });
});

describe('workflow cannot reach the gates or the automation', () => {
  it('refuses every other field, alone or mixed with a text', async () => {
    let before = structuredClone(board());
    for (let field of [
      'automation', 'patch', 'gates', 'transitions', 'limits', 'agents', 'action_', 'parallelLimit', 'autonomyLevel',
      'resourceGroup', 'approvalMode', 'expectedVersion', 'principal', 'skills', 'metadata',
    ]) {
      assert.equal(await refusedReason({ ...TEXTS, [field]: { audit: false } }), 'field_not_allowed');
    }
    assert.deepEqual(board(), before);
  });

  it('refuses nested, empty, long and multi-line texts and unknown columns', async () => {
    for (let bad of [
      { title: '' },
      { title: '   ' },
      { title: 'x'.repeat(81) },
      { title: 'a\nb' },
      { title: { automation: {} } },
      { title: null },
      { description: 'x'.repeat(501) },
      { description: ['x'] },
    ]) assert.equal(await refusedReason({ ...TEXTS, ...bad }), 'invalid_value');
    assert.equal(await refusedReason({ right: 'workflow', columnId: COLUMN }), 'invalid_shape');
    for (let bad of [{ columnId: 'missing' }, { columnId: '__proto__' }, { boardId: '__proto__' }, { boardId: 'other' }, { boardId: null }]) {
      assert.equal(await refusedReason({ ...TEXTS, ...bad }), 'unknown_column');
    }
  });

  it('gives MAIN no define right outside this call', () => {
    let principal = agentPrincipal({ slug: MAIN_CALLER.name });
    let result = harness.service.updateWorkflowColumn({ columnId: COLUMN, patch: { title: 'x' } }, { principal, caller: MAIN_CALLER });
    assert.equal(result.status, 'pendingApproval');
  });

  it('uses the narrow principal for one call with a server-built patch', async () => {
    let calls = [];
    harness.stubs.boardService = async () => ({
      updateWorkflowColumn: (args, context) => {
        calls.push({ args, context });
        return { ok: true };
      },
    });
    await harness.applied(TEXTS);
    assert.equal(calls.length, 1);
    assert.deepEqual(Object.keys(calls[0].args).sort(), ['boardId', 'columnId', 'expectedVersion', 'patch']);
    assert.deepEqual(Object.keys(calls[0].args.patch), ['title', 'description']);
    assert.deepEqual(calls[0].context.principal.capabilities, ['board:read', 'board:define']);
  });
});
