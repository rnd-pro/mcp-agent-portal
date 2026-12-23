import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';

function deepFreeze(value) {
  if (value && typeof value === 'object') {
    for (let item of Object.values(value)) deepFreeze(item);
    Object.freeze(value);
  }
  return value;
}

describe('the answers a board projection reads from stored chats', () => {
  let tmpDir;
  let sg;
  let service;
  let chatId;
  let cardId;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-projection-chats-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    service = createWorkflowBoardService({
      stateGraph: sg,
      projectRoot: tmpDir,
      defaultPrincipal: humanPrincipal({
        transport: {
          channel: 'loopback',
        },
        label: 'local-human',
      }),
    });
    cardId = service.createOrUpdateCard({
      title: 'Card',
      columnId: 'backlog',
      projectId: 'agent-portal',
      actor: 'test',
    }).card.id;
    chatId = sg.createChat({ name: 'Runs' }).id;
    for (let index = 0; index < 5; index++) {
      sg.appendChatMessage(chatId, {
        role: 'agent',
        taskId: `task-${index}`,
        text: `Checked.\nCOMPLETION_PROOF: ${index % 2 ? 'PASS' : 'FAIL'}`,
      });
      sg.set(`workflowRuns/run-${index}`, {
        id: `run-${index}`,
        boardId: service.ensureBoard().id,
        cardId,
        chatId,
        taskIds: [`task-${index}`],
        status: 'completed',
        startedAt: index + 1,
        completedAt: index + 1,
        roleRouting: {
          stage: 'audit',
        },
      }, 'test');
    }
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  let project = () => service.getBoardProjection({}).cards.find(card => card.id === cardId);
  let verdicts = card => card.workReviewFacts.map(fact => fact.verdict);

  it('reads them without a copy of the chat for each run', () => {
    let copies = 0;
    let clone = sg._cloneChat;
    sg._cloneChat = function counted(chat) {
      copies += 1;
      return clone.call(this, chat);
    };
    assert.deepEqual(verdicts(project()), ['fail', 'pass', 'fail', 'pass', 'fail']);
    assert.equal(copies, 0);
  });

  it('neither changes a stored chat nor hands it out', () => {
    let before = sg.getChat(chatId);
    deepFreeze(sg.readChatSnapshot(chatId));
    let card = project();
    assert.equal(verdicts(card).length, 5);
    let stored = new Set();
    let collect = (value) => {
      if (!value || typeof value !== 'object' || stored.has(value)) return;
      stored.add(value);
      for (let item of Object.values(value)) collect(item);
    };
    collect(sg.readChatSnapshot(chatId));
    let seen = new Set();
    let visit = (value) => {
      if (!value || typeof value !== 'object' || seen.has(value)) return;
      seen.add(value);
      assert.equal(stored.has(value), false, 'the projection holds an object of the stored chat');
      for (let item of Object.values(value)) visit(item);
    };
    visit(card);
    assert.deepEqual(sg.getChat(chatId), before);
  });

  it('reads each chat once, whatever the size of the chat cache', () => {
    sg._chatCacheLimit = 0;
    let other = sg.createChat({ name: 'Other runs' }).id;
    sg.appendChatMessage(other, {
      role: 'agent',
      taskId: 'task-0',
      text: 'COMPLETION_PROOF: PASS',
    });
    sg.merge('workflowRuns/run-0', { chatId: other }, 'test');
    let first = verdicts(project());
    let reads = 0;
    let read = sg.readChatSnapshot;
    sg.readChatSnapshot = function counted(id) {
      reads += 1;
      return read.call(this, id);
    };
    assert.deepEqual(first, ['pass', 'pass', 'fail', 'pass', 'fail']);
    assert.deepEqual(verdicts(project()), first);
    assert.equal(reads, 0);
  });

  it('takes the last of two answers for one task, also when it arrives after the first read', () => {
    assert.equal(verdicts(project())[0], 'fail');
    sg.appendChatMessage(chatId, {
      role: 'agent',
      taskId: 'task-0',
      text: 'Checked again.\nCOMPLETION_PROOF: PASS',
    });
    assert.deepEqual(verdicts(project()), ['pass', 'pass', 'fail', 'pass', 'fail']);
  });

  it('keeps nothing of a deleted chat', () => {
    project();
    sg.deleteChat(chatId);
    assert.deepEqual(verdicts(project()), [null, null, null, null, null]);
    assert.equal(sg._chatFacts.size, 0);
  });
});
