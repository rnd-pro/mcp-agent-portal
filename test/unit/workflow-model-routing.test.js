import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { isDeterministicStage, workItemRoutingArgs } from '../../src/node/workflow-model-routing.js';

describe('board model routing arguments', () => {
  it('passes the stage and the card complexity, and no provider or model', () => {
    let args = workItemRoutingArgs({
      complexity: 'high',
      metadata: {},
    }, 'execute');
    assert.deepEqual(args, {
      stage: 'execute',
      complexity: 'high',
    });
  });

  it('escalates a rework run one tier with the rework as the recorded reason', () => {
    let args = workItemRoutingArgs({
      metadata: {
        reworkCycles: 2,
      },
    }, 'execute');
    assert.equal(args.escalation.steps, 1);
    assert.match(args.escalation.reason, /rework cycle 2/);
  });

  it('forwards an owner authorization record for the tier guard', () => {
    let authorization = {
      approvedBy: 'owner',
      reason: 'high-risk migration',
    };
    let args = workItemRoutingArgs({
      modelAuthorization: authorization,
    }, 'audit');
    assert.deepEqual(args.model_authorization, authorization);
  });

  it('marks deterministic stages that run without an agent', () => {
    assert.equal(isDeterministicStage('close'), true);
    assert.equal(isDeterministicStage('merge'), true);
    assert.equal(isDeterministicStage('execute'), false);
    assert.equal(isDeterministicStage(null), false);
  });
});
