import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { DEFAULT_WORKFLOW_BOARD_ID } from '../../src/iso/workflow-board.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';

// A card whose audit PASSED holds for the orchestrator's commit decision. A blocked orchestrator turn on that hold
// keeps the hold and is recorded as needs_decision for the project orchestrator; it never returns the card to an execute run.
describe('a blocked orchestrator turn on a commit-decision hold', () => {
  let tmpDir;
  let sg;
  let now;
  let idSeq;
  let service;
  let delegations;

  function createService() {
    delegations = [];
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => now++,
      makeId: prefix => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir,
      proxyManager: {
        requestFromChild: async (server, method, params) => {
          if (params?.name === 'delegate_task') delegations.push(params.arguments);
          return { content: [{ type: 'text', text: 'ok' }] };
        },
        chatWsServer: { taskChatMap: new Map() },
      },
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
      worktreeOps: {
        isGitRepo: async () => false,
        provisionWorktree: async () => ({ ok: false }),
        preserveCardEvidence: async () => ({ ok: true, dir: null, paths: [] }),
        removeWorktree: async () => ({ ok: true }),
        reapOrphanWorktrees: async () => [],
      },
      probeReleaseGate: () => ({ available: true, hasDiff: false, hygiene: true }),
      probeReleaseTests: async () => ({ available: false }),
    });
    service.updateWorkflowBoard({ mode: 'autonomous' }, { gatedBy: 'board.control' });
  }

  function plantHeldCard(id, { finalText }) {
    service.createOrUpdateCard({
      id,
      title: `Card ${id}`,
      body: 'Work item.',
      columnId: 'in-progress',
      projectId: 'agent-portal',
      domain: 'backend',
      owner: 'orchestrator',
      acceptanceCriteria: ['Done'],
      actor: 'test',
    });
    let chat = sg.createChat({ name: `orchestrator ${id}` });
    sg.appendChatMessage(chat.id, { role: 'agent', taskId: `task-${id}`, text: finalText });
    let card = service.getCard(id);
    sg.commit([
      {
        op: 'set',
        path: `workflowCards/${id}`,
        value: {
          ...card,
          lifecycle: 'idle',
          metadata: {
            ...card.metadata,
            commitDecisionPending: { runId: `run-${id}-audit`, at: 900, owner: 'orchestrator' },
          },
        },
      },
      {
        op: 'set',
        path: `workflowRuns/run-${id}-orchestrator`,
        value: {
          schema: 'workflow-run/v1',
          id: `run-${id}-orchestrator`,
          boardId: DEFAULT_WORKFLOW_BOARD_ID,
          cardId: id,
          status: 'running',
          taskIds: [`task-${id}`],
          chatId: chat.id,
          startedAt: 950,
          updatedAt: 960,
        },
      },
    ], 'test:plant-held-card');
  }

  function reconcileEndedTurn(id) {
    let ended = new Map([[`task-${id}`, { id: `task-${id}`, status: 'error', updatedAt: 970 }]]);
    return service.reconcileWorkflowRuntimeTasks({ boardId: DEFAULT_WORKFLOW_BOARD_ID }, ended, { drive: true });
  }

  function runsOf(id) {
    return Object.values(sg.get('workflowRuns') ?? {}).filter(run => run.cardId === id);
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'commit-hold-blocked-'));
    sg = new StateGraph({ dataDir: tmpDir });
    now = 1000;
    idSeq = 0;
    createService();
  });

  it('keeps the hold and records needs_decision for a blocked turn that asked for a rework', async () => {
    let id = 'held-rework';
    plantHeldCard(id, {
      finalText: 'The orchestrator turn is blocked.\n\nWORKFLOW_RESULT: blocked\nESCALATION_KIND: rework\nESCALATION_DETAIL: the change needs another pass',
    });
    let runsBefore = runsOf(id).length;

    await reconcileEndedTurn(id);

    let card = service.getCard(id);
    assert.equal(card.metadata.commitDecisionPending.runId, `run-${id}-audit`, 'the hold is kept');
    assert.equal(card.metadata.escalation?.lastEscalation?.kind, 'needs_decision');
    assert.equal(runsOf(id).length, runsBefore, 'no new run starts on the audited change');
    assert.equal(delegations.filter(args => args.work_item?.id === id).length, 0);
  });

  it('keeps the hold without starting a run when the blocked turn gives no typed kind', async () => {
    let id = 'held-untyped';
    plantHeldCard(id, {
      finalText: 'Blocked by a question.\n\nWORKFLOW_RESULT: blocked',
    });
    let runsBefore = runsOf(id).length;

    await reconcileEndedTurn(id);

    let card = service.getCard(id);
    assert.equal(card.metadata.commitDecisionPending.runId, `run-${id}-audit`);
    assert.equal(card.metadata.escalation?.lastEscalation?.kind, 'needs_decision');
    assert.equal(runsOf(id).length, runsBefore);
  });
});
