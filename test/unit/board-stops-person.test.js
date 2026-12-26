// What a person does with a card or its task: a stop, a cancel, a pause, a new start, and the end of the whole task.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { unreadReplies } from '../../src/node/orchestration/card-replies.js';
import { CAUSES, NOTHING, PARENTS, allRuns, asks, execute, fail, openQuestions, reopen, rest } from './fixtures/board-stops.js';
import { AGENT, HOUR, HUMAN, MAIN, closeTasks, started } from './fixtures/tracker-task-board.js';

const REPLY = 'Use the other build folder.';

afterEach(closeTasks);

// What a person does with a card holds until a person starts the card again: no question, no turn, no order of an agent.
describe('a card that a person stopped', () => {
  const MOMENTS = {
    async 'while it works'() {},
    async 'during its recovery'(h, id) {
      await fail(h, h.runOf(id));
      assert.equal(h.card(id).metadata.runRecovery.phase, 'diagnose');
    },
    async 'after it stopped by itself'(h, id) {
      await h.finish(id, NOTHING);
      await rest(h, cause, null);
      assert.ok(h.card(id).metadata.orchestratorBlock);
    },
  };
  let cause = CAUSES['a blocked recovery'];
  let control = (h, id, action) => h.service.controlWorkItem({ cardId: id, action, reason: 'Not now.' }, HUMAN);
  let turnsOf = (h, id) => h.turns(id).filter(run => run.status !== 'recovery_detected').length;

  for (let [parent, start] of Object.entries(PARENTS)) {
    for (let action of ['stop', 'cancel', 'pause']) {
      for (let [moment, arrive] of Object.entries(MOMENTS)) {
        it(`${action} ${moment}, parent: ${parent}`, async () => {
          let { h, id } = await start();
          await arrive(h, id);
          await control(h, id, action);
          h = await reopen(h, parent);
          let turns = turnsOf(h, id);
          await rest(h, cause, null);
          h.service.replyToCard({ cardId: id, body: 'Go on.' }, AGENT);
          await h.service.requestTransition({ cardId: id, toColumnId: 'ready', reason: 'Go on.' }, AGENT);
          await rest(h, cause, null);
          assert.equal(turnsOf(h, id), turns, 'nothing starts the card again');
          let asked = openQuestions(h).map(card => card.id);
          // A pause leaves an open question as it is.
          if (action !== 'pause' || moment !== 'after it stopped by itself') assert.ok(!asked.includes(id), 'the stop is no question');
          assert.ok(asked.length <= 1);
          if (action !== 'pause') {
            // The card above reads the stop once. Without one, the row says who stopped the task.
            assert.equal(asked.length, Number(parent !== 'none'));
            if (parent === 'none') assert.match(h.row('T-1').stage, /The owner (stopped|cancelled) this card/);
            assert.notEqual(h.row('T-1').status, parent === 'none' ? 'Waiting for user' : 'In progress');
          }
          if (action === 'pause') h.service.resumeWorkItem({ cardId: id, reason: 'Not now.' }, HUMAN);
          h.service.replyToCard({ cardId: id, body: REPLY }, HUMAN);
          await rest(h, cause, null);
          assert.ok(turnsOf(h, id) > turns, 'the reply of a person starts it');
          assert.deepEqual(unreadReplies(h.card(id), h.turns(id)), []);
          assert.equal(openQuestions(h).length, 1);
        });
      }
    }
  }
});

describe('a card that a person stopped and started again', () => {
  let start = (h, id) => h.service.orchestrateWorkItem({ cardId: id }, HUMAN);
  let stop = (h, id) => h.service.controlWorkItem({ cardId: id, action: 'stop', reason: 'Not now.' }, HUMAN);
  // One session works for all parts of MAIN, so a part may have to wait for it.
  async function untilRunning(h, id) {
    for (let hour = 0; hour < 4 && h.runOf(id).status !== 'running'; hour++) {
      h.clock.value += HOUR;
      await h.tick();
      let busy = h.turns(MAIN).at(-1);
      if (id !== MAIN && h.runOf(id).status !== 'running' && busy.status === 'running') await h.finish(MAIN, NOTHING);
    }
    assert.equal(h.runOf(id).status, 'running');
    return h.runOf(id).roleRouting.stage;
  }

  for (let [parent, begin] of Object.entries(PARENTS)) {
    it(`goes on after its orchestrator turn, parent: ${parent}`, async () => {
      let { h, id } = await begin();
      if (h.card(id).columnId === 'backlog') h.patchCard(id, {}, { columnId: 'ready' });
      await stop(h, id);
      await start(h, id);
      assert.equal(await untilRunning(h, id), 'orchestrate');
      assert.equal(h.card(id).metadata.orchestratorBlock, undefined);
      await h.finish(id, 'Build it.\nNEXT_STAGE: execute');
      await h.tick();
      assert.equal(await untilRunning(h, id), 'execute');
    });

    it(`goes on after its execution, parent: ${parent}`, async () => {
      let { h, id } = await begin();
      await execute(h, id);
      await stop(h, id);
      await start(h, id);
      assert.equal(await untilRunning(h, id), 'execute');
      await h.finish(id, 'Built.\nWORKFLOW_RESULT: completed');
      await h.tick();
      assert.equal(await untilRunning(h, id), 'orchestrate');
      await h.finish(id, NOTHING);
      await rest(h, CAUSES['a missing decision'], null);
      assert.equal(openQuestions(h).length, 1);
    });
  }
});

describe('a stopped card whose new start waits', () => {
  it('starts as soon as the limit of its column allows it', async () => {
    let h = await started(['a', 'b']);
    for (let id of ['a', 'b']) h.patchCard(id, {}, { columnId: 'ready' });
    await h.service.controlWorkItem({ cardId: 'b', action: 'stop', reason: 'Not now.' }, HUMAN);
    h.service.updateWorkflowColumn({ columnId: 'ready', patch: { automation: { parallelLimit: 1 } } });
    assert.equal(h.runOf('a').status, 'running');
    let result = await h.service.orchestrateWorkItem({ cardId: 'b' }, HUMAN);
    assert.equal(result.waiting, true, JSON.stringify(result));
    assert.equal(h.card('b').metadata.orchestratorBlock, undefined);
    await h.finish('a', NOTHING);
    await rest(h, CAUSES['a missing decision'], null);
    assert.ok(h.turns('b').some(run => run.status === 'completed'));
  });
});

describe('a cancelled task', () => {
  it('ends the work below it on the same path, asks nothing and keeps its files', async () => {
    let h = await started(['a', 'b'], {}, item => {
      item.service.linkDependency({ cardId: 'b', dependsOn: [{ cardId: 'a' }] }, HUMAN);
    });
    let run = h.runOf('a');
    let cwd = h.sg.get('projects/shop').path;
    fs.writeFileSync(path.join(cwd, 'draft.txt'), 'kept');
    let result = await h.service.retireWorkItem({ cardId: MAIN, reason: 'Not needed any more.' }, HUMAN);
    assert.equal(result.ok, true, JSON.stringify(result));
    let turns = allRuns(h).length;
    await rest(h, CAUSES['a blocked recovery'], null);
    assert.equal(h.sg.get(`workflowRuns/${run.id}`).status, 'cancelled');
    assert.equal(allRuns(h).length, turns);
    assert.equal(asks(h), 0);
    for (let id of [MAIN, 'a', 'b']) {
      assert.equal(h.card(id).columnId, 'rejected', id);
      assert.equal(h.card(id).metadata.orchestratorBlock, undefined, id);
    }
    assert.equal(fs.readFileSync(path.join(cwd, 'draft.txt'), 'utf8'), 'kept');
  });

  it('takes its open question and its stopped part along', async () => {
    let h = await started(['a']);
    await h.service.controlWorkItem({ cardId: 'a', action: 'stop', reason: 'Not now.' }, HUMAN);
    await rest(h, CAUSES['a blocked recovery'], null);
    assert.deepEqual(openQuestions(h).map(card => card.id), [MAIN]);
    let asked = asks(h);
    await h.service.retireWorkItem({ cardId: MAIN, reason: 'Not needed any more.' }, HUMAN);
    await rest(h, CAUSES['a blocked recovery'], null);
    assert.deepEqual(openQuestions(h), []);
    assert.equal(asks(h), asked);
    assert.equal(h.card('a').columnId, 'rejected');
  });

  it('asks nothing about a part that stopped before an agent closed the task', async () => {
    let h = await started(['a']);
    await h.finish('a', NOTHING);
    h.closeChild(MAIN);
    let turns = allRuns(h).length;
    await rest(h, CAUSES['a blocked recovery'], null);
    assert.equal(asks(h), 0);
    assert.equal(allRuns(h).length, turns);
  });
});
