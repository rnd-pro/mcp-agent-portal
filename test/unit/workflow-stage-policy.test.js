import { it } from 'node:test';
import assert from 'node:assert/strict';

import { orchestratorTurnBlock, executionPlanBlock } from '../../src/node/project-orchestrators.js';
import {
  orchestratorPositionBlock, orchestratorReturnCount, recordReworkRevision,
} from '../../src/node/workflow-orchestrator-return.js';

it('counts only new independently verified revisions as progress', () => {
  let progress = null;
  for (let revision of ['A', 'A', 'B', 'A', 'B', null, 'C']) {
    progress = recordReworkRevision(progress, revision);
  }
  assert.deepEqual(progress.seen, ['A', 'B', 'C']);
  assert.equal(progress.credits, 1);
  let card = { metadata: { reworkCycles: 9, orchestratorReturns: { count: 1 }, reworkProgress: progress } };
  assert.equal(orchestratorReturnCount(card), 9);
  assert.equal(orchestratorReturnCount(card, 4), 10);
});

it('keeps tool and legacy prompt protocols separate and preserves structured plans', () => {
  let stage = { protocol: 'tool', cardId: 'card', runId: 'run' };
  let prompt = orchestratorTurnBlock({ projectId: 'project' }, [], stage);
  assert.match(prompt, /request_stage/);
  assert.doesNotMatch(prompt, /NEXT_STAGE/);
  let position = orchestratorPositionBlock({ id: 'card', boardId: 'board' }, {
    columnId: 'ready', stageProtocol: 'tool', runId: 'run',
  });
  assert.match(position, /request_stage/);
  assert.doesNotMatch(position, /NEXT_STAGE/);
  for (let block of [prompt, position]) {
    assert.match(block, /Use only action, cardId, runId, stage and plan\. Omit boardId\./);
    let example = JSON.parse(block.split('\n').find(line => line.startsWith('{')));
    assert.deepEqual(example, {
      action: 'request_stage', cardId: 'card', runId: 'run', stage: 'execute', plan: '<complete plan>',
    });
  }
  assert.match(position, /For card commands that accept boardId/);
  assert.match(orchestratorTurnBlock({ projectId: 'project' }), /NEXT_STAGE/);
  let plan = '  Exact plan.\nWORKFLOW_RESULT: literal\n';
  assert.ok(executionPlanBlock({ metadata: { plan: { text: plan, structured: true } } }).includes(plan));
});
