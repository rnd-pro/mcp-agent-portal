// The owner edits the row of a task whose card an earlier version closed at its split, while its parts still work.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { NOTHING, PARENTS, allRuns, asks, execute, openQuestions } from './fixtures/board-stops.js';
import { HOUR, MAIN, closeTasks, splitIntoSteps } from './fixtures/tracker-task-board.js';

afterEach(closeTasks);

// An earlier version closed the task card at the split and kept no parts on it. An edit of the row opens the card again.
describe('a task that an earlier version split and whose row the owner edits', () => {
  const EDITS = {
    'title': { title: 'Layout of the start page' },
    'Input Context': { 'Input Context': 'Keep the old header.' },
  };
  const ENDINGS = {
    'the parts go on': 'The parts go on.\nWORKFLOW_RESULT: completed',
    'it waits for them': 'WAIT_FOR: provision, routing, acceptance | the parts\nWORKFLOW_RESULT: completed',
  };
  let begin = () => PARENTS.earlier({ contextFields: ['Input Context'] });

  // The board loop for some hours. The run `working` shows life all the time, every other turn ends at once.
  async function pass(h, hours, working, ending) {
    for (let hour = 0; hour < hours; hour++) {
      h.clock.value += HOUR;
      for (let round = 0; round < 2; round++) {
        let running = allRuns(h).filter(run => run.status === 'running');
        let tasks = new Map(running.flatMap(run => run.taskIds.map(id => [id, {
          id,
          status: 'running',
          updatedAt: h.clock.value,
          events: [],
        }])));
        await h.service.reconcileWorkflowRuntimeTasks({ boardId: h.board.id }, tasks, { drive: true });
        await h.service.reconcileWorkflowRecovery({ boardId: h.board.id });
        await h.service.reconcileWorkflowEscalations({ boardId: h.board.id });
        await h.service.drainWorkflowQueue(h.board.id, {});
        for (let run of allRuns(h).filter(item => item.status === 'running' && item.id !== working)) {
          let others = [...tasks].filter(([id]) => !run.taskIds.includes(id));
          await h.finish(run.cardId, run.cardId === MAIN ? ending : NOTHING, 'completed', others);
        }
      }
    }
    await h.poll();
  }

  async function edit(h, name) {
    h.editRow('T-1', EDITS[name]);
    await h.settle();
  }

  let readClosing = (run, id) => run.childOutcomes.some(key => key.startsWith(`${id}:closed:`));

  for (let [first, second] of [['title', 'Input Context'], ['Input Context', 'title']]) {
    for (let [ending, text] of Object.entries(ENDINGS)) {
      it(`reads each edit once and wakes when the parts end, ${first} first, ${ending}`, async () => {
        let { h, id } = await begin();
        await execute(h, id);
        let working = h.runOf(id).id;
        let turns = h.turns(MAIN).length;
        for (let name of [first, second]) {
          await edit(h, name);
          await pass(h, 72, working, text);
          turns += 1;
          assert.equal(h.turns(MAIN).length, turns, `${name} is read once`);
          let turn = h.turns(MAIN).at(-1);
          assert.equal(turn.status, 'completed');
          assert.equal(turn.inputRevision, h.card().metadata.tracker.revision);
          assert.ok(h.pool.calls.some(call => call.prompt.includes(Object.values(EDITS[name])[0])));
          assert.equal(h.card().columnId, 'ready');
          assert.equal(h.sg.get(`workflowRuns/${working}`).status, 'running');
          assert.equal(asks(h), 0);
        }

        await h.finish(id, 'Built.\nWORKFLOW_RESULT: completed');
        for (let part of [id, 'routing', 'acceptance']) h.closeChild(part);
        await pass(h, 1, null, text);
        assert.equal(h.turns(MAIN).length, turns + 1, 'the end of the parts wakes the task');
        for (let part of [id, 'routing', 'acceptance']) assert.ok(readClosing(h.turns(MAIN).at(-1), part), part);
        await pass(h, 72, null, text);
        assert.ok(h.turns(MAIN).length <= turns + 2);
        assert.deepEqual(openQuestions(h).map(card => card.id), [MAIN]);
      });
    }
  }

  it('hears of a rejected part while others are open', async () => {
    let { h, id } = await begin();
    await execute(h, id);
    await edit(h, 'title');
    await pass(h, 24, h.runOf(id).id, ENDINGS['the parts go on']);
    let turns = h.turns(MAIN).length;
    await h.finish(id, 'Not possible.\nWORKFLOW_RESULT: completed');
    h.closeChild(id, { column: 'rejected', audit: null });
    await pass(h, 4, null, ENDINGS['the parts go on']);
    assert.ok(h.turns(MAIN).slice(turns).some(run => run.childOutcomes && readClosing(run, id)));
  });

  it('waits also for the work below a part that the earlier version closed at its own split', async () => {
    let { h, id } = await begin();
    await splitIntoSteps(h, id, ['draft', 'build']);
    await h.finish(id, 'Split.\nWORKFLOW_RESULT: needs_follow_up');
    await h.tick();
    h.patchCard(id, { executionChildren: undefined, returns: [] }, { columnId: 'done' });
    for (let part of ['routing', 'acceptance']) h.closeChild(part);
    await execute(h, 'draft');
    let turns = h.turns(MAIN).length;
    await edit(h, 'title');
    await pass(h, 72, h.runOf('draft').id, ENDINGS['the parts go on']);
    assert.equal(h.turns(MAIN).length, turns + 1);
    await h.finish('draft', 'Built.\nWORKFLOW_RESULT: completed');
    for (let part of ['draft', 'build']) h.closeChild(part);
    await pass(h, 1, null, ENDINGS['the parts go on']);
    assert.equal(h.turns(MAIN).length, turns + 2);
    assert.ok(readClosing(h.turns(MAIN).at(-1), id));
  });
});
