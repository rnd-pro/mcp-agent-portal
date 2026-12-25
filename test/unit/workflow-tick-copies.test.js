import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';

const FINISHED = 60;
const RUNS_PER_CARD = 3;

// A tick runs every minute over the whole board on the event loop. Copying the finished cards and their runs again and
// again stopped every other request for seconds. The copies are counted here, not the time.
describe('a reconcile tick over a large board', () => {
  let tmpDir;
  let sg;
  let now;
  let service;
  let boardId;
  let errors;
  let copies;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-tick-copies-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    now = 1_000_000;
    errors = [];
    copies = new Map();
    let idSeq = 0;
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => now++,
      makeId: prefix => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir,
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
      onReconcileTickError: err => errors.push(err),
    });
    boardId = service.ensureBoard().id;
    sg.commit([
      {
        op: 'set',
        path: `workflowBoards/${boardId}`,
        value: {
          ...service.ensureBoard(),
          mode: 'autonomous',
        },
      },
    ], 'test:mode');
    seedBoard();
  });

  afterEach(async () => {
    service.reconcileTick.stop();
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function addCard(id, patch = {}) {
    let { card } = service.createOrUpdateCard({
      id,
      title: `Card ${id}`,
      body: 'Work item.',
      columnId: 'backlog',
      projectId: 'agent-portal',
      actor: 'test',
      ...patch,
    });
    return card;
  }

  function addRun(id, cardId, patch = {}) {
    sg.commit([
      {
        op: 'set',
        path: `workflowRuns/${id}`,
        value: {
          schema: 'workflow-run/v1',
          id,
          boardId,
          cardId,
          status: 'completed',
          taskIds: [],
          tokens: 1,
          usage: {},
          cost: 0,
          startedAt: now,
          updatedAt: now,
          completedAt: now,
          ...patch,
        },
      },
    ], 'test:run');
  }

  function finishCard(id) {
    let card = addCard(id);
    sg.commit([
      {
        op: 'set',
        path: `workflowCards/${id}`,
        value: {
          ...card,
          columnId: 'done',
          metadata: {
            ...card.metadata,
            worktree: {
              path: path.join(tmpDir, 'copies', id),
              branch: `card/${id}`,
              repoRoot: tmpDir,
            },
          },
        },
      },
    ], 'test:finish');
  }

  // Finished cards with a worktree that an open card still reads, so every cleanup pass looks at all of them; an open
  // card with a recovery flag, a parent with open children, and a card that ran and stopped long ago.
  function seedBoard() {
    for (let index = 0; index < FINISHED; index += 1) {
      let id = `finished-${index}`;
      finishCard(id);
      for (let run = 0; run < RUNS_PER_CARD; run += 1) addRun(`${id}-run-${run}`, id);
    }
    // No open card reads this one, so the pass settles its worktree and writes the card.
    finishCard('unread');
    addCard('reader', {
      dependsOn: [
        ...Array.from({ length: FINISHED }, (_item, index) => ({ cardId: `finished-${index}` })),
        { cardId: 'stopped' },
      ],
    });
    addCard('stopped', { columnId: 'in-progress' });
    addRun('stopped-run', 'stopped', { status: 'lost' });
    addCard('parent');
    addCard('child', { parentCardId: 'parent' });
    addRun('parent-run', 'parent');
  }

  // Counts every JSON copy of a stored finished card or of one of its runs. A changed record is a new object.
  function countCopies() {
    copies.clear();
    let stored = [
      ...Object.values(sg.get('workflowCards')),
      ...Object.values(sg.get('workflowRuns')),
    ].filter(record => record.id.startsWith('finished-'));
    for (let record of stored) {
      Object.defineProperty(record, 'toJSON', {
        configurable: true,
        value() {
          copies.set(record.id, (copies.get(record.id) ?? 0) + 1);
          return { ...record };
        },
      });
    }
    return stored.length;
  }

  function freeze(value) {
    if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
    Object.freeze(value);
    Object.values(value).forEach(freeze);
  }

  it('copies no finished card and none of its runs', async () => {
    await service.reconcileTick.tickOnce();
    let count = countCopies();
    assert.equal(count, FINISHED * (1 + RUNS_PER_CARD));

    await service.reconcileTick.tickOnce();
    assert.deepEqual(errors, []);
    assert.deepEqual([...copies], []);

    // A read of the whole board does copy them, so the count works.
    service.getBoardProjection({ boardId });
    assert.equal(copies.size, count);
  });

  it('changes no stored record in place', async () => {
    let commits = [];
    sg.on('commit', ({ ops }) => commits.push(...ops.map(op => op.path)));
    ['workflowCards', 'workflowRuns'].forEach(name => Object.values(sg.get(name)).forEach(freeze));
    await service.reconcileTick.tickOnce();
    assert.deepEqual(errors, []);
    assert.ok(commits.includes('workflowCards/unread'), 'the tick wrote the card whose worktree it settled');
  });

  it('reads a run that was added, changed or removed since the tick before', async () => {
    await service.reconcileTick.tickOnce();
    let statuses = () => service.getRunsForCard('parent').map(run => `${run.id}:${run.status}`);
    assert.deepEqual(statuses(), ['parent-run:completed']);
    addRun('parent-earlier', 'parent', { startedAt: 1, status: 'failed' });
    assert.deepEqual(statuses(), ['parent-earlier:failed', 'parent-run:completed']);
    addRun('parent-earlier', 'parent', { startedAt: 1, status: 'cancelled' });
    assert.deepEqual(statuses(), ['parent-earlier:cancelled', 'parent-run:completed']);
    sg.commit([
      {
        op: 'delete',
        path: 'workflowRuns/parent-earlier',
      },
    ], 'test:delete');
    assert.deepEqual(statuses(), ['parent-run:completed']);
  });

  it('reads the runs of a card beside a run record without an id', () => {
    let runs = Object.values(sg.get('workflowRuns'));
    let [{ cardId }] = runs;
    let expected = service.getRunsForCard(cardId).map(run => run.id);
    sg.commit([
      {
        op: 'set',
        path: 'workflowRuns',
        value: Object.fromEntries([
          ...runs.slice(0, 5).map(run => [run.id, run]),
          ['damaged', { startedAt: runs[0].startedAt }],
          ['damaged-too', { startedAt: runs[0].startedAt }],
          ...runs.slice(5).map(run => [run.id, run]),
        ]),
      },
    ], 'test:damaged');
    assert.deepEqual(service.getRunsForCard(cardId).map(run => run.id), expected);
  });

  it('leaves a service that only projects the board readable', () => {
    // The state of a MAIN card is derived from its runs.
    let card = addCard('main', { projectId: null });
    sg.commit([
      {
        op: 'set',
        path: 'workflowCards/main',
        value: {
          ...card,
          metadata: { mainRequest: true },
        },
      },
    ], 'test:main');
    let reader = createWorkflowBoardService({
      stateGraph: sg,
      projectRoot: tmpDir,
      projectionOnly: true,
    });
    let answer = reader.getWorkspaceBoard({ boardId });
    assert.ok(JSON.stringify(answer).includes('Card parent'));
  });

  it('gives its callers copies, so a changed answer never changes the stored state', () => {
    let entry = service.enqueueWorkItem(service.ensureBoard(), service.getCard('child')).entry;
    assert.ok(entry);
    let before = JSON.stringify([
      sg.get('workflowCards'),
      sg.get('workflowRuns'),
      sg.get('workflowQueueEntries'),
    ]);
    let index = service.rootIndex(boardId);
    let answers = [
      ...service.descendantCardsOf('parent'),
      ...service.cardsBelow('parent'),
      ...service.getRunsForCard('parent'),
      ...service.listQueueEntries(boardId),
      service.enqueueWorkItem(service.ensureBoard(), service.getCard('child')).entry,
      ...index.byId.values(),
      service.getCard('parent'),
    ];
    assert.ok(answers.length > FINISHED + 5);
    for (let answer of answers) {
      answer.title = 'changed by reader';
      answer.status = 'changed by reader';
      if (answer.metadata) answer.metadata.changed = true;
      if (answer.taskIds) answer.taskIds.push('changed');
    }
    assert.equal(JSON.stringify([
      sg.get('workflowCards'),
      sg.get('workflowRuns'),
      sg.get('workflowQueueEntries'),
    ]), before);
  });
});
