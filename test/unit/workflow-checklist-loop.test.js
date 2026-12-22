import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  CONTINUATION_MESSAGE,
  assignChecklist,
  checklistReport,
  normalizeChecklistLoop,
} from '../../src/iso/workflow-checklist.js';
import { createBoardHarness } from './fixtures/orchestration-board.js';
import { initAuditRepository } from './support/audit-repository.js';

const CARD = 'loop';
const DONE = 'WORKFLOW_RESULT: completed';

describe('checklist lines', () => {
  it('reads the items of a plan and keeps explicit ids', () => {
    let checklist = assignChecklist('Plan\n- [ ] C2: second\n- [ ] first\n- [x] old\n- plain', {
      planRunId: 'r1',
      scope: 's',
      revision: null,
      at: 1,
    });
    assert.deepEqual(checklist.items.map(item => [item.id, item.text]), [['C2', 'second'], ['C3', 'first']]);
    assert.equal(assignChecklist('No items.', {
      planRunId: 'r1',
      scope: 's',
      revision: null,
      at: 1,
    }), null);
  });

  it('reads status lines, the last one per item, and ignores an echoed template or a line without evidence', () => {
    assert.deepEqual(checklistReport([
      'ITEM C1: TRIED - port busy',
      '- **ITEM C1: DONE** - `npm test` passes',
      'ITEM C2: DONE - <evidence: command and result, or file>',
      'ITEM C3: DONE',
      'ITEM NEW: FAIL - focus ring',
    ].join('\n')).map(line => [line.id, line.status, line.note]), [
      ['C1', 'DONE', '`npm test` passes'],
      ['NEW', 'FAIL', 'focus ring'],
    ]);
  });

  it('is off unless enabled is exactly true, and null removes a limit', () => {
    assert.equal(normalizeChecklistLoop(undefined), null);
    assert.equal(normalizeChecklistLoop({ enabled: 'true' }), null);
    assert.equal(normalizeChecklistLoop({
      enabled: true,
      maxTokens: null,
    }).maxTokens, null);
  });
});

describe('checklist loop on the board', () => {
  let configDir;
  let previousConfigPath;
  let harness;

  before(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'checklist-loop-config-'));
    previousConfigPath = process.env.PORTAL_CONFIG_PATH;
    process.env.PORTAL_CONFIG_PATH = path.join(configDir, 'agent-portal.json');
  });

  after(() => {
    if (previousConfigPath === undefined) delete process.env.PORTAL_CONFIG_PATH;
    else process.env.PORTAL_CONFIG_PATH = previousConfigPath;
    fs.rmSync(configDir, {
      recursive: true,
      force: true,
    });
  });

  afterEach(async () => {
    await harness.close();
    harness.remove();
  });

  let card = () => harness.service.getCard(CARD);
  let runs = stage => Object.values(harness.sg.get('workflowRuns')).filter(run => run.roleRouting?.stage === stage);
  let openIds = () => card().metadata.checklist.items.filter(item => !item.claimed).map(item => item.id);
  let queued = () => Object.values(harness.sg.get('workflowQueueEntries') ?? {}).filter(entry => entry.cardId === CARD);
  let returnCause = () => card().metadata.orchestratorReturns?.cause ?? null;

  /** The production reconcile tick: settle runs, continue cards, wake orchestrators and admit the queue. */
  let pass = () => harness.service.reconcileTick.tickOnce();

  function setTask(id, status, text) {
    harness.sg.merge(`tasks/${id}`, {
      id,
      status,
      updatedAt: harness.clock.value,
      completedAt: harness.clock.value,
      events: [
        {
          text,
        },
      ],
    }, 'test');
  }

  function settle(text, task = {}) {
    let run = harness.runOf(CARD);
    assert.equal(run.status, 'running', 'a run is active');
    harness.requestFixtureStage(run, text);
    for (let id of run.taskIds) {
      setTask(id, 'completed', text);
      harness.sg.merge(`tasks/${id}`, task, 'test');
    }
  }

  /** A pass that settles the run but admits nothing yet, the gap in which a restart or a pause can fall. */
  let settleOnly = () => harness.service.reconcileWorkflowRuntimeTasks(
    { boardId: harness.board.id },
    new Map(Object.entries(harness.sg.get('tasks'))),
  );

  async function stop(text, task) {
    settle(text, task);
    await pass();
  }

  function changeWork(name) {
    fs.writeFileSync(path.join(card().metadata.worktree.path, name), name);
  }

  /** The board after an orchestrator turn assigned the items; the executor runs in `session-loop`. */
  async function assigned(items, settings = {}) {
    harness = createBoardHarness();
    let repo = initAuditRepository(path.join(harness.dir, 'repo'));
    if (settings) {
      harness.service.updateWorkflowBoard({
        patch: {
          automation: {
            checklistLoop: {
              enabled: true,
              ...settings,
            },
          },
        },
        actor: 'test',
        reason: 'test',
      });
    }
    harness.readyCard(CARD, { cwd: repo });
    await harness.service.orchestrateWorkItem({
      cardId: CARD,
      force: true,
    });
    await stop(`Do the work.\n${items.map((text, index) => `- [ ] C${index + 1}: ${text}`).join('\n')}\nNEXT_STAGE: execute`);
    assert.equal(harness.runOf(CARD).roleRouting.stage, 'execute');
    harness.sg.updateChatSession(card().entityRefs.chatId, 'session-loop');
  }

  it('resumes the same session with the exact message and only the remaining items', async () => {
    await assigned(['settings page', 'chat page', 'board page']);
    await stop(`Settings work.\nITEM C1: DONE - measured, 12 ms\n${DONE}`);
    let call = harness.pool.calls.at(-1);
    assert.equal(CONTINUATION_MESSAGE, 'Task resumed automatically because not all assigned checklist items are complete. '
      + 'Continue with the remaining items:');
    assert.ok(call.prompt.startsWith(`${CONTINUATION_MESSAGE}\n- [ ] C2: chat page\n- [ ] C3: board page\n\nEnd your final answer`));
    assert.match(call.prompt, /^ITEM C2: DONE - <evidence/m, 'the report format is repeated');
    assert.doesNotMatch(call.prompt, /settings page/);
    assert.equal(call.session_id, 'session-loop');
    assert.ok(call.fallback_prompt.includes(`${CONTINUATION_MESSAGE}\n- [ ] C2: chat page`), 'a lost session gets the message too');
    assert.equal(runs('orchestrate').length, 1);
    assert.equal(runs('execute').length, 2);
  });

  it('makes ten productive continuations without an orchestrator run and on one model, then hands off to the audit', async () => {
    let items = Array.from({ length: 11 }, (_, index) => `page ${index + 1}`);
    await assigned(items);
    for (let index = 1; index <= 10; index++) {
      await stop(`ITEM C${index}: DONE - page ${index} measured\n${DONE}`);
      assert.equal(runs('execute').length, index + 1);
      assert.equal(harness.pool.calls.at(-1).session_id, 'session-loop');
    }
    assert.equal(runs('orchestrate').length, 1);
    assert.equal(new Set(harness.pool.calls.slice(1).map(call => call.route?.model ?? call.model)).size, 1);
    await stop(`ITEM C11: DONE - page 11 measured\n${DONE}`);
    await pass();
    let run = harness.runOf(CARD);
    assert.equal(run.roleRouting.stage, 'audit');
    assert.equal(card().columnId, 'quality-audit', 'marks alone do not finish the card');
    assert.match(harness.pool.calls.at(-1).prompt, /Treat them as unverified:\n- C1: page 1\n {2}Claimed: page 1 measured/);
    assert.notEqual(harness.pool.calls.at(-1).session_id, 'session-loop', 'the audit does not run in the executor session');
    assert.equal(runs('orchestrate').length, 1);
  });

  it('counts a new work version as progress without any mark, and one already seen as none', async () => {
    await assigned(['large refactoring'], { itemAttempts: 99 });
    for (let index = 1; index <= 6; index++) {
      changeWork(`file-${index}`);
      await stop(`Part ${index}.\nITEM C1: TRIED - part ${index} of many\n${DONE}`);
      assert.equal(runs('execute').length, index + 1);
      assert.equal(card().metadata.checklist.idleRounds, 0);
    }
    fs.rmSync(path.join(card().metadata.worktree.path, 'file-6'));
    await stop(`Reverted.\nITEM C1: TRIED - reverted\n${DONE}`);
    assert.equal(card().metadata.checklist.idleRounds, 1, 'back to version five is no progress');
    assert.equal(runs('orchestrate').length, 1);
  });

  it('starts one run per continuation across repeated passes, parallel passes and a late duplicate completion', async () => {
    await assigned(['one', 'two']);
    let first = harness.runOf(CARD);
    settle(`ITEM C1: DONE - ok\n${DONE}`);
    await Promise.all([pass(), pass(), pass()]);
    for (let index = 0; index < 5; index++) await pass();
    assert.equal(runs('execute').length, 2);
    // The completion of the first run arrives again, with another text, while the second run works.
    for (let id of first.taskIds) setTask(id, 'completed', `ITEM C2: DONE - late\n${DONE}`);
    await pass();
    assert.deepEqual(openIds(), ['C2']);
    assert.equal(runs('execute').length, 2);
    assert.equal(queued().length, 0);
  });

  for (let moment of ['queued', 'before the queue entry']) {
    it(`continues once after a restart, ${moment}`, async () => {
      await assigned(['one', 'two']);
      settle(`ITEM C1: DONE - ok\n${DONE}`);
      await settleOnly();
      assert.equal(queued().length, 1);
      if (moment !== 'queued') {
        for (let key of Object.keys(harness.sg.get('workflowQueueEntries'))) harness.sg.del(`workflowQueueEntries/${key}`);
        assert.equal(queued().length, 0);
      }
      await harness.close();
      harness = createBoardHarness({
        dir: harness.dir,
        load: true,
      });
      for (let index = 0; index < 3; index++) await pass();
      assert.equal(runs('execute').length, 2);
      assert.equal(runs('orchestrate').length, 1);
      assert.ok(harness.pool.calls[0].prompt.startsWith(CONTINUATION_MESSAGE));
      assert.equal(harness.pool.calls.length, 1);
    });
  }

  it('reopens only the items a failed audit names, adds its new finding and resumes the executor', async () => {
    await assigned(['one', 'two']);
    await stop(`ITEM C1: DONE - a\nITEM C2: DONE - b\n${DONE}`);
    await pass();
    assert.equal(harness.runOf(CARD).roleRouting.stage, 'audit');
    await stop('ITEM C2: FAIL - light mode is broken\nITEM NEW: FAIL - no focus ring\nCOMPLETION_PROOF: FAIL');
    await pass();
    assert.deepEqual(openIds(), ['C2', 'C3']);
    let call = harness.pool.calls.at(-1);
    assert.equal(harness.runOf(CARD).roleRouting.stage, 'execute');
    assert.equal(call.session_id, 'session-loop');
    assert.ok(call.prompt.startsWith(`${CONTINUATION_MESSAGE}\n- [ ] C2: two\n`
      + '  Rejected by the audit: light mode is broken\n- [ ] C3: no focus ring\n'));
    assert.equal(runs('orchestrate').length, 1);
    await stop(`ITEM C2: DONE - b\nITEM C3: DONE - ring visible\n${DONE}`);
    assert.deepEqual(openIds(), ['C2'], 'the rejected evidence does not count again');
  });

  it('does not accept a PASS that names a failed item', async () => {
    await assigned(['one']);
    await stop(`ITEM C1: DONE - a\n${DONE}`);
    await pass();
    await stop('ITEM C1: FAIL - not covered\nCOMPLETION_PROOF: PASS');
    await pass();
    assert.equal(harness.runOf(CARD).roleRouting.stage, 'execute');
    assert.deepEqual(openIds(), ['C1']);
  });

  it('gives a second rejection of one item to the orchestrator', async () => {
    await assigned(['one']);
    for (let evidence of ['a', 'b']) {
      await stop(`ITEM C1: DONE - ${evidence}\n${DONE}`);
      await pass();
      assert.equal(harness.runOf(CARD).roleRouting.stage, 'audit');
      await stop('ITEM C1: FAIL - wrong\nCOMPLETION_PROOF: FAIL');
      await pass();
    }
    assert.equal(runs('execute').length, 2);
    assert.equal(runs('audit').length, 2);
    assert.equal(card().metadata.escalation.kind, 'rework');
  });

  it('gives an audit failure that names no item to the orchestrator', async () => {
    await assigned(['one']);
    await stop(`ITEM C1: DONE - a\n${DONE}`);
    await pass();
    await stop('Something is wrong.\nCOMPLETION_PROOF: FAIL');
    await pass();
    assert.equal(runs('execute').length, 1);
    assert.equal(harness.runOf(CARD).roleRouting.stage, 'orchestrate');
  });

  /** The card is with the orchestrator, and further passes start no executor run. */
  async function assertReturned(cause, executeRuns) {
    assert.equal(returnCause(), cause);
    for (let index = 0; index < 3; index++) await pass();
    assert.equal(runs('execute').length, executeRuns);
    assert.equal(harness.runOf(CARD).roleRouting.stage, 'orchestrate');
    assert.equal(card().metadata.checklist.continueAfter, null);
  }

  it('returns a stated blocker with its cause at once', async () => {
    await assigned(['one', 'two']);
    await stop(`ITEM C1: DONE - ok\nITEM C2: BLOCKED - environment: port 4173 is taken\n${DONE}`);
    await assertReturned('checklist_blocked', 1);
    assert.match(card().metadata.escalation.lastEscalation.detail, /C2: environment: port 4173 is taken/);
  });

  it('tells an executor that stops early from one that cannot solve an item', async () => {
    await assigned(['one']);
    await stop(`I will go on with the next step.\n${DONE}`);
    assert.equal(runs('execute').length, 2, 'a premature stop is resumed');
    await stop(`Next I will look at the page.\n${DONE}`);
    await stop(`Still planning.\n${DONE}`);
    await assertReturned('checklist_stopped_early', 3);
  });

  it('returns after the configured rounds with attempts but no progress', async () => {
    await assigned(['one', 'two'], { noProgressRounds: 3 });
    changeWork('start');
    await stop(`ITEM C1: DONE - ok\n${DONE}`);
    await stop(`ITEM C2: TRIED - timeout\n${DONE}`);
    await stop(`No report.\n${DONE}`);
    assert.equal(runs('execute').length, 4);
    await stop(`ITEM C2: TRIED - timeout again\n${DONE}`);
    await assertReturned('checklist_no_progress', 4);
  });

  it('returns an item that failed repeatedly although files keep changing', async () => {
    await assigned(['one']);
    for (let index = 1; index <= 3; index++) {
      changeWork(`try-${index}`);
      await stop(`ITEM C1: TRIED - variant ${index} fails\n${DONE}`);
    }
    await assertReturned('checklist_cannot_solve', 3);
    assert.match(card().metadata.escalation.lastEscalation.detail, /C1: one \(tried 3x, last: variant 3 fails\)/);
  });

  for (let [name, settings, usage] of [
    ['tokens', { maxTokens: 1_000 }, { tokens: 600 }],
    ['cost', { maxCostUsd: 1 }, { cost: 0.6 }],
  ]) {
    it(`returns when the ${name} budget is used up, although the rounds are productive`, async () => {
      await assigned(['one', 'two', 'three'], settings);
      await stop(`ITEM C1: DONE - ok\n${DONE}`, usage);
      assert.equal(runs('execute').length, 2);
      await stop(`ITEM C2: DONE - ok\n${DONE}`, usage);
      await assertReturned('checklist_budget', 2);
    });
  }

  it('does not continue a paused card and continues it once after the resume', async () => {
    await assigned(['one', 'two']);
    settle(`ITEM C1: DONE - ok\n${DONE}`);
    await settleOnly();
    await harness.service.controlWorkItem({
      cardId: CARD,
      action: 'pause',
    });
    for (let index = 0; index < 3; index++) await pass();
    assert.equal(runs('execute').length, 1);
    await harness.service.resumeWorkItem({ cardId: CARD });
    for (let index = 0; index < 3; index++) await pass();
    assert.equal(runs('execute').length, 2);
  });

  it('leaves a safety stop on an unauthorized model to the orchestrator', async () => {
    await assigned(['one', 'two']);
    settle(`ITEM C1: DONE - ok\n${DONE}`, {
      status: 'error',
      error: 'not authorized',
      routeCheck: {
        checked: true,
        requested: 'model-a',
        actual: ['model-b'],
        deviations: [],
        unauthorized: ['model-b'],
        action: 'stop',
      },
    });
    for (let index = 0; index < 3; index++) await pass();
    assert.equal(returnCause(), 'route_stopped');
    assert.equal(runs('execute').length, 1);
    assert.deepEqual(openIds(), ['C1', 'C2'], 'marks of a stopped run do not count');
  });

  it('does not continue a cancelled run', async () => {
    await assigned(['one', 'two']);
    await harness.service.controlWorkItem({
      cardId: CARD,
      action: 'cancel',
    });
    for (let id of harness.runOf(CARD).taskIds) setTask(id, 'cancelled', `ITEM C1: DONE - ok\n${DONE}`);
    for (let index = 0; index < 3; index++) await pass();
    assert.equal(runs('execute').length, 1);
    assert.equal(card().metadata.checklist.continueAfter, null);
  });

  it('withdraws a queued continuation when the owner cancels between two runs', async () => {
    await assigned(['one', 'two']);
    settle(`ITEM C1: DONE - ok\n${DONE}`);
    await settleOnly();
    assert.equal(queued().length, 1);
    await harness.service.controlWorkItem({
      cardId: CARD,
      action: 'cancel',
    });
    for (let index = 0; index < 3; index++) await pass();
    assert.equal(runs('execute').length, 1);
    assert.equal(queued().length, 0);
  });

  it('lets an owner reply reach the orchestrator before any continuation', async () => {
    await assigned(['one', 'two']);
    harness.service.replyToCard({
      cardId: CARD,
      body: 'Do the second item differently.',
      actor: 'human',
    });
    await stop(`ITEM C1: DONE - ok\n${DONE}`);
    await pass();
    assert.equal(runs('execute').length, 1);
    assert.equal(harness.runOf(CARD).roleRouting.stage, 'orchestrate');
  });

  it('keeps the old behaviour while the switch is off', async () => {
    await assigned(['one', 'two'], null);
    assert.equal(card().metadata.checklist, undefined);
    assert.doesNotMatch(harness.pool.calls.map(call => call.prompt).join('\n'), /Checklist: write|ITEM C1/);
    await stop(`ITEM C1: DONE - ok\n${DONE}`);
    await pass();
    assert.equal(runs('execute').length, 1);
    assert.equal(harness.runOf(CARD).roleRouting.stage, 'orchestrate', 'every stop goes to the orchestrator');
  });
});
