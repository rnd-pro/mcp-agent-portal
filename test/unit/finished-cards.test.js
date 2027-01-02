import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { monitorEventLoopDelay } from 'node:perf_hooks';

import { OWNER_PAUSE_REASON } from '../../src/node/orchestration/card-pause.js';
import { archiveFinishedConversations } from '../../src/node/workspace-lifecycle/conversations.js';
import { readFinishTimes } from '../../src/node/workspace-lifecycle/finished-cards.js';
import { closeBoards, openBoard } from './fixtures/card-ordering-board.js';
import { bigBoardState, saveConversations } from './support/conversation-state.js';

const FINISHED = 500;

describe('the finish times of all cards', () => {
  afterEach(closeBoards);

  function open() {
    let harness = openBoard();
    for (let [id, parentCardId] of [['top', null], ['middle', 'top'], ['leaf', 'middle'], ['other', null]]) {
      harness.readyCard(id, {
        projectId: 'shop',
        ...(parentCardId ? { parentCardId } : {}),
      });
      place(harness, id, 'done');
    }
    return harness;
  }

  function place(harness, id, columnId, metadata = {}) {
    harness.patchCard(id, {
      columnId,
      lifecycle: 'idle',
    }, {
      enteredColumnAt: FINISHED,
      ...metadata,
    });
  }

  const question = {
    escalation: {
      kind: 'needs_human',
      detail: 'Which colour?',
    },
  };
  const cases = {
    'every card is done': [() => {}, FINISHED],
    'the card is rejected': [harness => place(harness, 'leaf', 'rejected'), FINISHED],
    'the card above was closed later': [harness => place(harness, 'top', 'done', {
      enteredColumnAt: FINISHED + 100,
    }), FINISHED + 100],
    'the card above was closed earlier': [harness => place(harness, 'top', 'done', {
      enteredColumnAt: FINISHED - 100,
    }), FINISHED],
    'the card above changed its column later and is open': [harness => place(harness, 'top', 'in-progress', {
      enteredColumnAt: FINISHED + 100,
    }), FINISHED + 100],
    'its own time is not valid and the card above was closed later': [(harness) => {
      place(harness, 'leaf', 'done', { enteredColumnAt: 0 });
      place(harness, 'top', 'done', { enteredColumnAt: FINISHED + 100 });
    }, null],
    'the time of the card above is not known': [harness => place(harness, 'top', 'done', {
      enteredColumnAt: null,
    }), FINISHED],
    'the card is open': [harness => place(harness, 'leaf', 'in-progress'), null],
    'the time is not in the past': [harness => place(harness, 'leaf', 'done', {
      enteredColumnAt: harness.clock.value + 1_000_000,
    }), null],
    'the owner paused the card above': [harness => harness.patchCard('middle', {
      blockers: [OWNER_PAUSE_REASON],
    }), null],
    'the root asks the owner': [harness => harness.patchCard('top', {}, question), null],
    'a run works on it': [(harness) => {
      harness.sg.commit([{
        op: 'set',
        path: 'workflowRuns/active',
        value: {
          id: 'active',
          cardId: 'leaf',
          status: 'running',
          taskIds: [],
        },
      }], 'test');
    }, null],
    'an open card depends on it': [(harness) => {
      harness.patchCard('other', {
        columnId: 'ready',
        dependsOn: ['leaf'],
      });
    }, null],
    'an open card depends on it through a finished one': [(harness) => {
      harness.patchCard('other', {
        dependsOn: ['leaf'],
      });
      harness.readyCard('last', {
        projectId: 'shop',
        dependsOn: ['other'],
      });
    }, null],
    'the copy of another card lies in its copy': [(harness) => {
      harness.patchCard('leaf', {}, {
        worktree: {
          path: `${harness.dir}/shop`,
          repoRoot: harness.dir,
        },
      });
      harness.patchCard('other', {}, {
        worktree: {
          path: `${harness.dir}/copy`,
          repoRoot: `${harness.dir}/shop`,
        },
      });
    }, null],
  };
  for (let [name, [change, expected]] of Object.entries(cases)) {
    it(`agree with the board when ${name}`, async () => {
      let harness = open();
      change(harness);
      let board = harness.service.resultsFolderOf('leaf').finishedAt('leaf+results');
      let finishedAt = await readFinishTimes(harness.sg, () => harness.clock.value);
      assert.equal(board, expected);
      assert.equal(finishedAt('leaf'), expected);
      assert.equal(finishedAt('never-there'), null);
    });
  }

  it('are known for a deleted card', async () => {
    let harness = open();
    harness.sg.commit([{
      op: 'set',
      path: 'workflowRuns/old',
      value: {
        id: 'old',
        cardId: 'gone',
        status: 'completed',
        taskIds: [],
        deletedCard: {
          deletedAt: 300,
        },
      },
    }], 'test');
    assert.equal((await readFinishTimes(harness.sg, () => harness.clock.value))('gone'), 300);
  });

  for (let [name, openCards] of [['all finished', 0], ['one open', 1]]) {
    it(`do not hold up the Portal with 2,000 cards, ${name}`, async (t) => {
      let { folders, sessions } = saveConversations(t, 20);
      let stateGraph = bigBoardState({
        cards: 2_000,
        openCards,
        sessions,
      });
      let delay = monitorEventLoopDelay({ resolution: 1 });
      await new Promise(resolve => setTimeout(resolve, 20));
      delay.enable();
      let start = performance.now();
      let { packed } = await archiveFinishedConversations({
        stateGraph,
        folders,
        refusal: async () => null,
      });
      let seconds = (performance.now() - start) / 1000;
      delay.disable();
      assert.equal(packed.length, sessions.length);
      let longest = delay.max / 1e6;
      t.diagnostic(`longest block ${longest.toFixed(1)} ms, ${seconds.toFixed(2)} s in all`);
      assert.ok(longest < 50, `the longest block was ${longest.toFixed(1)} ms`);
    });
  }
});
