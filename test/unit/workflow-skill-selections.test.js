import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';

const AUDIT_STAGE = 'quality-audit';
const REVIEW = 'review: checks the diff against the acceptance criteria';

describe('orchestrator skill choices stored per stage on the card', () => {
  let tmpDir;
  let sg;
  let service;
  let ledgerCalls;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-selections-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    let idSeq = 0;
    ledgerCalls = [];
    let taskSeq = 0;
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => idSeq + 1000,
      makeId: prefix => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir,
      proxyManager: {
        requestFromChild: async (server, _method, payload) => {
          ledgerCalls.push({ server, payload });
          if (server !== 'agent-pool') return { content: [{ type: 'text', text: 'ok' }] };
          let taskId = `${(++taskSeq).toString().padStart(8, '0')}-0000-4000-8000-000000000000`;
          return { content: [{ type: 'text', text: `Started task ${taskId}` }] };
        },
        chatWsServer: { taskChatMap: new Map() },
      },
      defaultPrincipal: humanPrincipal({ transport: { channel: 'loopback' }, label: 'local-human' }),
      probeReleaseTests: async () => ({ available: false }),
    });
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function createAuditCard(id) {
    return service.createOrUpdateCard({
      id,
      title: `Card ${id}`,
      body: 'Work item.',
      columnId: AUDIT_STAGE,
      projectId: 'agent-portal',
      domain: 'backend',
      owner: 'orchestrator',
      assignedAgent: 'backend-engineer',
      acceptanceCriteria: ['Done'],
      actor: 'test',
    }).card;
  }

  it('stores the choices of a stage on the card and clears a stage given an empty list', () => {
    createAuditCard('card-skills-1');
    let updated = service.updateWorkItem({
      cardId: 'card-skills-1',
      patch: {
        skillSelections: {
          [AUDIT_STAGE]: [REVIEW],
        },
      },
    }, {});
    assert.deepEqual(updated.card.metadata.skillSelections, { [AUDIT_STAGE]: [REVIEW] });
    let cleared = service.updateWorkItem({
      cardId: 'card-skills-1',
      patch: {
        skillSelections: {
          [AUDIT_STAGE]: [],
        },
      },
    }, {});
    assert.deepEqual(cleared.card.metadata.skillSelections, {});
  });

  it('refuses a choice keyed by a stage that is not a column of the board', () => {
    createAuditCard('card-skills-2');
    assert.throws(() => service.updateWorkItem({
      cardId: 'card-skills-2',
      patch: {
        skillSelections: {
          'no-such-stage': [REVIEW],
        },
      },
    }, {}), /skillSelections names stage "no-such-stage", which is not a column of board/);
  });

  it('hands the choices stored for the audit stage to the audit run the board launches', async () => {
    createAuditCard('card-skills-3');
    service.updateWorkItem({
      cardId: 'card-skills-3',
      patch: {
        skillSelections: {
          [AUDIT_STAGE]: [REVIEW],
        },
      },
    }, {});
    let result = await service.orchestrateWorkItem({ cardId: 'card-skills-3' }, {});
    let taskId = result.sideEffects.find(effect => effect.type === 'delegate_task').taskId;
    let { preparation } = sg.get(`tasks/${taskId}`);
    assert.deepEqual(preparation.skills.selected, ['review']);
    assert.deepEqual(preparation.skills.reasons, [{
      name: 'review',
      source: 'orchestrator',
      reason: 'checks the diff against the acceptance criteria',
    }]);
  });
});
