// Board facts, run waits and rate limits as chat events (stage 2b): the board projection writes a short list of
// journal types, card waits, run pauses and checkpoint folds into the chats they concern, once per key; the task
// router turns Agent Pool wait notes and rate limit changes into events. Values are placeholders.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { StateGraph } from '../../src/node/state-graph.js';
import { TaskRouter } from '../../src/node/proxy/task-router.js';
import { attachBoardChatProjection } from '../../src/node/chat-events/board-projection.js';

function eventsOf(sg, chatId) {
  return (sg.getChat(chatId)?.messages ?? []).filter(message => message.role === 'event');
}

describe('board and run events in chats', () => {
  let tmpDir;
  let sg;
  let waiting;
  let detach;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-board-events-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    waiting = new Map();
    detach = attachBoardChatProjection(sg, {
      waitingOf: cardId => waiting.get(cardId) ?? null,
    });
  });

  afterEach(async () => {
    detach();
    await sg.flushChatWrites?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function card(id, chatId, extra = {}) {
    sg.commit([
      {
        op: 'set',
        path: `workflowCards/${id}`,
        value: {
          id,
          boardId: 'board-1',
          entityRefs: {
            chatId,
          },
          ...extra,
        },
      },
    ], 'test');
  }

  function journal(event) {
    sg.commit([
      {
        op: 'set',
        path: `workflowTransitions/${event.id}`,
        value: {
          boardId: 'board-1',
          status: 'accepted',
          mode: 'auto',
          actor: 'workflow-board',
          sideEffects: [],
          createdAt: 5000,
          ...event,
        },
      },
    ], 'test');
  }

  it('delivers the board transition before its reentrant chat projection', () => {
    let chatId = sg.createChat({ name: 'card' }, 'test').id;
    card('card-a', chatId);
    let start = sg.version;
    let changes = [];
    sg.on('commit', event => changes.push([event.v, event.ops[0].path.split('/')[0]]));
    journal({ id: 'tr', eventType: 'transition', cardId: 'card-a', fromColumnId: 'plan', toColumnId: 'execute' });
    assert.deepEqual(changes, [[start + 1, 'workflowTransitions'], [start + 2, 'chats']]);
  });

  it('copies the short list of journal types into the card chat once, and nothing into another project chat', () => {
    let chatA = sg.createChat({ name: 'card A', projectId: 'fixture-project-a' }, 'test').id;
    let chatB = sg.createChat({ name: 'card B', projectId: 'fixture-project-b' }, 'test').id;
    card('card-a', chatA);
    card('card-b', chatB);
    journal({ id: 'tr-1', eventType: 'transition', cardId: 'card-a', fromColumnId: 'plan', toColumnId: 'execute' });
    journal({ id: 'esc-1', eventType: 'escalation', cardId: 'card-a', reason: 'Fixture decision needed' });
    journal({ id: 'rev-1', eventType: 'revision', cardId: 'card-a', reason: 'Task input revision 2.', sideEffects: [{ type: 'input_revision', revision: 2, previousRevision: 1, changed: ['acceptance'], outcome: 'updated' }] });
    journal({ id: 'own-1', eventType: 'owner_command', cardId: 'card-a', reason: 'Owner command pause.', sideEffects: [{ type: 'owner_command', action: 'pause', actor: 'owner', params: { note: 'fixture private note' }, status: 'applied' }] });
    journal({ id: 'cmt-1', eventType: 'comment', cardId: 'card-a', reason: 'not copied' });
    // The same journal event again (a retried write) and a later status of it.
    journal({ id: 'tr-1', eventType: 'transition', cardId: 'card-a', fromColumnId: 'plan', toColumnId: 'execute' });

    let events = eventsOf(sg, chatA);
    assert.deepEqual(events.map(event => [event.type, event.class, event.source, event.links?.cardId]), [
      ['stage_transition', 'observed', 'board', 'card-a'],
      ['needs_decision', 'observed', 'board', 'card-a'],
      ['input_revision', 'observed', 'board', 'card-a'],
      ['owner_command', 'config', 'owner', 'card-a'],
    ]);
    assert.equal(events[0].summary, 'plan -> execute');
    assert.equal(JSON.stringify(events).includes('fixture private note'), false, 'owner command parameters stay out');
    assert.equal(eventsOf(sg, chatB).length, 0);
  });

  it('links an independent audit to its chat and records waits, a pause and a checkpoint fold', () => {
    let chatId = sg.createChat({ name: 'card' }, 'test').id;
    let auditChat = sg.createChat({ name: 'audit', parentChatId: chatId }, 'test').id;
    card('card-a', chatId, {
      metadata: {
        independentAudit: {
          id: 'audit-1',
          chatId: auditChat,
        },
      },
    });
    journal({ id: 'aud-1', eventType: 'owner_command', cardId: 'card-a', reason: 'Independent audit audit-1: started.', sideEffects: [{ type: 'independent_audit', auditId: 'audit-1', outcome: 'started', reviewer: 'reviewer' }] });

    waiting.set('card-a', { reason: 'capacity', since: 7000, owner: 'host', wakeOn: 'capacity' });
    card('card-a', chatId);
    card('card-a', chatId);
    waiting.set('card-a', null);
    card('card-a', chatId);

    let run = {
      id: 'run-1',
      cardId: 'card-a',
      chatId,
      suspension: {
        reason: 'owner pause',
        requestedAt: 8000,
        reachedAt: null,
      },
    };
    sg.commit([{ op: 'set', path: 'workflowRuns/run-1', value: run }], 'test');
    sg.commit([{ op: 'set', path: 'workflowRuns/run-1', value: { ...run, suspension: { ...run.suspension, reachedAt: 9000 } } }], 'test');

    sg.commit([{ op: 'set', path: 'projectOrchestrators/fixture-key', value: { key: 'fixture-key', chatId } }], 'test');
    sg.commit([{ op: 'set', path: 'orchestrationCheckpoints/fixture-key', value: { scope: 'fixture-key', projectId: 'fixture-project-a', applied: { seq: 3, at: 9500 }, decisions: [], blockers: [] } }], 'test');

    let events = eventsOf(sg, chatId);
    assert.deepEqual(events.map(event => [event.type, event.status ?? null]), [
      ['independent_audit', 'started'],
      ['card_wait', 'ended'],
      ['run_pause', 'paused'],
      ['checkpoint_updated', null],
    ]);
    assert.equal(events[0].links.chatId, auditChat);
    assert.equal(events[1].details.waitReason, 'capacity');
    assert.equal(events[1].ts, 7000, 'the wait keeps its start time when it ends');
  });

  it('turns wait notes and rate limit changes of a run into events that close with the run', () => {
    let chatId = sg.createChat({ name: 'run' }, 'test').id;
    let ws = {
      taskChatMap: new Map([['task-w', chatId]]),
      chatSubscriptions: new Map(),
      broadcastTaskEvent() {},
      unsubscribe() {},
    };
    let router = new TaskRouter({
      stateGraph: sg,
      chatWsServer: ws,
      broadcastMonitor() {},
    });
    let route = (data, type = 'event') => router.route({ params: { taskId: 'task-w', type, data } });
    route({ type: 'message', role: 'system', content: '[WAIT] Spawning Claude Code process...', seq: 1 });
    route({ type: 'message', role: 'system', content: '[WAIT] Host capacity: 3 runs active', seq: 2 });
    route({ type: 'message', role: 'system', content: '[WAIT] Host capacity: 2 runs active', seq: 3 });
    route({ type: 'rate_limit', status: 'allowed_warning', rateLimitType: 'five_hour', resetsAt: 1900000000, seq: 4 });
    route({ type: 'message', role: 'system', content: '[WAIT] Host capacity: 3 runs active', seq: 5 });
    router.replayCachedNotifications('task-w');

    let events = eventsOf(sg, chatId);
    assert.deepEqual(events.map(event => [event.type, event.status ?? null, event.summary]), [
      ['run_wait', 'ended', 'Host capacity: 2 runs active'],
      ['rate_limit', 'warning', 'Rate limit allowed_warning (five_hour)'],
      ['run_wait', 'waiting', 'Host capacity: 3 runs active'],
    ]);
    router._endStreamState(chatId, 'task-w');
    assert.equal(eventsOf(sg, chatId).at(-1).status, 'ended');
  });

  it('counts conversation messages, not events, for the chat list', () => {
    let chatId = sg.createChat({ name: 'count' }, 'test').id;
    sg.appendChatMessage(chatId, { role: 'user', text: 'Question' });
    card('card-a', chatId);
    journal({ id: 'tr-2', eventType: 'transition', cardId: 'card-a', fromColumnId: 'plan', toColumnId: 'execute' });
    sg.appendChatMessage(chatId, { role: 'agent', text: 'Answer' });
    assert.equal(sg.getChat(chatId).messages.length, 3);
    assert.equal(sg.get(`chats/${chatId}`).messageCount, 2);
    assert.equal(sg.get(`chats/${chatId}`).lastMessage, 'Answer');
  });
});
