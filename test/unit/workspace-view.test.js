import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { projectTabSummary } from '../../src/node/project-tab-summary.js';
import { createProjectTabs } from '../../src/node/project-tabs.js';
import { updateConfig } from '../../src/node/config-store.js';
import { runtimeSnapshot } from '../../src/node/runtime-snapshot/index.js';
import { workspaceView } from '../../src/node/workspace-view.js';

function openGraph(root = mkdtempSync(join(homedir(), 'workspace-view-'))) {
  return new StateGraph({
    snapshotPath: join(root, 'state.json'),
    walPath: join(root, 'state.wal'),
    chatsDir: join(root, 'chats'),
  });
}

function observe(graph, filters = {}, publish = () => {}) {
  let snapshots = [];
  let stop = workspaceView({
    graph, proxy: null, params: { view: 'workspace', ...filters },
    publish: snapshot => {
      snapshots.push(snapshot);
      publish(snapshot);
    },
    fail: error => { throw error; },
  });
  return { snapshots, stop };
}

function fixture(graph) {
  let service = createWorkflowBoardService({ stateGraph: graph, now: () => 100 });
  let board = service.ensureBoard();
  let closed = board.columns.find(column => column.automation?.action === 'close').id;
  let first = board.columns[0].id;
  let card = (id, projectId) => ({
    id, projectId, boardId: board.id, columnId: first, title: id, createdAt: 100, updatedAt: 200,
    body: 'detail only', entityRefs: { chatId: 'thread' },
  });
  graph.commit([
    { op: 'set', path: 'projects/a', value: { tab: { openedAt: 100 } } },
    { op: 'set', path: 'projects/b', value: { tab: { openedAt: 100, hiddenAt: 200 } } },
    { op: 'set', path: 'workflowCards/one', value: card('one', 'a') },
    { op: 'set', path: 'workflowCards/two', value: card('two', 'b') },
    { op: 'set', path: 'workflowCards/join', value: { ...card('join', 'a'), kind: 'join' } },
  ], 'fixture');
  return { service, board, first, closed };
}

test('a cold workspace read does not seed, migrate or allow commands and graph paths', () => {
  let graph = openGraph();
  let before = graph.getSnapshot();
  let { snapshots, stop } = observe(graph, { board: true });
  assert.ok(snapshots[0].board.columns.length);
  assert.deepEqual(graph.getSnapshot(), before);
  stop();
  for (let params of [{ board: true, importMarkdown: true }, { path: 'tasks' },
    { board: true, scope: 'project' }, { board: true, projectId: 'a/../b' }]) {
    assert.throws(() => observe(graph, params), /workspace/i);
  }
  assert.equal(graph.listenerCount('commit'), 0);
});

test('a workspace read of a MAIN card with an unread completed return writes nothing', () => {
  let graph = openGraph();
  let { board, first } = fixture(graph);
  let returned = (fromCardId) => ({
    eventId: `return-${fromCardId}`,
    kind: 'completed',
    actionable: true,
    raisedAt: 150,
    payload: {
      fromCardId,
    },
  });
  let card = (id, extra) => ({
    ...graph.get('workflowCards/one'),
    id,
    projectId: null,
    ...extra,
  });
  graph.commit([
    { op: 'set', path: 'workflowCards/main', value: card('main', {
      metadata: {
        mainRequest: true,
        returns: [returned('child')],
      },
    }) },
    { op: 'set', path: 'workflowCards/child', value: card('child', { parentCardId: 'main' }) },
    // A stored board of an older policy and a missing schema marker would both be written by a migration.
    { op: 'merge', path: `workflowBoards/${board.id}`, value: { metadata: { defaultPolicyVersion: 0 } } },
    { op: 'delete', path: 'workflowSchema' },
  ], 'fixture');
  let before = graph.getSnapshot();
  let { snapshots, stop } = observe(graph, { board: true });
  let shown = () => snapshots.at(-1).board.columns.flatMap(column => column.cards).find(item => item.id === 'main');
  // The board drops a stage return of an earlier version with its next pass; a read shows it and changes nothing.
  assert.equal(shown().waiting?.reason, 'return');
  assert.deepEqual(graph.getSnapshot(), before);
  let decision = board.columns.find(column => column.automation?.action === 'await_human').id;
  assert.notEqual(decision, first);
  graph.merge('workflowCards/child', { columnId: decision }, 'test');
  assert.equal(shown().waiting?.reason, 'return', 'the child asks, so MAIN acts on the return');
  stop();
});

test('a workspace transaction moves and removes cards without exposing the other project', () => {
  let graph = openGraph();
  let { service, board, first, closed } = fixture(graph);
  let existingListeners = graph.listenerCount('commit');
  let filters = { board: true, projectId: 'a', chatId: 'thread' };
  let { snapshots, stop } = observe(graph, filters, () => {
    if (graph.get('workflowCards/one')?.columnId === first) {
      graph.merge('workflowCards/one', { columnId: closed }, 'test');
    }
  });
  let last = () => snapshots.at(-1);
  assert.equal(snapshots.length, 2);
  assert.equal(snapshots[0].board.counts[first], 1);
  assert.equal(snapshots[0].counts.a.unseen, 0);
  assert.equal(last().board.counts[first], 0);
  assert.equal(last().board.counts[closed], 1);
  assert.deepEqual(last().counts, projectTabSummary(graph));
  assert.equal(last().counts.a.unseen, 1);
  assert.doesNotMatch(JSON.stringify(last().board), /detail only|"two"|"join"/);
  let expected = service.getBoardProjection({
    projectId: 'a', chatId: 'thread', cardView: 'face', includeEvents: false,
  });
  assert.deepEqual(last().board.columns, JSON.parse(JSON.stringify(expected.columns)));

  let previous = last().board;
  let run = { id: 'run', cardId: 'two', status: 'running', startedAt: 150 };
  graph.set('workflowRuns/run', run, 'test');
  assert.equal(last().counts.b.running, 1);
  assert.equal(last().board, previous);
  graph.merge('workflowRuns/run', { status: 'failed', updatedAt: 200 }, 'test');
  assert.equal(last().counts.b.error, 1);
  let count = snapshots.length;
  graph.merge('workflowRuns/run', { updatedAt: 250 }, 'test');
  graph.set('ui/theme', 'light', 'test');
  assert.equal(snapshots.length, count);
  graph.merge('workflowCards/one', { projectId: 'b' }, 'test');
  assert.equal(last().board.counts[closed], 0);
  assert.equal(last().counts.a, undefined);
  assert.equal(last().counts.b.unseen, 1);
  assert.doesNotMatch(JSON.stringify(last().board), /"one"/);
  graph.merge('workflowCards/one', { projectId: 'a' }, 'test');
  assert.equal(last().board.counts[closed], 1);
  let index = board.columns.findIndex(column => column.id === closed);
  graph.set(`workflowBoards/${board.id}/columns/${index}/automation/action`, 'await_human', 'test');
  assert.equal(last().counts.a.decision, 1);
  graph.commit([{ op: 'delete', path: 'workflowCards/one' }], 'test');
  assert.equal(last().counts.a, undefined);
  assert.equal(last().board.counts[closed], 0);
  stop();
  assert.equal(graph.listenerCount('commit'), existingListeners);
  graph.flush();
});

test('a lost seen acknowledgement never consumes a later completion, including across a restart', () => {
  let root = mkdtempSync(join(homedir(), 'workspace-seen-'));
  let graph = openGraph(root);
  let { closed } = fixture(graph);
  let time = 300;
  let tabs = createProjectTabs({ stateGraph: graph, now: () => time });
  let receipt = tabs.markSeen('a', 'cmd', 'owner');
  assert.equal(receipt.seenAt, 300);
  // Restart immediately without flushing or waiting for an async WAL append.
  graph = openGraph(root);
  graph.load();
  assert.equal(graph.get('projects/a/tab/seenAt'), 300);
  assert.deepEqual(Object.values(graph.get('projectSeenReceipts')), [receipt]);
  let { snapshots, stop } = observe(graph);
  graph.merge('workflowCards/one', { columnId: closed, updatedAt: 400 }, 'test');
  assert.equal(snapshots.at(-1).counts.a.unseen, 1);
  assert.equal(snapshots.at(-1).board, undefined);
  stop();
  graph.flush();

  let restored = openGraph(root);
  restored.load();
  time = 500;
  tabs = createProjectTabs({ stateGraph: restored, now: () => time });
  let version = restored.version;
  assert.deepEqual(tabs.markSeen('a', 'cmd', 'owner', true), receipt);
  assert.deepEqual(tabs.markSeen('a', 'cmd', 'owner'), receipt);
  assert.throws(() => tabs.markSeen('b', 'cmd', 'owner'), { status: 409 });
  assert.equal(tabs.markSeen('a', 'cmd', 'other', true), null);
  assert.equal(restored.version, version);
  assert.equal(projectTabSummary(restored).a.unseen, 1);
  let after = observe(restored);
  tabs.markSeen('a', 'later', 'owner');
  assert.equal(after.snapshots.at(-1).counts.a.unseen, 0);
  assert.equal(after.snapshots.length, 2);
  after.stop();
  restored.flush();
});

test('an open board shows and ends the low disk warning without a commit', (t) => {
  let warnBelow = lowDiskWarningMb => updateConfig((config) => {
    config.agentPortal = {
      ...config.agentPortal,
      hostResources: {
        lowDiskWarningMb,
      },
    };
  });
  let freeMb = 1024;
  let checks = new Set();
  t.mock.method(runtimeSnapshot, 'diskFreeMb', () => freeMb);
  t.mock.method(runtimeSnapshot, 'subscribeChecks', (listener) => {
    checks.add(listener);
    return () => checks.delete(listener);
  });
  let runCheck = () => {
    for (let listener of [...checks]) listener();
  };
  warnBelow(0);
  t.mock.timers.enable({
    apis: ['Date'],
    now: Date.now() + 120_000,
  });
  let graph = openGraph();
  fixture(graph);
  let { snapshots, stop } = observe(graph, { board: true });
  assert.equal(snapshots.at(-1).board.lowDisk, null);
  warnBelow(Number.MAX_SAFE_INTEGER);
  t.mock.timers.tick(60_000);
  runCheck();
  assert.ok(Number.isInteger(snapshots.at(-1).board.lowDisk.freeGb));
  warnBelow(0);
  t.mock.timers.tick(60_000);
  runCheck();
  assert.equal(snapshots.at(-1).board.lowDisk, null);
  assert.equal(snapshots.length, 3);
  stop();
});
