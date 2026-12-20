import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

import { StateGraph } from '../../src/node/state-graph.js';
import { handlePortalOrchestratorTool } from '../../src/node/proxy/portal-orchestrator-tools.js';
import { createProjectRoutes } from '../../src/node/server/api-routes-projects.js';

const KEPT_SESSION = 'kept-session-0001';
const WELL_FORMED_SESSION = 'session_abc-2026-12';
const MALFORMED_SESSIONS = ['short', 42,'has space session', 'bad/session/id', 'x'.repeat(129)];

function makeReq(method, url, body) {
  let req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.destroy = (err) => req.emit('error', err);
  process.nextTick(() => {
    req.emit('data', JSON.stringify(body));
    req.emit('end');
  });
  return req;
}

function makeRes() {
  return {
    status: null,
    body: '',
    writeHead(status) {
      this.status = status;
    },
    end(body = '') {
      this.body = body;
    },
    json() {
      return JSON.parse(this.body);
    },
  };
}

describe('chat session id shape at the entry points', () => {
  let tmpDir;
  let sg;
  let proxyManager;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-session-id-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    proxyManager = { stateGraph: sg, broadcastMonitor() {} };
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function chatWithSession() {
    let chat = sg.createChat({ name: 'Session shape chat' }, 'test');
    sg.updateChatSession(chat.id, KEPT_SESSION);
    return chat;
  }

  it('set_chat_session refuses a malformed id and keeps the chat session', async () => {
    for (let sessionId of MALFORMED_SESSIONS) {
      let chat = chatWithSession();
      let result = await handlePortalOrchestratorTool(
        proxyManager,
        'set_chat_session',
        { chatId: chat.id, sessionId },
        'test',
        { stateGraph: sg },
      );

      assert.equal(result.isError, true, `accepted malformed id: ${JSON.stringify(sessionId)}`);
      assert.match(result.content[0].text, /Invalid sessionId/);
      assert.equal(sg.getChat(chat.id).sessionId, KEPT_SESSION);
    }
  });

  it('set_chat_session accepts a well-formed id', async () => {
    let chat = chatWithSession();
    let result = await handlePortalOrchestratorTool(
      proxyManager,
      'set_chat_session',
      { chatId: chat.id, sessionId: WELL_FORMED_SESSION },
      'test',
      { stateGraph: sg },
    );

    assert.equal(result.isError, undefined);
    assert.equal(sg.getChat(chat.id).sessionId, WELL_FORMED_SESSION);
  });

  it('POST /api/chats/session refuses a malformed id and keeps the chat session', async () => {
    let routes = createProjectRoutes({ proxyManager, stateGraph: sg });
    for (let sessionId of MALFORMED_SESSIONS) {
      let chat = chatWithSession();
      let res = makeRes();
      await routes['POST /api/chats/session'](
        makeReq('POST', '/api/chats/session', { chatId: chat.id, sessionId }),
        res,
      );

      assert.equal(res.status, 400, `accepted malformed id: ${JSON.stringify(sessionId)}`);
      assert.match(res.json().error, /Invalid sessionId/);
      assert.equal(sg.getChat(chat.id).sessionId, KEPT_SESSION);
    }
  });

  it('POST /api/chats/session accepts a well-formed id', async () => {
    let routes = createProjectRoutes({ proxyManager, stateGraph: sg });
    let chat = chatWithSession();
    let res = makeRes();
    await routes['POST /api/chats/session'](
      makeReq('POST', '/api/chats/session', { chatId: chat.id, sessionId: WELL_FORMED_SESSION }),
      res,
    );

    assert.equal(res.status, 200);
    assert.equal(sg.getChat(chat.id).sessionId, WELL_FORMED_SESSION);
  });
});
