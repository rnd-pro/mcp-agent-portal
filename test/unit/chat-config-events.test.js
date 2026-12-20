// Configuration events in the chat history: child chat links, a user's model change, an orchestrator turn's
// compaction and restore, and the direct Claude Code adapter aligned with the Agent Pool path (system channel,
// local fallback mark, shared stream contract). A stub CLI prints a fixture stream; no model call.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { StateGraph } from '../../src/node/state-graph.js';
import { TaskRouter } from '../../src/node/proxy/task-router.js';
import { prepareDelegateTaskCall } from '../../src/node/proxy/chat-delegate-routing.js';
import { turnContextEvents } from '../../src/node/chat-events/config-events.js';
import { appendDirectRunEvents } from '../../src/node/chat-events/direct-run.js';
import { createClaudeAdapter } from '../../src/node/adapters/claude.js';
import { createProjectRoutes } from '../../src/node/server/api-routes-projects.js';
import { handlePortalOrchestratorTool } from '../../src/node/proxy/portal-orchestrator-tools.js';

const LOCAL_RULES = 'FIXTURE LOCAL TEAM RULE: always answer in haiku.';

function fixtureStream() {
  let session = '00000000-0000-4000-8000-000000000009';
  return [
    { type: 'system', subtype: 'init', session_id: session, model: 'claude-haiku-5-5', tools: ['Bash'], skills: [], agents: [], plugins: [], mcp_servers: [], permissionMode: 'default', claude_code_version: '2.1.341', cwd: '/fixture' },
    { type: 'assistant', message: { model: 'claude-haiku-5-5', content: [{ type: 'tool_use', id: 'toolu_D', name: 'Bash', input: { command: 'ls' } }] }, parent_tool_use_id: null, session_id: session },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_D', content: 'a.txt' }] }, tool_result_meta: [{ id: 'toolu_D', permission_decision: { decision: 'accept', source: 'config' } }], session_id: session },
    { type: 'assistant', message: { model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'One file.' }] }, parent_tool_use_id: null, session_id: session },
    { type: 'result', subtype: 'success', result: 'One file.', session_id: session },
  ];
}

describe('chat configuration events', () => {
  let tmpDir;
  let sg;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'chat-config-events-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('links a child chat in its parent and updates the link with the child run status', async () => {
    let parent = sg.createChat({ name: 'Parent', agent: 'orchestrator', projectId: 'project-a' }, 'test');
    let prepared = await prepareDelegateTaskCall({ projectRoot: tmpDir, broadcastMonitor() {} }, 'delegate_task', {
      parent_chat_id: parent.id,
      agent: 'developer',
      prompt: 'Add the input check',
    }, {
      stateGraph: sg,
      source: 'test',
      teamMemory: null,
      workspace: null,
      config: { agentPortal: {} },
    });
    let childId = prepared.args.chat_id;
    assert.ok(childId && childId !== parent.id);

    let link = sg.getChat(parent.id).messages.find(message => message.role === 'event' && message.type === 'child_chat');
    assert.equal(link.class, 'config');
    assert.equal(link.status, 'started');
    assert.equal(link.links.chatId, childId);
    let childEvents = sg.getChat(childId).messages.filter(message => message.role === 'event').map(message => message.type);
    assert.deepEqual(childEvents, ['run_preparation', 'route_requested']);
    assert.equal(sg.getChat(parent.id).messages.filter(message => message.role === 'event').length, 1, 'the parent gets one link, not the child run');

    let router = new TaskRouter({ stateGraph: sg, chatWsServer: { taskChatMap: new Map(), chatSubscriptions: new Map() }, broadcastMonitor() {} });
    router.persistFinalTaskResult(childId, 'task-child', '## Agent Response\nDone.', Date.now(), null);
    let updated = sg.getChat(parent.id).messages.filter(message => message.role === 'event');
    assert.equal(updated.length, 1);
    assert.equal(updated[0].status, 'done');
    assert.equal(updated[0].seq, link.seq);
  });

  it('records a user model change with the previous and new value', async () => {
    let chat = sg.createChat({ name: 'Settings', model: 'claude-haiku-5-5', provider: 'claude' }, 'test');
    let routes = createProjectRoutes({ stateGraph: sg, broadcastMonitor() {} });
    let res = {
      status: 200,
      body: '',
      writeHead(status) {
        this.status = status;
      },
      setHeader() {},
      end(body) {
        this.body = body;
      },
    };
    let req = makeJsonRequest({ id: chat.id, model: 'claude-sonnet-5-5', name: 'Renamed' });
    await routes['POST /api/chats/update'](req, res);
    let events = sg.getChat(chat.id).messages.filter(message => message.role === 'event');
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'model_selected');
    assert.equal(events[0].class, 'config');
    assert.equal(events[0].source, 'owner');
    assert.equal(events[0].details.modelPrevious, 'claude-haiku-5-5');
    assert.equal(events[0].details.model, 'claude-sonnet-5-5');
    await routes['POST /api/chats/update'](makeJsonRequest({ id: chat.id, name: 'Renamed again' }), res);
    assert.equal(sg.getChat(chat.id).messages.filter(message => message.role === 'event').length, 1, 'a rename is no model change');
  });

  it('records a model change by the orchestrator tool update_chat as a Portal configuration event', async () => {
    let chat = sg.createChat({ name: 'Tool settings', model: 'claude-haiku-5-5', provider: 'claude' }, 'test');
    let update = args => handlePortalOrchestratorTool(null, 'update_chat', {
      chatId: chat.id,
      ...args,
    }, 'mcp-http', { stateGraph: sg });
    await update({ model: 'claude-sonnet-5-5', name: 'Renamed by the tool' });
    await update({ name: 'Renamed again' });
    let events = sg.getChat(chat.id).messages.filter(message => message.role === 'event');
    assert.equal(sg.getChat(chat.id).model, 'claude-sonnet-5-5');
    assert.equal(events.length, 1, 'a rename is no model change');
    assert.equal(events[0].type, 'model_selected');
    assert.equal(events[0].class, 'config');
    assert.equal(events[0].source, 'portal', 'an agent\'s change is not labelled as the owner\'s');
    assert.equal(events[0].details.actor, 'orchestrator');
    assert.equal(events[0].details.modelPrevious, 'claude-haiku-5-5');
    assert.equal(events[0].details.model, 'claude-sonnet-5-5');
  });

  it('describes an orchestrator turn\'s compaction and checkpoint restore as configuration', () => {
    let events = turnContextEvents({
      scope: 'main',
      budget: { tokens: 1000, source: 'policy' },
      compacted: { reason: 'context_budget', replacedSessionId: 'session-old', historyTokens: 1200 },
      restored: true,
      replayed: 2,
      rebuilt: false,
      tokens: { history: 0, turn: 300, checkpoint: 120 },
    }, { chatId: 'chat-1', at: 5 });
    assert.deepEqual(events.map(event => [event.type, event.class]), [
      ['session_compacted', 'config'],
      ['checkpoint_restored', 'config'],
    ]);
    assert.equal(JSON.stringify(events).includes('session-old'), false, 'the replaced session id stays out');
  });
});

describe('direct adapter aligned with the Agent Pool path', () => {
  let tmpDir;
  let oldPath;
  let oldConfigDir;
  let oldArgsFile;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'direct-adapter-'));
    oldPath = process.env.PATH;
    oldConfigDir = process.env.PORTAL_CONFIG_DIR;
    oldArgsFile = process.env.STUB_ARGS_FILE;
    process.env.PORTAL_CONFIG_DIR = path.join(tmpDir, 'config');
    fs.mkdirSync(path.join(tmpDir, 'config', 'context', 'team'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'config', 'context', 'team', 'team-rules.md'), LOCAL_RULES);
    process.env.STUB_ARGS_FILE = path.join(tmpDir, 'args.json');
    let bin = path.join(tmpDir, 'bin');
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'claude'), `#!/usr/bin/env node
require('node:fs').writeFileSync(process.env.STUB_ARGS_FILE, JSON.stringify(process.argv.slice(2)));
for (const event of ${JSON.stringify(fixtureStream())}) console.log(JSON.stringify(event));
`);
    fs.chmodSync(path.join(bin, 'claude'), 0o755);
    process.env.PATH = `${bin}${path.delimiter}${oldPath}`;
  });

  afterEach(() => {
    process.env.PATH = oldPath;
    if (oldConfigDir === undefined) delete process.env.PORTAL_CONFIG_DIR;
    else process.env.PORTAL_CONFIG_DIR = oldConfigDir;
    if (oldArgsFile === undefined) delete process.env.STUB_ARGS_FILE;
    else process.env.STUB_ARGS_FILE = oldArgsFile;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('passes local rules through the system channel with the fallback mark and records it in the chat', async () => {
    let adapter = createClaudeAdapter();
    let result = await adapter.run({ prompt: 'List files', cwd: tmpDir, model: 'claude-haiku-5-5', timeout: 10 });
    let args = JSON.parse(fs.readFileSync(process.env.STUB_ARGS_FILE, 'utf8'));
    assert.equal(args[args.indexOf('-p') + 1], 'List files', 'the task text carries no injected rules');
    let system = args[args.indexOf('--append-system-prompt') + 1];
    assert.match(system, /LOCAL FALLBACK, not from Team Memory/);
    assert.match(system, /FIXTURE LOCAL TEAM RULE/);
    assert.equal(result.response, 'One file.');
    assert.deepEqual(result.events.map(block => [block.type, block.id ?? null, block.result ?? null]), [
      ['tool_use', 'toolu_D', 'a.txt'],
      ['text', null, null],
    ]);
    assert.equal(result.runEvents[0].type, 'run_instructions');
    assert.equal(result.runEvents[0].source, 'local-fallback');

    let sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    let chat = sg.createChat({ name: 'Direct', adapter: 'claude' }, 'test');
    appendDirectRunEvents(sg, chat.id, {
      type: 'claude',
      runEvents: result.runEvents,
      model: 'claude-haiku-5-5',
      reasoningEffort: 'high',
    });
    let events = sg.getChat(chat.id).messages;
    assert.deepEqual(events.map(event => [event.type, event.class]), [
      ['route_requested', 'config'],
      ['run_instructions', 'config'],
      ['run_init', 'observed'],
      ['model_observed', 'observed'],
    ]);
    assert.equal(events[0].details.requestedEffort, 'high');
    assert.equal(events[1].status, 'fallback');
    assert.equal(events[1].details.localFallback, true);
    assert.equal(JSON.stringify(events).includes('FIXTURE LOCAL TEAM RULE'), false, 'the rule text stays out of the chat');
    assert.ok(events.every(event => event.taskId === null && event.links?.chatId === chat.id));
    await sg.flushChatWrites();
  });
});

function makeJsonRequest(body) {
  let payload = Buffer.from(JSON.stringify(body));
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    on(event, handler) {
      if (event === 'data') handler(payload);
      if (event === 'end') handler();
      return this;
    },
    [Symbol.asyncIterator]: async function* iterate() {
      yield payload;
    },
  };
}
