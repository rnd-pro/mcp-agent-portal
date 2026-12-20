import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';

describe('workflow board per-root convergence breach resolution', () => {
  let tmpDir;
  let sg;
  let now;
  let idSeq;
  let service;
  let boardId;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-root-conv-resolve-'));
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
      makeId: (prefix) => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir,
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
    });
    boardId = service.ensureBoard().id;
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeCard({ parentCardId = null, rootCardId = undefined } = {}) {
    return service.createOrUpdateCard({
      title: `Card ${++idSeq}`,
      body: 'Work item.',
      columnId: 'backlog',
      projectId: 'agent-portal',
      parentCardId,
      ...(rootCardId !== undefined ? { metadata: { rootCardId } } : {}),
      actor: 'test',
    }).card;
  }

  function breachFanout() {
    let result = service.updateWorkflowBoard({
      boardId,
      automation: {
        rootConvergence: {
          fanout: 2,
        },
      },
    });
    assert.equal(result.ok, true);
    let root = makeCard();
    let child = makeCard({
      parentCardId: root.id,
      rootCardId: root.id,
    });
    return { root, child };
  }

  function sweep() {
    let result = service.resolveRootConvergenceBreaches(boardId);
    assert.equal(result.ok, true);
    return result.resolved;
  }

  it('guards the whole wave in place with one attributable return on the root', () => {
    let { root, child } = breachFanout();
    let nested = makeCard({
      parentCardId: child.id,
      rootCardId: root.id,
    });

    let resolved = sweep();

    assert.equal(resolved.length, 1);
    let [entry] = resolved;
    assert.equal(entry.cardId, root.id);
    assert.equal(entry.root, root.id);
    assert.deepEqual(entry.held, [root.id, child.id, nested.id]);
    assert.deepEqual(entry.breaches, [
      {
        dimension: 'fanout',
        limit: 2,
        spent: 3,
      },
    ]);
    for (let id of entry.held) {
      let card = service.getCard(id);
      assert.equal(card.columnId, 'backlog');
      assert.equal(card.metadata.resolution, undefined);
      assert.equal(card.metadata.escalation, undefined);
      assert.equal(card.metadata.ownerEscalation, undefined);
      let marker = card.metadata.rootConvergenceBreached;
      assert.equal(marker.root, root.id);
      assert.deepEqual(marker.breaches, entry.breaches);
      assert.equal(service.cardWaiting(id).reason, 'guard');
    }
    let { returns, orchestratorBlock } = service.getCard(root.id).metadata;
    assert.equal(returns.length, 1);
    assert.equal(returns[0].kind, 'discovered');
    assert.equal(returns[0].routed, true);
    assert.equal(returns[0].correlationId, root.id);
    assert.equal(returns[0].detail, orchestratorBlock.detail);
    assert.ok(returns[0].detail.includes(root.id));
    assert.equal(service.getCard(child.id).metadata.returns?.length ?? 0, 0);
    assert.equal(service.getCard(nested.id).metadata.returns?.length ?? 0, 0);
  });

  it('guards later children once without rewriting or waking the root again', () => {
    let { root, child } = breachFanout();
    sweep();
    let first = service.getCard(root.id);
    let heldChild = service.getCard(child.id);
    assert.deepEqual(sweep(), []);
    let late = makeCard({
      parentCardId: child.id,
      rootCardId: root.id,
    });

    let [entry] = sweep();

    assert.equal(entry.cardId, root.id);
    assert.deepEqual(entry.held, [late.id]);
    assert.equal(service.cardWaiting(late.id).reason, 'guard');
    assert.equal(service.getCard(late.id).metadata.returns?.length ?? 0, 0);
    assert.deepEqual(sweep(), []);
    assert.deepEqual(service.getCard(root.id), first);
    assert.deepEqual(service.getCard(child.id), heldChild);
  });

  it('retains the root and its children when the board has no decision lane', () => {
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
    let { root, child } = breachFanout();

    let [entry] = sweep();

    assert.equal(entry.cardId, root.id);
    for (let id of [root.id, child.id]) {
      assert.equal(service.getCard(id).columnId, 'backlog');
      assert.equal(service.cardWaiting(id).reason, 'guard');
    }
  });

  it('leaves an under-cap root untouched', () => {
    let root = makeCard();
    makeCard({
      parentCardId: root.id,
      rootCardId: root.id,
    });
    let initial = service.getCard(root.id);

    assert.deepEqual(sweep(), []);

    assert.deepEqual(service.getCard(root.id), initial);
  });

  it('routes through auto-closed ancestors to the first surviving grandchild', () => {
    let { root, child } = breachFanout();
    let nested = makeCard({
      parentCardId: child.id,
      rootCardId: root.id,
    });
    let closed = [root.id, child.id];
    sg.commit(closed.map(id => ({
      op: 'set',
      path: `workflowCards/${id}`,
      value: {
        ...service.getCard(id),
        columnId: 'done',
      },
    })), {
      actor: 'test',
    });
    let before = closed.map(id => service.getCard(id));

    let [entry] = sweep();

    assert.equal(entry.root, root.id);
    assert.equal(entry.cardId, nested.id);
    assert.deepEqual(entry.held, [nested.id]);
    assert.deepEqual(closed.map(id => service.getCard(id)), before);
    assert.equal(service.cardWaiting(nested.id).reason, 'guard');
    let inbox = service.getCard(nested.id).metadata.returns;
    assert.equal(inbox.length, 1);
    assert.equal(inbox[0].correlationId, nested.id);
    assert.equal(inbox[0].routed, true);
    assert.equal(inbox[0].kind, 'discovered');
  });
});
