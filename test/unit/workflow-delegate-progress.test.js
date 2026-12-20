import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';

const DELEGATE_WAIT_MS = 600_000;
const CLOCK_START = 10_000_000;
const TASK_ID = '00000001-0000-4000-8000-000000000000';

// The delegate call waits for the whole run. Its keep-alive asks the runtime whether the run still shows activity, so
// a run that works on is not marked lost, and a run gone quiet past the limit is.
describe('the delegate wait keeps a progressing run and ends a quiet one (service)', () => {
  let tmpDir;
  let sg;
  let now;
  let idSeq;
  let service;
  let runtimeTasks;
  let delegations;

  function createProxy() {
    return {
      requestFromChild: async (server, _method, payload, timeout, options) => {
        if (server !== 'agent-pool') return { content: [{ type: 'text', text: 'ok' }] };
        if (payload?.name === 'list_tasks') {
          return { content: [{ type: 'text', text: JSON.stringify({ tasks: runtimeTasks }) }] };
        }
        if (payload?.name === 'delegate_task') {
          delegations.push({ timeout, options });
          return { content: [{ type: 'text', text: `Started task ${TASK_ID}` }] };
        }
        return { content: [{ type: 'text', text: 'ok' }] };
      },
      chatWsServer: { taskChatMap: new Map() },
    };
  }

  function makeReadyCard() {
    return service.createOrUpdateCard({
      title: `Card ${++idSeq}`,
      body: 'Schedulable work item.',
      columnId: 'ready',
      projectId: 'agent-portal',
      domain: 'backend',
      owner: 'orchestrator',
      assignedAgent: 'backend-engineer',
      resourceGroup: 'impl',
      acceptanceCriteria: ['Delegated and waited for'],
      actor: 'test',
    }).card;
  }

  function delegateCardAndWait(cardId) {
    service.enqueueWorkItem(service.ensureBoard(), service.getCard(cardId), {});
    return service.drainWorkflowQueue(service.ensureBoard().id, {});
  }

  function runOf(cardId) {
    return Object.values(sg.get('workflowRuns') ?? {}).find(run => run.cardId === cardId);
  }

  function keepAliveOfDelegation() {
    assert.equal(delegations.length, 1, 'one delegate_task call reaches the agent pool');
    let [{ timeout, options }] = delegations;
    assert.equal(timeout, DELEGATE_WAIT_MS);
    assert.equal(typeof options?.keepAlive, 'function');
    return options.keepAlive;
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-delegate-progress-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    now = CLOCK_START;
    idSeq = 0;
    runtimeTasks = [];
    delegations = [];
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => now++,
      makeId: prefix => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir,
      proxyManager: createProxy(),
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
    });
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('waits for the run while its own running task shows fresh activity', async () => {
    let card = makeReadyCard();
    await delegateCardAndWait(card.id);
    let keepAlive = keepAliveOfDelegation();
    runtimeTasks = [{ id: TASK_ID, status: 'running', workflowRunId: runOf(card.id).id, updatedAt: CLOCK_START - 1000 }];

    assert.equal(await keepAlive(), true);
  });

  it('ends the wait when the run task has been quiet past the limit', async () => {
    let card = makeReadyCard();
    await delegateCardAndWait(card.id);
    let keepAlive = keepAliveOfDelegation();
    runtimeTasks = [{ id: TASK_ID, status: 'running', workflowRunId: runOf(card.id).id, updatedAt: CLOCK_START - 3_600_000 }];

    assert.equal(await keepAlive(), false);
  });

  it('ends the wait when the run task is no longer running', async () => {
    let card = makeReadyCard();
    await delegateCardAndWait(card.id);
    let keepAlive = keepAliveOfDelegation();
    runtimeTasks = [{ id: TASK_ID, status: 'completed', workflowRunId: runOf(card.id).id, updatedAt: CLOCK_START - 1000 }];

    assert.equal(await keepAlive(), false);
  });

  it('ignores a fresh running task that belongs to another run', async () => {
    let card = makeReadyCard();
    await delegateCardAndWait(card.id);
    let keepAlive = keepAliveOfDelegation();
    runtimeTasks = [{ id: 'other-task', status: 'running', workflowRunId: 'run-other', updatedAt: CLOCK_START - 1000 }];

    assert.equal(await keepAlive(), false);
  });
});
