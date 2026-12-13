import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { deriveWorkflowWaiting, WORKFLOW_WAIT_CLASSES } from '../../src/iso/workflow-board.js';
import { aggregateTreeUsage, cardUsageShares, cardWorkMetrics } from '../../src/iso/workflow-card-facts.js';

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
    assert.equal(deriveWorkflowWaiting(card({ recoveryFlags: ['needs_resume'] })).waitClass, 'recovery');
    for (let item of [queued('host_cpu'), held]) assert.ok(WORKFLOW_WAIT_CLASSES.includes(item.waitClass));
  });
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
    assert.equal(tree.total.cost, 0.25, 'the API-equivalent cost only where a cost was reported');
    assert.equal(tree.total.unknownCostRuns, 3);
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
    }, { now: 1_000, auditPassed: true });
    assert.equal(metrics.activeMs, 300);
    assert.equal(metrics.reworkCycles, 0);
    assert.equal(metrics.firstPassAccepted, true);
    assert.equal(metrics.interventions, 1);
  });
});
