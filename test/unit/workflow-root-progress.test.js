import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { agentPrincipal } from '../../src/node/server/principal.js';
import {
  alternating, createRunLimitBoard, seedRuns, stageOf, sweep, verdict,
} from './support/run-limit-simulation.js';

const LIMIT = 6;

describe('progress', () => {
  it('counts the runs since the last child closed as done', (t) => {
    let board = createRunLimitBoard(t, LIMIT);
    let root = board.addCard({ columnId: 'backlog' });
    for (let part = 0; part < 4; part++) {
      let child = board.addCard({
        columnId: 'backlog',
        parentCardId: root.id,
      });
      seedRuns(board, child.id, LIMIT - 1);
      assert.equal(verdict(board, root.id).ok, true, `part ${part}`);
      let stored = board.sg.get(`workflowCards/${child.id}`);
      board.sg.commit([
        {
          op: 'set',
          path: `workflowCards/${child.id}`,
          value: {
            ...stored,
            columnId: 'done',
            metadata: {
              ...stored.metadata,
              enteredColumn: 'done',
              enteredColumnAt: stored.updatedAt + 1,
            },
          },
        },
      ], 'test');
    }
    assert.equal(verdict(board, root.id).counts.runCount, 0);
    let looping = board.addCard({
      columnId: 'backlog',
      parentCardId: root.id,
    });
    seedRuns(board, looping.id, LIMIT);
    board.addCard({
      columnId: 'rejected',
      parentCardId: root.id,
    });
    assert.equal(verdict(board, root.id).ok, false);
  });

  it('is the first audit PASS of a card, once more after the owner answers', (t) => {
    let board = createRunLimitBoard(t, LIMIT);
    let card = board.addCard({ columnId: 'backlog' });
    let pass = (id) => {
      let at = board.service.getCard(card.id).updatedAt;
      seedRuns(board, card.id, 1, {
        id,
        startedAt: at,
        auditRevision: {
          artifactRevision: id,
          passedAt: at + 1,
        },
      });
    };
    seedRuns(board, card.id, LIMIT);
    pass('first');
    assert.equal(verdict(board, card.id).ok, true);
    for (let title of ['Second', 'Third']) {
      board.service.updateWorkItem({
        cardId: card.id,
        patch: { title },
      });
    }
    seedRuns(board, card.id, LIMIT);
    pass('second');
    assert.equal(verdict(board, card.id).ok, false);
    board.service.replyToCard({
      cardId: card.id,
      body: 'Go on.',
    });
    seedRuns(board, card.id, LIMIT);
    pass('third');
    assert.equal(verdict(board, card.id).ok, true);
  });

  it('ends a loop of passed audits and new changes on one card', async (t) => {
    let board = createRunLimitBoard(t, LIMIT);
    let card = board.addCard();
    let work = alternating(board, {
      change: true,
      extra: 'CONTINUE_RUNS: one more improvement\n',
      audit: {
        text: 'Met.\nCOMPLETION_PROOF: PASS',
      },
    });
    let started = 0;
    await board.settle((run, taskId) => {
      assert.ok(++started <= 2 * (2 * LIMIT + 1), 'the loop has a bound');
      return work(run, taskId);
    });
    let passes = board.runs().filter(run => run.auditRevision?.passedAt);
    assert.ok(passes.length > 1);
    assert.match(board.service.getCard(card.id).metadata.orchestratorBlock.detail, /Answer what to change/);
  });

  it('is no child closed without work', async (t) => {
    let board = createRunLimitBoard(t, LIMIT);
    let root = board.addCard({ columnId: 'backlog' });
    let open = board.addCard({
      columnId: 'backlog',
      parentCardId: root.id,
    });
    seedRuns(board, open.id, LIMIT);
    board.addCard({
      columnId: 'done',
      parentCardId: root.id,
    });
    await board.service.decomposeWorkItem({
      cardId: root.id,
      childColumnId: 'done',
      items: [
        {
          title: 'Empty part',
        },
      ],
    });
    assert.equal(verdict(board, root.id).counts.fanout, 4);
    assert.equal(verdict(board, root.id).ok, false);
  });

  it('is not what an agent writes into the metadata of a card', async (t) => {
    let board = createRunLimitBoard(t, LIMIT);
    let root = board.addCard({ columnId: 'backlog' });
    let context = {
      principal: agentPrincipal({
        slug: 'orchestrator',
      }),
    };
    let forged = (at) => ({
      humanAnswer: { at },
      workRevisedAt: at,
      enteredColumn: 'backlog',
      enteredColumnAt: at,
      executedBy: ['someone'],
      rootCardId: 'elsewhere',
    });
    let unforged = (cardId) => {
      let { metadata } = board.service.getCard(cardId);
      assert.equal(metadata.humanAnswer, undefined);
      assert.equal(metadata.workRevisedAt, undefined);
      assert.notEqual(metadata.enteredColumnAt, root.updatedAt + 2);
      assert.deepEqual(metadata.executedBy ?? [], []);
      assert.equal(metadata.rootCardId, root.id);
    };
    let at = root.updatedAt + 2;
    let created = await board.service.createWorkItem({
      title: 'Created',
      columnId: 'backlog',
      projectId: 'sim',
      parentCardId: root.id,
      metadata: forged(at),
    }, context);
    unforged(created.card.id);
    board.service.updateWorkItem({
      cardId: created.card.id,
      patch: { metadata: forged(at) },
    }, context);
    unforged(created.card.id);
    let split = await board.service.decomposeWorkItem({
      cardId: root.id,
      items: [
        {
          title: 'Part',
          metadata: forged(at),
        },
      ],
    }, context);
    assert.equal(split.ok, true, split.detail);
    unforged(split.children[0].id);

    let stored = board.sg.get(`workflowCards/${created.card.id}`);
    board.sg.commit([
      {
        op: 'set',
        path: `workflowCards/${stored.id}`,
        value: {
          ...stored,
          metadata: {
            ...stored.metadata,
            humanAnswer: { at: 9e15 },
            workRevisedAt: 9e15,
          },
        },
      },
    ], 'test');
    seedRuns(board, created.card.id, LIMIT);
    assert.equal(verdict(board, root.id).ok, false, 'a time in the future counts for nothing');
  });

  it('records the PASS of the last allowed run although its card is held first', async (t) => {
    let board = createRunLimitBoard(t, 4);
    let card = board.addCard();
    let held = false;
    let work = alternating(board, {
      change: true,
      audit: {
        text: 'Met.\nCOMPLETION_PROOF: PASS',
        // The run settles and the board holds the card before it reads the verdict. The deciding turn is spent.
        async after() {
          let stored = board.sg.get(`workflowCards/${card.id}`);
          board.sg.commit([
            {
              op: 'set',
              path: `workflowCards/${card.id}`,
              value: {
                ...stored,
                metadata: {
                  ...stored.metadata,
                  rootDecision: {
                    at: 1,
                  },
                },
              },
            },
          ], 'test');
          await board.service.reconcileWorkflowRuntimeTasks({ boardId: card.boardId });
          held = sweep(board)[0]?.held.includes(card.id);
        },
      },
    });
    await board.settle((run, taskId) => (held && stageOf(run) === 'orchestrate'
      ? { text: 'Reviewed.\nWORKFLOW_RESULT: needs_follow_up' }
      : work(run, taskId)));

    assert.equal(held, true);
    let { metadata } = board.service.getCard(card.id);
    assert.equal(metadata.orchestratorBlock, undefined);
    assert.ok(metadata.commitDecisionPending);
    assert.equal(stageOf(board.runs().at(-1)), 'orchestrate');
  });

  it('is an owner answer or a task revision, and it releases the held card', async (t) => {
    let board = createRunLimitBoard(t, LIMIT);
    let card = board.addCard({ columnId: 'backlog' });
    let spend = () => {
      seedRuns(board, card.id, LIMIT);
      assert.equal(verdict(board, card.id).ok, false);
    };
    spend();
    board.service.replyToCard({
      cardId: card.id,
      body: 'Use the second option.',
    });
    assert.equal(verdict(board, card.id).ok, true);
    spend();
    await board.service.applyInputRevision({
      cardId: card.id,
      revision: 2,
      affectsWork: false,
    });
    assert.equal(verdict(board, card.id).ok, false);
    await board.service.applyInputRevision({
      cardId: card.id,
      revision: 3,
    });
    assert.equal(verdict(board, card.id).ok, true);
  });
});

describe('the root of a card', () => {
  let agent = {
    principal: agentPrincipal({
      slug: 'orchestrator',
    }),
  };
  let part = (parentCardId) => ({
    title: 'Part',
    columnId: 'backlog',
    projectId: 'sim',
    parentCardId,
  });
  let unstamp = (board, cardId) => {
    let stored = board.sg.get(`workflowCards/${cardId}`);
    let { rootCardId, ...metadata } = stored.metadata;
    board.sg.commit([
      {
        op: 'set',
        path: `workflowCards/${cardId}`,
        value: {
          ...stored,
          metadata,
        },
      },
    ], 'test');
  };

  it('is the top of the tree for every card an agent creates', async (t) => {
    let board = createRunLimitBoard(t, LIMIT);
    let root = board.addCard({ columnId: 'backlog' });
    let child = board.addCard(part(root.id));
    assert.equal(child.metadata.rootCardId, root.id);
    unstamp(board, child.id);
    let created = await board.service.createWorkItem(part(child.id), agent);
    let split = await board.service.decomposeWorkItem({
      cardId: child.id,
      items: [part(child.id)],
    }, agent);
    for (let card of [created.card, split.children[0]]) assert.equal(card.metadata.rootCardId, root.id);
    assert.equal(verdict(board, created.card.id).counts.fanout, 4);
  });

  it('stays when an agent moves the card, and follows a person', (t) => {
    let board = createRunLimitBoard(t, LIMIT);
    let [root, other] = [0, 1].map(() => board.addCard({ columnId: 'backlog' }));
    let child = board.addCard(part(root.id));
    let below = board.addCard(part(child.id));
    unstamp(board, child.id);
    unstamp(board, below.id);
    seedRuns(board, below.id, LIMIT);
    let move = (cardId, parentCardId, context) => {
      let result = board.service.updateWorkItem({
        cardId,
        patch: { parentCardId },
      }, context);
      assert.equal(result.ok, true);
      assert.equal(result.card.parentCardId, parentCardId);
    };
    move(child.id, other.id, agent);
    move(below.id, null, agent);
    assert.equal(verdict(board, root.id).ok, false);
    assert.equal(verdict(board, other.id).ok, true);
    move(below.id, other.id);
    assert.equal(verdict(board, root.id).ok, true);
    assert.equal(verdict(board, other.id).ok, false);
  });

  it('follows older stamps that name a card inside the tree', (t) => {
    let board = createRunLimitBoard(t, LIMIT);
    let root = board.addCard({ columnId: 'backlog' });
    let child = board.addCard(part(root.id));
    let below = board.addCard({
      ...part(child.id),
      metadata: {
        rootCardId: child.id,
      },
    });
    assert.equal(below.metadata.rootCardId, child.id);
    assert.equal(verdict(board, below.id).root, root.id);
  });

  it('keeps the deleted children that did work, also when the root is deleted', (t) => {
    let board = createRunLimitBoard(t, LIMIT);
    let root = board.addCard({ columnId: 'backlog' });
    let last;
    for (let index = 0; index < 64; index++) {
      last = board.addCard(part(root.id));
      seedRuns(board, last.id, 1);
      if (index < 63) board.service.deleteWorkItem({ cardId: last.id }, agent);
    }
    assert.equal(verdict(board, root.id).counts.fanout, 65);
    assert.equal(verdict(board, root.id).ok, false);
    unstamp(board, last.id);
    board.service.deleteWorkItem({ cardId: root.id }, agent);
    assert.equal(verdict(board, last.id).root, root.id);
    assert.deepEqual(sweep(board).map(item => item.held), [[last.id]]);
  });
});

describe('the run limit', () => {
  it('counts neither provider limits nor the recovery record', (t) => {
    let board = createRunLimitBoard(t, LIMIT);
    let card = board.addCard({ columnId: 'backlog' });
    seedRuns(board, card.id, LIMIT, {
      status: 'failed',
      providerLimit: {
        until: 2e9,
      },
    });
    assert.equal(verdict(board, card.id).counts.runCount, 0);
  });

  it('follows a raised policy although the board stored the old default', (t) => {
    let board = createRunLimitBoard(t, 200);
    let stored = board.service.ensureBoard();
    let card = board.addCard({ columnId: 'backlog' });
    let store = rootConvergence => board.sg.commit([
      {
        op: 'set',
        path: `workflowBoards/${stored.id}`,
        value: {
          ...board.sg.get(`workflowBoards/${stored.id}`),
          automation: {
            ...stored.automation,
            rootConvergence,
          },
        },
      },
    ], 'test');
    store({
      depth: 6,
      fanout: 64,
      runCount: 128,
    });
    seedRuns(board, card.id, 150);
    assert.equal(verdict(board, card.id).limits.runCount, 200);
    assert.equal(verdict(board, card.id).ok, true);
    store({ runCount: 140 });
    assert.match(verdict(board, card.id).reason, /board sets this run limit itself; the resource policy allows 200/);
  });

  it('releases a held card with its queued stage when the limit is raised', async (t) => {
    let board = createRunLimitBoard(t, LIMIT);
    let card = board.addCard();
    await board.settle(alternating(board, { audits: false }));
    assert.equal(board.runs().length, LIMIT + 1);
    assert.equal(board.service.cardWaiting(card.id).reason, 'guard');

    board.setPolicyLimit(LIMIT + 4);
    let next = null;
    await board.settle((run, taskId) => {
      next ??= stageOf(run);
      return alternating(board, { audits: false })(run, taskId);
    });
    assert.equal(next, 'execute');
    assert.equal(board.runs().length, LIMIT + 4);
  });
});
