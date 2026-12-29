import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path, { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { StateGraph } from '../../src/node/state-graph.js';
import {
  extractFinalAgentResponse,
  formatProviderFallbackMessage,
  isTerminalTaskNotificationType,
  reportedEstimate,
  TaskRouter,
} from '../../src/node/proxy/task-router.js';
import { ChatWsServer } from '../../src/node/proxy/chat-ws-server.js';
import { applyRunEvent } from '../../src/node/chat-events/run-events.js';
import { mergeRunToolMessages } from '../../src/node/chat-events/run-result.js';
import {
  codexSnapshot,
  normalizeCodexEvent,
} from '../../packages/agent-pool-mcp/src/runner/codex-stream-events.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const TASK_ROUTER_PATH = resolve(__dirname, '../../src/node/proxy/task-router.js');
const WS_OPEN = 1;

function createWsClient() {
  return {
    readyState: WS_OPEN,
    messages: [],
    send(data) {
      this.messages.push(JSON.parse(data));
    },
  };
}

/** @param {import('node:test').TestContext} t */
function createRouter(t) {
  let tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'task-router-terminal-'));
  let sg = new StateGraph({
    snapshotPath: path.join(tmpDir, 'state.json'),
    walPath: path.join(tmpDir, 'state.wal'),
    chatsDir: path.join(tmpDir, 'chats'),
  });
  t.after(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  return {
    sg,
    router: new TaskRouter({ stateGraph: sg, broadcastMonitor() {} }),
  };
}

describe('TaskRouter terminal lifecycle handling', () => {
  it('treats cancelled as a terminal task notification', () => {
    assert.equal(isTerminalTaskNotificationType('done'), true);
    assert.equal(isTerminalTaskNotificationType('error'), true);
    assert.equal(isTerminalTaskNotificationType('cancelled'), true);
    assert.equal(isTerminalTaskNotificationType('lost'), true);
    assert.equal(isTerminalTaskNotificationType('event'), false);
  });

  it('finalizes cancelled tasks without fetching a final result report', () => {
    let source = fs.readFileSync(TASK_ROUTER_PATH, 'utf8');

    assert.match(source, /if \(type === 'cancelled'\) \{\n\s+this\._finalizeCancelledTask/);
    assert.match(source, /status: 'cancelled'/);
    assert.match(source, /sg\.updateChatTask\(chatId, null, \{ expectedTaskId: taskId \}\)/);
    assert.match(source, /sg\.updateChat\(chatId, \{ lastTaskStatus: 'cancelled' \}\)/);
  });

  it('uses nullish fallbacks for falsy task result payload fields', () => {
    let msgs = [];
    let state = { phase: 'thinking' };
    applyRunEvent(msgs, 'task-falsy', { type: 'tool_use', id: 'call-1', name: 'Count', parameters: {} }, state);
    applyRunEvent(msgs, 'task-falsy', { type: 'tool_result', tool_use_id: 'call-1', output: 0, status: 'success' }, state);
    assert.equal(msgs[0].result, 0);
    assert.equal(msgs[0].resultUnavailableReason, null);

    let merged = mergeRunToolMessages([], 'task-falsy', {
      toolCalls: [{ id: 'call-2', name: 'Count', args: {} }],
      toolResults: [{ id: 'call-2', output: 0, status: 'success' }],
    });
    assert.equal(merged[0].result, 0);
    assert.equal(merged[0].resultUnavailableReason, null);
  });

  it('preserves tool correlation and timing fields in cached task events', (t) => {
    let { router, sg } = createRouter(t);
    let taskId = 'task-timing';
    let common = {
      type: 'tool_result',
      tool_id: 'tool',
      tool_use_id: 'use',
      call_id: 'call',
      durationMs: 0,
      elapsedMs: 20,
      duration_ms: 10,
      elapsed_ms: 30,
      startedAt: 100,
      completedAt: 110,
    };
    let variants = [
      { ts: 0, id: 'explicit', toolCall: { id: 'ignored' } },
      { timestamp: 111, toolCall: { id: 'camel' } },
      { time: 112, tool_call: { id: 'snake' } },
      { createdAt: 113, part: { id: 'part' } },
    ];
    for (let variant of variants) {
      router.route({
        params: {
          taskId,
          type: 'event',
          data: { ...common, ...variant },
        },
      });
    }
    let task = sg.get(`tasks/${taskId}`);
    assert.deepEqual(task.events, [
      { ...common, ts: 0, id: 'explicit' },
      { ...common, ts: 111, id: 'camel' },
      { ...common, ts: 112, id: 'snake' },
      { ...common, ts: 113, id: 'part' },
    ]);
    assert.equal(task.lastEventAt, 113);
  });

  it('reconciles streamed, replayed and final tools by task and call including repeated commands', () => {
    let first = { type: 'command_execution', id: 'item_1', command: 'pwd', aggregated_output: 'one' };
    let repeat = { ...first, id: 'item_2', aggregated_output: 'two', exit_code: 1 };
    let mcp = { type: 'mcp_tool_call', id: 'item_3', tool: 'read', arguments: {}, output: 'three' };
    let items = [first, repeat, first, mcp, { type: 'file_change', id: 'item_4', changes: [] }];
    let events = items.map(item => ({ type: 'item.completed', item }));
    let msgs = [];
    let state = { phase: 'thinking' };
    applyRunEvent(msgs, 'other', { type: 'tool_use', id: first.id, name: 'other' }, state);
    applyRunEvent(msgs, 'legacy', { type: 'tool_use', name: 'legacy' }, state);
    for (let [index, event] of events.entries()) {
      for (let data of normalizeCodexEvent(event, index)) {
        if (data.type === 'tool_result' && data.tool_use_id === mcp.id) continue;
        applyRunEvent(msgs, 'current', data, state);
      }
    }
    let result = codexSnapshot(events, Date.now(), null);
    let closed = mergeRunToolMessages(msgs, 'current', result);
    assert.deepEqual(closed.slice(0, 2), msgs.slice(0, 2));
    assert.deepEqual(closed.slice(2).map(m => [m.key, m.name, m.result, m.status]), [
      ['current|tool:item_1', 'shell', 'one', 'success'],
      ['current|tool:item_2', 'shell', 'two', 'error'],
      ['current|tool:item_3', 'read', 'three', 'success'],
      ['current|tool:item_4', 'file_change', '', 'success'],
    ]);
    let reopened = JSON.parse(JSON.stringify(closed));
    assert.deepEqual(mergeRunToolMessages(reopened, 'current', result), closed);
  });

  it('keeps a recovered warning outside the tool history and the answer', () => {
    let msgs = [];
    let warning = { type: 'runner_warning', seq: 12, content: 'A request was denied.' };
    let { events } = applyRunEvent(msgs, 'current', warning, { phase: 'responding' });
    assert.equal(msgs.length, 0);
    assert.equal(events[0].event.status, 'warning');
    assert.equal(events[0].event.summary, warning.content);
    assert.equal(events[0].event.key, 'current|pool:12');
  });

  it('extracts the final agent response without terminal report sections', () => {
    let text = [
      '# Task Result',
      'Prompt echo that must not be rendered.',
      '## Agent Response',
      'pong',
      '',
      '---',
      '## Stats',
      '- Exit code: 0',
    ].join('\n');

    assert.equal(extractFinalAgentResponse(text), 'pong');
  });

  it('keeps markdown separators that introduce a closure packet', () => {
    let text = [
      '# Task Result',
      '## Agent Response',
      'Now I have all the evidence I need.',
      '',
      '---',
      '',
      '## Workflow Kanban MVP Closure Audit',
      '',
      'All acceptance criteria are covered.',
      '',
      'WORKFLOW_KANBAN_MVP_CLOSURE_AUDIT:PASS',
      'WORKFLOW_RESULT: completed',
      '',
      '---',
      '## Stats',
      '- Exit code: 0',
    ].join('\n');

    assert.equal(
      extractFinalAgentResponse(text),
      [
        'Now I have all the evidence I need.',
        '',
        '---',
        '',
        '## Workflow Kanban MVP Closure Audit',
        '',
        'All acceptance criteria are covered.',
        '',
        'WORKFLOW_KANBAN_MVP_CLOSURE_AUDIT:PASS',
        'WORKFLOW_RESULT: completed',
      ].join('\n'),
    );
  });

  it('removes progress preface when a closure packet follows it', () => {
    let text = [
      '# Task Result',
      '## Agent Response',
      'I’ll read the board projection first.',
      'I’m checking the latest task evidence before writing the packet.',
      'completed',
      '',
      '**Workflow QA Classification**',
      'card-1: PASS.',
      '',
      'WORKFLOW_RESULT: completed',
      '',
      '---',
      '## Stats',
      '- Exit code: 0',
    ].join('\n');

    assert.equal(
      extractFinalAgentResponse(text),
      [
        '**Workflow QA Classification**',
        'card-1: PASS.',
        '',
        'WORKFLOW_RESULT: completed',
      ].join('\n'),
    );
  });

  it('keeps agent failure diagnostics before the terminal stats section', () => {
    let text = [
      '## [ERR] Agent Failed (exit code 1)',
      '',
      'The agent process terminated without producing a response.',
      '',
      '---',
      '',
      '### Errors',
      '',
      'Error loading config.toml: url is not supported for stdio',
      '',
      '---',
      '',
      '### Recovery',
      '',
      'Retry after fixing MCP configuration.',
      '',
      '---',
      '',
      '## Stats',
      '',
      '- Exit code: 1',
    ].join('\n');

    let body = extractFinalAgentResponse(text);
    assert.match(body, /Agent Failed/);
    assert.match(body, /url is not supported for stdio/);
    assert.match(body, /Retry after fixing MCP configuration/);
    assert.doesNotMatch(body, /## Stats/);
  });

  it('formats provider fallback events as persistent chat messages', () => {
    assert.equal(
      formatProviderFallbackMessage({
        from: { provider: 'opencode', model: 'deepseek/deepseek-v4-pro' },
        to: { provider: 'codex', model: 'default' },
        reason: 'exit code 1',
      }),
      'Provider fallback: opencode/deepseek/deepseek-v4-pro -> codex/default. Reason: exit code 1',
    );

    let msgs = [];
    let change = applyRunEvent(msgs, 'task-fallback', {
      type: 'provider_fallback',
      from: { provider: 'opencode', model: 'deepseek/deepseek-v4-pro' },
      to: { provider: 'codex', model: 'default' },
      reason: 'exit code 1',
    }, { phase: 'thinking' });
    assert.equal(change.changed, true);
    assert.equal(msgs.length, 1);
    assert.equal(msgs[0].role, 'system');
    assert.equal(msgs[0].text, 'Provider fallback: opencode/deepseek/deepseek-v4-pro -> codex/default. Reason: exit code 1');
    assert.equal(Number.isFinite(msgs[0].ts), true);
  });

  it('reads the API-equivalent estimate of a run summary, in its current and its earlier wording', () => {
    let summary = label => [
      'Done.',
      '',
      '## Stats',
      '',
      '- Tokens: 120 total',
      '- Consultations: 1 (5 tokens, API-equivalent estimate $0.0020)',
      `- ${label}: $0.0123`,
      '- Exit code: 0',
    ].join('\n');
    assert.equal(reportedEstimate(summary('API-equivalent estimate')), 0.0123);
    assert.equal(reportedEstimate(summary('Cost')), 0.0123);
    assert.equal(reportedEstimate('- Tokens: 120 total'), null);
  });

  it('replaces streaming agent text with the normalized final response', test => {
    let { sg, router } = createRouter(test);
    let chatId = sg.createChat({}).id;
    sg.appendChatMessage(chatId, { role: 'agent', text: 'Draft', taskId: 'task', streaming: true });
    router.persistFinalTaskResult(chatId, 'task', '## Agent Response\n\nFinished\n\n## Stats\n- Exit code: 0');
    let answers = sg.getChat(chatId).messages.filter(message => message.role === 'agent');
    assert.deepEqual(answers.map(({ text, taskId, streaming }) => [text, taskId, streaming]), [
      ['Finished', 'task', false],
    ]);
  });

  it('tags persisted agent, tool, and completion messages with task id', () => {
    let msgs = [];
    let state = { phase: 'thinking' };
    applyRunEvent(msgs, 'task-tag', { type: 'message', role: 'assistant', content: 'Working' }, state);
    applyRunEvent(msgs, 'task-tag', { type: 'message', role: 'assistant', content: 'Working on it' }, state);
    applyRunEvent(msgs, 'task-tag', { type: 'tool_use', id: 'call-1', name: 'Bash', parameters: { command: 'ls' } }, state);
    assert.deepEqual(msgs.map(message => [message.role, message.taskId]), [
      ['agent', 'task-tag'],
      ['tool', 'task-tag'],
    ]);
    assert.equal(msgs[0].text, 'Working on it');

    let source = fs.readFileSync(TASK_ROUTER_PATH, 'utf8');
    assert.match(source, /msgs\.push\(\{ role: 'agent', text: body, taskId, streaming: false, ts: Date\.now\(\) \}\);/);
    assert.match(source, /role: 'thinking',\n\s+taskId,/);
  });

  it('broadcasts live terminal events after final result persistence', () => {
    let source = fs.readFileSync(TASK_ROUTER_PATH, 'utf8');
    let terminalBranch = source.slice(
      source.indexOf('let method = type ==='),
      source.indexOf('}).catch(err => {', source.indexOf('let method = type ===')),
    );

    assert.ok(terminalBranch.indexOf('this._persistFinalTaskResult') > -1);
    assert.ok(terminalBranch.indexOf('broadcastTaskEvent(taskId, method') > -1);
    assert.ok(
      terminalBranch.indexOf('this._persistFinalTaskResult')
        < terminalBranch.indexOf('broadcastTaskEvent(taskId, method'),
      'project transactions must be persisted and broadcast before chat.done/chat.error closes the client listener',
    );
  });

  it('broadcasts task events with the subscribed chat id when params are omitted', () => {
    let server = new ChatWsServer({ projectRoot: process.cwd() });
    let client = createWsClient();

    server.subscribe('task-1', client, 'chat-1');
    server.broadcastTaskEvent('task-1', 'chat.ping');

    assert.deepEqual(client.messages, [{
      method: 'chat.ping',
      params: { chatId: 'chat-1' },
    }]);
  });

  it('preserves an explicit event chat id when broadcasting task events', () => {
    let server = new ChatWsServer({ projectRoot: process.cwd() });
    let client = createWsClient();

    server.subscribe('task-1', client, 'subscribed-chat');
    server.broadcastTaskEvent('task-1', 'chat.meta', {
      chatId: 'event-chat',
      tokenCount: 3,
    });

    assert.deepEqual(client.messages, [{
      method: 'chat.meta',
      params: {
        chatId: 'event-chat',
        tokenCount: 3,
      },
    }]);
  });

  it('records the provider limit a run ended on together with its status', (t) => {
    let { router, sg } = createRouter(t);
    let providerLimit = { until: 5 };
    router.route({ params: { taskId: 'task-limited', type: 'error', data: { error: 'usage limit', result: { providerLimit } } } });
    assert.equal(sg.get('tasks/task-limited').status, 'error');
    assert.deepEqual(sg.get('tasks/task-limited').providerLimit, providerLimit);
  });

  it('records the suspension a run ended at together with its status', (t) => {
    let { router, sg } = createRouter(t);
    let seen = [];
    let commit = sg.commit.bind(sg);
    sg.commit = (...args) => {
      let result = commit(...args);
      let task = sg.get('tasks/task-parked');
      if (task?.status === 'done') seen.push(task.suspended ?? null);
      return result;
    };
    router.route({
      params: { taskId: 'task-parked', type: 'done', data: { result: { suspended: { reason: 'restart' }, sessionId: 's1' } } },
    });
    assert.deepEqual(seen[0], { reason: 'restart', sessionId: 's1' }, 'no reader sees a finished run first');
  });

  it('ignores a recovery answer contradicted by the notification or by the underlying result', t => {
    let { sg, router } = createRouter(t);
    let response = 'RECOVERY_DECISION: {"runId":"earlier"}';
    for (let [taskId, data] of [
      ['valid', { result: { response } }],
      ['lost', { error: 'unconfirmed', result: { response } }],
      ['interrupted', { result: { response, signal: 'SIGTERM' } }],
    ]) {
      router.route({ params: { taskId, type: 'done', data } });
      assert.equal(sg.get('tasks/' + taskId).recoveryFinal, taskId === 'valid' ? response : undefined);
    }
  });

  it('binds the review verdict only to the successful final task result at settlement', t => {
    let { router, sg } = createRouter(t);
    let response = 'COMPLETION_PROOF: PASS';
    for (let [taskId, result] of [
      ['review', { response }],
      ['mismatch', { response, taskId: 'other' }],
      ['partial', { response, softTimeout: true }],
      ['contradiction', { response: response + '\nWORKFLOW_RESULT: failed' }],
      ['tool-only', { toolCalls: [{ content: response }] }],
    ]) {
      sg.set(`tasks/${taskId}`, { status: 'running', events: [] }, 'test');
      router.route({ params: { taskId, type: 'done', data: result } });
      let task = sg.get(`tasks/${taskId}`);
      assert.deepEqual(task.reviewFinal, taskId === 'review' ? { taskId, verdict: 'pass', checklistFailed: false } : null);
    }
  });

  it('sets terminal StateGraph status from notification type when meta is absent', (t) => {
    let { router, sg } = createRouter(t);
    for (let type of ['done', 'error', 'cancelled', 'lost']) {
      let taskId = `task-${type}`;
      sg.set(`tasks/${taskId}`, { status: 'running', events: [] }, 'test');
      router.route({ params: { taskId, type, data: {} } });
      let task = sg.get(`tasks/${taskId}`);
      assert.equal(task.status, type);
      assert.equal(task.type, type);
      assert.ok(Number.isFinite(task.completedAt));
    }
  });

  it('extracts and strips <chat-title> server-side on first-turn completion without renaming subagent chats', (t) => {
    let { router, sg } = createRouter(t);
    let chat = sg.createChat({ name: 'New Chat', adapter: 'pool' });
    let taskId = 'task-title-1';
    let reply = 'Связь в порядке, готов к работе.\n\n<chat-title>Проверка связи</chat-title>';
    sg.appendChatMessage(chat.id, { role: 'user', text: 'Проверка связи' });
    sg.updateChatTask(chat.id, taskId);

    router.persistFinalTaskResult(chat.id, taskId, reply, Date.now() - 1000, { status: 'done' });

    let updated = sg.getChat(chat.id);
    assert.equal(updated.name, 'Проверка связи');
    let agentMsg = updated.messages.find(m => m.role === 'agent');
    assert.equal(agentMsg.text, 'Связь в порядке, готов к работе.');

    // Subagent/workflow chats must never be renamed by <chat-title>.
    let subChat = sg.createChat({ name: 'Workflow: Card 1', adapter: 'pool', parentChatId: chat.id });
    let subTaskId = 'task-title-2';
    sg.appendChatMessage(subChat.id, { role: 'user', text: 'Run' });
    sg.updateChatTask(subChat.id, subTaskId);
    router.persistFinalTaskResult(subChat.id, subTaskId, reply, Date.now() - 1000, { status: 'done' });
    assert.equal(sg.getChat(subChat.id).name, 'Workflow: Card 1');
  });
});
