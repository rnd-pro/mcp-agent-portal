// Rows whose work must wait: what MAIN is told before its first turn, and what the row shows while it waits.
import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createTrackerHarness, useMainCoordinator } from './fixtures/tracker-main-board.js';
import { agentPrincipal } from '../../src/node/server/principal.js';

const AGENT = {
  principal: agentPrincipal({
    slug: 'orchestrator',
  }),
};
const HOLD = 'Queued behind the base layer. Release after it is accepted.';
const ACTIVATION = 'Await explicit owner activation.';
const OWNER_LINE = 'Stage text the owner wrote before the claim: ';

// Four patterns: a prerequisite of another agent, an independent task, a task depending on it, an activation-only task.
const ROWS = [
  {
    'id': 'T-1',
    'title': 'Base layer',
    'assignee': 'w2',
    'status': 'Paused',
    'Task #': '1',
  },
  {
    'id': 'T-2',
    'title': 'Group',
    'Task #': '2',
    'stage': HOLD,
    'related': 'T-1, #3',
  },
  {
    'id': 'T-3',
    'title': 'Audit',
    'Task #': '3',
  },
  {
    'id': 'T-4',
    'title': 'Draft',
    'Task #': '4',
    'related': 'T-3',
    'context': 'Depends on the audit.',
  },
  {
    'id': 'T-5',
    'title': 'Presentation',
    'Task #': '5',
    'stage': ACTIVATION,
  },
];

let harnesses = [];

afterEach(async () => {
  let open = harnesses;
  harnesses = [];
  for (let harness of open) {
    await harness.close();
    harness.remove();
  }
});

function open(options = {}) {
  let harness = createTrackerHarness({
    rows: ROWS,
    stageField: 'stage',
    contextFields: [
      'context',
      'stage',
    ],
    ...options,
  });
  harnesses.push(harness);
  useMainCoordinator(harness, 'shop');
  return {
    ...harness,
    card: number => harness.service.getCard(`tracker-t-${number}`),
    promptOf: number => harness.pool.calls.find(call => call.prompt.includes(`tracker-t-${number}`))?.prompt ?? '',
    async tick() {
      await harness.service.reconcileWorkflowEscalations({ boardId: harness.board.id });
      await harness.service.drainWorkflowQueue(harness.board.id, {});
    },
  };
}

function ownerStageOn(harness, number) {
  return harness.card(number).body.split('\n').find(line => line.startsWith(OWNER_LINE))?.slice(OWNER_LINE.length) ?? null;
}

describe('start conditions of tracker rows', () => {
  it('states the hold, the task number and the related tasks in the first prompt of MAIN', async () => {
    let harness = open();
    await harness.poll();
    let { prompt, system_prompt: standing } = harness.pool.calls[0];
    assert.ok(prompt.includes(OWNER_LINE + HOLD), prompt);
    assert.match(prompt, /Tracker task number: 2/);
    assert.match(prompt, /Related tasks: T-1, #3/);
    assert.doesNotMatch(prompt, /stage: Claimed/);
    assert.match(standing, /State the decision: start, wait or ask/);
    assert.match(standing, /^Wait: .*open on the board and not paused, wait for it first, also when that task waits for the owner, another prerequisite needs a question or this task still needs acceptance or activation\./m);
    assert.match(standing, /^Wait: .*Do not ask the owner to confirm a documented dependency\./m);
    assert.match(standing, /^Ask: when no prerequisite is open on the board, .*not on the board, is paused, was cancelled .*all prerequisites are done and the owner must still accept or activate/m);
    assert.match(standing, /^Ask: .*Never wait silently for a paused task\./m);
    assert.match(standing, /A finished prerequisite is not owner acceptance or activation\./);
    assert.match(harness.card(4).body, /Related tasks: T-3 \(cards on this board: tracker-t-3\)/);
    assert.equal(ownerStageOn(harness, 5), ACTIVATION);
    assert.equal(ownerStageOn(harness, 3), null);
    assert.equal(harness.row('T-1').claim, '');
  });

  it('gives the start conditions to MAIN only, not to the project card', async () => {
    let harness = open({
      rows: [ROWS[2]],
    });
    await harness.poll();
    await harness.service.decomposeWorkItem({
      cardId: 'tracker-t-3',
      childColumnId: 'ready',
      childItems: [
        {
          id: 'kid',
          title: 'Audit the shop',
          projectId: 'shop',
          owner: 'orchestrator',
          acceptanceCriteria: ['Done'],
        },
      ],
    }, AGENT);
    await harness.finish('tracker-t-3', 'WAIT_FOR: kid | the child\nWORKFLOW_RESULT: completed');
    await harness.tick();
    let kidCall = harness.pool.calls.at(-1);
    assert.equal(harness.runOf('kid').status, 'running');
    assert.doesNotMatch(`${kidCall.system_prompt}\n${kidCall.prompt}`, /State the decision: start, wait or ask/);
  });

  it('keeps the owner stage text through progress, a revision and a restart, and never takes the queue text for it', async () => {
    let rows = [ROWS[4]];
    let harness = open({ rows });
    await harness.poll();
    assert.equal(harness.row('T-5').stage, 'Claimed');
    await harness.poll();
    assert.notEqual(harness.row('T-5').stage, ACTIVATION);
    await harness.finish('tracker-t-5', 'ESCALATION_DETAIL: Activate it?\nWORKFLOW_RESULT: needs_human');
    await harness.tick();
    await harness.poll();
    harness.editRow('T-5', { description: 'New text' });
    await harness.settle();
    assert.match(harness.card(5).body, /New text/);
    assert.equal(ownerStageOn(harness, 5), ACTIVATION);

    await harness.close();
    harnesses = [];
    let restarted = open({
      rows,
      dir: harness.dir,
    });
    restarted.editRow('T-5', { description: 'Newer text' });
    await restarted.settle();
    assert.match(restarted.card(5).body, /Newer text/);
    assert.equal(ownerStageOn(restarted, 5), ACTIVATION);

    // Released with the queue's text on the row, then claimed again.
    restarted.editRow('T-5', { assignee: 'w2' });
    await restarted.poll();
    assert.equal(restarted.row('T-5').stage, 'Released');
    restarted.editRow('T-5', {
      assignee: 'w1',
      status: 'Ready',
      description: 'Newest text',
    });
    await restarted.poll();
    assert.match(restarted.card(5).body, /Newest text/);
    assert.equal(ownerStageOn(restarted, 5), ACTIVATION);

    // New text of the owner replaces it.
    restarted.editRow('T-5', { assignee: 'w2' });
    await restarted.poll();
    restarted.editRow('T-5', {
      assignee: 'w1',
      status: 'Ready',
      description: 'Last text',
      stage: 'Activated by the owner.',
    });
    await restarted.poll();
    assert.equal(ownerStageOn(restarted, 5), 'Activated by the owner.');
  });

  it('takes a claim interrupted before the dispatch with the owner text, not with "Claimed"', async () => {
    let held = false;
    let harness = open({
      rows: [ROWS[4]],
      queueOptions: {
        startsHeld: () => held,
      },
    });
    held = true;
    await harness.poll();
    assert.equal(harness.pool.calls.length, 0);
    await harness.close();
    harnesses = [];
    let restarted = open({
      rows: [],
      dir: harness.dir,
    });
    await restarted.poll();
    assert.equal(ownerStageOn(restarted, 5), ACTIVATION);
  });

  it('does not call a text of an earlier run elsewhere the text of the owner', async () => {
    let harness = open({
      rows: [
        {
          ...ROWS[2],
          stage: 'Execute: API',
          claim: 'w2 #0123456789abcdef until 1970-01-01T00:00:01.000Z',
        },
        {
          ...ROWS[3],
          stage: 'Released',
        },
      ],
    });
    await harness.poll();
    assert.equal(ownerStageOn(harness, 4), null);
    assert.equal(ownerStageOn(harness, 3), null, harness.row('T-3').claim);
  });

  it('applies a dependency linked in the turn when the turn ends, names it, and wakes only the dependent', async () => {
    let harness = open();
    await harness.poll();
    let answers = {
      2: 'ESCALATION_DETAIL: The base layer is not on the board.\nWORKFLOW_RESULT: needs_human',
      3: 'ESCALATION_DETAIL: Which scope?\nWORKFLOW_RESULT: needs_human',
      4: 'Waits for the audit.\nWORKFLOW_RESULT: needs_follow_up',
      5: 'ESCALATION_DETAIL: Explicit activation is missing.\nWORKFLOW_RESULT: needs_human',
    };
    for (let number of [2, 3, 4, 5]) {
      if (harness.runOf(`tracker-t-${number}`)?.status !== 'running') await harness.tick();
      if (number === 4) {
        let linked = harness.service.linkDependency({
          cardId: 'tracker-t-4',
          dependsOn: [
            {
              cardId: 'tracker-t-3',
            },
          ],
        }, AGENT);
        assert.equal(linked.ok, true);
      }
      await harness.finish(`tracker-t-${number}`, answers[number]);
      if (number === 4) assert.equal(harness.card(4).lifecycle, 'blocked');
    }
    await harness.tick();
    await harness.poll();
    assert.equal(harness.row('T-4').stage,
      'Waiting: dependency on #3. Board resumes Tasks on upstream release.');
    assert.equal(harness.row('T-4').status, 'In progress');
    for (let id of ['T-2', 'T-5']) assert.equal(harness.row(id).status, 'Waiting for user', id);
    assert.match(harness.row('T-2').notification, /The base layer is not on the board/);
    assert.match(harness.row('T-5').notification, /Explicit activation is missing/);

    let calls = harness.pool.calls.length;
    harness.moveCard('tracker-t-3', 'done');
    await harness.tick();
    await harness.poll();
    assert.equal(harness.pool.calls.length, calls + 1);
    assert.equal(harness.runOf('tracker-t-4').status, 'running');
    assert.equal(harness.row('T-5').status, 'Waiting for user');
    assert.equal(harness.card(4).metadata.orchestratorBlock, undefined);
  });

  it('waits for a prerequisite that asks the owner, and asks for the activation only after it is done', async () => {
    let harness = open({
      rows: [
        ROWS[2],
        {
          ...ROWS[3],
          stage: ACTIVATION,
        },
      ],
    });
    await harness.poll();
    await harness.finish('tracker-t-3', 'ESCALATION_DETAIL: Which scope?\nWORKFLOW_RESULT: needs_human');
    if (harness.runOf('tracker-t-4')?.status !== 'running') await harness.tick();
    await harness.finish('tracker-t-4', 'WAIT_FOR: tracker-t-3 | the audit comes first\nWORKFLOW_RESULT: completed');
    let calls = harness.pool.calls.length;
    await harness.tick();
    await harness.poll();
    assert.equal(harness.pool.calls.length, calls);
    assert.equal(harness.card(4).lifecycle, 'blocked');
    assert.equal(harness.row('T-3').status, 'Waiting for user');
    assert.equal(harness.row('T-4').status, 'In progress');
    assert.equal(harness.row('T-4').stage,
      'Waiting: dependency on #3 — the audit comes first. Board resumes Tasks on upstream release.');

    harness.moveCard('tracker-t-3', 'done');
    await harness.tick();
    assert.equal(harness.pool.calls.length, calls + 1);
    assert.equal(harness.runOf('tracker-t-4').status, 'running');
    await harness.finish('tracker-t-4', 'ESCALATION_DETAIL: Activate the draft?\nWORKFLOW_RESULT: needs_human');
    await harness.tick();
    await harness.poll();
    assert.equal(harness.row('T-4').status, 'Waiting for user');
    assert.match(harness.row('T-4').notification, /Activate the draft/);
  });

  it('links the open task MAIN waits for, and not its own child or a finished task', async () => {
    let harness = open({
      rows: [ROWS[2], ROWS[3], ROWS[4]],
    });
    await harness.poll();
    await harness.service.decomposeWorkItem({
      cardId: 'tracker-t-3',
      childColumnId: 'ready',
      childItems: [
        {
          id: 'kid',
          title: 'Audit the shop',
          projectId: 'shop',
          owner: 'orchestrator',
          acceptanceCriteria: ['Done'],
        },
      ],
    }, AGENT);
    await harness.finish('tracker-t-3', 'WAIT_FOR: kid | the child\nWORKFLOW_RESULT: completed');
    assert.deepEqual(harness.card(3).dependsOn, []);
    if (harness.runOf('tracker-t-4')?.status !== 'running') await harness.tick();
    await harness.finish('tracker-t-4', 'WAIT_FOR: tracker-t-3, tracker-t-99 | the audit comes first\nWORKFLOW_RESULT: completed');
    assert.deepEqual(harness.card(4).dependsOn.map(dep => dep.cardId), ['tracker-t-3']);
    assert.equal(harness.card(4).lifecycle, 'blocked');
    harness.moveCard('tracker-t-3', 'done');
    if (harness.runOf('tracker-t-5')?.status !== 'running') await harness.tick();
    await harness.finish('tracker-t-5', 'WAIT_FOR: tracker-t-3 | done already\nWORKFLOW_RESULT: completed');
    assert.deepEqual(harness.card(5).dependsOn, []);
  });
});
