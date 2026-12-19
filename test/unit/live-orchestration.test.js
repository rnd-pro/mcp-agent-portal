import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createStateSync } from 'symbiote-ui/core';
import { processFeed } from '../../src/node/process-feed.js';
import { createDelegationPoller } from '../../web/panels/AgentChat/delegation-poller.js';
import { buildAgentProcessCanvasGraphModel } from '../../web/services/agent-process-graph.js';
import { LIVE_KEYS, liveOrchestration } from '../../web/services/live-orchestration.js';

function snapshot() {
  return {
    projects: { portal: { name: 'Portal' }, other: { name: 'Other' } },
    orchestrationMain: { chatId: 'main-chat' },
    projectOrchestrators: { portalOwner: { projectId: 'portal', chatId: 'owner-chat' } },
    chats: { shared: { projectId: 'portal' }, consult: { projectId: 'portal', consultationScope: 'read' } },
    workflowCards: {
      inbox: {
        metadata: {
          mainRequest: true, awaitingHuman: { stage: 'review' }, returns: [{ routed: true, terminal: true }],
        },
      },
      triage: { metadata: { mainRequest: true, awaitingHuman: { stage: 'approval' } } },
      work: {
        projectId: 'portal', parentCardId: 'inbox', dependsOn: [{ cardId: 'prereq' }],
        metadata: {
          returns: [{ runId: 'earlier', taskId: 'previous', payload: { message: 'private-text' } }],
        },
      },
      prereq: { projectId: 'portal' },
    },
    workflowRuns: {
      left: { cardId: 'work', status: 'running', taskIds: ['first'], projectOrchestrator: 'portalOwner' },
      right: { cardId: 'work', status: 'running', taskIds: ['second'], routing: { model: 'small' } },
    },
    tasks: {
      first: {
        chatId: 'shared', sessionId: 'session', agentSlug: 'coder', status: 'running',
        events: [
          { type: 'message', content: 'private-text' },
          { type: 'tool_use', name: 'mcp__team_memory__read', arguments: { value: 'private-text' }, seq: 8 },
          { type: 'tool_result', output: 'private-text', seq: 9 },
        ],
      },
      second: {
        chatId: 'shared', sessionId: 'session', agentSlug: 'coder', status: 'running', prompt: 'private-text',
      },
      expert: { chatId: 'consult', sessionId: 'unique', parentId: 'second', status: 'running' },
      outsider: { projectId: 'other', status: 'running' },
    },
  };
}

function hasEdge(graph, from, kind, to) {
  return graph.edges.some(edge =>
    edge.source.nodeId === from && edge.target.nodeId === to && edge.kind === kind);
}

test('concurrent runs keep distinct operations and private payloads stay out after reconnect', () => {
  let sync = createStateSync();
  let project = () => liveOrchestration(Object.fromEntries(LIVE_KEYS.map(key => [key, sync.get(key)])), {
    monitor: [
      { type: 'tool_use', name: 'read', id: 'request', taskId: 'second', seq: 40 },
      { type: 'tool_call', tool: 'mismatch', taskId: 'first', sessionId: 'unique', seq: 41 },
      { type: 'tool_call', tool: 'foreign', taskId: 'first', projectId: 'other', seq: 42 },
      { type: 'tool_call', tool: 'mcp__read', callId: 'a', sessionId: 'unique', args: 'private-text' },
      { type: 'tool_result', tool: 'mcp__read', callId: 'a', sessionId: 'unique', output: 'private-text' },
      { type: 'tool_call', tool: 'mcp__read', callId: 'a', sessionId: 'unique' },
      { type: 'tool_call', tool: 'unattributed', callId: 'b', sessionId: 'session' },
    ],
    host: {
      leases: [{ leaseId: 'cpu', taskId: 'second', usage: { peakRssMb: 42 }, command: 'private-text' }],
      waiting: [{
        leaseId: 'queued', taskId: 'first', requestedAt: 40,
        wait: { reason: 'host_memory', blockedBy: [{ leaseId: 'cpu' }], detail: 'private-text' },
      }],
    },
  });
  let state = snapshot();
  state.tasks.second.parentTaskId = 'first';
  state.tasks.second.events = [
    { type: 'tool_use', id: 'request', name: 'read', seq: 1, parameters: 'private-text' },
    { type: 'tool_result', tool_use_id: 'request', name: 'read', status: 'success', seq: 2 },
  ];
  sync.ingest({ method: 'snapshot', params: { state, v: 12 } });
  let before = project();
  assert.ok(hasEdge(before, 'run:left', 'task', 'task:first'));
  assert.ok(hasEdge(before, 'run:right', 'task', 'task:second'));
  assert.equal(hasEdge(before, 'run:right', 'task', 'task:first'), false);
  assert.ok(hasEdge(before, 'task:second', 'consultation', 'task:expert'));
  assert.ok(hasEdge(before, 'task:first', 'delegation', 'task:second'));
  let tools = before.nodes.filter(node => node.kind === 'tool');
  assert.deepEqual(tools.map(node => [node.id, node.state.status]), [
    ['tool:second:read:request', 'success'],
  ]);
  assert.ok(hasEdge(before, 'task:second', 'operation', 'lease:cpu'));
  assert.ok(hasEdge(before, 'lease:cpu', 'dependency', 'lease:queued'));
  assert.equal(before.nodes.find(node => node.id === 'lease:queued').params.wait, 'host_memory');
  assert.ok(hasEdge(before, 'task:expert', 'mcp', 'tool:expert:mcp__read:a'));
  assert.equal(before.nodes.find(node => node.id === 'tool:expert:mcp__read:a').state.status, 'completed');
  assert.ok(before.edges.some(edge => edge.kind === 'memory'));
  assert.equal(before.nodes.filter(node => node.kind === 'mcp').length, 1);
  assert.doesNotMatch(JSON.stringify(before), /private-text|unattributed/);
  let patch = { method: 'patch', params: { base: 12, v: 13, ops: [
    { op: 'merge', path: 'tasks/first', value: { status: 'done', completedAt: 1000 } },
    { op: 'merge', path: 'workflowRuns/left', value: { status: 'completed' } },
  ] } };
  assert.equal(sync.ingest(patch), 'applied');
  let after = project();
  assert.equal(after.nodes.find(node => node.id === 'task:first').params.status, 'done');
  assert.equal(after.nodes.find(node => node.id === 'task:second').params.status, 'running');
  assert.equal(state.tasks.first.status, 'running');
  let reconnected = structuredClone(state);
  Object.assign(reconnected.tasks.first, { status: 'done', completedAt: 1000 });
  reconnected.workflowRuns.left.status = 'completed';
  sync.ingest({ method: 'snapshot', params: { state: reconnected, v: 13 } });
  assert.equal(sync.ingest(patch), 'ignored');
  assert.deepEqual(project(), after);
  let canvas = buildAgentProcessCanvasGraphModel(after);
  assert.equal(new Set(canvas.nodes.map(node => node.id)).size, before.nodes.length);
  assert.equal(new Set(after.edges.map(edge => edge.id)).size, after.edges.length);
});

test('process links require a unique current lease and consistent project ownership', () => {
  let state = snapshot();
  state.tasks.first.pid = 42;
  let current = { leaseId: 'build', taskId: 'first', state: 'running' };
  let other = { leaseId: 'read', taskId: 'second', process: { rootPid: 42 } };
  let project = (leases, options = {}) => liveOrchestration(state, {
    host: { leases, history: [current] }, projectId: 'portal', ...options,
  });
  let first = graph => graph.nodes.find(node => node.id === 'task:first').params;
  let active = project([current, other]);
  assert.equal(first(active).leaseId, 'build');
  assert.ok(hasEdge(active, 'task:first', 'operation', 'lease:build'));
  assert.equal(first(project([current], { collapsed: true })).leaseId, 'build');
  assert.equal(first(project([current, { ...current, leaseId: 'another' }])).leaseId, undefined);
  let reconnected = project([other, { id: 'build', taskId: 'first' }]);
  assert.equal(first(reconnected).pid, 42);
  assert.equal(first(reconnected).leaseId, undefined);
  let visible = reconnected.nodes.filter(node => node.kind === 'operation');
  assert.deepEqual(visible.map(node => node.id), ['lease:read']);
  let rejected = project([
    current, { ...current, taskId: 'second' },
    { leaseId: 'ended', state: 'expired', taskId: 'first' },
    { leaseId: 'foreign', taskId: 'outsider', project: 'portal' },
    { leaseId: 'conflict', taskId: 'first', projectId: 'other' },
  ]);
  assert.equal(first(rejected).leaseId, undefined);
  assert.doesNotMatch(JSON.stringify(rejected), /lease:|outsider/);
});

test('a process subscription excludes cross-project children and closes when its chat disappears', () => {
  let state = snapshot();
  state.chats.shared.pendingTaskId = 'first';
  state.chats.consult.parentChatId = 'shared';
  state.chats.foreign = { projectId: 'other', parentChatId: 'shared' };
  state.tasks.outsider = { parentId: 'first', chatId: 'foreign', status: 'running' };
  let graph = Object.assign(new EventEmitter(), { get: key => state[key] });
  let updates = [];
  let refused;
  let stop = processFeed({
    graph, params: { view: 'process', chatId: 'shared' },
    publish: value => updates.push(value),
    fail: error => { refused = error; },
  });
  try {
    assert.deepEqual(updates[0].tasks.map(task => task.id).sort(), ['expert', 'first', 'second']);
    assert.doesNotMatch(JSON.stringify(updates[0]), /outsider|foreign|private-text/);
    state.tasks.outsider.status = 'failed';
    graph.emit('commit', { ops: [{ path: 'tasks/outsider' }] });
    assert.equal(updates.length, 1);
    delete state.chats.shared;
    graph.emit('commit', { ops: [{ path: 'chats/shared' }] });
    assert.match(refused.message, /unavailable/);
    assert.equal(graph.listenerCount('commit'), 0);
  } finally {
    stop();
  }
});

test('task settlement survives late updates and reconnect without re-opening finished cards', () => {
  let sync = createStateSync();
  let status;
  let source = { ...sync, onStatus(fn) { status = fn; return () => { status = null; }; } };
  let seen = [];
  let completed = 0;
  let board = createDelegationPoller({
    taskSource: source,
    onTasks: updates => seen.push(...Object.values(updates).map(item => item.status)),
    onFinished: () => { completed++; },
  });
  function deliver(first, second) {
    let tasks = { first: { status: first }, second: { status: second } };
    sync.ingest({ method: 'snapshot', params: { state: { tasks } } });
  }
  deliver('running', 'running');
  board.start(['first', 'second']);
  deliver('done', 'running');
  status('closed');
  deliver('running', 'running');
  status('open');
  deliver('running', 'lost');
  deliver('running', 'cancelled');
  assert.deepEqual(seen, ['running', 'running', 'done', 'lost']);
  assert.equal(completed, 1);
  assert.equal(board.running, false);
  assert.equal(status, null);
});

test('project scope excludes MAIN while delegation and approvals stay in the global graph', () => {
  let state = snapshot();
  state.workflowCards.barrier = {
    projectId: 'portal', lifecycle: 'blocked', dependsOn: ['work'],
  };
  state.workflowCards.foreignCard = { projectId: 'other' };
  state.chats.foreignChat = { projectId: 'other' };
  state.workflowRuns.foreignRun = { cardId: 'foreignCard', routing: { model: 'outside' } };
  state.tasks.local = {
    projectId: 'portal', chatId: 'foreignChat', workflowRunId: 'foreignRun', status: 'running',
  };
  let global = liveOrchestration(state);
  assert.ok(hasEdge(global, 'main', 'triage', 'card:inbox'));
  assert.ok(hasEdge(global, 'card:inbox', 'handoff', 'main'));
  assert.equal(hasEdge(global, 'card:triage', 'handoff', 'main'), false);
  assert.ok(hasEdge(global, 'card:inbox', 'approval', 'approval:inbox'));
  assert.ok(hasEdge(global, 'card:inbox', 'delegation', 'card:work'));
  assert.ok(hasEdge(global, 'card:prereq', 'dependency', 'card:work'));
  let scoped = liveOrchestration(state, { projectId: 'portal', collapsed: true });
  assert.doesNotMatch(JSON.stringify(scoped), /main-chat|inbox|outside|foreign|private-text|mcp__team/);
  assert.ok(hasEdge(scoped, 'project:portal', 'task', 'task:local'));
  assert.ok(hasEdge(scoped, 'card:work', 'dependency', 'card:barrier'));
  assert.equal(scoped.nodes.find(node => node.id === 'card:barrier').params.wait, 'dependency');
  assert.ok(hasEdge(scoped, 'orchestrator:portalOwner', 'orchestrator', 'run:left'));
  let ids = new Set(scoped.nodes.map(node => node.id));
  for (let edge of scoped.edges) {
    assert.ok(ids.has(edge.source.nodeId));
    assert.ok(ids.has(edge.target.nodeId));
  }
});
