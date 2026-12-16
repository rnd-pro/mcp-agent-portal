import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createBoardDispatcher } from '../../src/node/tracker-queue/board-dispatcher.js';

// A close column reports its result once: the owner answer travels inside that finish message.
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

  it('folds the owner answer into the finish notification', async () => {
    let dispatcher = closeDispatcher(cardIn({ ownerAnswer: { key: 'answer-1', text: 'Shipped with the logo.' } }));
    let report = await dispatcher.status('tracker-t-1');
    assert.equal(report.state, 'done');
    assert.equal(report.notification, 'Shipped with the logo.');
    assert.equal(report.answer, undefined, 'the answer is not written as a separate note');
  });

  it('keeps the failure notice and the owner answer in one finish notification', async () => {
    let card = cardIn({
      ownerAnswer: { key: 'answer-1', text: 'Retry next week.' },
      escalation: { lastEscalation: { detail: 'The delegated work was rejected.' } },
    });
    let dispatcher = closeDispatcher(card, 'rejected');
    let report = await dispatcher.status('tracker-t-1');
    assert.equal(report.state, 'failed');
    assert.equal(report.notification, 'Failed: The delegated work was rejected. Retry next week.');
  });

  it('finishes without a notification when no owner answer exists', async () => {
    let dispatcher = closeDispatcher(cardIn({}));
    let report = await dispatcher.status('tracker-t-1');
    assert.equal(report.notification, undefined);
  });
});
