import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';

function makeLedgerProxy() {
  let taskSeq = 0;
  return {
    requestFromChild: async (server, _method, payload) => {
      if (server === 'project-graph') {
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, skeleton: {}, files: [] }) }] };
      }
      if (server !== 'agent-pool') return { content: [{ type: 'text', text: 'ok' }] };
      let taskId = `${(++taskSeq).toString().padStart(8, '0')}-0000-4000-8000-000000000000`;
      return { content: [{ type: 'text', text: `Started task ${taskId}` }] };
    },
    chatWsServer: { taskChatMap: new Map() },
  };
}

describe('workflow board admission after a recorded commit decision', () => {
  let tmpDir;
  let sg;
  let now;
  let idSeq;
  let service;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'workflow-commit-admission-'));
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
      proxyManager: makeLedgerProxy(),
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
    });
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function makeExecuteCard({ decided, pending = false }) {
    let card = service.createOrUpdateCard({
      title: `Card ${++idSeq}`,
      body: 'Work that already has a commit decision.',
      columnId: 'in-progress',
      projectId: 'agent-portal',
      domain: 'backend',
      owner: 'orchestrator',
      assignedAgent: 'backend-engineer',
      resourceGroup: 'impl',
      acceptanceCriteria: ['No second execute run'],
      actor: 'test',
    }).card;
    if (!decided && !pending) return card.id;
    let decidedCard = service.getCard(card.id);
    let metadata = pending
      ? { commitDecisionPending: { runId: 'run-pending', at: 1, owner: 'orchestrator' } }
      : { commitDecision: { decision: 'no_commit', reason: 'already decided', runId: 'run-decided', by: 'orchestrator', at: 1 } };
    sg.commit([{
      op: 'set',
      path: `workflowCards/${card.id}`,
      value: {
        ...decidedCard,
        metadata: {
          ...decidedCard.metadata,
          ...metadata,
        },
      },
    }], 'test:decided-card');
    return card.id;
  }

  it('does not admit a decided card in an execute column and raises no rework escalation', async () => {
    let cardId = makeExecuteCard({ decided: true });
    let board = service.ensureBoard();

    service.enqueueWorkItem(board, service.getCard(cardId), {});
    await service.drainWorkflowQueue(board.id, {});

    let card = service.getCard(cardId);
    assert.notEqual(card.lifecycle, 'running', 'no execute run starts for a decided card');
    assert.equal(card.metadata.escalation, undefined, 'a refused re-admission is not a rework escalation');
    assert.equal(Object.values(sg.get('workflowRuns') || {}).filter(run => run.cardId === cardId).length, 0);
  });

  it('does not admit a card that waits for its commit decision and raises no rework escalation', async () => {
    let cardId = makeExecuteCard({ pending: true });
    let board = service.ensureBoard();

    let refused = service.enqueueWorkItem(board, service.getCard(cardId), {});
    assert.equal(refused.reason, 'commit_decision_pending');
    await service.drainWorkflowQueue(board.id, {});

    let card = service.getCard(cardId);
    assert.notEqual(card.lifecycle, 'running', 'no execute run starts while the commit decision is pending');
    assert.equal(card.metadata.escalation, undefined, 'a refused re-admission is not a rework escalation');
    assert.equal(Object.values(sg.get('workflowRuns') || {}).filter(run => run.cardId === cardId).length, 0);
  });

  it('still admits an undecided card in the same execute column', async () => {
    let cardId = makeExecuteCard({ decided: false });
    let board = service.ensureBoard();

    service.enqueueWorkItem(board, service.getCard(cardId), {});
    await service.drainWorkflowQueue(board.id, {});

    assert.equal(service.getCard(cardId).lifecycle, 'running', 'an undecided card is admitted');
  });
});
