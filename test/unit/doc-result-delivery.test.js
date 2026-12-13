import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID } from '../../src/iso/workflow-board.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';
import { createDocResultDelivery } from '../../src/node/google-workspace/doc-result-delivery.js';

const DOC = 'doc-result-fixture';

// A Doc stub: a revision that grows with every write, and the writes it took.
function createDoc(revision = 1) {
  let doc = {
    revision,
    writes: [],
    async revisionOf(id) {
      assert.equal(id, DOC);
      return String(doc.revision);
    },
    async write({ documentId, text }) {
      doc.writes.push({
        documentId,
        text,
      });
      doc.revision += 1;
    },
  };
  return doc;
}

function createJournal() {
  let entries = new Map();
  return {
    entries,
    get: key => entries.get(key) ?? null,
    set: (key, entry) => entries.set(key, entry),
  };
}

function cardWith(resultDocument, inputRevision = 1) {
  return {
    id: 'card-1',
    metadata: {
      resultDocument,
      tracker: {
        revision: inputRevision,
      },
    },
  };
}

describe('revision-guarded result delivery', () => {
  it('records the baseline once per task input revision', async () => {
    let doc = createDoc(7);
    let delivery = createDocResultDelivery({
      revisionOf: doc.revisionOf,
      write: doc.write,
      journal: createJournal(),
      now: () => 100,
    });
    let first = await delivery.baseline(cardWith({
      documentId: DOC,
    }), 1);
    assert.equal(first.baseRevision, '7');
    assert.equal(first.inputRevision, 1);
    assert.equal(await delivery.baseline(cardWith(first), 1), null);
    doc.revision = 9;
    let amended = await delivery.baseline(cardWith(first), 2);
    assert.equal(amended.baseRevision, '9');
    assert.equal(amended.inputRevision, 2);
  });

  it('writes onto the baseline revision exactly once', async () => {
    let doc = createDoc(3);
    let journal = createJournal();
    let delivery = createDocResultDelivery({
      revisionOf: doc.revisionOf,
      write: doc.write,
      journal,
    });
    let input = {
      card: cardWith({
        documentId: DOC,
        baseRevision: '3',
        inputRevision: 1,
      }),
      run: {
        id: 'run-1',
        inputRevision: 1,
      },
      text: 'Result',
      currentInputRevision: () => 1,
    };
    let delivered = await delivery.deliver(input);
    assert.equal(delivered.status, 'delivered');
    assert.equal(delivered.revision, '4');
    let replay = await delivery.deliver(input);
    assert.equal(replay.status, 'delivered');
    assert.equal(replay.replay, true);
    assert.equal(doc.writes.length, 1);
  });

  it('reports a changed document as a conflict without writing', async () => {
    let doc = createDoc(5);
    let delivery = createDocResultDelivery({
      revisionOf: doc.revisionOf,
      write: doc.write,
      journal: createJournal(),
    });
    let result = await delivery.deliver({
      card: cardWith({
        documentId: DOC,
        baseRevision: '3',
        inputRevision: 1,
      }),
      run: {
        id: 'run-1',
        inputRevision: 1,
      },
      text: 'Result',
      currentInputRevision: () => 1,
    });
    assert.equal(result.status, 'conflict');
    assert.equal(result.reason, 'document_changed');
    assert.equal(result.currentRevision, '5');
    assert.equal(doc.writes.length, 0);
  });

  it('fences a result of an older task input revision, also when it changes during the check', async () => {
    let doc = createDoc(3);
    let delivery = createDocResultDelivery({
      revisionOf: doc.revisionOf,
      write: doc.write,
      journal: createJournal(),
    });
    let card = cardWith({
      documentId: DOC,
      baseRevision: '3',
      inputRevision: 1,
    });
    let older = await delivery.deliver({
      card,
      run: {
        id: 'run-old',
        inputRevision: 1,
      },
      text: 'Result',
      currentInputRevision: () => 2,
    });
    assert.equal(older.status, 'stale');
    assert.deepEqual([
      older.runRevision,
      older.cardRevision,
    ], [
      1,
      2,
    ]);

    let cardRevision = 1;
    let amendingDoc = {
      ...doc,
      revisionOf: async (id) => {
        cardRevision = 2;
        return doc.revisionOf(id);
      },
    };
    let racing = createDocResultDelivery({
      revisionOf: amendingDoc.revisionOf,
      write: doc.write,
      journal: createJournal(),
    });
    let amended = await racing.deliver({
      card,
      run: {
        id: 'run-racing',
        inputRevision: 1,
      },
      text: 'Result',
      currentInputRevision: () => cardRevision,
    });
    assert.equal(amended.status, 'stale');
    assert.equal(doc.writes.length, 0);
  });

  it('does not repeat an unconfirmed write', async () => {
    let doc = createDoc(3);
    let journal = createJournal();
    let delivery = createDocResultDelivery({
      revisionOf: doc.revisionOf,
      write: doc.write,
      journal,
    });
    journal.set('card-1:run-1', {
      status: 'writing',
    });
    doc.revision = 4;
    let result = await delivery.deliver({
      card: cardWith({
        documentId: DOC,
        baseRevision: '3',
        inputRevision: 1,
      }),
      run: {
        id: 'run-1',
        inputRevision: 1,
      },
      text: 'Result',
      currentInputRevision: () => 1,
    });
    assert.equal(result.status, 'conflict');
    assert.equal(result.reason, 'unconfirmed_write');
    assert.equal(doc.writes.length, 0);
  });
});

// The autonomous release tail closes a card with a result document only after the result is written onto
// the revision its work started from; a changed document parks it for a person's decision.
describe('release tail delivers the result document', () => {
  let tmpDir;
  let sg;
  let now;
  let idSeq;
  let doc;
  let service;

  function createService() {
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => now++,
      makeId: prefix => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir,
      proxyManager: {
        requestFromChild: async () => ({
          content: [
            {
              type: 'text',
              text: 'Started task 00000001-0000-4000-8000-000000000000',
            },
          ],
          structuredContent: {
            taskId: '00000001-0000-4000-8000-000000000000',
          },
        }),
        chatWsServer: {
          taskChatMap: new Map(),
        },
      },
      defaultPrincipal: humanPrincipal({
        transport: {
          channel: 'loopback',
        },
        label: 'local-human',
      }),
      worktreeOps: {
        isGitRepo: async () => false,
        reapOrphanWorktrees: async () => [],
      },
      probeReleaseGate: () => ({
        available: false,
        reason: 'not a git work tree',
      }),
      probeReleaseTests: async () => ({
        available: false,
      }),
      docResultDelivery: createDocResultDelivery({
        revisionOf: doc.revisionOf,
        write: doc.write,
        journal: {
          get: key => sg.get(`docResultDeliveries/${key}`) ?? null,
          set: (key, entry) => sg.commit([
            {
              op: 'set',
              path: `docResultDeliveries/${key}`,
              value: entry,
            },
          ], 'test'),
        },
      }),
    });
    service.updateWorkflowBoard({
      mode: 'autonomous',
      automation: {
        publishMode: 'after_audit',
      },
    }, {
      gatedBy: 'board.control',
    });
  }

  function plantAuditedCard(id, baseRevision) {
    service.createOrUpdateCard({
      id,
      title: `Card ${id}`,
      body: 'Work item.',
      columnId: 'in-progress',
      projectId: 'agent-portal',
      domain: 'backend',
      owner: 'orchestrator',
      acceptanceCriteria: [
        'Done',
      ],
      actor: 'test',
      metadata: {
        deliverable: 'result',
        resultDocument: {
          documentId: DOC,
          baseRevision,
          inputRevision: null,
        },
      },
    });
    service.createOrUpdateCard({
      cardId: id,
      checks: {
        audit: 'passed',
      },
    }, humanPrincipal({
      id: 'code-reviewer',
      label: 'code-reviewer',
    }));
    let card = service.getCard(id);
    let run = (runId, at) => ({
      schema: 'workflow-run/v1',
      id: runId,
      boardId: DEFAULT_WORKFLOW_BOARD_ID,
      cardId: id,
      status: 'completed',
      taskIds: [
        `task-${runId}`,
      ],
      startedAt: at - 50,
      updatedAt: at,
      completedAt: at,
      leaseOwner: 'code-reviewer',
    });
    sg.commit([
      {
        op: 'set',
        path: `workflowCards/${id}`,
        value: {
          ...card,
          columnId: 'quality-audit',
          lifecycle: 'idle',
        },
      },
      {
        op: 'set',
        path: `workflowRuns/work-${id}`,
        value: run(`work-${id}`, 900),
      },
      {
        op: 'set',
        path: `workflowRuns/audit-${id}`,
        value: run(`audit-${id}`, 950),
      },
    ], 'test:plant-audited');
  }

  function drive(id) {
    let task = (runId, text) => [
      `task-${runId}`,
      {
        id: `task-${runId}`,
        status: 'completed',
        events: [
          {
            text,
          },
        ],
      },
    ];
    return service.reconcileWorkflowRuntimeTasks({
      boardId: DEFAULT_WORKFLOW_BOARD_ID,
    }, new Map([
      task(`work-${id}`, 'The written result.'),
      task(`audit-${id}`, 'WORKFLOW_RESULT: pass'),
    ]), {
      drive: true,
    });
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'doc-result-delivery-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    now = 1000;
    idSeq = 0;
    doc = createDoc(3);
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  it('records the document revision the work starts from at the first delegation', async () => {
    createService();
    service.createOrUpdateCard({
      id: 'starting',
      title: 'Card starting',
      body: 'Work item.',
      columnId: 'ready',
      projectId: 'agent-portal',
      domain: 'backend',
      owner: 'orchestrator',
      acceptanceCriteria: [
        'Done',
      ],
      actor: 'test',
      metadata: {
        resultDocument: {
          documentId: DOC,
        },
      },
    });

    await service.orchestrateWorkItem({
      cardId: 'starting',
      force: true,
    });

    assert.equal(service.getCard('starting').metadata.resultDocument.baseRevision, '3');
  });

  it('writes the work result onto the baseline and closes the card', async () => {
    createService();
    plantAuditedCard('delivered', '3');

    await drive('delivered');

    let card = service.getCard('delivered');
    assert.equal(card.columnId, 'done');
    assert.deepEqual(doc.writes, [
      {
        documentId: DOC,
        text: 'The written result.',
      },
    ]);
    assert.equal(card.metadata.resultDelivery.status, 'delivered');
    assert.equal(card.metadata.resultDelivery.revision, '4');
  });

  it('parks the card for a decision when the document changed since the work started', async () => {
    createService();
    plantAuditedCard('changed', '2');

    await drive('changed');

    let card = service.getCard('changed');
    assert.notEqual(card.columnId, 'done');
    assert.equal(card.metadata.escalation.kind, 'needs_decision');
    assert.match(card.metadata.escalation.lastEscalation.detail, /changed since the work started/);
    assert.equal(card.metadata.resultDelivery.status, 'conflict');
    assert.equal(card.metadata.resultDocument.baseRevision, null);
    assert.equal(doc.writes.length, 0);
  });
});
