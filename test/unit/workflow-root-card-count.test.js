import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { agentPrincipal } from '../../src/node/server/principal.js';
import {
  alternating, createRunLimitBoard, finish, patchCard, seedRuns, stageOf, sweep, verdict,
} from './support/run-limit-simulation.js';

const LIMIT = 6;
const AGENT = {
  principal: agentPrincipal({
    slug: 'orchestrator',
  }),
};

function tree(t, limit = LIMIT) {
  let board = createRunLimitBoard(t, limit);
  let add = (title, parentCardId = null, input = {}) => board.addCard({
    title,
    columnId: 'backlog',
    parentCardId,
    ...input,
  }).id;
  // An edit moves the card's time on, so that what follows is later than all before.
  let touch = cardId => board.service.updateWorkItem({
    cardId,
    patch: {
      body: `Edited ${board.service.getCard(cardId).version}.`,
    },
  });
  return {
    board,
    add,
    spend(cardId, count, fields) {
      touch(cardId);
      seedRuns(board, cardId, count, fields);
    },
    done(cardId) {
      touch(cardId);
      seedRuns(board, cardId, 1);
      finish(board, cardId);
    },
    pass(cardId) {
      touch(cardId);
      seedRuns(board, cardId, 1, {
        auditRevision: {
          passedAt: board.service.getCard(cardId).updatedAt + 2,
        },
      });
      touch(cardId);
    },
    move: (cardId, parentCardId, context) => board.service.updateWorkItem({
      cardId,
      patch: { parentCardId },
    }, context),
    remove: cardId => board.service.deleteWorkItem({ cardId }, AGENT),
    runsOf: cardId => verdict(board, cardId).counts.runCount,
    ok: cardId => verdict(board, cardId).ok,
  };
}

describe('the run count of a card', () => {
  it('goes on although another part makes progress', (t) => {
    let { add, spend, done, pass, runsOf, ok } = tree(t);
    let root = add('Root');
    let [looping, finished, passed] = ['Looping', 'Finished', 'Passed'].map(title => add(title, root));
    spend(looping, LIMIT - 1);
    done(finished);
    pass(passed);
    assert.equal(runsOf(looping), LIMIT - 1);
    spend(looping, 1);
    assert.equal(ok(looping), false);
    assert.deepEqual([root, passed].map(ok), [true, true]);
  });

  it('starts anew for the cards above the progress, up to the root', (t) => {
    let { add, spend, done, pass, runsOf, ok } = tree(t);
    let root = add('Root');
    let middle = add('Middle', root);
    let beside = add('Beside', root);
    let [first, second] = ['First', 'Second'].map(title => add(title, middle));
    for (let progress of [() => pass(first), () => done(second)]) {
      for (let cardId of [root, middle]) spend(cardId, LIMIT - 1);
      spend(beside, 2);
      progress();
      assert.deepEqual([root, middle].map(runsOf), [0, 0]);
    }
    assert.equal(runsOf(beside), 4);
    spend(middle, LIMIT);
    assert.equal(ok(middle), false, 'a parent without new progress below it');
    assert.equal(ok(root), true);
  });

  it('starts anew by an answer on the card, below it or above it, but not beside it', (t) => {
    let { board, add, spend, runsOf } = tree(t);
    let root = add('Root');
    let [part, beside] = ['Part', 'Beside'].map(title => add(title, root));
    let answer = cardId => board.service.replyToCard({
      cardId,
      body: 'Use the second option.',
    });
    for (let cardId of [root, part, beside]) spend(cardId, 3);
    answer(part);
    assert.deepEqual([root, part, beside].map(runsOf), [0, 0, 3]);
    answer(root);
    assert.deepEqual([root, part, beside].map(runsOf), [0, 0, 0]);
  });

  it('starts anew by an answer on the parent an agent moved the card to', (t) => {
    let { board, add, spend, move, runsOf } = tree(t);
    let [root, other] = ['Root', 'Other'].map(title => add(title));
    let part = add('Part', root);
    let below = add('Below', part);
    move(part, other, AGENT);
    for (let cardId of [root, part, below]) spend(cardId, 3);
    board.service.replyToCard({
      cardId: other,
      body: 'Use the second option.',
    });
    assert.deepEqual([root, part, below].map(runsOf), [3, 0, 0]);
  });

  it('stays with the cards above it when an agent moves the part', (t) => {
    let { add, spend, done, move, runsOf } = tree(t);
    let root = add('Root');
    let [first, looping] = ['First', 'Looping'].map(title => add(title, root));
    let part = add('Part', first);
    for (let cardId of [first, looping]) spend(cardId, 3);
    assert.equal(move(part, looping, AGENT).card.parentCardId, looping);
    done(part);
    assert.deepEqual([first, looping].map(runsOf), [0, 3]);

    let other = add('Other', first);
    spend(first, 3);
    move(other, looping);
    done(other);
    assert.deepEqual([first, looping].map(runsOf), [3, 0], 'a person moves the part for good');
  });

  it('keeps the answer of the owner on a deleted card', (t) => {
    let { board, add, spend, remove, runsOf } = tree(t);
    let root = add('Root');
    let part = add('Part', root);
    for (let cardId of [root, part]) spend(cardId, 3);
    board.service.replyToCard({
      cardId: part,
      body: 'Drop it.',
    });
    assert.equal(runsOf(root), 0);
    remove(part);
    assert.equal(runsOf(root), 0);
  });

  it('keeps the progress and the place of deleted cards', (t) => {
    let { add, spend, done, pass, remove, runsOf } = tree(t);
    let root = add('Root');
    let top = add('Top', root);
    let middle = add('Middle', top);
    let [finished, open] = ['Finished', 'Open'].map(title => add(title, middle));
    spend(top, 3);
    done(finished);
    remove(finished);
    assert.equal(runsOf(top), 0);
    spend(top, 3);
    remove(middle);
    assert.equal(runsOf(top), 3);
    pass(open);
    assert.equal(runsOf(top), 0);
    spend(top, 3);
    add('Finished again', top, { id: finished });
    done(finished);
    assert.equal(runsOf(top), 3, 'a new card with the id of a finished one is no new progress');
  });
});

describe('the hold at the run limit', () => {
  it('covers the card and the cards below it, and ends with progress below it', (t) => {
    let { board, add, spend, pass } = tree(t);
    let root = add('Root');
    let [looping, beside] = ['Looping', 'Beside'].map(title => add(title, root));
    let below = add('Below', looping);
    spend(looping, LIMIT);
    assert.deepEqual(sweep(board)[0], {
      cardId: looping,
      root,
      breaches: [
        {
          dimension: 'runCount',
          limit: LIMIT,
          spent: LIMIT,
        },
      ],
      held: [below],
    });
    let { rootDecision } = board.service.getCard(looping).metadata;
    seedRuns(board, looping, 1, {
      startedAt: rootDecision.at + 1,
      roleRouting: {
        stage: 'orchestrate',
      },
    });
    assert.deepEqual(sweep(board)[0].held, [looping, below]);
    assert.deepEqual(sweep(board), []);
    for (let cardId of [looping, below]) {
      assert.match(board.service.cardWaiting(cardId).message, /^"Looping" stopped after 7 runs .*Answer what to change/);
    }
    assert.deepEqual([root, beside].map(cardId => board.service.cardWaiting(cardId)), [null, null]);
    pass(below);
    sweep(board);
    for (let cardId of [looping, below]) assert.notEqual(board.service.cardWaiting(cardId)?.reason, 'guard');
  });

  it('lets the other parts work on', async (t) => {
    let { board, add, spend } = tree(t);
    let root = add('Root', null, { columnId: 'done' });
    let [looping, beside] = ['Looping', 'Beside'].map(title => add(title, root, { columnId: 'ready' }));
    spend(looping, LIMIT);
    await board.settle(alternating(board, { audits: false }));
    assert.deepEqual([looping, beside].map(id => board.runs().filter(run => run.cardId === id).length), [1, LIMIT + 1]);
  });

  it('reads what the installed version stored', (t) => {
    let { board, add, spend, runsOf } = tree(t);
    let root = add('Root');
    let [looping, below, honest] = [add('Looping', root), null, add('Honest', root)];
    below = add('Below', honest);
    spend(looping, LIMIT + 2);
    spend(honest, LIMIT - 1);
    for (let cardId of [root, looping, honest, below]) {
      patchCard(board, cardId, {}, {
        orchestratorBlock: {
          cause: 'root_convergence',
          root,
          detail: `Root ${root} convergence cap reached: runCount 13/6.`,
          at: 1e9,
        },
        rootConvergenceBreached: {
          root,
          at: 1e9,
        },
      });
    }
    assert.equal(sweep(board)[0].cardId, looping);
    for (let cardId of [root, looping, honest, below]) {
      assert.equal(board.service.cardWaiting(cardId)?.reason === 'guard', false, cardId);
    }
    assert.ok(board.service.getCard(looping).metadata.rootDecision, 'one deciding turn instead of a sudden stop');
    assert.deepEqual([looping, honest].map(runsOf), [LIMIT + 2, LIMIT - 1], 'the stored runs count on');
    assert.deepEqual(sweep(board), []);
  });

  it('bounds a tree whose cards all pass, change and continue', async (t) => {
    let limit = 4;
    let { board, add } = tree(t, limit);
    let root = add('Root', null, { columnId: 'ready' });
    let parts = ['First', 'Second'].map(title => add(title, root, { columnId: 'ready' }));
    await board.settle(alternating(board, {
      change: true,
      extra: 'CONTINUE_RUNS: one more improvement\n',
      audit: {
        text: 'Met.\nCOMPLETION_PROOF: PASS',
      },
    }));
    let stretch = 2 * limit + 1;
    let runsOf = cardId => board.runs().filter(run => run.cardId === cardId).length;
    assert.ok(runsOf(root) <= (2 + 2 * parts.length) * stretch, `root ${runsOf(root)}`);
    for (let part of parts) {
      assert.ok(runsOf(part) <= 2 * stretch, `part ${runsOf(part)}`);
      assert.match(board.service.cardWaiting(part).message, /Answer what to change/);
    }
    assert.equal(stageOf(board.runs()[0]), 'orchestrate');
  });
});
