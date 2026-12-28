// A board with the checklist loop and one card, driven by the production reconcile tick and a stubbed Agent Pool.
import { after, afterEach, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createBoardHarness } from './orchestration-board.js';
import { initAuditRepository } from '../support/audit-repository.js';

export const CARD = 'loop';
export const DONE = 'WORKFLOW_RESULT: completed';

/** Registers the setup of the enclosing `describe` and returns the helpers of its tests. */
export function useChecklistBoard() {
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
    let dir = fs.realpathSync(harness.runOf(CARD).workingDir);
    assert.equal(dir, fs.realpathSync(path.join(harness.dir, 'repo')));
    let file = path.join(dir, name);
    fs.writeFileSync(file, name);
    return file;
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

  /** The card is with the orchestrator, and further passes start no executor run. */
  async function assertReturned(cause, executeRuns) {
    assert.equal(returnCause(), cause);
    for (let index = 0; index < 3; index++) await pass();
    assert.equal(runs('execute').length, executeRuns);
    assert.equal(harness.runOf(CARD).roleRouting.stage, 'orchestrate');
    assert.equal(card().metadata.checklist.continueAfter, null);
  }

  return {
    get harness() {
      return harness;
    },
    assertReturned,
    assigned,
    card,
    changeWork,
    openIds,
    pass,
    queued,
    returnCause,
    runs,
    setTask,
    settle,
    settleOnly,
    stop,
    async restart() {
      await harness.close();
      harness = createBoardHarness({
        dir: harness.dir,
        load: true,
      });
    },
  };
}
