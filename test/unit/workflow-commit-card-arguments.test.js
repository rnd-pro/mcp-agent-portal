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
