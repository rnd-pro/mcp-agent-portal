// Chat events on the server: Agent Pool task events through the TaskRouter into the StateGraph chat file.
// The event sequences follow what Agent Pool sends for a Claude Code run (structure of real captures, values
// are placeholders); no model, no network.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { StateGraph } from '../../src/node/state-graph.js';
import { TaskRouter } from '../../src/node/proxy/task-router.js';
import { mergeClientChatMessages, storeChatEvent } from '../../src/node/chat-events/chat-event.js';
import { redactText } from '../../src/node/chat-events/redaction.js';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'chat-events');
const PLANTED = {
  key: 'sk-fixture-AbC123dEf456GhI789jKl012',
  bearer: 'Bearer fixtureBearerValue1234567890',
  email: 'fixture.person@example.org',
  homePath: '/Users/fixture-owner/projects/secret-plan.md',
};

function plantedText() {
  return `key ${PLANTED.key}; auth ${PLANTED.bearer}; mail ${PLANTED.email}; file ${PLANTED.homePath}`;
}

function assertClean(value, where) {
  let text = JSON.stringify(value);
  assert.equal(text.includes(PLANTED.key), false, `${where}: key-like string`);
  assert.equal(text.includes('fixtureBearerValue1234567890'), false, `${where}: bearer token`);
  assert.equal(text.includes(PLANTED.email), false, `${where}: e-mail address`);
  assert.equal(text.includes('/Users/fixture-owner'), false, `${where}: home path`);
}

/**
 * A pool run as Agent Pool sends it, numbered like pushTaskEvent does.
 * @param {object} [options]
 * @param {string} [options.secret] text planted in tool input, output and messages
 */
function poolRun({ secret = 'ok' } = {}) {
  let events = [
    { type: 'message', role: 'system', content: `[WAIT] Spawning Claude Code process... ${secret}` },
    { type: 'run_instructions', source: 'local-fallback', channel: 'system', chars: { teamInstructions: 0, runContext: 0, systemPrompt: 0 }, resumed: false },
    { type: 'run_init', model: 'claude-haiku-5-5', permissionMode: 'bypassPermissions', version: '2.1.341', counts: { tools: 4, skills: 3, agents: 2, plugins: 0, mcpServers: 1 }, names: { tools: ['Bash', 'Read', 'Agent', 'Skill'], skills: ['fixture-skill-a'], agents: ['fixture-reviewer'], plugins: [], mcpServers: ['agent-portal'] } },
    { type: 'model_observed', model: 'claude-haiku-5-5', previous: null, thread: 'main', requested: 'claude-haiku-5-5' },
    { type: 'message', role: 'assistant', content: 'Listing the project files.' },
    { type: 'tool_use', id: 'toolu_A', name: 'Bash', parameters: { command: `ls ${secret}` } },
    { type: 'tool_use', id: 'toolu_B', name: 'Bash', parameters: { command: 'rm -rf build' } },
    // Results out of order: B (refused by the hook) before A.
    { type: 'tool_result', tool_use_id: 'toolu_B', name: 'Bash', status: 'error', output: 'Refused by the run guard hook.', permission: { decision: 'reject', source: 'hook' } },
    { type: 'tool_result', tool_use_id: 'toolu_A', name: 'Bash', status: 'success', output: `file-one.txt ${secret}`, permission: { decision: 'accept', source: 'config' } },
    { type: 'subagent', status: 'started', task_id: 'fx-task-1', tool_use_id: 'toolu_C', subagent_type: 'fixture-reviewer', description: 'Review' },
    { type: 'message', role: 'assistant', content: 'Reviewer: OK.', parent_tool_use_id: 'toolu_C' },
    { type: 'subagent', status: 'completed', task_id: 'fx-task-1', tool_use_id: 'toolu_C', subagent_type: 'fixture-reviewer', usage: { totalTokens: 300, toolUses: 0, durationMs: 500 } },
    { type: 'compaction', trigger: 'auto', preTokens: 150000 },
    { type: 'api_retry', attempt: 1, maxRetries: 10, errorStatus: 529, error: 'overloaded' },
    { type: 'api_retry', attempt: 2, maxRetries: 10, errorStatus: 529, error: 'overloaded' },
    { type: 'message', role: 'assistant', content: 'Fixture answer: two files found.' },
  ];
  return events.map((event, index) => ({
    ...event,
    seq: index + 1,
    ts: 1000 + index,
  }));
}

describe('chat events', () => {
  let tmpDir;
  let sg;
  let sent;
  let monitor;
  let ws;
  let router;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-events-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    sent = [];
    monitor = [];
    let client = {
      readyState: 1,
      send: message => sent.push(JSON.parse(message)),
    };
    ws = {
      taskChatMap: new Map(),
      chatSubscriptions: new Map(),
      client,
      broadcastTaskEvent(taskId, method, params) {
        for (let target of this.chatSubscriptions.get(taskId) ?? []) target.send(JSON.stringify({ method, params }));
      },
      unsubscribe(taskId) {
        this.chatSubscriptions.delete(taskId);
      },
    };
    router = new TaskRouter({
      stateGraph: sg,
      chatWsServer: ws,
      broadcastMonitor: message => monitor.push(message),
    });
  });

  afterEach(async () => {
    await sg.flushChatWrites?.();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function startRun(chatId, taskId, { subscribed = true } = {}) {
    ws.taskChatMap.set(taskId, chatId);
    if (subscribed) ws.chatSubscriptions.set(taskId, new Set([ws.client]));
  }

  function route(taskId, data) {
    router.route({
      params: {
        taskId,
        type: 'event',
        data,
      },
    });
  }

  it('stores a run as messages, tool cards matched by id and keyed events in order', () => {
    let chatId = sg.createChat({ name: 'run', agent: 'developer' }, 'test').id;
    sg.appendChatMessage(chatId, { role: 'user', text: 'List the project files.' });
    startRun(chatId, 'task-1');
    for (let data of poolRun()) route('task-1', data);

    let messages = sg.getChat(chatId).messages;
    assert.deepEqual(messages.map(message => message.role === 'event' ? `event:${message.type}` : message.role), [
      'user',
      'event:run_instructions',
      'event:run_init',
      'event:model_observed',
      'agent',
      'tool',
      'tool',
      'event:decision_recorded',
      'event:subagent',
      'event:subagent_text',
      'event:compaction',
      'event:api_retry',
      'agent',
    ]);
    assert.ok(messages.every(message => Number.isFinite(message.ts)), 'every message has a time');

    let [toolA, toolB] = messages.filter(message => message.role === 'tool');
    assert.equal(toolA.toolUseId, 'toolu_A');
    assert.equal(toolA.status, 'success');
    assert.match(toolA.resultSummary, /file-one\.txt/);
    assert.equal(toolB.status, 'error');
    assert.deepEqual(toolB.permission, { decision: 'reject', source: 'hook' });

    let events = messages.filter(message => message.role === 'event');
    assert.deepEqual(events.map(event => event.seq), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.deepEqual(events.map(event => event.id), events.map(event => `event-${event.seq}`));
    assert.equal(new Set(events.map(event => event.key)).size, events.length);
    assert.equal(events[0].class, 'config');
    assert.equal(events[0].details.localFallback, true);
    assert.equal(events[1].class, 'observed');
    let refusal = events.find(event => event.type === 'decision_recorded');
    assert.equal(refusal.status, 'rejected', 'the hook refusal is a decision, the mode\'s routine accept is not');
    assert.deepEqual(refusal.details, { toolUseId: 'toolu_B', actor: 'hook' });
    assert.equal(events.filter(event => event.type === 'decision_recorded').length, 1);
    let subagent = events.find(event => event.type === 'subagent');
    assert.equal(subagent.status, 'completed', 'the sub-agent row is updated in place');
    assert.equal(subagent.details.totalTokens, 300);
    assert.equal(subagent.details.subagentType, 'fixture-reviewer', 'the start report\'s type is kept');
    assert.equal(events.find(event => event.type === 'api_retry').details.attempt, 2, 'retries coalesce into one row');
    let agents = messages.filter(message => message.role === 'agent');
    assert.equal(agents.some(message => /Reviewer/.test(message.text)), false, 'sub-agent text is not part of the answer');
    assert.equal(agents.at(-1).text, 'Fixture answer: two files found.');
  });

  it('does not duplicate messages or events when cached notifications are replayed (T2)', () => {
    let chatId = sg.createChat({ name: 'late subscriber' }, 'test').id;
    sg.appendChatMessage(chatId, { role: 'user', text: 'List the project files.' });
    startRun(chatId, 'task-2', { subscribed: false });
    for (let data of poolRun()) route('task-2', data);
    let before = sg.getChat(chatId).messages;
    let tail = sg.get('tasks/task-2').events.length;

    ws.chatSubscriptions.set('task-2', new Set([ws.client]));
    router.replayCachedNotifications('task-2');

    let after = sg.getChat(chatId).messages;
    assert.equal(after.length, before.length);
    assert.deepEqual(after, before);
    assert.equal(sg.get('tasks/task-2').events.length, tail, 'the task event tail is not doubled');
    assert.ok(sent.some(message => message.method === 'chat.meta'), 'the late subscriber still gets the state');
  });

  it('does not store a run stopped on an unauthorized model as a normal answer (T3)', () => {
    let chatId = sg.createChat({ name: 'stopped' }, 'test').id;
    sg.appendChatMessage(chatId, { role: 'user', text: 'List the project files.' });
    startRun(chatId, 'task-3');
    let run = poolRun().slice(0, -1);
    let violation = {
      type: 'route_violation',
      reason: 'model_unauthorized',
      message: 'The run reported claude-sonnet-5 where its route requested claude-haiku-5-5; the run was stopped.',
      failed: true,
      stopped: true,
      requested: 'claude-haiku-5-5',
      actual: ['claude-sonnet-5'],
      source: 'model_watch',
      seq: run.length + 1,
      ts: 2000,
    };
    for (let data of [...run, violation]) route('task-3', data);
    router.persistFinalTaskResult(chatId, 'task-3', '❌ Task failed: Unauthorized model: the run used claude-sonnet-5.', Date.now(), {
      routeViolation: {
        reason: 'model_unauthorized',
        model: 'claude-sonnet-5',
      },
      toolCalls: [],
      toolResults: [],
    });

    let messages = sg.getChat(chatId).messages;
    let agents = messages.filter(message => message.role === 'agent');
    assert.ok(agents.length >= 1);
    assert.equal(agents.at(-1).status, 'stopped', 'the run\'s answer is marked stopped, not a normal answer');
    assert.equal(agents.at(-1).stopReason, 'model_unauthorized');
    assert.equal(agents.some(message => /after a model change/.test(message.text)), false);
    let stop = messages.find(message => message.role === 'event' && message.type === 'route_violation');
    assert.equal(stop.status, 'stopped');
    assert.equal(stop.class, 'observed');
    assert.deepEqual(stop.details.actual, ['claude-sonnet-5']);
    assert.equal(sg.get(`chats/${chatId}`).lastTaskStatus ?? sg.getChat(chatId).lastTaskStatus, 'error');
    let tailStop = sg.get('tasks/task-3').events.find(event => event.type === 'route_violation');
    assert.deepEqual(tailStop.actual, ['claude-sonnet-5'], 'the task tail keeps the violation fields');
  });

  it('keeps run events of two projects and two chats apart', () => {
    let projectA = 'project-a';
    let projectB = 'project-b';
    let chatA = sg.createChat({ name: 'A', projectId: projectA }, 'test').id;
    let chatB = sg.createChat({ name: 'B', projectId: projectB }, 'test').id;
    startRun(chatA, 'task-a');
    startRun(chatB, 'task-b');
    let runA = poolRun({ secret: 'alpha' });
    let runB = poolRun({ secret: 'beta' });
    for (let index = 0; index < runA.length; index++) {
      route('task-a', runA[index]);
      route('task-b', runB[index]);
    }
    let a = sg.getChat(chatA).messages;
    let b = sg.getChat(chatB).messages;
    assert.ok(a.length > 5);
    assert.equal(a.length, b.length);
    assert.ok(a.every(message => !message.taskId || message.taskId === 'task-a'));
    assert.ok(b.every(message => !message.taskId || message.taskId === 'task-b'));
    assert.equal(JSON.stringify(a).includes('beta'), false);
    assert.equal(JSON.stringify(b).includes('alpha'), false);
    assert.deepEqual(a.filter(message => message.role === 'event').map(event => event.seq), b.filter(message => message.role === 'event').map(event => event.seq), 'each chat numbers its own events');
    assert.equal(sg.getChat(chatA).projectId, projectA);
  });

  it('redacts secrets in stored events, tool cards, the task tail and notifications', () => {
    let chatId = sg.createChat({ name: 'secrets' }, 'test').id;
    startRun(chatId, 'task-s');
    let secret = plantedText();
    let run = poolRun({ secret });
    run.push({
      type: 'route_refused',
      reason: 'model_tier',
      message: `refused for ${secret}`,
      attempt: 1,
      seq: run.length + 1,
    });
    run.push({
      type: 'error',
      message: `failed with ${secret}`,
      seq: run.length + 2,
    });
    run.push({
      type: 'subagent',
      status: 'started',
      task_id: 'fx-task-2',
      description: secret,
      seq: run.length + 3,
    });
    for (let data of run) route('task-s', data);
    router.persistFinalTaskResult(chatId, 'task-s', `## Agent Response\nDone.\n\n## Errors\n\n${secret}\n\n## Stats\n- Exit code: 1`, Date.now(), null);

    let chat = sg.getChat(chatId);
    assertClean(chat.messages.filter(message => message.role !== 'agent'), 'stored chat messages');
    assertClean(sg.get('tasks/task-s'), 'task event tail');
    assertClean(sent, 'chat notifications');
    assertClean(monitor, 'monitor notifications');
    let tool = chat.messages.find(message => message.toolUseId === 'toolu_A');
    assert.match(JSON.stringify(tool.input), /\[redacted-key\]/);
    assert.match(JSON.stringify(tool.result), /\[email\]/);
    assert.match(JSON.stringify(tool.result), /\[local-path\]/);
  });

  it('caps a tool body and redacts payload fields named like credentials', () => {
    let chatId = sg.createChat({ name: 'caps' }, 'test').id;
    startRun(chatId, 'task-c');
    route('task-c', { type: 'tool_use', id: 'toolu_X', name: 'Write', parameters: { token: 'plain-value', content: 'x'.repeat(5000) }, seq: 1 });
    route('task-c', { type: 'tool_result', tool_use_id: 'toolu_X', status: 'success', output: 'y'.repeat(5000), seq: 2 });
    let tool = sg.getChat(chatId).messages.find(message => message.toolUseId === 'toolu_X');
    assert.ok(JSON.stringify(tool.input).length <= 2100);
    assert.equal(JSON.stringify(tool.input).includes('plain-value'), false);
    assert.ok(String(tool.result).length <= 2048);
    assert.ok(tool.resultSummary.length <= 220);
  });

  it('records the cancellation as an event and closes open tool cards', () => {
    let chatId = sg.createChat({ name: 'cancel' }, 'test').id;
    startRun(chatId, 'task-x');
    route('task-x', { type: 'tool_use', id: 'toolu_Y', name: 'Bash', parameters: {}, seq: 1 });
    router.route({ params: { taskId: 'task-x', type: 'cancelled', data: {} } });
    let messages = sg.getChat(chatId).messages;
    assert.equal(messages.find(message => message.role === 'tool').resultUnavailableReason, 'cancelled');
    let cancelled = messages.find(message => message.role === 'event' && message.type === 'cancelled');
    assert.equal(cancelled.kind, 'cancel');
    router.route({ params: { taskId: 'task-x', type: 'cancelled', data: {} } });
    assert.equal(sg.getChat(chatId).messages.filter(message => message.type === 'cancelled').length, 1);
  });

  it('completes streamed tool cards from the run result without duplicating them', () => {
    let chatId = sg.createChat({ name: 'final' }, 'test').id;
    startRun(chatId, 'task-f');
    route('task-f', { type: 'tool_use', id: 'toolu_1', name: 'Bash', parameters: { command: 'ls' }, seq: 1 });
    route('task-f', { type: 'tool_result', tool_use_id: 'toolu_1', status: 'success', output: 'a.txt', seq: 2 });
    route('task-f', { type: 'tool_use', id: 'toolu_2', name: 'Read', parameters: {}, seq: 3 });
    route('task-f', { type: 'message', role: 'assistant', content: 'Done.', seq: 4 });
    router.persistFinalTaskResult(chatId, 'task-f', '## Agent Response\nDone.', Date.now(), {
      toolCalls: [
        { id: 'toolu_1', name: 'Bash', args: { command: 'ls' } },
        { id: 'toolu_2', name: 'Read', args: {} },
        { id: 'toolu_3', name: 'Grep', args: {} },
      ],
      toolResults: [
        { id: 'toolu_1', name: 'Bash', status: 'success', output: 'a.txt' },
        { id: 'toolu_2', name: 'Read', status: 'success', output: 'content' },
      ],
    });
    let tools = sg.getChat(chatId).messages.filter(message => message.role === 'tool');
    assert.deepEqual(tools.map(tool => [tool.toolUseId, tool.status, tool.resultUnavailableReason]), [
      ['toolu_1', 'success', null],
      ['toolu_2', 'success', null],
      ['toolu_3', '', 'not_reported_by_runner'],
    ]);
  });

  it('takes the chat session id from the structured result, not quoted prose in the response', () => {
    let chatId = sg.createChat({ name: 'session' }, 'test').id;
    sg.updateChatSession(chatId, 'b6f0c3a2-1111-4d2e-9a7b-3c4d5e6f7a8b');
    let text = [
      '## Agent Response',
      'Resume with:',
      '- Session ID: `some prose`',
      '',
      '---',
      '## Stats',
      '- Session ID: `9f8e7d6c-2222-4a3b-8c4d-5e6f7a8b9c0d`',
    ].join('\n');
    router.persistFinalTaskResult(chatId, 'task-sid', text, Date.now(), {
      sessionId: '9f8e7d6c-2222-4a3b-8c4d-5e6f7a8b9c0d',
    });
    assert.equal(sg.getChat(chatId).sessionId, '9f8e7d6c-2222-4a3b-8c4d-5e6f7a8b9c0d');
  });

  it('keeps the chat session id when the structured result carries a malformed id', () => {
    let chatId = sg.createChat({ name: 'malformed' }, 'test').id;
    sg.updateChatSession(chatId, 'b6f0c3a2-1111-4d2e-9a7b-3c4d5e6f7a8b');
    router.persistFinalTaskResult(chatId, 'task-bad-sid', '## Agent Response\nDone.', Date.now(), {
      sessionId: 'some prose',
    });
    assert.equal(sg.getChat(chatId).sessionId, 'b6f0c3a2-1111-4d2e-9a7b-3c4d5e6f7a8b');
  });

  it('does not take a session id from free text when the result has none', () => {
    let chatId = sg.createChat({ name: 'no-structured' }, 'test').id;
    sg.updateChatSession(chatId, 'b6f0c3a2-1111-4d2e-9a7b-3c4d5e6f7a8b');
    router.persistFinalTaskResult(chatId, 'task-no-sid', '## Agent Response\n- Session ID: `quoted-prose-id`', Date.now(), null);
    assert.equal(sg.getChat(chatId).sessionId, 'b6f0c3a2-1111-4d2e-9a7b-3c4d5e6f7a8b');
  });

  it('stores a well-formed session id from a session event', () => {
    let chatId = sg.createChat({ name: 'session-event' }, 'test').id;
    startRun(chatId, 'task-session-ok', { subscribed: false });
    router.route({
      params: {
        taskId: 'task-session-ok',
        type: 'session',
        data: { sessionId: '9f8e7d6c-2222-4a3b-8c4d-5e6f7a8b9c0d' },
      },
    });
    assert.equal(sg.getChat(chatId).sessionId, '9f8e7d6c-2222-4a3b-8c4d-5e6f7a8b9c0d');
  });

  it('keeps the chat session id when an earlier task reports its session while another one runs', () => {
    let chatId = sg.createChat({ name: 'session-event-late' }, 'test').id;
    sg.updateChatSession(chatId, 'b6f0c3a2-1111-4d2e-9a7b-3c4d5e6f7a8b');
    startRun(chatId, 'task-session-late', { subscribed: false });
    sg.updateChatTask(chatId, 'task-session-now');
    router.route({
      params: {
        taskId: 'task-session-late',
        type: 'session',
        data: { sessionId: '9f8e7d6c-2222-4a3b-8c4d-5e6f7a8b9c0d' },
      },
    });
    assert.equal(sg.getChat(chatId).sessionId, 'b6f0c3a2-1111-4d2e-9a7b-3c4d5e6f7a8b');
  });

  it('keeps the chat session id when a session event carries a malformed id', () => {
    let chatId = sg.createChat({ name: 'session-event-bad' }, 'test').id;
    sg.updateChatSession(chatId, 'b6f0c3a2-1111-4d2e-9a7b-3c4d5e6f7a8b');
    startRun(chatId, 'task-session-bad', { subscribed: false });
    router.route({
      params: {
        taskId: 'task-session-bad',
        type: 'session',
        data: { sessionId: 'some prose' },
      },
    });
    assert.equal(sg.getChat(chatId).sessionId, 'b6f0c3a2-1111-4d2e-9a7b-3c4d5e6f7a8b');
  });
});

describe('chat event storage', () => {
  it('stores an event once per key and updates it in place with upsert', () => {
    let chat = { messages: [{ role: 'user', text: 'hi' }] };
    let event = {
      key: 'task|pool:1',
      class: 'observed',
      kind: 'subagent',
      type: 'subagent',
      source: 'claude-code',
      status: 'started',
      details: {},
    };
    assert.equal(storeChatEvent(chat, event, { now: 5 }).created, true);
    assert.equal(storeChatEvent(chat, event, { now: 6 }), null);
    assert.equal(storeChatEvent(chat, { ...event, status: 'completed' }, { upsert: true, now: 7 }).created, false);
    assert.equal(chat.messages.length, 2);
    assert.equal(chat.messages[1].status, 'completed');
    assert.equal(chat.messages[1].ts, 5);
    assert.equal(chat.messages[1].updatedTs, 7);
    assert.throws(() => storeChatEvent(chat, { ...event, key: 'other', class: 'guess' }));
  });

  it('keeps server events and run messages when a client saves a stale list (PUT merge)', () => {
    let stored = [
      { role: 'user', text: 'q', ts: 1 },
      { role: 'event', key: 'k1', seq: 1, type: 'run_init' },
      { role: 'agent', text: 'a', taskId: 't' },
      { role: 'event', key: 'k2', seq: 2, type: 'model_observed' },
      { role: 'tool', taskId: 't', name: 'Bash' },
      { role: 'agent', text: 'final', taskId: 't' },
    ];
    let client = [
      { role: 'user', text: 'q', ts: 1 },
      { role: 'agent', text: 'a (renamed title removed)', taskId: 't' },
      { role: 'event', key: 'forged', type: 'route_violation', summary: 'client made this up' },
    ];
    let merged = mergeClientChatMessages(stored, client);
    assert.deepEqual(merged.map(message => message.key ?? message.text ?? message.name), ['q', 'k1', 'a (renamed title removed)', 'k2', 'Bash', 'final']);
    assert.equal(merged.some(message => message.key === 'forged'), false);
    let appended = mergeClientChatMessages(stored, [...stored, { role: 'user', text: 'next' }]);
    assert.equal(appended.at(-1).text, 'next');
    assert.equal(appended.length, stored.length + 1);
  });

  it('loads a chat written before events unchanged and does not rewrite it on read', async () => {
    let tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-events-old-'));
    try {
      let chatsDir = path.join(tmpDir, 'chats');
      fs.mkdirSync(chatsDir, { recursive: true });
      let source = fs.readFileSync(path.join(FIXTURES, 'old-chat-worker-run.json'), 'utf8');
      let chatFile = path.join(chatsDir, 'oldchat00001.json');
      fs.writeFileSync(chatFile, source);
      let mtime = fs.statSync(chatFile).mtimeMs;
      let sg = new StateGraph({
        snapshotPath: path.join(tmpDir, 'state.json'),
        walPath: path.join(tmpDir, 'state.wal'),
        chatsDir,
      });
      let chat = sg.getChat('oldchat00001');
      let page = sg.getChatMessagePage('oldchat00001', { limit: 50 });
      await sg.flushChatWrites();
      assert.deepEqual(chat, JSON.parse(source));
      assert.deepEqual(page.messages, JSON.parse(source).messages);
      assert.equal(fs.readFileSync(chatFile, 'utf8'), source);
      assert.equal(fs.statSync(chatFile).mtimeMs, mtime);
      assert.ok(chat.messages.every(message => message.role !== 'event' && message.seq === undefined));
      assert.deepEqual(mergeClientChatMessages(chat.messages, chat.messages), chat.messages);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('redacts each planted secret form', () => {
    let text = redactText(plantedText());
    for (let value of [PLANTED.key, 'fixtureBearerValue1234567890', PLANTED.email, PLANTED.homePath]) {
      assert.equal(text.includes(value), false, value);
    }
    assert.equal(redactText('commit 0123456789abcdef0123456789abcdef01234567'), 'commit 0123456789abcdef0123456789abcdef01234567');
  });

  it('redacts local paths of every platform and words split by invisible characters', () => {
    let paths = [
      '/private/tmp/run-1/out.json',
      '/private/var/folders/ab/T/out.json',
      '/var/folders/ab/T/out.json',
      '/Volumes/Disk/out.json',
      'C:\\Users\\person\\out.json',
      'C:\\\\Users\\\\person\\\\out.json',
    ];
    for (let file of paths) assert.equal(redactText(`see ${file} now`), 'see [local-path] now', file);
    for (let key of [['sk', 'live', 'a1B2'.repeat(5)].join('_'), `glpat-${'a1B2'.repeat(6)}`, ['hf', 'a1B2'.repeat(9)].join('_')]) {
      assert.equal(redactText(`use ${key} now`), 'use [redacted-key] now');
    }
    assert.equal(redactText('mail per\u200bson@company\u2060.io now'), 'mail [email] now');
    assert.equal(redactText('pass\u200bword: hunter2'), 'password: [redacted]');
    for (let text of ['\u{1f468}\u200d\u{1f4bb} done', '\u0645\u06cc\u200c\u062e\u0648\u0627\u0647\u0645', '/var/log/system.log', '/tmp/x']) assert.equal(redactText(text), text);
  });

  it('redacts long text in linear time', () => {
    assert.equal(redactText(`to ${'a'.repeat(80)}@company.io, b@company.io.`), 'to [email], [email].');
    assert.equal(redactText('a@company.io%b@company.io'), '[email][email]');
    assert.equal(redactText('a@b.cc%'.repeat(2_000_000)).includes('@'), false);
    assert.equal(redactText(`${'eyJ'}${'a1B2'.repeat(600)}.${'a1B2'.repeat(3)}.${'a1B2'.repeat(3)}`), '[redacted-key]');
    assert.equal(redactText(`${'-token'.repeat(100)}_9f2c1a7b3d4e end`).includes('9f2c'), false);
    let started = performance.now();
    for (let part of ['a', '-token']) redactText(part.repeat(1_000_000 / part.length));
    assert.ok(performance.now() - started < 5_000);
  });

  it('keeps ordinary words that name credentials and hides the values fused to them', () => {
    let readable = [
      'Resuming the chat session',
      'New session: the context reached its compaction threshold of 4000 tokens',
      'Checkpoint restored into the turn (120 tokens)',
      'Worked: 48210 tokens, 3 sessions, token budget, secret-plan review',
    ];
    for (let text of readable) assert.equal(redactText(text), text);
    for (let fused of ['session_9f2c1a7b3d4e', 'tokenFxAbC123dEf456', 'secret_42abcdef', 'api_key_fixture_12345678']) {
      assert.equal(redactText(`value ${fused} end`), 'value [redacted] end', fused);
    }
    assert.equal(redactText('sessionId: fixture-0000-1111'), 'sessionId: [redacted]');
    assert.equal(redactText('token=fixture-plain-value'), 'token: [redacted]');
  });
});
