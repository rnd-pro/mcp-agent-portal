// Every way a card can stop, below every kind of parent, with a reply of the owner at every moment. Whatever comes together:
// within a bounded time work goes on, or exactly one question names what the owner has to do. No reply stays unread, and
// no news starts two turns.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { isWakeDrivingReturn } from '../../src/iso/workflow-board.js';
import { unreadReplies } from '../../src/node/orchestration/card-replies.js';
import {
  BETWEEN, CAUSES, PARENTS, allRuns, asks, hasMainCard, interrupt, openQuestions, reopen, rest,
} from './fixtures/board-stops.js';
import { DAY, HOUR, HUMAN, MAIN, closeTasks, projectSplit, splitIntoSteps, started } from './fixtures/tracker-task-board.js';

const REPLY = 'Use the other build folder.';
const TITLES = {
  none: 'no parent',
  split: 'a split parent',
  main: 'MAIN above it and a dependent beside it',
  nested: 'a split below another split above it',
  deep: 'a split below MAIN above it',
  closed: 'a closed card above it, below MAIN',
};

afterEach(closeTasks);

// How many turns a cell costs on the card that stopped and on the top card, there also of MAIN: one for each piece of
// news. `restarts` is the turn that goes on after the cause itself, and it reads a reply that came with it.
function expectedTurns({ parent, cause, when, id }) {
  let after = when.startsWith('after');
  let onStopped = when === 'after, on the stopped card';
  let isProject = !hasMainCard(parent);
  let between = BETWEEN[parent];
  if (cause.silent) {
    // Its question asks for a check that no turn can make. Only the reply on the card itself releases it.
    let belowMain = parent === 'main' || parent === 'closed';
    let released = !belowMain && (when === 'after' || (onStopped && parent === 'none'));
    if (parent === 'none') return { [MAIN]: { own: Number(released), main: Number(released) } };
    if (!belowMain) {
      // Both cards above read the held run and what came of it, as soon as their conversation is free.
      let above = released ? 2 : 0;
      return {
        [between ?? 'provision']: { own: between ? above : 0, main: 0 },
        [MAIN]: isProject ? { own: above, main: Number(released) } : { own: 0, main: above },
        [id]: { own: Number(released), main: 0 },
      };
    }
    return { [MAIN]: { own: 0, main: when === 'after' ? 2 : 1 } };
  }
  let restarts = Number(Boolean(cause.restarts));
  let read = Number(when.startsWith('before') || when === 'during');
  let own = after ? restarts + Number(onStopped || parent === 'none') : Math.max(restarts, read);
  if (parent === 'none') {
    // MAIN diagnosed the failure of an orchestrator itself, so another turn of it follows only new work.
    let main = cause.byMain ? Number(after || read) : after ? 2 : 1;
    return { [MAIN]: { own, main } };
  }
  if (parent === 'deep' && cause.reopens && when === 'after') {
    // The answer on the task allows one more restart. The card between reads that, and MAIN what came of it.
    return { [between]: { own: 2, main: 0 }, [MAIN]: { own: 0, main: 3 } };
  }
  let top = after ? 2 : 1;
  // The card between them reads each stop of its part.
  let middle = between ? { [between]: { own: after && own > restarts ? 2 : 1, main: 0 } } : {};
  return { ...middle, [MAIN]: { own: isProject ? top : 0, main: top }, [id]: { own, main: 0 } };
}

function assertEnd(h, { silent, before, turns, limit }) {
  let asked = openQuestions(h);
  assert.equal(asked.length, 1, `one question is open: ${asked.map(card => card.id)}`);
  assert.equal(h.row('T-1').status, 'Waiting for user');
  assert.match(asked[0].metadata.escalation.detail, /\S/);
  assert.ok(asks(h) <= limit, `no question is asked again: ${asks(h)}`);
  // Before its question about an unproven run is answered, no turn can read a reply on that card.
  let held = silent && h.sg.get(`workflowRuns/${silent}`).status === 'running' ? h.sg.get(`workflowRuns/${silent}`).cardId : null;
  for (let card of Object.values(h.sg.get('workflowCards'))) {
    let runs = h.turns(card.id);
    let open = (card.metadata?.returns ?? []).filter(item => isWakeDrivingReturn(item) && !item.eventId.startsWith('guard-'));
    if (card.id !== held) {
      assert.deepEqual(open.map(item => item.detail), [], `no news is left on ${card.id}`);
      assert.deepEqual(unreadReplies(card, runs).map(item => item.detail), [], `no reply is unread on ${card.id}`);
    }
    let started = runs.filter(run => !before.has(run.id) && !run.recoveryFor && run.roleRouting?.stage === 'orchestrate');
    let byMain = started.filter(run => run.projectOrchestrator === 'main').length;
    assert.deepEqual({ own: started.length - byMain, main: byMain }, turns[card.id] ?? { own: 0, main: 0 }, `turns that decide on ${card.id}`);
  }
  let last = Math.max(...allRuns(h).filter(run => run.id !== silent).map(run => run.startedAt ?? 0));
  assert.ok(last < h.clock.value - 4 * DAY, 'no turn starts any more');
}

for (let [parent, start] of Object.entries(PARENTS)) {
  describe(`a card with ${TITLES[parent]}`, () => {
    for (let [name, cause] of Object.entries(CAUSES)) {
      for (let when of ['never', 'before', 'before, over a restart', 'during', 'after', 'after, on the stopped card']) {
        it(`${name}, reply ${when}`, async () => {
          let { h, id } = await start();
          let silent = cause.silent ? h.runOf(id).id : null;
          await cause.prepare?.(h, id);
          let before = new Set(allRuns(h).map(run => run.id));
          let reply = (cardId = id) => h.service.replyToCard({ cardId, body: REPLY }, HUMAN);
          if (when.startsWith('before')) reply();
          await cause.stop(h, id);
          if (when.endsWith('over a restart')) {
            h = await reopen(h, parent);
            cause.reopened?.(h);
          }
          if (when === 'during') reply();
          await rest(h, cause, silent);
          if (when.startsWith('after')) {
            reply(when === 'after' ? openQuestions(h)[0]?.id : id);
            await rest(h, cause, silent);
          }
          assertEnd(h, { silent, before, turns: expectedTurns({ parent, cause, when, id }), limit: when.startsWith('after') ? 2 : 1 });
          if (cause.names && when === 'never') assert.match(openQuestions(h)[0].metadata.escalation.detail, cause.names);
          // The question names the card that stopped, also from two levels above it.
          if (id === 'draft') assert.match(openQuestions(h)[0].metadata.escalation.detail, /"Step draft"( below it stopped:|:| was) \S/);
        });
      }
    }
  });
}

// The orchestrator of a split card was interrupted once and went on. Its later turns ended well, so nothing recovers it any
// more, and a stop below it still finds the level that decides.
describe('a split card whose orchestrator was interrupted', () => {
  const SPLIT = 'Split.\nWORKFLOW_RESULT: needs_follow_up';
  const ENDS = {
    'a failure': () => ({}),
    'a provider limit': h => ({ error: 'Usage limit reached', providerLimit: { until: h.clock.value + HOUR } }),
  };
  // The card that is interrupted, and the part below it that stops.
  const PLACES = {
    async split(before, after) {
      let { h } = await projectSplit(before);
      await after(h, MAIN);
      return { h, id: 'provision' };
    },
    async nested(before, after) {
      let { h } = await projectSplit();
      await h.finish(MAIN, SPLIT);
      await h.tick();
      await before(h, 'provision');
      await splitIntoSteps(h, 'provision', ['draft', 'build']);
      await after(h, 'provision');
      return { h, id: 'draft' };
    },
  };
  for (let [place, start] of Object.entries(PLACES)) {
    for (let [end, detail] of Object.entries(ENDS)) {
      for (let moment of ['before', 'after']) {
        for (let [name, cause] of Object.entries(CAUSES)) {
          it(`${end} ${moment} the split, then ${name}, parent: ${place}`, async () => {
            let hit = (h, cardId = MAIN) => interrupt(h, cardId, detail(h));
            let { h, id } = await start(moment === 'before' ? hit : async () => {}, async (item, cardId) => {
              if (moment === 'after') await hit(item, cardId);
              await item.finish(cardId, SPLIT);
              await item.tick();
            });
            let silent = cause.silent ? h.runOf(id).id : null;
            await cause.prepare?.(h, id);
            let before = new Set(allRuns(h).map(run => run.id));
            await cause.stop(h, id);
            await rest(h, cause, silent);
            assertEnd(h, { silent, before, turns: expectedTurns({ parent: place, cause, when: 'never', id }), limit: 1 });
          });
        }
      }
    }
  }
});

// Two parts of MAIN stop one after the other. One orchestrator session works on both, so the second ends its turn later.
describe('two parts that stop', () => {
  for (let name of ['a missing decision', 'a failed retry', 'a failure of the next turn', 'a provider limit', 'a deleted upstream']) {
    for (let when of ['never', 'before', 'during', 'after']) {
      it(`${name}, reply ${when}`, async () => {
        let cause = CAUSES[name];
        let h = await started(['a', 'b']);
        await cause.prepare?.(h, 'a');
        if (when === 'before') h.service.replyToCard({ cardId: 'a', body: REPLY }, HUMAN);
        await cause.stop(h, 'a');
        if (when === 'during') h.service.replyToCard({ cardId: 'a', body: REPLY }, HUMAN);
        await rest(h, cause, null);
        let asked = openQuestions(h);
        assert.deepEqual(asked.map(card => card.id), [MAIN]);
        assert.match(asked[0].metadata.escalation.detail, /Part a.*Part b/s);
        let turns = h.turns(MAIN).length;
        assert.ok(turns <= 4, `MAIN reads each stop once: ${turns} turns`);
        if (when === 'after') {
          h.service.replyToCard({ cardId: MAIN, body: REPLY }, HUMAN);
          await rest(h, cause, null);
          assert.equal(h.turns(MAIN).length, turns + 1);
          assert.equal(openQuestions(h).length, 1);
        }
        for (let id of [MAIN, 'a', 'b']) assert.deepEqual(unreadReplies(h.card(id), h.turns(id)), []);
      });
    }
  }
});
