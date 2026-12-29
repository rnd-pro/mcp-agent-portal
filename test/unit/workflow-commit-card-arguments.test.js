import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { handleWorkflowBoardTool } from '../../src/node/proxy/workflow-board-tools.js';

// commit_card reads its decision from the top-level argument only. A decision placed elsewhere is refused by name
// instead of being dropped, so the card does not keep waiting on a decision the caller believes it gave.
describe('commit_card decision argument', () => {
  function callCommitCard(args, recorded = []) {
    return handleWorkflowBoardTool({}, 'workflow_board', {
      action: 'commit_card',
      cardId: 'card-1',
      ...args,
    }, 'test-source', {
      workflowService: {
        commitCardForCard: async serviceArgs => {
          recorded.push(serviceArgs);
          return {
            ok: true,
            cardId: 'card-1',
          };
        },
      },
    });
  }

  it('completes a card only with a reason and rejects implicit Git or approval fields', async () => {
    let calls = [];
    let invoke = args => handleWorkflowBoardTool({}, 'workflow_board', {
      action: 'complete_card', cardId: 'card-1', ...args,
    }, 'test-source', {
      workflowService: {
        completeCard: async input => {
          calls.push(input);
          return { ok: true };
        },
      },
    });
    let help = payloadOf(await handleWorkflowBoardTool({}, 'workflow_board', { action: 'help' }, 'test-source'));
    let example = help.actions.complete_card.example;
    assert.deepEqual(Object.keys(example), ['action', 'cardId', 'reason']);
    for (let args of [
      {},
      { reason: ' ' },
      { reason: 'Ready', boardId: {} },
      { reason: 'Ready', commitReview: {}, runId: 'run' },
    ]) {
      let refused = await invoke(args);
      assert.equal(refused.isError, true);
      let payload = payloadOf(refused);
      assert.match(payload.error, /only action, cardId and a non-empty reason, optionally boardId/);
      assert.deepEqual(payload.example, { ...example, cardId: 'card-1' });
      if (args.runId) assert.deepEqual(payload.rejected, ['commitReview', 'runId']);
    }
    assert.equal(calls.length, 0);
    await invoke({ reason: 'Reviewed', boardId: 'board-1' });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].reason, 'Reviewed');
    assert.equal(calls[0].cardId, 'card-1');
  });

  function payloadOf(result) {
    return JSON.parse(result.content[0].text);
  }

  it('refuses a decision placed inside commitReview and names it', async () => {
    let recorded = [];
    let payload = payloadOf(await callCommitCard({
      commitReview: {
        decision: 'finish',
      },
    }, recorded));

    assert.equal(recorded.length, 0, 'the service is not called');
    assert.match(payload.error ?? payload.message, /commitReview\.decision/);
  });

  it('refuses an argument the tool does not declare and names it', async () => {
    let recorded = [];
    let payload = payloadOf(await callCommitCard({
      verdict: 'finish',
    }, recorded));

    assert.equal(recorded.length, 0, 'the service is not called');
    assert.match(payload.error ?? payload.message, /verdict/);
  });

  it('passes a top-level decision and reason to the service', async () => {
    let recorded = [];
    await callCommitCard({
      decision: 'no_commit',
      reason: 'nothing to publish',
    }, recorded);

    assert.equal(recorded.length, 1);
    assert.equal(recorded[0].decision, 'no_commit');
    assert.equal(recorded[0].reason, 'nothing to publish');
  });
});
