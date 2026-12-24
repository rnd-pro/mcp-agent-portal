import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { deriveWorkflowWaiting, WORKFLOW_WAIT_CLASSES, WORKFLOW_WAITING_REASONS } from '../../src/iso/workflow-board.js';
import { aggregateTreeUsage, cardEvidence, cardUsageShares, cardWorkMetrics, executionTree } from '../../src/iso/workflow-card-facts.js';
import { summarizeCardUsage } from '../../src/iso/workflow-board-overview.js';
import { runUsage } from '../../src/node/proxy/task-router.js';
import { configurePortalLocalization } from '../../web/common/localization.js';
import { PORTAL_LOCALE_MESSAGES } from '../../web/common/portal-locales.js';
import { createInspectorFactRows } from '../../web/panels/WorkflowBoard/workflow-card-inspector-facts.js';

function card(overrides = {}) {
  return {
    columnId: 'in-progress',
    lifecycle: 'idle',
    recoveryFlags: [],
    metadata: {},
    ...overrides,
  };
}

// 4F.4: every wait has a class the owner reads, none of them a failure.
describe('wait taxonomy', () => {
  it('classes resource, quota, orchestrator, dependency, context, approval and recovery waits', () => {
    let queued = cause => deriveWorkflowWaiting(card({ lifecycle: 'queued' }), {
      capacityWait: {
        reason: cause,
        since: 1,
        attempts: 2,
      },
    });
    assert.equal(queued('host_cpu').waitClass, 'resource');
    assert.equal(queued('queued').waitClass, 'resource');
    assert.equal(queued('group_capacity').waitClass, 'resource');
    assert.equal(queued('cooldown').waitClass, 'quota');
    assert.equal(queued('quota').waitClass, 'quota');
    assert.equal(queued('orchestrator_busy').waitClass, 'orchestrator');
    assert.equal(deriveWorkflowWaiting(card({ lifecycle: 'blocked', metadata: { dependencyBlock: { blockedAt: 1 } } })).waitClass, 'dependency');
    let human = metadata => deriveWorkflowWaiting(card({
      metadata: {
        escalation: {
          kind: 'needs_human',
          lastAt: 1,
        },
        ...metadata,
      },
    }));
    assert.equal(human({}).waitClass, 'approval');
    assert.equal(human({ routeRefusal: { kind: 'context' } }).waitClass, 'context');
    let held = deriveWorkflowWaiting(card({ metadata: { independentAudit: { status: 'running' } } }));
    assert.deepEqual([held.reason, held.waitClass], ['audit_hold', 'approval']);
    assert.equal(deriveWorkflowWaiting(card({ metadata: { independentAudit: { status: 'approved' } } })), null, 'an approval holds nothing');
    let delivered = { pendingResult: { at: 1 } };
    let audited = card({ metadata: { independentAudit: { status: 'running' } } });
    assert.equal(deriveWorkflowWaiting(audited, delivered).reason, 'audit_hold', 'an audit comes first');
    assert.equal(deriveWorkflowWaiting(card(), delivered).reason, 'acceptance');
    assert.equal(deriveWorkflowWaiting(card({ recoveryFlags: ['needs_resume'] }), delivered).reason, 'run_error', 'a fault comes first');
    assert.equal(deriveWorkflowWaiting(card({ recoveryFlags: ['needs_resume'] })).waitClass, 'recovery');
    for (let item of [queued('host_cpu'), held]) assert.ok(WORKFLOW_WAIT_CLASSES.includes(item.waitClass));
  });
});

describe('the texts of the waits of a delivered or split card', () => {
  for (let locale of ['en', 'ru', 'es']) {
    it(`has them in ${locale}`, () => {
      for (let reason of ['acceptance', 'dependency']) {
        assert.ok(WORKFLOW_WAITING_REASONS.includes(reason));
        assert.ok(PORTAL_LOCALE_MESSAGES[locale][`portal.workflow.waiting.${reason}`], reason);
      }
    });
  }
});

// 4F.12-4F.14: own and tree usage without double counting, subscription apart from the API cost.
describe('card usage facts', () => {
  let run = (id, stage, tokens, extra = {}) => ({
    id,
    status: 'completed',
    startedAt: 1_000,
    completedAt: 2_000,
    tokens,
    routing: {
      stage,
      billing: 'subscription',
    },
    ...extra,
  });

  it('counts each card once, keeps consultations and preparation as named parts and splits billing', () => {
    let child = {
      id: 'child',
      childCardIds: [
        'grandchild',
      ],
      runs: [
        run('c1', 'execute', 300, { usage: { subagentTokens: 100, consultTokens: 40, consultations: 1 } }),
      ],
    };
    let grandchild = {
      id: 'grandchild',
      childCardIds: [],
      runs: [
        run('g1', 'execute', 50, { routing: { stage: 'execute', billing: 'api' }, cost: 0.25 }),
      ],
    };
    let root = {
      id: 'root',
      // The grandchild is listed twice on purpose: a second path must not count it again.
      childCardIds: [
        'child',
        'grandchild',
      ],
      runs: [
        run('r1', 'orchestrate', 1_000, { preparation: { cost: { tokens: 200 } }, usage: { cacheRead: 600 } }),
        run('r2', 'audit', 400),
      ],
    };
    let byId = new Map([
      [
        'child',
        child,
      ],
      [
        'grandchild',
        grandchild,
      ],
    ]);
    let own = cardUsageShares(root.runs);
    assert.deepEqual([own.tokens, own.orchestration, own.review, own.preparationTokens, own.cacheRead], [1_400, 1_000, 400, 200, 600]);
    let tree = aggregateTreeUsage(root, byId);
    assert.equal(tree.cards, 3);
    assert.equal(tree.total.tokens, 1_750, 'own 1400 + child 300 + grandchild 50, each once');
    assert.equal(tree.total.subagentTokens, 100, 'sub-agent tokens are a part of the child tokens, not added');
    assert.equal(tree.total.consultTokens, 40);
    assert.equal(tree.total.subscriptionTokens, 1_700);
    assert.equal(tree.total.otherBillingTokens, 50);
    assert.equal(tree.total.cost, 0.25, 'the API-equivalent estimate only where one was reported');
    assert.equal(tree.total.unknownCostRuns, 3);
  });

  it('leaves the recovery record out: it lists the tasks of the runs it sits beside', () => {
    let runs = [
      run('run-1', 'execute', 300, { cost: 0.01 }),
      {
        id: 'recovery-card',
        status: 'recovery_detected',
        taskIds: [
          'task-1',
        ],
        tokens: 300,
        usage: {
          cacheRead: 200,
        },
      },
    ];
    let shares = cardUsageShares(runs);
    assert.deepEqual([shares.tokens, shares.runs, shares.cacheRead, shares.unknownCostRuns, shares.cost], [300, 1, 0, 0, 0.01]);
    let usage = summarizeCardUsage(runs);
    assert.deepEqual([usage.tokens, usage.runs, usage.unknownCostRuns], [300, 1, 0]);
  });

  it('measures active and waiting time, rework, first-pass acceptance and owner interventions', () => {
    let metrics = cardWorkMetrics({
      createdAt: 0,
      completedAt: null,
      runs: [
        run('a', 'execute', 10, { startedAt: 100, completedAt: 300 }),
        run('b', 'audit', 10, { startedAt: 400, completedAt: 500 }),
      ],
      metadata: {
        reworkCycles: 0,
      },
      workReviewFacts: [{ review: true, verdict: 'pass', at: 500 }],
      events: [
        {
          actor: 'local-human',
          sideEffects: [
            {
              type: 'owner_command',
              action: 'change_priority',
            },
          ],
        },
      ],
    }, { now: 1_000 });
    assert.equal(metrics.activeMs, 300);
    assert.equal(metrics.reworkCycles, 0);
    assert.equal(metrics.firstPassAccepted, true);
    assert.equal(metrics.interventions, 1);
  });

  it('lists sub-agents and consultations as nodes of their run and the evidence references (4F.11)', () => {
    configurePortalLocalization({ locale: 'en' });
    let usage = runUsage({
      tokens: { input: 10, output: 20, total: 30 },
      subagents: { count: 1, tokens: 12 },
      subagentItems: [{ id: 'agent-1', type: 'Explore', description: 'Find the routes', tokens: 12 }],
      consultations: { count: 1, tokens: 5, costUsd: 0.01, taskIds: ['consult-1'] },
    });
    assert.deepEqual(usage.subagentItems, [{ id: 'agent-1', type: 'Explore', description: 'Find the routes', tokens: 12 }]);
    assert.deepEqual(usage.consultationTaskIds, ['consult-1']);
    let card = {
      id: 'root',
      childCardIds: [],
      runs: [
        run('e1', 'execute', 30, { usage }),
        run('a1', 'audit', 10, { readOnlyCheck: { cwd: '/tmp/w', before: 'abc', after: 'abc', changed: false } }),
      ],
      metadata: {
        publication: { commit: '0123456789abcdef', branch: 'agent-portal/root', mergeCommit: 'fedcba9876543210', baseRef: 'main' },
        technicalContext: { orient: { revision: { key: 'abc' }, commands: ['skeleton src', 'usages x'] } },
        tracker: { taskId: 'T-1', revision: 2, sourceId: 'tasks', rowKey: '1' },
      },
    };
    let tree = executionTree(card);
    assert.deepEqual(tree.runNodes.map(node => [node.kind, node.runId, node.id]), [['subagent', 'e1', 'agent-1'], ['consultation', 'e1', 'consult-1']]);
    assert.deepEqual(cardEvidence(card).map(item => [item.kind, item.ref]), [
      ['commit', '0123456789ab'],
      ['technicalContext', 'abc'],
      ['readOnlyCheck', 'abc'],
      ['tracker', 'T-1@2'],
    ]);
    let rows = createInspectorFactRows(card, { cards: [] });
    assert.match(rows.find(row => row.key === 'treeNodes').value, /sub-agent Explore of the execute run: Find the routes/);
    assert.match(rows.find(row => row.key === 'treeNodes').value, /consultation consult-1 of the execute run/);
    assert.match(rows.find(row => row.key === 'evidence').value, /commit · 0123456789ab · agent-portal\/root, merge fedcba987654 into main/);
    assert.match(rows.find(row => row.key === 'evidence').value, /read-only check · abc · audit a1: unchanged/);
    // A selection hydrated in the inspector keeps the face card as `raw` (its metadata trimmed) and the
    // merged full metadata on the card: the evidence reads the merged one.
    let hydrated = { ...card, raw: { ...card, metadata: { tracker: card.metadata.tracker } } };
    assert.match(createInspectorFactRows(hydrated, { cards: [] }).find(row => row.key === 'evidence').value, /commit · 0123456789ab/);
  });
});
