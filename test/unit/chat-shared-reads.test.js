// A streamed event and the start of a turn read a long chat without copying it, and change none of its stored messages.
// With the session journal the same paths keep the open answer, which only the working copy of the chat holds.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getStateGraph, StateGraph } from '../../src/node/state-graph.js';
import { ChatWsServer } from '../../src/node/proxy/chat-ws-server.js';
import { TaskRouter } from '../../src/node/proxy/task-router.js';
import { createBoardHarness } from './fixtures/orchestration-board.js';

const TASK_ID = '5c1d2e3f-4a5b-4c6d-8e7f-0a1b2c3d4e5f';
const HISTORY = [
  {
    role: 'user',
    text: 'Earlier question',
  },
  {
    role: 'agent',
    text: 'Earlier answer',
    taskId: 'earlier-task',
    streaming: false,
  },
];

function deepFreeze(value) {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return value;
  Object.values(value).forEach(deepFreeze);
  return Object.freeze(value);
}

function useMode(cycle) {
  let previous;

  beforeEach(() => {
    previous = process.env.PORTAL_UI_CYCLE;
    process.env.PORTAL_UI_CYCLE = cycle ? '1' : '0';
  });

  afterEach(() => {
    if (previous === undefined) delete process.env.PORTAL_UI_CYCLE;
    else process.env.PORTAL_UI_CYCLE = previous;
  });
}

/**
 * Freeze the stored messages of a chat and count how often the oldest one is serialized, which every copy of the chat
 * does. Writing the chat file serializes it too and is not counted. The journal copies the chat with every write, so
 * there the messages are only frozen.
 */
function watchChat(t, sg, chatId) {
  if (sg._journal) {
    deepFreeze(sg.readWorkingChat(chatId).messages);
    return null;
  }
  let [first, ...others] = sg.readWorkingChat(chatId).messages;
  let watched = {
    copies: 0,
    first,
  };
  let writing = false;
  Object.defineProperty(first, 'toJSON', {
    value() {
      if (!writing) watched.copies++;
      return { ...first };
    },
  });
  [first, ...others].forEach(deepFreeze);
  let whileNext = (blocks) => {
    let iterator = blocks[Symbol.iterator]();
    return {
      [Symbol.iterator]() {
        return this;
      },
      next() {
        writing = true;
        try {
          return iterator.next();
        } finally {
          writing = false;
        }
      },
    };
  };
  let original = sg._chatFileText;
  t.mock.method(sg, '_chatFileText', function (...args) {
    return whileNext(original.apply(this, args));
  });
  let originalFlush = sg._flushChatFilesSync;
  t.mock.method(sg, '_flushChatFilesSync', function (...args) {
    writing = true;
    try {
      return originalFlush.apply(this, args);
    } finally {
      writing = false;
    }
  });
  return watched;
}

function assertShared(sg, chatId, watched) {
  if (!watched) return;
  assert.equal(watched.copies, 0, 'the chat was not copied');
  assert.equal(sg.readWorkingChat(chatId).messages[0], watched.first, 'the stored message is still the same one');
}

for (let cycle of [false, true]) {
  let mode = cycle ? 'with the session journal' : 'without the session journal';

  describe(`a streamed event, ${mode}`, () => {
    useMode(cycle);

    let dir;
    let sg;
    let router;
    let chatId;

    beforeEach(async () => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-shared-reads-'));
      sg = new StateGraph({
        snapshotPath: path.join(dir, 'state.json'),
        walPath: path.join(dir, 'state.wal'),
        chatsDir: path.join(dir, 'chats'),
      });
      router = new TaskRouter({
        stateGraph: sg,
        broadcastMonitor() {},
        chatWsServer: {
          taskChatMap: new Map(),
          chatSubscriptions: new Map(),
        },
      });
      chatId = sg.createChat({
        name: 'Long chat',
      }, 'test').id;
      sg.replaceChatMessages(chatId, HISTORY);
      sg.updateChatTask(chatId, TASK_ID);
      await sg.flushChatWrites();
    });

    afterEach(async () => {
      await sg.flushChatWrites();
      sg.flush();
      fs.rmSync(dir, {
        recursive: true,
        force: true,
      });
    });

    let messages = () => sg.readWorkingChat(chatId).messages;

    function stream(data) {
      router.route({
        params: {
          taskId: TASK_ID,
          type: 'event',
          data,
        },
      });
      messages().forEach(message => message === messages()[0] || deepFreeze(message));
    }

    it('of every kind leaves the stored messages shared', async (t) => {
      let watched = watchChat(t, sg, chatId);
      stream({ type: 'message', role: 'system', content: 'Starting' });
      stream({ type: 'message', role: 'assistant', content: 'Part' });
      stream({ type: 'message', role: 'assistant', content: 'Part one' });
      stream({ type: 'message', role: 'assistant', content: 'Report', parent_tool_use_id: 'agent-1' });
      stream({ type: 'tool_use', id: 'tool-1', name: 'Read', parameters: { file_path: 'a.js' } });
      stream({ type: 'tool_result', tool_use_id: 'tool-1', output: 'content', status: 'success' });
      stream({ type: 'provider_fallback', from: 'one', to: 'two' });
      stream({ type: 'error', message: 'Temporary failure' });
      await sg.flushChatWrites();
      assertShared(sg, chatId, watched);
      assert.equal(messages().find(message => message.role === 'agent' && message.taskId === TASK_ID).text, 'Part one');
      let tool = messages().find(message => message.toolUseId === 'tool-1');
      assert.equal(tool.streaming, false);
      assert.equal(tool.result, 'content');
      let stored = JSON.parse(fs.readFileSync(path.join(dir, 'chats', `${chatId}.json`), 'utf8'));
      let settled = messages().filter(message => !(cycle && message.role === 'agent' && message.streaming));
      assert.deepEqual(stored.messages, JSON.parse(JSON.stringify(settled)));
    });

    it('keeps no reference to the values of the event', () => {
      let parameters = {
        file_path: 'a.js',
      };
      router._appendEventToChat(chatId, TASK_ID, { type: 'tool_use', id: 'tool-1', name: 'Read', parameters });
      parameters.file_path = 'changed.js';
      assert.equal(messages().find(message => message.toolUseId === 'tool-1').input.file_path, 'a.js');
    });

    it('followed by the final result closes the run without a copy', (t) => {
      let watched = watchChat(t, sg, chatId);
      stream({ type: 'message', role: 'assistant', content: 'Part' });
      stream({ type: 'tool_use', id: 'tool-1', name: 'Read', parameters: {} });
      router.persistFinalTaskResult(chatId, TASK_ID, 'Final answer', Date.now(), {
        response: 'Final answer',
        toolCalls: [{ id: 'tool-1', name: 'Read', args: {} }],
        toolResults: [{ id: 'tool-1', output: 'content', status: 'success' }],
      });
      assertShared(sg, chatId, watched);
      assert.equal(messages().find(message => message.role === 'agent' && message.taskId === TASK_ID).text, 'Final answer');
      assert.equal(messages().some(message => message.streaming), false);
      assert.equal(sg.get(`chats/${chatId}`).pendingTaskId, null);
    });

    it('followed by a cancel closes the run without a copy', (t) => {
      let watched = watchChat(t, sg, chatId);
      stream({ type: 'tool_use', id: 'tool-1', name: 'Read', parameters: {} });
      router._finalizeCancelledTask(chatId, TASK_ID, null);
      assertShared(sg, chatId, watched);
      assert.equal(messages().find(message => message.toolUseId === 'tool-1').resultUnavailableReason, 'cancelled');
    });

    it('left open by another task gives its message to the final result, as a new message', (t) => {
      sg.appendChatMessage(chatId, {
        role: 'agent',
        text: 'Open answer',
        streaming: true,
      });
      let watched = watchChat(t, sg, chatId);
      let open = messages().at(-1);
      router.persistFinalTaskResult(chatId, TASK_ID, 'Final answer', Date.now(), {
        response: 'Final answer',
      });
      assertShared(sg, chatId, watched);
      assert.equal(open.text, 'Open answer', 'the stored message was replaced, not edited');
      let answers = messages().filter(message => message.role === 'agent').map(({ text, taskId, streaming }) => [text, taskId, streaming]);
      assert.deepEqual(answers, [
        ['Earlier answer', 'earlier-task', false],
        ['Final answer', TASK_ID, false],
      ]);
    });

    describe('with an open answer', () => {
      let rows = () => messages().slice(HISTORY.length)
        .filter(({ role }) => role === 'agent' || role === 'tool')
        .map(({ role, text, name, streaming }) => [role, text ?? name, streaming]);

      beforeEach(() => {
        stream({ type: 'message', role: 'assistant', content: 'First text' });
      });

      function useTool() {
        stream({ type: 'tool_use', id: 'tool-1', name: 'Read', parameters: {} });
        stream({ type: 'tool_result', tool_use_id: 'tool-1', output: 'content', status: 'success' });
      }

      it('keeps the text before a tool call until the final result', () => {
        useTool();
        assert.deepEqual(rows(), [['agent', 'First text', true], ['tool', 'Read', false]]);
        router.persistFinalTaskResult(chatId, TASK_ID, 'Final answer', Date.now(), {
          response: 'Final answer',
        });
        assert.deepEqual(rows(), [['agent', 'Final answer', false], ['tool', 'Read', false]]);
      });

      it('keeps the texts before and after a tool call on a cancel', () => {
        useTool();
        stream({ type: 'message', role: 'assistant', content: 'Second text' });
        router._finalizeCancelledTask(chatId, TASK_ID, null);
        let kept = [['agent', 'First text', false], ['tool', 'Read', false], ['agent', 'Second text', false]];
        assert.deepEqual(rows(), kept);
        assert.deepEqual(sg.readChatSnapshot(chatId).messages.filter(({ role }) => role === 'agent').map(({ text }) => text), [
          'Earlier answer', 'First text', 'Second text',
        ], 'the closed texts are stored');
      });

      for (let [name, write] of Object.entries({
        'a rename': () => sg.updateChat(chatId, { name: 'Renamed' }),
        'a new session': () => sg.updateChatSession(chatId, 'session-0001'),
        'a new task': () => sg.updateChatTask(chatId, TASK_ID),
        'a merged field': () => sg._mergeChatFile(chatId, { goalQueueMode: 'manual' }),
        'a new message': () => sg.appendChatMessage(chatId, { role: 'user', text: 'Also this' }),
        'a new event': () => sg.appendChatEvent(chatId, {
          key: 'note-1',
          class: 'observed',
          kind: 'post',
          type: 'note',
          summary: 'Note',
        }),
      })) {
        it(`keeps it through ${name}`, () => {
          write();
          assert.deepEqual(rows(), [['agent', 'First text', true]]);
        });
      }
    });
  });

  describe(`the start of a turn, ${mode}`, () => {
    useMode(cycle);

    let harness;

    afterEach(async () => {
      if (harness) {
        await harness.close();
        harness.remove();
      }
      harness = null;
    });

    for (let coordinator of ['main', 'project']) {
      it(`of the ${coordinator} orchestrator does not copy its chat`, async (t) => {
        harness = createBoardHarness();
        harness.service.updateWorkflowColumn({
          columnId: 'ready',
          patch: {
            automation: {
              coordinator,
            },
          },
        });
        harness.readyCard('first');
        await harness.service.orchestrateWorkItem({ cardId: 'first', force: true });
        let chatId = harness.runOf('first').sessionChatId;
        await harness.finish('first', 'Nothing to start yet.\nWORKFLOW_RESULT: completed');
        harness.readyCard('second');
        await harness.sg.flushChatWrites();
        let watched = watchChat(t, harness.sg, chatId);
        let calls = harness.pool.calls.length;
        await harness.service.orchestrateWorkItem({ cardId: 'second', force: true });
        assert.equal(harness.pool.calls.length, calls + 1, 'the turn started');
        let run = harness.runOf('second');
        assert.equal(run.sessionChatId, chatId, 'in the same chat');
        assert.equal(run.projectOrchestrator === 'main', coordinator === 'main');
        assertShared(harness.sg, chatId, watched);
      });
    }
  });
}

describe('the start of a turn', () => {
  it('from the chat view does not copy the chat', async (t) => {
    let sg = getStateGraph();
    let proxy = {
      projectRoot: os.tmpdir(),
      stateGraph: sg,
      requestFromChild: async () => ({
        content: [{ type: 'text', text: `Task ${TASK_ID} started.` }],
      }),
    };
    proxy.taskRouter = new TaskRouter(proxy);
    let { id } = sg.createChat({
      name: 'Long chat',
    }, 'test');
    sg.replaceChatMessages(id, HISTORY);
    let watched = watchChat(t, sg, id);
    await new ChatWsServer(proxy)._handleChatSend({
      readyState: 1,
      send() {},
    }, {
      chatId: id,
      prompt: 'Next question',
      cwd: os.tmpdir(),
    });
    assert.equal(sg.readWorkingChat(id).pendingTaskId, TASK_ID, 'the turn started');
    assertShared(sg, id, watched);
    sg.deleteChat(id, 'test');
  });
});
