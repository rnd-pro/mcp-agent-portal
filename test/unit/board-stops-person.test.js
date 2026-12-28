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
    for (let action of ['stop', 'pause']) {
      for (let [moment, arrive] of Object.entries(MOMENTS)) {
        it(`${action} ${moment}, parent: ${parent}`, async () => {
          let { h, id } = await start();
          let isTop = parent === 'none' || parent === 'earlier';
          await arrive(h, id);
          await control(h, id, action);
          h = await reopen(h, parent);
          let turns = turnsOf(h, id);
          await rest(h, cause, null);
          h.service.replyToCard({ cardId: id, body: 'Go on.' }, AGENT);
          await h.service.requestWorkflowTransition({ cardId: id, toColumnId: 'ready', reason: 'Go on.' }, AGENT);
          await rest(h, cause, null);
          assert.equal(turnsOf(h, id), turns, 'nothing starts the card again');
          let asked = openQuestions(h).map(card => card.id);
          // A pause leaves an open question as it is.
          if (action !== 'pause' || moment !== 'after it stopped by itself') assert.ok(!asked.includes(id), 'the stop is no question');
          assert.ok(asked.length <= 1);
          if (action !== 'pause') {
            // The card above reads the stop once. Without one, the row says who stopped the task.
            assert.equal(asked.length, Number(!isTop));
            if (isTop) assert.match(h.row('T-1').stage, /The owner stopped this card/);
            assert.notEqual(h.row('T-1').status, isTop ? 'Waiting for user' : 'In progress');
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

    it(`goes on after its audit, parent: ${parent}`, async () => {
      let { h, id } = await begin();
      await CAUSES['an audit that did not end'].prepare(h, id);
      await stop(h, id);
      await start(h, id);
      assert.equal(await untilRunning(h, id), 'audit');
      await h.finish(id, 'Looks good.\nWORKFLOW_RESULT: completed');
      await h.tick();
      assert.equal(await untilRunning(h, id), 'orchestrate');
    });

    it(`gets a turn where a person moves it, parent: ${parent}`, async () => {
      let { h, id } = await begin();
      if (h.card(id).columnId === 'backlog') h.patchCard(id, {}, { columnId: 'ready' });
      await stop(h, id);
      let moved = await h.service.requestWorkflowTransition({ cardId: id, toColumnId: 'in-progress', reason: 'Go on.' }, HUMAN);
      assert.equal(moved.status, 'accepted', JSON.stringify(moved.gateResult?.failures));
      assert.equal(await untilRunning(h, id), 'orchestrate');
      assert.equal(h.card(id).metadata.orchestratorBlock, undefined);
    });

    it(`starts when a person resumes it, but not with the pause above it, parent: ${parent}`, async () => {
      let { h, id } = await begin();
      await stop(h, id);
      if (!['none', 'earlier'].includes(parent)) {
        await h.service.controlWorkItem({ cardId: MAIN, action: 'pause', reason: 'Later.' }, HUMAN);
        h.service.resumeWorkItem({ cardId: MAIN, reason: 'Later.' }, HUMAN);
        assert.ok(h.card(id).metadata.orchestratorBlock);
      }
      assert.equal(h.service.resumeWorkItem({ cardId: id }, HUMAN).ok, true);
      assert.equal(await untilRunning(h, id), 'orchestrate');
    });

    it(`is split only by a person, parent: ${parent}`, async () => {
      let { h, id } = await begin();
      await stop(h, id);
      let split = context => h.service.decomposeWorkItem({
        cardId: id,
        childColumnId: 'backlog',
        childItems: [
          {
            id: 'piece',
            title: 'Piece',
            projectId: 'shop',
            owner: 'orchestrator',
            acceptanceCriteria: ['Done'],
          },
        ],
      }, context);
      let refused = await split(AGENT);
      assert.equal(refused.ok, false);
      assert.match(refused.detail, /owner stopped this card/);
      assert.ok(h.card(id).metadata.orchestratorBlock);
      assert.equal(h.sg.get('workflowCards/piece'), undefined);
      assert.equal((await split(HUMAN)).ok, true);
      assert.equal(h.card(id).metadata.orchestratorBlock, undefined);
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

describe('a task that the owner set to Done', () => {
  const DONE_REASON = /set the task above to done/;
  let accept = async h => {
    h.editRow('T-1', { status: 'Done' });
    await h.poll();
  };
  let cause = CAUSES['a missing decision'];

  for (let [parent, begin] of Object.entries(PARENTS)) {
    if (parent === 'none') continue;
    it(`ends its running part, parent: ${parent}`, async () => {
      let { h, id } = await begin();
      let run = h.runOf(id);
      assert.equal(run.status, 'running');
      let cwd = h.sg.get('projects/shop').path;
      fs.writeFileSync(path.join(cwd, 'draft.txt'), 'kept');
      let done = Object.values(h.sg.get('workflowCards')).filter(card => card.columnId === 'done' && card.id !== MAIN);
      await accept(h);
      let turns = allRuns(h).length;
      await rest(h, cause, null);
      assert.equal(h.card().columnId, 'done');
      assert.equal(h.sg.get(`workflowRuns/${run.id}`).status, 'cancelled');
      let ended = Object.values(h.sg.get('workflowCards')).filter(card => card.id !== MAIN && !done.some(item => item.id === card.id));
      assert.ok(ended.length);
      for (let card of ended) {
        assert.equal(card.columnId, 'rejected', card.id);
        assert.match(card.metadata.resolution.reason, DONE_REASON);
      }
      for (let card of done) assert.deepEqual(h.card(card.id), card, 'a finished card stays as it is');
      assert.equal(asks(h), 0);
      assert.equal(allRuns(h).length, turns);
      assert.equal(fs.readFileSync(path.join(cwd, 'draft.txt'), 'utf8'), 'kept');
    });
  }

  it('refuses a reply on an ended part with the reason', async () => {
    for (let end of [accept, h => h.service.retireWorkItem({ cardId: MAIN }, HUMAN)]) {
      let h = await started(['a']);
      await end(h);
      let result = h.service.replyToCard({ cardId: 'a', body: REPLY }, HUMAN);
      assert.equal(result.ok, false);
      assert.match(result.error, /closed/);
    }
  });

  it('hears a person who writes on a part that is still open below the ended task', async () => {
    let h = await started(['a']);
    await accept(h);
    h.patchCard('a', { resolution: undefined }, { columnId: 'backlog' });
    h.clock.value += 1;
    assert.equal(h.service.replyToCard({ cardId: 'a', body: REPLY }, HUMAN).ok, true);
    let turns = h.turns('a').length;
    await rest(h, cause, null);
    assert.ok(h.turns('a').length > turns);
    assert.deepEqual(unreadReplies(h.card('a'), h.turns('a')), []);
  });

  it('ends an open part also when the task had closed before', async () => {
    let h = await started(['a']);
    h.closeChild(MAIN);
    await h.service.retireWorkItem({ cardId: MAIN, resolution: 'completed', reason: 'Accepted.' }, HUMAN);
    assert.equal(h.card('a').columnId, 'rejected');
    assert.match(h.card('a').metadata.resolution.reason, DONE_REASON);
  });

  // An earlier version closed only the card of the task and did not record that a person ended it.
  for (let [status, column] of [['cancelled', 'rejected'], ['completed', 'done']]) {
    it(`ends the open parts of a task that was ${status} in an earlier version`, async () => {
      let h = await started(['a', 'b']);
      h.patchCard(MAIN, {
        resolution: {
          status,
          reason: 'Ended in the tracker.',
          at: h.clock.value,
          by: 'daemon',
        },
      }, { columnId: column });
      let turns = allRuns(h).length;
      await rest(h, cause, null);
      assert.equal(asks(h), 0);
      assert.equal(allRuns(h).length, turns);
      for (let id of ['a', 'b']) assert.equal(h.card(id).columnId, 'rejected');
    });
  }

  it('leaves the open parts of a task card that a prerequisite rule cancelled in an earlier version', async () => {
    let h = await started(['a']);
    h.readyCard('needed', { projectId: 'shop', columnId: 'backlog' });
    h.service.linkDependency({ cardId: MAIN, dependsOn: [{ cardId: 'needed', onUpstreamFailure: 'cancel_self' }] }, HUMAN);
    h.patchCard(MAIN, {
      resolution: {
        status: 'cancelled',
        reason: 'Its prerequisite failed.',
        at: h.clock.value,
        by: 'daemon',
      },
    }, { columnId: 'rejected' });
    await rest(h, cause, null);
    assert.notEqual(h.card('a').columnId, 'rejected');
    assert.ok(openQuestions(h).some(card => card.id === 'a'));
  });

  it('ends an open part also when the owner rejects the task on the board', async () => {
    let h = await started(['a']);
    h.patchCard(MAIN, { escalation: { kind: 'needs_human', active: true, detail: 'Go on?', firstAt: 1, lastAt: 1 } }, { columnId: 'needs-decision' });
    let result = await h.service.requestWorkflowTransition({ cardId: MAIN, toColumnId: 'rejected', reason: 'Not needed.' }, HUMAN);
    assert.equal(result.status, 'accepted', JSON.stringify(result.gateResult?.failures));
    assert.equal(h.card('a').columnId, 'rejected');
  });

  it('ends nothing when Agent Portal itself moves the row to Ready for Review', async () => {
    let h = await started(['a', 'b']);
    let working = h.card('b').columnId;
    h.closeChild('a');
    h.editRow('T-1', { status: 'Ready for Review' });
    await h.poll();
    assert.equal(h.card('b').columnId, working);
    assert.notEqual(h.card().columnId, 'done');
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

  it('asks about a part that stopped when only the board closed the card of the task', async () => {
    let h = await started(['a']);
    await h.finish('a', NOTHING);
    h.closeChild(MAIN);
    await rest(h, CAUSES['a blocked recovery'], null);
    assert.deepEqual(openQuestions(h).map(card => card.id), ['a']);
    h.service.replyToCard({ cardId: 'a', body: REPLY }, HUMAN);
    let turns = h.turns('a').length;
    await rest(h, CAUSES['a blocked recovery'], null);
    assert.equal(h.turns('a').length, turns + 2, 'its orchestrator and MAIN read the answer once each');
    assert.equal(openQuestions(h).length, 1);
  });
});

// A rule of the board that ends one card is not the end of the task.
describe('a card that its prerequisite rule cancelled', () => {
  it('leaves the open card below it to the levels above, and its reply is read', async () => {
    let h = await started(['a', 'b'], {}, item => {
      item.service.linkDependency({ cardId: 'a', dependsOn: [{ cardId: 'b', onUpstreamFailure: 'cancel_self' }] }, HUMAN);
    });
    h.readyCard('step', { projectId: 'shop', columnId: 'backlog', parentCardId: 'a' });
    h.closeChild('b', { column: 'rejected' });
    await rest(h, CAUSES['a missing decision'], null);
    assert.equal(h.card('a').columnId, 'rejected');
    let turns = h.turns('step').length;
    assert.ok(turns > 0, 'the open card works');
    assert.equal(h.service.replyToCard({ cardId: 'step', body: REPLY }, HUMAN).ok, true);
    await rest(h, CAUSES['a missing decision'], null);
    assert.equal(h.turns('step').length, turns + 1);
    assert.deepEqual(unreadReplies(h.card('step'), h.turns('step')), []);
    assert.equal(openQuestions(h).length, 1);
  });
});

// A cancel in the app takes the same way as the cancel in the tracker row.
describe('a card that a person cancelled', () => {
  let cancel = (h, id) => h.service.controlWorkItem({ cardId: id, action: 'cancel', reason: 'Not needed.' }, HUMAN);
  let cause = CAUSES['a blocked recovery'];

  for (let [parent, begin] of Object.entries(PARENTS)) {
    it(`ends that card, parent: ${parent}`, async () => {
      let { h, id } = await begin();
      let others = Object.values(h.sg.get('workflowCards')).filter(card => ![id, MAIN].includes(card.id));
      await cancel(h, id);
      assert.equal(h.card(id).columnId, 'rejected');
      assert.match(h.card(id).metadata.resolution.reason, /Not needed/);
      for (let { id: other, columnId } of others) assert.equal(h.card(other).columnId, columnId, `${other} is no part of it`);
      let turns = h.turns(id).length;
      await rest(h, cause, null);
      assert.equal(h.turns(id).length, turns);
      assert.ok(openQuestions(h).length <= 1);
      assert.equal(h.service.replyToCard({ cardId: id, body: REPLY }, HUMAN).ok, false);
    });

    if (parent !== 'none') {
      it(`ends the running parts of the task, parent: ${parent}`, async () => {
        let { h, id } = await begin();
        let run = h.runOf(id);
        assert.equal(run.status, 'running');
        await cancel(h, MAIN);
        let turns = allRuns(h).length;
        await rest(h, cause, null);
        assert.equal(h.sg.get(`workflowRuns/${run.id}`).status, 'cancelled');
        assert.equal(allRuns(h).length, turns);
        assert.equal(asks(h), 0);
        assert.deepEqual(Object.values(h.sg.get('workflowCards')).filter(card => !['done', 'rejected'].includes(card.columnId)), []);
      });
    }
  }
});
