import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { restoreConversation } from '../../packages/agent-pool-mcp/src/runner/conversation-archive.js';
import { prepareDelegateTaskCall } from '../../src/node/proxy/chat-delegate-routing.js';
import { archiveFinishedConversations } from '../../src/node/workspace-lifecycle/conversations.js';
import { createBoardHarness } from './fixtures/orchestration-board.js';

const FIRST = '5f607182-0000-4000-8000-000000000001';
const NEXT = '5f607182-0000-4000-8000-000000000002';
const DAY_MS = 86_400_000;
const PAUSE = 'Paused by the owner.';

// The board chooses the session of each start here, and the pass must have left exactly that one in its place.
describe('a conversation the board can go on with', () => {
  let harness;
  let folders;

  beforeEach(() => {
    harness = createBoardHarness();
    folders = {
      projects: path.join(harness.dir, 'projects'),
      archive: path.join(harness.dir, 'archive'),
    };
    let { requestFromChild } = harness.pool.proxy;
    harness.pool.proxy.requestFromChild = async (server, method, payload) => (payload?.name === 'suspend_task' ? {
      content: [{
        type: 'text',
        text: JSON.stringify({
          ok: true,
          taskId: payload.arguments.task_id,
          requested: payload.arguments.release !== true,
        }),
      }],
    } : requestFromChild(server, method, payload));
  });

  afterEach(async () => {
    await harness.close();
    harness.remove();
  });

  const fileOf = sessionId => path.join(folders.projects, '-tmp-shop', `${sessionId}.jsonl`);

  // The CLI reports a session of the run, and its last line is a day old.
  function talk(run, sessionId) {
    harness.sg.merge(`workflowRuns/${run.id}`, { taskIds: [...run.taskIds, sessionId] }, 'test');
    harness.sg.updateChatSession(run.sessionChatId, sessionId);
    fs.mkdirSync(path.dirname(fileOf(sessionId)), { recursive: true });
    fs.writeFileSync(fileOf(sessionId), `{"session":"${sessionId}"}\n`);
    let time = new Date(Date.now() - DAY_MS);
    fs.utimesSync(fileOf(sessionId), time, time);
  }

  function end(run) {
    harness.sg.updateChatTask(run.sessionChatId, null);
    harness.sg.merge(`workflowRuns/${run.id}`, { status: 'completed' }, 'test');
    for (let id of run.taskIds) if (harness.sg.get(`tasks/${id}`)) harness.sg.merge(`tasks/${id}`, { status: 'done' }, 'test');
  }

  async function pass() {
    let { packed, failed } = await archiveFinishedConversations({
      stateGraph: harness.sg,
      folders,
      refusal: async () => null,
    });
    assert.deepEqual(failed, []);
    return packed;
  }

  async function assertKept(when) {
    assert.deepEqual(await pass(), [], when);
  }

  function assertResumed(call, sessionId) {
    assert.equal(call.session_id, sessionId);
    assert.equal(fs.existsSync(fileOf(call.session_id)), true);
  }

  async function executing(cardId) {
    harness.readyCard(cardId);
    await harness.service.orchestrateWorkItem({
      cardId,
      force: true,
    });
    await harness.finish(cardId, 'Plan: do the work.\nNEXT_STAGE: execute');
    await harness.service.drainWorkflowQueue(harness.board.id, {});
    let run = harness.runOf(cardId);
    assert.equal(run.routing.stage, 'execute');
    talk(run, FIRST);
    return harness.runOf(cardId);
  }

  function sendToRework(cardId, run) {
    end(run);
    harness.sg.merge(`workflowCards/${cardId}`, {
      lifecycle: 'idle',
      metadata: {
        ...harness.service.getCard(cardId).metadata,
        escalation: {
          lastEscalation: {
            kind: 'rework',
            detail: 'The empty state is missing.',
          },
        },
      },
    }, 'test');
    harness.service.enqueueWorkItem(harness.board, harness.service.getCard(cardId), {});
  }

  it('stays for the rework of an open card, also while that waits for capacity, and goes once the card has a later one', async () => {
    let run = await executing('work');
    await assertKept('while it runs');
    sendToRework('work', run);
    await assertKept('while the rework is queued');
    await harness.service.drainWorkflowQueue(harness.board.id, {});
    assertResumed(harness.pool.calls.at(-1), FIRST);

    talk(harness.runOf('work'), NEXT);
    end(harness.runOf('work'));
    assert.deepEqual(await pass(), [FIRST], 'the card is open, but nothing goes on with its earlier session');
    assert.equal(fs.existsSync(fileOf(NEXT)), true);
  });

  it('stays while its card is paused and after the pause was lifted', async () => {
    let run = await executing('paused');
    await harness.service.controlWorkItem({
      cardId: 'paused',
      action: 'pause',
      reason: PAUSE,
    });
    await assertKept('before the checkpoint');
    let task = {
      status: 'completed',
      completedAt: harness.clock.value,
      events: [{ text: 'Suspended at a safe checkpoint.' }],
      suspended: {
        at: harness.clock.value,
        reason: PAUSE,
        sessionId: FIRST,
      },
    };
    let settle = () => harness.service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, new Map(run.taskIds.map(id => [id, {
      id,
      ...task,
    }])));
    await settle();
    await assertKept('at the checkpoint');
    harness.sg.set(`tasks/${run.taskIds[0]}`, task, 'test');
    harness.service.resumeWorkItem({
      cardId: 'paused',
      reason: PAUSE,
    });
    await settle();
    assert.equal(harness.sg.get(`workflowRuns/${run.id}`).status, 'stopped');
    await assertKept('before the next start');
    await harness.service.drainWorkflowQueue(harness.board.id, {});
    assertResumed(harness.pool.calls.at(-1), FIRST);
  });

  it('stays while its card waits for an answer of the owner', async () => {
    end(await executing('asks'));
    harness.sg.merge('workflowCards/asks', {
      columnId: 'needs-decision',
      lifecycle: 'idle',
    }, 'test');
    await assertKept('in the decision column');
  });

  it('stays for the next turn of a project orchestrator, and goes when the chat has a later one', async () => {
    harness.readyCard('one');
    await harness.service.orchestrateWorkItem({
      cardId: 'one',
      force: true,
    });
    talk(harness.runOf('one'), FIRST);
    await harness.finish('one', 'Plan: do the work.\nNEXT_STAGE: execute');
    await assertKept('between two turns');
    harness.readyCard('two');
    await harness.service.orchestrateWorkItem({
      cardId: 'two',
      force: true,
    });
    assertResumed(harness.pool.calls.at(-1), FIRST);
    talk(harness.runOf('two'), NEXT);
    end(harness.runOf('two'));
    assert.deepEqual(await pass(), [FIRST], 'both cards are open');
  });

  it('stays for the next turn of MAIN', async () => {
    harness.service.updateWorkflowColumn({
      columnId: 'ready',
      patch: {
        automation: {
          coordinator: 'main',
        },
      },
    });
    await harness.service.createWorkItem({
      id: 'request',
      title: 'Coordinate the release',
      owner: 'orchestrator',
      acceptanceCriteria: ['Report evidence'],
      columnId: 'ready',
    });
    let run = harness.runOf('request');
    assert.equal(run.projectOrchestrator, 'main');
    talk(run, FIRST);
    end(run);
    await assertKept('between two turns');
    await harness.service.orchestrateWorkItem({
      cardId: 'request',
      force: true,
    });
    assertResumed(harness.pool.calls.at(-1), FIRST);
  });

  it('comes back when a person writes in the chat of a closed card', async () => {
    let run = await executing('closed');
    end(run);
    harness.sg.merge('workflowCards/closed', { columnId: 'done' }, 'test');
    harness.sg.merge(`chats/${run.sessionChatId}`, {
      archivedAt: harness.clock.value,
      archiveReason: 'task_closed',
    }, 'test');
    assert.deepEqual(await pass(), [FIRST]);
    assert.equal(fs.existsSync(fileOf(FIRST)), false);

    let { args } = await prepareDelegateTaskCall(harness.pool.proxy, 'delegate_task', {
      chat_id: run.sessionChatId,
      prompt: 'What did you change?',
    }, { stateGraph: harness.sg });
    assert.equal(args.session_id, FIRST);
    assert.equal(await restoreConversation(folders, args.session_id), 'restored');
    assert.equal(fs.readFileSync(fileOf(FIRST), 'utf8'), `{"session":"${FIRST}"}\n`);
  });
});
