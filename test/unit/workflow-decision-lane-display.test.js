import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resetLocalization } from 'symbiote-ui/locale';

import { DEFAULT_WORKFLOW_BOARD_ID } from '../../src/iso/workflow-board.js';
import { StateGraph } from '../../src/node/state-graph.js';
import { createWorkflowBoardService } from '../../src/node/workflow-board-service.js';
import { humanPrincipal } from '../../src/node/server/principal.js';
import { createDocResultDelivery } from '../../src/node/google-workspace/doc-result-delivery.js';
import { configurePortalLocalization } from '../../web/common/localization.js';
import { normalizeWorkflowBoardPayload } from '../../web/services/workflow-board.js';
import { auditVerdictChip, cardFooterChips } from '../../web/panels/WorkflowBoard/workflow-card-presentation.js';
import { renderInspectorAudit } from '../../web/panels/WorkflowBoard/workflow-card-inspector-audit.js';

function auditRefs() {
  let element = () => ({
    textContent: '',
    hidden: false,
    dataset: {},
    attributes: {},
    setAttribute(name, value) {
      this.attributes[name] = String(value);
    },
  });
  return {
    auditSection: element(),
    lblAudit: element(),
    auditBadge: element(),
    auditBy: element(),
    auditReason: element(),
    auditReturned: element(),
    auditDetail: element(),
    auditNext: element(),
  };
}

describe('a card the board parks for a decision', () => {
  let tmpDir;
  let sg;
  let now;
  let idSeq;
  let service;

  beforeEach(() => {
    resetLocalization();
    configurePortalLocalization({
      settings: {
        localization: {
          mode: 'en',
        },
      },
      document: {
        documentElement: {
          dataset: {},
          lang: '',
          dir: '',
        },
      },
    });
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'decision-lane-display-'));
    sg = new StateGraph({
      snapshotPath: path.join(tmpDir, 'state.json'),
      walPath: path.join(tmpDir, 'state.wal'),
      chatsDir: path.join(tmpDir, 'chats'),
    });
    now = 1_000;
    idSeq = 0;
    service = createWorkflowBoardService({
      stateGraph: sg,
      now: () => now++,
      makeId: prefix => `${prefix}-${++idSeq}`,
      projectRoot: tmpDir,
      proxyManager: {
        requestFromChild: async () => {
          throw new Error('no run may start');
        },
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
      docResultDelivery: createDocResultDelivery({
        allows: async documentId => ({
          ok: false,
          message: `Result document ${documentId} is neither listed nor under a listed folder.`,
        }),
        read: async () => {
          throw new Error('no read');
        },
        write: async () => {
          throw new Error('no write');
        },
        journal: {
          get: () => null,
          set: () => {},
        },
      }),
    });
  });

  afterEach(async () => {
    await sg.flushChatWrites();
    sg.flush();
    fs.rmSync(tmpDir, {
      recursive: true,
      force: true,
    });
  });

  function webCard(cardId) {
    let payload = normalizeWorkflowBoardPayload(service.getBoardProjection({
      boardId: DEFAULT_WORKFLOW_BOARD_ID,
    }));
    return payload.cards.find(card => card.id === cardId);
  }

  function footerLabels(card) {
    return cardFooterChips(card).map(chip => chip.label);
  }

  it('shows the decision it waits for, neither "Needs audit" nor a run failure, after the board parks it', async () => {
    service.createOrUpdateCard({
      id: 'parked',
      title: 'Card parked',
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
          documentId: 'doc-unlisted',
        },
      },
    });
    // The allow list refuses the run before it starts; the board parks the card through its decision path.
    await service.orchestrateWorkItem({
      cardId: 'parked',
      force: true,
    });

    let card = webCard('parked');
    assert.equal(card.columnId, 'needs-decision');
    assert.equal(card.flags.includes('needs_audit'), false);
    assert.equal(auditVerdictChip(card), null);
    assert.equal(footerLabels(card).includes('Needs audit'), false);
    assert.equal(footerLabels(card).includes('✗ run failed'), false);
    let ref = auditRefs();
    renderInspectorAudit(ref, card, null);
    assert.equal(ref.lblAudit.attributes.heading, 'Human decision');
    assert.equal(ref.auditBadge.textContent, 'Waiting for your decision');
    assert.match(ref.auditDetail.textContent, /did not start: Result document doc-unlisted/);
    assert.equal(ref.auditReturned.hidden, true);
  });

  it('keeps that wording for a question parked with a failed run and a leftover flag, and the D7 run failure elsewhere', () => {
    let question = {
      columnId: 'needs-decision',
      flags: [
        'needs_audit',
      ],
      metadata: {
        escalation: {
          kind: 'needs_decision',
          detail: 'Which receipt template should the email use, plain or branded?',
        },
      },
      runs: [
        {
          id: 'run-1',
          status: 'failed',
          startedAt: 1,
        },
      ],
    };
    assert.equal(auditVerdictChip(question), null);
    assert.equal(footerLabels(question).includes('Needs audit'), false);
    let ref = auditRefs();
    renderInspectorAudit(ref, question, null);
    assert.equal(ref.auditBadge.textContent, 'Waiting for your decision');
    assert.equal(ref.auditDetail.textContent, 'Which receipt template should the email use, plain or branded?');

    let failure = {
      ...question,
      columnId: 'in-progress',
    };
    assert.equal(auditVerdictChip(failure).label, '✗ run failed');
    renderInspectorAudit(ref, failure, null);
    assert.equal(ref.auditBadge.textContent, '✗ Run failed, no audit ran');

    let audited = {
      ...question,
      runs: [
        {
          id: 'audit-1',
          status: 'completed',
          startedAt: 2,
          routing: {
            stage: 'audit',
          },
        },
      ],
    };
    renderInspectorAudit(ref, audited, null);
    assert.equal(ref.auditBadge.textContent, '✗ Audit rejected', 'an auditor\'s kickback keeps its audit wording');
  });
});
