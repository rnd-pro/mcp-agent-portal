import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { stopCallFailure } from '../src/node/workflow-stop-call.js';
import { normalizeWorkflowRunInput } from '../src/iso/workflow-board.js';

describe('stop call outcome', () => {
  it('reports an Agent Pool error result as an unconfirmed stop', () => {
    assert.equal(stopCallFailure({ isError: true, content: [{ type: 'text', text: 'Could not end the task.' }] }), 'Could not end the task.');
  });

  it('does not treat "Task not found" as a proven end for a live run', () => {
    assert.notEqual(stopCallFailure({ isError: true, content: [{ type: 'text', text: '❌ Task not found: abc' }] }), null);
  });

  it('does not treat a plain answer without proof as a confirmed stop', () => {
    assert.equal(stopCallFailure({ content: [{ type: 'text', text: 'Task cancelled.' }] }) !== null, true);
  });

  it('confirms a stop only when Agent Pool attaches proof that every process ended', () => {
    assert.equal(stopCallFailure({ content: [{ type: 'text', text: 'ok' }], structuredContent: { stop: { ended: true, processes: [] } } }), null);
  });

  it('keeps an alive or unknown process as unconfirmed, with the reason', () => {
    let failure = stopCallFailure({ content: [{ type: 'text', text: 'ok' }], structuredContent: { stop: { ended: false, reason: 'process_alive_or_unknown' } } });
    assert.match(failure, /process_alive_or_unknown/);
  });
});

describe('unconfirmed stop request on a run', () => {
  it('keeps the request and leaves the run status as it was', () => {
    let run = normalizeWorkflowRunInput({
      id: 'run-1',
      cardId: 'card-1',
      status: 'running',
      stopRequest: { action: 'stop', at: 5, state: 'unconfirmed', taskIds: ['t1'], error: 'boom' },
    }, { now: 1 });
    assert.equal(run.status, 'running');
    // `released` is the field a person's answer to the stop question sets; it is null until one does (new in #110 round 6).
    // `personDueAt` is the time the hold became due for a person, stamped once; null until then (round 15).
    assert.deepEqual(run.stopRequest, { action: 'stop', at: 5, state: 'unconfirmed', taskIds: ['t1'], error: 'boom', processes: [], calls: 0, lastCallAt: null, personDueAt: null, released: null });
  });

  it('keeps a person\'s release of a stop request with no recorded process', () => {
    let run = normalizeWorkflowRunInput({
      id: 'run-1',
      cardId: 'card-1',
      status: 'running',
      stopRequest: { action: 'lost', at: 5, state: 'unconfirmed', taskIds: ['t1'], released: { at: 9, by: 'owner' } },
    }, { now: 1 });
    assert.deepEqual(run.stopRequest.released, { at: 9, by: 'owner' });
  });

  it('keeps no stop request on a run that was never asked to stop', () => {
    let run = normalizeWorkflowRunInput({ id: 'run-2', cardId: 'card-1', status: 'running' }, { now: 1 });
    assert.equal(run.stopRequest, null);
  });
});
