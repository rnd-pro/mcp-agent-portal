import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createBoardHarness } from './fixtures/orchestration-board.js';
import { setVerifiedRunLookup } from '../../src/node/server/agent-identity-resolver.js';
import { chatLimitRefusal, guardChatLimits, requestedChatLimits } from '../../src/node/server/chat-limit-guard.js';
import { resumeChatTool } from '../../src/node/proxy/mcp-multiplexer.js';
import { handlePortalOrchestratorTool } from '../../src/node/proxy/portal-orchestrator-tools.js';
import { TaskRouter } from '../../src/node/proxy/task-router.js';

const AGENT_CALLER = { type: 'agent_run', name: 'backend-engineer', taskId: 'task-agent', runId: 'run-agent', main: false };
const OWNER_CALLER = { type: 'owner_page', name: 'owner', taskId: null, runId: null, main: false };
const UNIDENTIFIED = { type: 'unidentified', name: 'unidentified', taskId: null, runId: null, main: false };
const CARD_LIMITS = { approvalMode: 'plan', resourceGroup: 'economy' };

let harness;

beforeEach(() => {
  harness = createBoardHarness();
  setVerifiedRunLookup(taskId => (taskId === 'task-agent'
    ? { runId: 'run-agent', cardId: 'card-a', main: false, limits: CARD_LIMITS }
    : null));
});

afterEach(async () => {
  setVerifiedRunLookup(() => null);
  await harness.close();
  harness.remove();
  harness = null;
});

function makeChat({ pendingTaskId = null, ...extra } = {}) {
  let { id } = harness.sg.createChat({ name: 'chat', agent: 'implementer', ...extra }, 'test');
  if (pendingTaskId) harness.sg.updateChatTask(id, pendingTaskId);
  return harness.sg.getChat(id);
}

function caseRefusal(caller, requested, stored = {}) {
  return chatLimitRefusal({ caller, sg: harness.sg, projectId: null, stored, requested: requestedChatLimits(requested) });
}

function limitRows() {
  return Object.values(harness.sg.get('workflowTransitions') ?? {})
    .filter(event => event?.eventType === 'caller.action')
    .map(event => event.records?.[0] ?? event.sideEffects?.[0])
    .filter(row => row?.action === 'settings.limits');
}

describe('an identified agent run is limited by its own card for chat approval mode and group', () => {
  it('passes an approval mode at or below its card mode, in either spelling', () => {
    assert.equal(caseRefusal(AGENT_CALLER, { approval_mode: 'plan' }), null);
    assert.equal(caseRefusal(AGENT_CALLER, { approvalMode: 'plan' }), null);
  });

  it('refuses an approval mode above its card mode with the allowed value', () => {
    assert.deepEqual(caseRefusal(AGENT_CALLER, { approval_mode: 'auto_edit' }), { field: 'approval_mode', allowed: 'plan' });
    assert.deepEqual(caseRefusal(AGENT_CALLER, { approvalMode: 'yolo' }), { field: 'approval_mode', allowed: 'plan' });
  });

  it('refuses an unknown approval mode', () => {
    assert.equal(caseRefusal(AGENT_CALLER, { approval_mode: 'bogus' })?.field, 'approval_mode');
  });

  it('passes the card group and refuses any other named group', () => {
    assert.equal(caseRefusal(AGENT_CALLER, { resource_group: 'economy' }), null);
    assert.deepEqual(caseRefusal(AGENT_CALLER, { resource_group: 'maximum' }), { field: 'resource_group', allowed: 'economy' });
  });

  it('passes omitted values and a repeated stored value', () => {
    assert.equal(caseRefusal(AGENT_CALLER, {}), null);
    assert.equal(caseRefusal(AGENT_CALLER, { approval_mode: 'yolo' }, { approval_mode: 'yolo' }), null);
  });

  it('refuses a cleared approval mode when the value the chat then runs with is above the card mode', () => {
    let refusal = caseRefusal(AGENT_CALLER, { approval_mode: null }, { approval_mode: 'plan' });
    assert.equal(refusal?.field, 'approval_mode');
  });

  it('ignores a wider chat named in the request: only the verified run sets the baseline', () => {
    makeChat({ approval_mode: 'yolo', pendingTaskId: 'task-agent' });
    assert.equal(caseRefusal(AGENT_CALLER, { approval_mode: 'auto_edit' })?.allowed, 'plan');
  });

  it('uses the task record of a verified task without a card run, its mode and group', () => {
    harness.sg.commit([{ op: 'merge', path: 'tasks/task-rec', value: { approvalMode: 'auto_edit', resourceGroup: 'economy' } }], 'test');
    let caller = { ...AGENT_CALLER, taskId: 'task-rec' };
    assert.equal(caseRefusal(caller, { approval_mode: 'auto_edit' }), null);
    assert.deepEqual(caseRefusal(caller, { approval_mode: 'yolo' }), { field: 'approval_mode', allowed: 'auto_edit' });
    assert.deepEqual(caseRefusal(caller, { resource_group: 'maximum' }), { field: 'resource_group', allowed: 'economy' });
  });

  it('treats a task record without a recorded mode as no usable record: plan and the active group', () => {
    harness.sg.commit([{ op: 'merge', path: 'tasks/task-unknown-mode', value: { approvalMode: 'unknown' } }], 'test');
    let caller = { ...AGENT_CALLER, taskId: 'task-unknown-mode' };
    assert.equal(caseRefusal(caller, { approval_mode: 'plan' }), null);
    assert.equal(caseRefusal(caller, { approval_mode: 'auto_edit' })?.allowed, 'plan');
  });

  it('never takes the baseline from a chat that names the task as pending', () => {
    makeChat({ approval_mode: 'yolo', pendingTaskId: 'task-chat-only' });
    let caller = { ...AGENT_CALLER, taskId: 'task-chat-only' };
    assert.deepEqual(caseRefusal(caller, { approval_mode: 'yolo' }), { field: 'approval_mode', allowed: 'plan' });
  });
});

describe('callers other than an identified agent run keep today\'s rules', () => {
  it('lets an owner page, an unidentified program and no caller set any value', () => {
    for (let caller of [OWNER_CALLER, UNIDENTIFIED, undefined]) {
      assert.equal(caseRefusal(caller, { approval_mode: 'yolo', resource_group: 'maximum' }), null);
    }
  });

  it('an unidentified caller of a foreign task keeps today\'s rights', () => {
    assert.equal(caseRefusal(UNIDENTIFIED, { approval_mode: 'yolo' }), null);
  });

  it('a run whose task has no record is limited to plan, not left unlimited', () => {
    let caller = { ...AGENT_CALLER, taskId: 'task-no-record' };
    assert.deepEqual(caseRefusal(caller, { approval_mode: 'yolo' }), { field: 'approval_mode', allowed: 'plan' });
  });
});

describe('a refused chat request writes one row and names the field only', () => {
  it('journals one refused settings.limits row with no prompt or secret', () => {
    let result = guardChatLimits({
      sg: harness.sg,
      caller: AGENT_CALLER,
      chatId: null,
      requested: requestedChatLimits({ approval_mode: 'yolo', resource_group: 'maximum', prompt: 'SECRET-TEXT' }),
    });
    assert.equal(result.refusal.field, 'approval_mode');
    assert.match(result.error, /approval_mode/);
    let rows = limitRows();
    assert.equal(rows.length, 1);
    assert.deepEqual([rows[0].target, rows[0].result, rows[0].reason], ['chat:new', 'refused', 'approval_mode']);
    assert.equal(JSON.stringify(rows).includes('SECRET-TEXT'), false);
  });

  it('writes no row for an accepted request', () => {
    assert.equal(guardChatLimits({ sg: harness.sg, caller: AGENT_CALLER, requested: requestedChatLimits({ approval_mode: 'plan' }) }), null);
    assert.equal(limitRows().length, 0);
  });
});

describe('chat tools reached with a verified caller refuse before any chat change', () => {
  it('refuses update_chat for an agent run and leaves the chat unchanged', async () => {
    let chat = makeChat({ approval_mode: 'plan' });
    let proxy = { stateGraph: harness.sg, broadcastMonitor: () => {} };
    let result = await handlePortalOrchestratorTool(proxy, 'update_chat', { chatId: chat.id, approval_mode: 'yolo' }, 'mcp-http', {
      context: { caller: AGENT_CALLER },
      stateGraph: harness.sg,
    });
    assert.equal(result.isError, true);
    assert.equal(harness.sg.getChat(chat.id).approval_mode, 'plan');
    assert.deepEqual(limitRows().map(row => [row.target, row.result]), [[`chat:${chat.id}`, 'refused']]);
  });

  it('applies update_chat for the owner page as before', async () => {
    let chat = makeChat({ approval_mode: 'plan' });
    let proxy = { stateGraph: harness.sg, broadcastMonitor: () => {} };
    let result = await handlePortalOrchestratorTool(proxy, 'update_chat', { chatId: chat.id, approval_mode: 'yolo' }, 'mcp-http', {
      context: { caller: OWNER_CALLER },
      stateGraph: harness.sg,
    });
    assert.notEqual(result.isError, true);
    assert.equal(harness.sg.getChat(chat.id).approval_mode, 'yolo');
    assert.equal(limitRows().length, 0);
  });

  it('refuses resume_chat for an agent run before the message or the task is written', async () => {
    let chat = makeChat({ approval_mode: 'plan' });
    let calls = 0;
    let proxy = {
      stateGraph: harness.sg,
      requestFromChild: async () => {
        calls += 1;
        return {};
      },
      broadcastMonitor: () => {},
    };
    let before = harness.sg.getChat(chat.id).messages?.length ?? 0;
    let result = await resumeChatTool(proxy, { chatId: chat.id, prompt: 'work', approval_mode: 'yolo' }, { caller: AGENT_CALLER });
    assert.equal(result.isError, true);
    assert.equal(harness.sg.getChat(chat.id).messages?.length ?? 0, before);
    assert.equal(calls, 0);
    assert.deepEqual(limitRows().map(row => [row.target, row.reason]), [[`chat:${chat.id}`, 'approval_mode']]);
  });
});

describe('the task record takes its limits from the created notification of Agent Pool', () => {
  it('stores the run mode and group, and the baseline of the run reads them', () => {
    let router = new TaskRouter({ stateGraph: harness.sg, broadcastMonitor() {} });
    router.route({
      params: {
        taskId: 'task-created',
        type: 'created',
        data: { meta: { approvalMode: 'auto_edit', resourceGroup: 'economy', status: 'queued' } },
      },
    });
    assert.equal(harness.sg.get('tasks/task-created').approvalMode, 'auto_edit');
    let caller = { ...AGENT_CALLER, taskId: 'task-created' };
    assert.deepEqual(caseRefusal(caller, { approval_mode: 'yolo' }), { field: 'approval_mode', allowed: 'auto_edit' });
    assert.deepEqual(caseRefusal(caller, { resource_group: 'maximum' }), { field: 'resource_group', allowed: 'economy' });
  });

  it('keeps the plan baseline when the notification carries no usable mode', () => {
    let router = new TaskRouter({ stateGraph: harness.sg, broadcastMonitor() {} });
    router.route({
      params: { taskId: 'task-created-unknown', type: 'created', data: { meta: { approvalMode: 'unknown', status: 'queued' } } },
    });
    let caller = { ...AGENT_CALLER, taskId: 'task-created-unknown' };
    assert.deepEqual(caseRefusal(caller, { approval_mode: 'auto_edit' }), { field: 'approval_mode', allowed: 'plan' });
  });
});
