import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { agentPrincipal } from '../../src/node/server/principal.js';
import { createRunLimitBoard } from './support/run-limit-simulation.js';

const LIMIT = 6;
const DECISION = /decide in this turn/;
const stageOf = run => run.roleRouting.stage;

// A turn that always asks for another stage with a new wording; `extra` adds its own lines.
function alternating(board, { extra = '', change = false, audits = true, execute, audit } = {}) {
  let turn = 0;
  return (run, taskId) => {
    let stage = stageOf(run);
    if (stage === 'execute') {
      if (change) fs.writeFileSync(path.join(board.repo, 'file.txt'), String(turn));
      return execute ?? { text: 'Work.\nWORKFLOW_RESULT: completed' };
    }
    if (stage === 'audit') return audit ?? { text: 'Unmet.\nCOMPLETION_PROOF: FAIL' };
    let last = board.runs().filter(item => item.cardId === run.cardId && stageOf(item) !== 'orchestrate').at(-1);
    let next = audits && last && stageOf(last) === 'execute' ? 'audit' : 'execute';
    return { text: board.request(run, taskId, next, `Plan ${++turn}`, extra) };
  };
}

function seedRuns(board, cardId, count, fields = {}) {
  let at = board.service.getCard(cardId).updatedAt;
  let ops = Array.from({ length: count }, (_, index) => {
    let id = `seed-${cardId}-${at}-${index}`;
    return {
      op: 'set',
      path: `workflowRuns/${id}`,
      value: {
        id,
        boardId: board.service.ensureBoard().id,
        cardId,
        status: 'completed',
        taskIds: [`task-${id}`],
        startedAt: at + 1,
        completedAt: at + 1,
        updatedAt: at + 1,
        ...fields,
      },
    };
  });
  board.sg.commit(ops, 'test');
}

function verdict(board, cardId) {
  return board.service.perRootConvergenceAvailable(board.service.ensureBoard(), board.service.getCard(cardId));
}

function sweep(board) {
  return board.service.resolveRootConvergenceBreaches(board.service.ensureBoard().id).resolved;
}

describe('a loop without progress', () => {
  let loops = {
    'a failing execution': {
      audits: false,
      execute: {
        status: 'failed',
        text: 'The build failed the same way.',
      },
    },
    'reworded plans without a change': {
      audits: false,
      execute: {
        text: 'Partly.\nWORKFLOW_RESULT: needs_follow_up',
      },
    },
    'edits the audit always fails': {
      change: true,
    },
  };

  for (let [name, options] of Object.entries(loops)) {
    it(`stops after one deciding turn: ${name}`, async (t) => {
      let board = createRunLimitBoard(t, LIMIT);
      let card = board.addCard();
      await board.settle(alternating(board, options));

      assert.equal(board.runs().length, LIMIT + 1);
      assert.equal(stageOf(board.runs().at(-1)), 'orchestrate');
      assert.equal(board.prompts.filter(prompt => DECISION.test(prompt)).length, 1);
      let { metadata } = board.service.getCard(card.id);
      assert.equal(metadata.orchestratorBlock.cause, 'root_convergence');
      assert.match(metadata.orchestratorBlock.detail, /did not continue it.*Answer what to change/);
    });

    it(`is continued once at most: ${name}`, async (t) => {
      let board = createRunLimitBoard(t, LIMIT);
      let card = board.addCard();
      await board.settle(alternating(board, {
        ...options,
        extra: 'CONTINUE_RUNS: the build cache is cleared first\n',
      }));

      assert.equal(board.runs().length, LIMIT * 2 + 1);
      assert.equal(board.prompts.filter(prompt => DECISION.test(prompt)).length, 1);
      let { metadata } = board.service.getCard(card.id);
      assert.equal(metadata.rootDecision.reason, 'the build cache is cleared first');
      assert.match(metadata.orchestratorBlock.detail, /continued it once: the build cache is cleared first/);
    });
  }

  for (let line of ['', 'CONTINUE_RUNS: one more try\n']) {
    it(`asks the owner when the deciding turn names no next step${line && ' for its reason'}`, async (t) => {
      let board = createRunLimitBoard(t, LIMIT);
      let card = board.addCard();
      let work = alternating(board, { audits: false });
      await board.settle((run, taskId) => (board.service.getCard(run.cardId).metadata.rootDecision
        ? { text: `Read.\n${line}WORKFLOW_RESULT: completed` }
        : work(run, taskId)));
      assert.equal(board.runs().length, LIMIT + 1);
      let { orchestratorBlock } = board.service.getCard(card.id).metadata;
      assert.equal(orchestratorBlock.cause, 'root_convergence');
      assert.match(orchestratorBlock.detail, /Answer what to change/);
    });
  }

  it('asks the owner from the deciding turn, and the answer gives new runs', async (t) => {
    let board = createRunLimitBoard(t, LIMIT);
    let card = board.addCard();
    let work = alternating(board, { audits: false });
    let act = (run, taskId) => (board.service.getCard(run.cardId).metadata.rootDecision
      ? { text: 'Stuck.\nESCALATION_DETAIL: Keep the old format?\nWORKFLOW_RESULT: needs_human' }
      : work(run, taskId));
    await board.settle(act);
    assert.equal(board.runs().length, LIMIT + 1);
    assert.equal(board.service.cardWaiting(card.id).reason, 'human');
    assert.equal(sweep(board).length, 0);

    board.service.replyToCard({
      cardId: card.id,
      body: 'Yes, keep it.',
    });
    assert.equal(verdict(board, card.id).ok, true);
    await board.settle(work);
    assert.ok(board.runs().length > LIMIT + 1);
  });

  for (let continues of [true, false]) {
    it(`decides on the root that waits for its looping child, which ${continues ? 'goes on' : 'stays held'}`, async (t) => {
      let board = createRunLimitBoard(t, LIMIT);
      let root = board.addCard({ title: 'Root' });
      let child = board.addCard({
        title: 'Part',
        parentCardId: root.id,
      });
      board.service.linkDependency({
        cardId: root.id,
        dependsOn: [
          {
            cardId: child.id,
          },
        ],
      });
      assert.equal(board.service.getCard(root.id).lifecycle, 'blocked');
      let work = alternating(board, { audits: false });
      let decisions = [];
      await board.settle((run, taskId) => {
        if (run.cardId === child.id) return work(run, taskId);
        decisions.push(board.service.cardWaiting(child.id)?.reason);
        return {
          text: `Read.\n${continues ? 'CONTINUE_RUNS: another library\n' : ''}WAIT_FOR: ${child.id} | its result\nWORKFLOW_RESULT: completed`,
        };
      });

      assert.deepEqual(decisions, ['guard']);
      let childRuns = board.runs().filter(run => run.cardId === child.id).length;
      assert.equal(childRuns, continues ? LIMIT * 2 : LIMIT);
      assert.equal(board.service.getCard(root.id).lifecycle, 'blocked');
      assert.equal(board.service.cardWaiting(child.id).reason, 'guard');
      assert.match(board.service.getCard(root.id).metadata.orchestratorBlock.detail, /Answer what to change/);
    });
  }

  it('takes no deciding turn on a paused card', async (t) => {
    let board = createRunLimitBoard(t, LIMIT);
    let card = board.addCard();
    seedRuns(board, card.id, LIMIT);
    let stored = board.sg.get(`workflowCards/${card.id}`);
    board.sg.commit([
      {
        op: 'set',
        path: `workflowCards/${card.id}`,
        value: {
          ...stored,
          recoveryFlags: ['blocked'],
          blockers: ['paused-by-human'],
        },
      },
    ], 'test');
    await board.settle(() => assert.fail('no run starts'));
    assert.equal(board.service.getCard(card.id).metadata.rootDecision, undefined);
    assert.equal(board.runs().length, 0);
  });
});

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
    let rejected = board.addCard({
      columnId: 'rejected',
      parentCardId: root.id,
    });
    seedRuns(board, rejected.id, LIMIT);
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
    seedRuns(board, root.id, LIMIT);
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
    assert.equal(verdict(board, root.id).counts.fanout, 3);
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
