import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { resetLocalization } from 'symbiote-ui/locale';

import { configurePortalLocalization } from '../../web/common/localization.js';
import {
  auditVerdictChip,
  cardMetaChips,
  deriveCardTicker,
  effectiveColumnAutomation,
  statusChipKind,
  workflowCardDisplayTitle,
} from '../../web/panels/WorkflowBoard/workflow-card-presentation.js';
import { workflowTaskNumber } from '../../web/services/workflow-task-number.js';
import { normalizeWorkflowBoardPayload } from '../../web/services/workflow-board.js';
import { renderInspectorAudit } from '../../web/panels/WorkflowBoard/workflow-card-inspector-audit.js';

describe('workflow card presentation helpers', () => {
  beforeEach(() => {
    resetLocalization();
    configurePortalLocalization({
      settings: { localization: { mode: 'en' } },
      document: { documentElement: { dataset: {}, lang: '', dir: '' } },
    });
  });

  it('shows the source task number on compact cards and in the inspector title', () => {
    let source = {
      id: 'technical-902',
      columnId: 'backlog',
      title: 'Readable task',
      description: 'Readable details',
      metadata: { tracker: { taskNumber: ' #0088 ', taskId: 'T-902', rowKey: '17' } },
    };
    let board = normalizeWorkflowBoardPayload({
      projection: { columns: [{ id: 'backlog', cards: [source] }] },
    });
    let card = board.columns[0].cards[0];
    assert.equal(workflowTaskNumber(card), '0088');
    assert.equal(workflowCardDisplayTitle(card), '#0088 Readable task');
    assert.equal(card.body, 'Readable details');
    assert.equal(card.title, 'Readable task');
    assert.equal(card.id, 'technical-902');
    let chips = cardMetaChips(card);
    assert.equal(chips.some(chip => chip.label.includes('T-902') || chip.label.includes('#0088')), false);

    let changed = { ...card, metadata: { tracker: { taskNumber: 89, taskId: 'T-902' } } };
    assert.equal(workflowCardDisplayTitle(changed), '#89 Readable task');
    assert.equal(
      workflowCardDisplayTitle({ ...changed, title: '#89 Readable task' }), '#89 Readable task',
    );
  });

  it('accepts only source numbers and leaves unnumbered titles readable', () => {
    let numbered = { metadata: { tracker: { taskNumber: '  # 0042  ' } } };
    assert.equal(workflowTaskNumber(numbered), '0042');
    assert.equal(workflowTaskNumber({ metadata: { tracker: { taskNumber: 0 } } }), '0');
    for (let value of [null, undefined, {}, [], true, 'task 42', '##42', '4.2', -1, Infinity]) {
      let card = {
        id: 'T-42', title: 'Readable task', metadata: { tracker: { taskNumber: value, rowKey: '42' } },
      };
      assert.equal(workflowTaskNumber(card), '');
      assert.equal(workflowCardDisplayTitle(card), 'Readable task');
    }
  });

  it('uses raw tracker metadata only when the current tracker is absent', () => {
    let raw = { metadata: { tracker: { taskNumber: 42 } } };
    assert.equal(workflowTaskNumber({ raw }), '42');
    assert.equal(workflowTaskNumber({ raw, metadata: { tracker: { taskNumber: 43 } } }), '43');
    assert.equal(workflowTaskNumber({ raw, metadata: { tracker: {} } }), '');
  });

  it('keeps execution state, outcome, attention, and quiet metadata in separate chip families', () => {
    assert.equal(statusChipKind('running'), 'state');
    assert.equal(statusChipKind('queued'), 'state');
    assert.equal(statusChipKind('completed'), 'status');
    assert.equal(statusChipKind('failed'), 'error');
    assert.equal(statusChipKind('needs_audit'), 'warning');
    assert.equal(statusChipKind('custom-stage'), '');
  });

  it('summarizes the effective column mode from board mode and column automation', () => {
    assert.deepEqual(
      pickMode(effectiveColumnAutomation('autonomous', { mode: 'auto', trigger: 'on_enter', agents: ['orchestrator'] })),
      { effective: 'auto', label: 'Auto', kind: 'state', icon: 'bolt' },
    );
    assert.deepEqual(
      pickMode(effectiveColumnAutomation('autonomous', { mode: 'gated', trigger: 'on_enter' })),
      { effective: 'gated', label: 'Auto + gates', kind: 'status', icon: 'checklist' },
    );
    // quality-audit shape: mode 'manual' but an on_enter trigger with agents auto-runs the audit,
    // so under an autonomous board it reads 'Auto', not hand-driven.
    assert.deepEqual(
      pickMode(effectiveColumnAutomation('autonomous', { mode: 'manual', trigger: 'on_enter', agents: ['qa-engineer', 'code-reviewer'] })),
      { effective: 'auto', label: 'Auto', kind: 'state', icon: 'bolt' },
    );
    // A genuinely hand-driven column (trigger 'manual', no agents) stays Manual even when autonomous.
    assert.deepEqual(
      pickMode(effectiveColumnAutomation('autonomous', { mode: 'manual', trigger: 'manual', agents: [] })),
      { effective: 'manual', label: 'Manual', kind: '', icon: 'pan_tool' },
    );
    // manual mode + automated trigger but NO agents: nothing runs → still Manual.
    assert.deepEqual(
      pickMode(effectiveColumnAutomation('autonomous', { mode: 'manual', trigger: 'on_enter', agents: [] })),
      { effective: 'manual', label: 'Manual', kind: '', icon: 'pan_tool' },
    );
    let idle = effectiveColumnAutomation('manual', { mode: 'auto', trigger: 'on_enter' });
    assert.deepEqual(pickMode(idle), {
      effective: 'manual',
      label: 'Manual',
      kind: '',
      icon: 'pan_tool',
    });
    assert.match(idle.title, /Board is Manual/);
    assert.match(idle.title, /configured as Auto/);
    assert.match(idle.title, /trigger: On Enter/);
  });

  it('derives a compact latest-action ticker from run, event, return, and lease data', () => {
    let now = Date.parse('2026-07-03T12:00:00.000Z');
    let running = deriveCardTicker({
      runs: [{
        status: 'running',
        leaseOwner: 'ui-engineer',
        updatedAt: '2026-07-03T11:59:55.000Z',
      }],
    }, { now });
    assert.equal(running.kind, 'state');
    assert.equal(running.icon, 'autorenew');
    assert.equal(running.label, 'ui-engineer · Running · 5s ago');

    let event = deriveCardTicker({
      runs: [{
        status: 'completed',
        leaseOwner: 'backend-engineer',
        updatedAt: '2026-07-03T11:58:00.000Z',
      }],
      events: [{
        actor: 'qa-engineer',
        note: 'Validated card layout',
        status: 'completed',
        timestamp: '2026-07-03T11:59:00.000Z',
      }],
    }, { now });
    assert.equal(event.kind, '');
    assert.equal(event.icon, 'history');
    assert.equal(event.label, 'qa-engineer · Validated card layout · 1m ago');

    let returned = deriveCardTicker({
      metadata: {
        returns: [{
          kind: 'blocked',
          raisedBy: 'tooling-engineer',
          detail: 'Needs reviewer input',
          raisedAt: '2026-07-03T11:59:30.000Z',
        }],
      },
    }, { now });
    assert.equal(returned.kind, 'error');
    assert.equal(returned.icon, 'error');
    assert.equal(returned.label, 'tooling-engineer · Needs reviewer input · 30s ago');

    let leased = deriveCardTicker({
      lease: {
        leaseOwner: 'orchestrator',
        updatedAt: '2026-07-03T11:59:45.000Z',
        leaseExpiresAt: '2026-07-03T12:01:00.000Z',
      },
    }, { now });
    assert.equal(leased.kind, 'state');
    assert.equal(leased.label, 'orchestrator · Working · 15s ago');
  });

  it('shows a failed run without an audit as a run failure, not an audit rejection', () => {
    let card = {
      flags: [
        'needs_audit',
      ],
      metadata: {
        escalation: {
          kind: 'needs_decision',
        },
      },
      runs: [
        {
          id: 'run-1',
          status: 'error',
          startedAt: 1,
        },
      ],
    };
    assert.equal(auditVerdictChip(card).label, '✗ run failed');
    let rejected = {
      ...card,
      raw: {
        checks: {
          audit: {
            status: 'failed',
            reason: 'missing tests',
          },
        },
      },
    };
    assert.equal(auditVerdictChip(rejected).label, '✗ rework');
  });

  it('labels the inspector audit section as a run failure when no audit ran', () => {
    let ref = auditRefs();
    let card = {
      metadata: {
        escalation: {
          kind: 'needs_decision',
          attemptCount: 1,
        },
      },
      runs: [
        {
          id: 'run-1',
          status: 'failed',
          leaseOwner: 'orchestrator',
          startedAt: 1,
        },
      ],
    };
    renderInspectorAudit(ref, card, null);
    assert.equal(ref.lblAudit.attributes.heading, 'Run result');
    assert.equal(ref.auditBadge.textContent, '✗ Run failed, no audit ran');
    assert.equal(ref.auditBy.hidden, true);

    renderInspectorAudit(ref, {
      ...card,
      runs: [
        {
          ...card.runs[0],
          routing: {
            stage: 'audit',
          },
        },
      ],
    }, null);
    assert.equal(ref.auditBadge.textContent, '✗ Audit rejected');
  });

  it('surfaces a failed child return on the parent card face', () => {
    let ticker = deriveCardTicker({
      runs: [
        {
          status: 'running',
          leaseOwner: 'orchestrator',
          updatedAt: '2026-07-03T11:59:00.000Z',
        },
      ],
      metadata: {
        returns: [
          {
            kind: 'failed',
            routed: true,
            raisedBy: 'qa-engineer',
            detail: 'tests failed',
            raisedAt: '2026-07-03T11:59:30.000Z',
            payload: {
              fromCardId: 'child-1',
            },
          },
        ],
      },
    }, {
      now: Date.parse('2026-07-03T12:00:00.000Z'),
      cardTitle: id => (id === 'child-1' ? 'Write tests' : ''),
    });
    assert.equal(ticker.kind, 'warning');
    assert.equal(ticker.label, 'Child "Write tests" failed: tests failed · 30s ago');
  });
});

function auditRefs() {
  let names = [
    'auditSection',
    'lblAudit',
    'auditBadge',
    'auditBy',
    'auditReason',
    'auditReturned',
    'auditDetail',
    'auditNext',
  ];
  return Object.fromEntries(names.map(name => [
    name,
    {
      textContent: '',
      hidden: false,
      dataset: {},
      attributes: {},
      setAttribute(attr, value) {
        this.attributes[attr] = String(value);
      },
    },
  ]));
}

function pickMode(value) {
  return {
    effective: value.effective,
    label: value.label,
    kind: value.kind,
    icon: value.icon,
  };
}
