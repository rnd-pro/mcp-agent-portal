import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { createBoardDispatcher } from '../../src/node/tracker-queue/board-dispatcher.js';
import { humanPrincipal } from '../../src/node/server/principal.js';

// A root's run cap must never discard started work: a descendant with a run or a worktree is held for the
// owner, also when the root itself was already closed by its decomposition.
describe('workflow board root cap holds started work', () => {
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

  it('holds started descendants for the owner under a closed root and retires the rest', () => {
    breachedClosedRoot();

    sweep();

    for (let id of [
      'ran',
      'isolated',
    ]) {
      let card = service.getCard(id);
      assert.equal(card.columnId, 'needs-decision', `${id} is held`);
      assert.equal(card.metadata.resolution, undefined, `${id} is not discarded`);
      assert.equal(card.metadata.ownerEscalation.cause, 'root_convergence');
      assert.equal(card.metadata.escalation.kind, 'needs_decision');
      assert.match(card.metadata.escalation.lastEscalation.detail, /convergence cap \(fanout 4\/2\)/);
      assert.ok(cardEvents(id).some(event => event.eventType === 'notification'), `${id} notifies the owner`);
    }
    assert.equal(service.getCard('isolated').metadata.worktree.branch, 'card/isolated');
    assert.equal(service.getCard('fresh').columnId, 'rejected');
    assert.equal(service.getCard('fresh').metadata.resolution.status, 'cancelled');
    assert.equal(service.getCard('root').columnId, 'done');
  });

  it('does not re-park or re-notify on a later tick, and does not admit a held card', async () => {
    breachedClosedRoot();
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
    let version = service.getCard('ran').version;
    let events = cardEvents('ran').length;
    assert.equal(service.getCard('ran').columnId, 'needs-decision');

    sweep();
    service.releaseDependencies(boardId);
    await service.reconcileWorkflowEscalations({
      boardId,
    });

    assert.equal(service.getCard('ran').version, version);
    assert.equal(cardEvents('ran').length, events);
    assert.equal(sg.get('workflowQueueEntries/admission-ran') ?? null, null);
    assert.equal(service.perRootConvergenceAvailable(service.ensureBoard(), service.getCard('ran')).ok, false);
  });

  it('leaves a card moved out of the lane alone until a raised cap is breached again', () => {
    breachedClosedRoot();
    sweep();
    patchCard('ran', {
      columnId: 'backlog',
    });

    sweep();
    assert.equal(service.getCard('ran').columnId, 'backlog');

    capFanoutAt(3);
    sweep();
    assert.equal(service.getCard('ran').columnId, 'needs-decision');
  });

  it('keeps a held card when the dependency it cancels on was retired by the cap', () => {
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

    sweep();
    service.releaseDependencies(boardId);

    assert.equal(service.getCard('ran').columnId, 'needs-decision');
    assert.equal(service.getCard('ran').metadata.resolution, undefined);
  });

  it('reports the held card as the decision the closed tracker card waits for', async () => {
    breachedClosedRoot();
    let dispatcher = createBoardDispatcher({
      service,
      sourceId: 'json:test',
    });

    sweep();
    let report = await dispatcher.status('root');

    assert.equal(report.state, 'waiting');
    assert.equal(report.kind, 'decision');
    assert.match(report.reason, /convergence cap/);
  });

  it('retires started descendants on a board without a decision lane', () => {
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

    assert.equal(service.getCard('ran').columnId, 'rejected');
    assert.equal(service.getCard('isolated').columnId, 'rejected');
  });
});
