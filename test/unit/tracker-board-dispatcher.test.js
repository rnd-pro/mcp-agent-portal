import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createBoardDispatcher } from '../../src/node/tracker-queue/board-dispatcher.js';

// A close column reports its result once: the finish message names the commit (or the reason for none) and
// replaces the earlier answer on the row; receipts and answers are never folded into it.
describe('board dispatcher close column', () => {
  function closeDispatcher(card, closeKind = 'done') {
    let board = {
      id: 'board-1',
      columns: [{ id: 'done', title: 'Done', automation: { action: 'close', closeKind } }],
    };
    let service = {
      getCard: () => card,
      ensureBoard: () => board,
      descendantCardsOf: () => [],
      getRunsForCard: () => [],
      cardWaiting: () => null,
    };
    return createBoardDispatcher({
      service,
      boardId: board.id,
      columnId: 'done',
      sourceId: 'tracker',
    });
  }

  function cardIn(metadata) {
    return {
      id: 'tracker-t-1',
      boardId: 'board-1',
      columnId: 'done',
      metadata,
      entityRefs: {},
    };
  }

  function committedMetadata(sha) {
    return {
      commitDecision: {
        decision: 'committed',
        commits: [sha],
      },
      publication: {
        branch: 'agent-portal/card-t-1',
        baseRef: 'main',
        commits: [{
          sha,
          at: 1,
        }],
      },
    };
  }

  it('does not fold a receipt into the finish notification', async () => {
    let dispatcher = closeDispatcher(cardIn({
      ownerAnswer: {
        key: 'receipt-3',
        text: 'Input revision 3 received; the orchestrator answers when the running stage ends.',
      },
    }));
    let report = await dispatcher.status('tracker-t-1');
    assert.equal(report.state, 'done');
    assert.equal(report.notification, undefined);
  });

  it('writes the commit ID as the finish notification in place of the earlier answer', async () => {
    let sha = 'a'.repeat(40);
    let dispatcher = closeDispatcher(cardIn({
      ownerAnswer: {
        key: 'answer-1',
        text: 'Shipped with the logo.',
      },
      ...committedMetadata(sha),
    }));
    let report = await dispatcher.status('tracker-t-1');
    assert.equal(report.notification, `Commit: ${sha}`);
    let repeated = await dispatcher.status('tracker-t-1');
    assert.equal(repeated.notification, report.notification);
  });

  it('writes the no-commit reason as the finish notification', async () => {
    let dispatcher = closeDispatcher(cardIn({
      ownerAnswer: {
        key: 'answer-1',
        text: 'Shipped with the logo.',
      },
      commitDecision: {
        decision: 'no_commit',
        reason: 'Docs only.',
      },
    }));
    let report = await dispatcher.status('tracker-t-1');
    assert.equal(report.notification, 'No commit: Docs only.');
  });

  it('keeps the failure notice and the commit in one finish notification', async () => {
    let sha = 'b'.repeat(40);
    let card = cardIn({
      ownerAnswer: {
        key: 'answer-1',
        text: 'Retry next week.',
      },
      escalation: { lastEscalation: { detail: 'The delegated work was rejected.' } },
      ...committedMetadata(sha),
    });
    let dispatcher = closeDispatcher(card, 'rejected');
    let report = await dispatcher.status('tracker-t-1');
    assert.equal(report.state, 'failed');
    assert.equal(report.notification, `Failed: The delegated work was rejected. Commit: ${sha}`);
  });

  it('finishes without a notification when no commit or failure is recorded', async () => {
    let dispatcher = closeDispatcher(cardIn({
      ownerAnswer: {
        key: 'answer-1',
        text: 'Shipped with the logo.',
      },
    }));
    let report = await dispatcher.status('tracker-t-1');
    assert.equal(report.notification, undefined);
  });
});
