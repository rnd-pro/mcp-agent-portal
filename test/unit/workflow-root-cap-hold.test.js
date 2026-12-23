import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { createBoardDispatcher } from '../../src/node/tracker-queue/board-dispatcher.js';
import { humanPrincipal } from '../../src/node/server/principal.js';

describe('workflow board root cap guards on a closed subtree', () => {
  let tmpDir;
  let sg;
  let now;
  let idSeq;
  let service;
  let boardId;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-root-cap-hold-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    now = 1000;
    idSeq = 0;
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => now++,
      makeId: prefix => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir,
      defaultPrincipal: humanPrincipal({
        transport: {
          channel: 'loopback',
        },
        label: 'local-human',
      }),
    });
    boardId = service.ensureBoard().id;
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  function makeCard(id, parentCardId = null, rootCardId = null) {
    return service.createOrUpdateCard({
      id,
      title: id,
      body: 'Work item.',
      columnId: 'backlog',
      projectId: 'agent-portal',
      parentCardId,
      ...(rootCardId ? {
        metadata: {
          rootCardId,
        },
      } : {}),
      actor: 'test',
    }).card;
  }

  function patchCard(cardId, patch) {
    sg.commit([
      {
        op: 'set',
        path: `workflowCards/${cardId}`,
        value: {
          ...sg.get(`workflowCards/${cardId}`),
          ...patch,
        },
      },
    ], {
      actor: 'test',
    });
  }

  function patchMetadata(cardId, metadata) {
    patchCard(cardId, {
      metadata: {
        ...sg.get(`workflowCards/${cardId}`).metadata,
        ...metadata,
      },
    });
  }

  function seedRun(cardId) {
    let id = `seed-run-${++idSeq}`;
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
          startedAt: 1,
          updatedAt: 2,
          completedAt: 2,
          taskIds: [],
        },
      },
    ], 'test:seed-run');
  }

  function capFanoutAt(fanout) {
    let result = service.updateWorkflowBoard({
      boardId,
      automation: {
        rootConvergence: {
          fanout,
        },
      },
    });
    assert.equal(result.ok, true);
  }

  // A closed root with one slice that ran, one that only has a worktree and one that never started.
  function breachedClosedRoot() {
    capFanoutAt(2);
    makeCard('root');
    makeCard('ran', 'root', 'root');
    makeCard('isolated', 'root', 'root');
    makeCard('fresh', 'root', 'root');
    seedRun('ran');
    patchMetadata('isolated', {
      worktree: {
        path: path.join(tmpDir, 'worktree'),
        branch: 'card/isolated',
      },
    });
    patchCard('root', {
      columnId: 'done',
    });
  }

  function cardEvents(cardId) {
    return Object.values(sg.get('workflowTransitions') ?? {}).filter(event => event.cardId === cardId);
  }

  function sweep() {
    return service.resolveRootConvergenceBreaches(boardId);
  }

  function assertGuarded(id, expectedColumn = 'backlog') {
    let { columnId, metadata } = service.getCard(id);
    assert.equal(columnId, expectedColumn, id);
    assert.equal(metadata.resolution, undefined);
    assert.equal(metadata.ownerEscalation, undefined);
    assert.equal(metadata.escalation, undefined);
    let block = metadata.orchestratorBlock;
    assert.equal(block.cause, 'root_convergence');
    assert.ok(Number.isFinite(block.at));
    assert.equal(block.at, metadata.rootConvergenceBreached.at);
    assert.match(block.detail, /fanout 4\/2/);
    let waiting = service.cardWaiting(id);
    assert.equal(waiting.reason, 'guard');
    assert.equal(waiting.owner, 'orchestrator');
    assert.equal(waiting.message, block.detail);
    assert.ok(!cardEvents(id).some(event => event.eventType === 'notification'));
  }

  it('keeps completed runs, worktrees and unstarted work with one routed return', () => {
    breachedClosedRoot();
    patchCard('ran', {
      columnId: 'in-progress',
    });
    let runs = service.getRunsForCard('ran');
    let closed = service.getCard('root');
    let worktree = service.getCard('isolated').metadata.worktree;

    let { resolved } = sweep();

    assert.equal(resolved.length, 1);
    assert.equal(resolved[0].cardId, 'ran');
    assert.equal(resolved[0].root, 'root');
    assertGuarded('ran', 'in-progress');
    assertGuarded('isolated');
    assertGuarded('fresh');
    assert.deepEqual(service.getRunsForCard('ran'), runs);
    assert.deepEqual(service.getCard('isolated').metadata.worktree, worktree);
    assert.deepEqual(service.getCard('root'), closed);
    let inbox = service.getCard('ran').metadata.returns;
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0].kind, 'discovered');
    assert.equal(inbox[0].routed, true);
    assert.equal(inbox[0].correlationId, 'ran');
    assert.equal(service.getCard('isolated').metadata.returns?.length ?? 0, 0);
    assert.equal(service.getCard('fresh').metadata.returns?.length ?? 0, 0);
  });

  it('keeps the queued admission in place and the hold through reconciliation', async () => {
    breachedClosedRoot();
    patchCard('ran', {
      lifecycle: 'queued',
    });
    sg.commit([
      {
        op: 'set',
        path: 'workflowQueueEntries/admission-ran',
        value: {
          admissionId: 'admission-ran',
          cardId: 'ran',
          boardId,
          columnId: 'backlog',
        },
      },
    ], {
      actor: 'test',
    });
    sweep();
    let held = service.getCard('ran');
    assert.equal(held.lifecycle, 'queued');
    assert.equal(sg.get('workflowQueueEntries/admission-ran').cardId, 'ran');

    assert.deepEqual(sweep().resolved, []);
    service.releaseDependencies(boardId);
    await service.reconcileWorkflowEscalations({
      boardId,
    });

    assertGuarded('ran');
    assert.deepEqual(service.getCard('ran'), held);
    assert.equal(service.perRootConvergenceAvailable(service.ensureBoard(), held).ok, false);
  });

  it('releases guards and exposes the original return only after the cap exceeds spend', () => {
    breachedClosedRoot();
    sweep();
    let inbox = service.getCard('ran').metadata.returns;

    capFanoutAt(4);
    assert.deepEqual(sweep().resolved, []);
    assert.equal(service.cardWaiting('ran').reason, 'guard');
    capFanoutAt(5);
    sweep();

    for (let id of ['ran', 'isolated', 'fresh']) {
      let { metadata } = service.getCard(id);
      assert.equal(metadata.orchestratorBlock, undefined);
      assert.equal(metadata.rootConvergenceBreached, undefined);
    }
    assert.deepEqual(service.getCard('ran').metadata.returns, inbox);
    assert.equal(service.cardWaiting('ran').reason, 'return');
    assert.equal(service.cardWaiting('isolated'), null);
    assert.equal(service.cardWaiting('fresh'), null);
  });

  it('retains dependency edges and clocks without triggering upstream cancellation', () => {
    breachedClosedRoot();
    patchCard('ran', {
      lifecycle: 'blocked',
      dependsOn: [
        {
          cardId: 'fresh',
          releaseWhen: 'card_done',
          onUpstreamFailure: 'cancel_self',
        },
      ],
    });
    patchMetadata('ran', {
      dependencyBlock: {
        blockedAt: 1,
      },
    });
    let original = service.getCard('ran');

    sweep();
    service.releaseDependencies(boardId);

    assertGuarded('ran');
    let held = service.getCard('ran');
    assert.equal(held.lifecycle, 'blocked');
    assert.deepEqual(held.dependsOn, original.dependsOn);
    assert.deepEqual(held.metadata.dependencyBlock, original.metadata.dependencyBlock);
    assertGuarded('fresh');
  });

  it('reports the descendant guard through the closed tracker root', async () => {
    breachedClosedRoot();
    let dispatcher = createBoardDispatcher({
      service,
      sourceId: 'json:test',
    });

    sweep();
    let report = await dispatcher.status('root');

    assert.equal(report.state, 'waiting');
    assert.equal(report.kind, 'guard');
    assert.equal(report.reason, service.getCard('ran').metadata.orchestratorBlock.detail);
  });

  it('keeps started and fresh descendants on a board without a decision lane', () => {
    let board = service.ensureBoard();
    let columns = board.columns.map(column => column.id === 'needs-decision'
      ? {
        ...column,
        automation: {
          ...column.automation,
          action: 'classify',
        },
      }
      : column);
    sg.commit([
      {
        op: 'set',
        path: `workflowBoards/${board.id}`,
        value: {
          ...board,
          columns,
        },
      },
    ], {
      actor: 'test',
    });
    breachedClosedRoot();

    sweep();

    for (let id of ['ran', 'isolated', 'fresh']) assertGuarded(id);
  });
});
