import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { ChatWsServer } from '../../src/node/proxy/chat-ws-server.js';
import { getStateGraph } from '../../src/node/state-graph.js';
import { setVerifiedRunLookup } from '../../src/node/server/agent-identity-resolver.js';

const AGENT_CALLER = { type: 'agent_run', name: 'backend-engineer', taskId: 'task-ws-agent', runId: 'run-ws', main: false };

let childCalls;
let server;

beforeEach(() => {
  childCalls = 0;
  server = new ChatWsServer({
    projectRoot: '/tmp',
    requestFromChild: async () => {
      childCalls += 1;
      return {};
    },
  });
  setVerifiedRunLookup(taskId => (taskId === 'task-ws-agent'
    ? { runId: 'run-ws', cardId: 'card-ws', main: false, limits: { approvalMode: 'plan', resourceGroup: 'economy' } }
    : null));
});

afterEach(() => {
  setVerifiedRunLookup(() => null);
});

function limitRows(sg) {
  return Object.values(sg.get('workflowTransitions') ?? {})
    .filter(event => event?.eventType === 'caller.action')
    .map(event => event.records?.[0] ?? event.sideEffects?.[0])
    .filter(row => row?.action === 'settings.limits');
}

describe('a chat send from an identified agent run keeps its chat within its limits', () => {
  it('refuses a chat turn above the card approval mode before any task starts', async () => {
    let sg = getStateGraph();
    let { id: chatId } = sg.createChat({ name: 'ws-limit', approval_mode: 'plan' }, 'test');
    let result = await server._handleChatSend(null, { chatId, prompt: 'work', approval_mode: 'yolo' }, { caller: AGENT_CALLER });
    assert.equal(result.ok, false);
    assert.equal(result.refusal.field, 'approval_mode');
    assert.equal(childCalls, 0);
    assert.equal(sg.getChat(chatId).approval_mode, 'plan');
    let rows = limitRows(sg).filter(row => row.target === `chat:${chatId}`);
    assert.deepEqual(rows.map(row => [row.result, row.reason]), [['refused', 'approval_mode']]);
  });

});
