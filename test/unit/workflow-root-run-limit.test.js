import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { agentPrincipal } from '../../src/node/server/principal.js';
import { boardProgress } from '../../src/node/tracker-queue/board-progress.js';
import {
  alternating, createRunLimitBoard, seedRuns, stageOf, sweep, verdict,
} from './support/run-limit-simulation.js';

const LIMIT = 6;
const DECISION = /decide in this turn/;

describe('a loop without progress', () => {
  let loops = {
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

  it('stops a failing execution after its diagnosis, one approved attempt and a turn of MAIN, before the limit', async (t) => {
    let board = createRunLimitBoard(t, LIMIT);
    let card = board.addCard();
    let work = alternating(board, {
      audits: false,
      execute: {
        status: 'failed',
        text: 'The build failed the same way.',
      },
    });
    await board.settle((run, taskId) => (run.projectOrchestrator === 'main' ? { text: 'Nothing to add.' } : run.diagnostic ? {
      text: 'Diagnosed.',
      recoveryFinal: `RECOVERY_DECISION: ${JSON.stringify({
        runId: run.recoveryFor,
        action: 'new_session',
        cause: 'The build host was busy.',
        evidence: 'Its log.',
        completed: 'Nothing.',
        brief: 'Build again.',
      })}`,
    } : work(run, taskId)));

    assert.deepEqual(board.runs().map(run => [stageOf(run), run.diagnostic]), [
      ['orchestrate', false],
      ['execute', false],
      ['orchestrate', true],
      ['execute', false],
      ['orchestrate', false],
    ]);
    assert.equal(board.service.getCard(card.id).metadata.escalation.kind, 'needs_human');
  });

  it('leaves parts that work side by side their own runs', async (t) => {
    let board = createRunLimitBoard(t, 15);
    let root = board.addCard({ columnId: 'done' });
    let parts = Array.from({ length: 3 }, (_, index) => board.addCard({
      title: `Part ${index}`,
      parentCardId: root.id,
    }));
    let audits = new Map();
    let work = alternating(board, { change: true });
    await board.settle((run, taskId) => {
      let done = audits.get(run.cardId) ?? 0;
      if (stageOf(run) === 'audit') {
        audits.set(run.cardId, done + 1);
        return { text: `Read.\nCOMPLETION_PROOF: ${done < 2 ? 'FAIL' : 'PASS'}` };
      }
      return done > 2 ? { text: 'Passed.\nWORKFLOW_RESULT: needs_follow_up' } : work(run, taskId);
    });
    assert.deepEqual(parts.map(part => audits.get(part.id)), [3, 3, 3]);
    assert.equal(board.prompts.filter(prompt => DECISION.test(prompt)).length, 0);
  });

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
    it(`decides on the looping child its root waits for, which ${continues ? 'goes on' : 'stays held'}`, async (t) => {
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
      await board.settle(alternating(board, {
        audits: false,
        extra: continues ? 'CONTINUE_RUNS: another library\n' : '',
      }));

      assert.equal(board.runs().filter(run => run.cardId === child.id).length, continues ? LIMIT * 2 + 1 : LIMIT + 1);
      assert.equal(board.runs().filter(run => run.cardId === root.id).length, 0);
      assert.equal(board.service.getCard(root.id).lifecycle, 'blocked');
      assert.equal(board.service.cardWaiting(child.id).reason, 'guard');
      let lanes = board.service.ensureBoard();
      let stored = board.service.getCard(root.id);
      let { report } = boardProgress(board.service, stored, lanes, lanes.columns.find(item => item.id === stored.columnId));
      assert.equal(report.kind, 'guard');
      assert.match(report.reason, /^"Part" stopped after .*Answer what to change/);
    });
  }

  it('is no owner answer when the orchestrator replies on its own card each turn', async (t) => {
    let board = createRunLimitBoard(t, LIMIT);
    let card = board.addCard();
    let work = alternating(board, { audits: false });
    let started = 0;
    await board.settle((run, taskId) => {
      assert.ok(++started <= LIMIT + 1, 'the replies do not start the count anew');
      let reply = board.service.replyToCard({
        cardId: card.id,
        body: `Go on with try ${started}.`,
      }, {
        principal: agentPrincipal({
          slug: run.roleRouting.agent,
        }),
      });
      assert.equal(reply.ok, true, reply.reason);
      return work(run, taskId);
    });
    assert.equal(started, LIMIT + 1);
    let { metadata } = board.service.getCard(card.id);
    assert.equal(metadata.humanAnswer, undefined);
    assert.match(metadata.orchestratorBlock.detail, /Answer what to change/);
  });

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
