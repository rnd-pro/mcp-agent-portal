import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getStateGraph, StateGraph } from '../../src/node/state-graph.js';
import { TaskRouter } from '../../src/node/proxy/task-router.js';
import { ChatWsServer } from '../../src/node/proxy/chat-ws-server.js';
import { applyTaskSessionToChat } from '../../src/node/session-id.js';

const TASK_ID = '7d2f1c9e-3b4a-4e5d-8f6a-1b2c3d4e5f60';
const SESSION_ID = 'session-replay-0001';

describe('a session reported before its chat is linked to the task', () => {
  let tmpDir;
  let sg;
  let router;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-session-replay-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    let proxy = {
      stateGraph: sg,
      chatWsServer: { taskChatMap: new Map(), chatSubscriptions: new Map() },
    };
    router = new TaskRouter(proxy);
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function reportSession(sessionId) {
    router.route({
      params: {
        taskId: TASK_ID,
        type: 'session',
        data: { sessionId, meta: { agent: 'claude' } },
      },
    });
  }

  it('keeps the session on the task record and gives it to the chat when the chat is linked', () => {
    reportSession(SESSION_ID);
    assert.equal(sg.get(`tasks/${TASK_ID}`).sessionId, SESSION_ID);

    let chat = sg.createChat({ name: 'Replay chat' }, 'test');
    sg.updateChatTask(chat.id, TASK_ID);
    applyTaskSessionToChat(sg, TASK_ID, chat.id);
    assert.equal(sg.getChat(chat.id).sessionId, SESSION_ID);
  });

  it('does not give an older task session to a chat whose pending task is another one', () => {
    reportSession(SESSION_ID);
    let chat = sg.createChat({ name: 'Replay chat' }, 'test');
    sg.updateChatSession(chat.id, 'session-newer-0002');
    sg.updateChatTask(chat.id, '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d');
    applyTaskSessionToChat(sg, TASK_ID, chat.id);
    assert.equal(sg.getChat(chat.id).sessionId, 'session-newer-0002');
  });

  it('does not keep a malformed session id on the task record', () => {
    reportSession('bad/session id');
    assert.equal(sg.get(`tasks/${TASK_ID}`)?.sessionId, undefined);
  });
});

describe('chat send adopts a session reported before the task was delegated', () => {
  let tmpDir;
  let sg;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-send-session-'));
    sg = getStateGraph();
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('gives the chat the session from the task record when the cached notification has expired', async () => {
    let mcpProxy = {
      projectRoot: tmpDir,
      stateGraph: sg,
      requestFromChild: async () => ({ content: [{ type: 'text', text: `Task ${TASK_ID} started.` }] }),
    };
    let router = new TaskRouter(mcpProxy);
    mcpProxy.taskRouter = router;
    let chatWsServer = new ChatWsServer(mcpProxy);
    let ws = { readyState: 1, send() {} };
    let chat = sg.createChat({ name: 'Send chat' }, 'test');

    router.route({
      params: {
        taskId: TASK_ID,
        type: 'session',
        data: { sessionId: SESSION_ID, meta: { agent: 'claude' } },
      },
    });
    router.pendingNotifications.delete(TASK_ID);
    await chatWsServer._handleChatSend(ws, { chatId: chat.id, prompt: 'hello', cwd: tmpDir });

    assert.equal(sg.getChat(chat.id).pendingTaskId, TASK_ID);
    assert.equal(sg.getChat(chat.id).sessionId, SESSION_ID);
    sg.deleteChat(chat.id, 'test');
  });
});
