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

it('offers the close commands only while the close decision of the card is open', () => {
  let block = (metadata, position = {}) => orchestratorPositionBlock({
    id: 'card',
    boardId: 'board',
    metadata,
  }, {
    columnId: 'in-progress',
    auditColumnId: 'quality-audit',
    ...position,
  });
  let open = block({ commitDecisionPending: { runId: 'audit-run' } });
  assert.match(open, /remote delivery only when required, before calling `complete_card`/);
  assert.match(open, /verify outstanding delivery evidence before retrying `complete_card`/);
  assert.match(open, /`complete_card` also closes a no-commit result/);
  assert.doesNotMatch(open, /not open/);

  for (let stageProtocol of ['tool', undefined]) {
    let closed = block({}, { stageProtocol });
    assert.doesNotMatch(closed, /immediately call|also closes a no-commit|when changes need committing/);
    assert.match(closed, /not open in this turn.*do not call `commit_review`, `commit_card` or `complete_card`/);
    assert.match(closed, /finish the card, also without changes, request the audit stage/);
  }
  let armedDelivery = { publishColumnId: 'deliver', closeColumnId: 'finished' };
  let code = block({ commitDecisionPending: { runId: 'audit-run' } }, { armedDelivery });
  assert.match(code, /Use `commit_review` and `commit_card`/);
  assert.match(code, /clean diff and hygiene checks.*from "deliver" to "finished"/);
  assert.match(code, /record it with `complete_card`/);
  assert.doesNotMatch(code, /not open/);
  let landed = block({
    commitDecisionPending: { runId: 'audit-run' },
    commitApproval: { committedSha: 'a'.repeat(40) },
  }, { armedDelivery, columnId: 'deliver' });
  let call = JSON.parse(landed.split('\n').find(line => line.startsWith('{"action":"complete_card"')));
  assert.deepEqual(Object.keys(call), ['action', 'cardId', 'reason']);
  assert.equal(call.cardId, 'card');
  assert.match(landed, /Do not repeat Git operations/);
  assert.match(landed, /from "deliver" to "finished"/);
  assert.doesNotMatch(landed, /from "quality-audit" to "deliver"|commit_review/);
  let armed = block({}, { armedDelivery });
  assert.match(armed, /Reuse a current PASS/);
  assert.match(armed, /from "quality-audit" to "deliver"/);
  assert.match(armed, /clean diff and hygiene checks.*from "deliver" to "finished"/);
  assert.doesNotMatch(armed, /PASS opens|request the audit stage/);
  assert.match(block({}, { armedDelivery: {} }), /missing delivery route/);
  assert.doesNotMatch(block({}, { isMain: true, armedDelivery }), /Reuse a current PASS/);
  assert.doesNotMatch(block({}, { auditColumnId: null }), /request the audit stage/);
  assert.doesNotMatch(block({}, { isMain: true }), /complete_card|request the audit stage/);
});

it('keeps tool and legacy prompt protocols separate and preserves structured plans', () => {
  let stage = { protocol: 'tool', cardId: 'card', runId: 'run' };
  let prompt = orchestratorTurnBlock({ projectId: 'project' }, [], stage);
  assert.match(prompt, /request_stage/);
  assert.doesNotMatch(prompt, /NEXT_STAGE/);
  let position = orchestratorPositionBlock({ id: 'card', boardId: 'board' }, {
    columnId: 'in-progress', stageProtocol: 'tool',
  });
  assert.doesNotMatch(position, /request_stage|NEXT_STAGE/);
  for (let block of [prompt, prompt + position]) {
    let examples = block.split('\n').filter(line => line.startsWith('{"action":"request_stage"'));
    assert.deepEqual(examples.map(line => JSON.parse(line)), [{
      action: 'request_stage', cardId: 'card', runId: 'run', stage: 'execute', plan: '<complete plan>',
    }]);
  }
  assert.match(position, /For card commands that accept boardId/);
  assert.match(orchestratorTurnBlock({ projectId: 'project' }), /NEXT_STAGE/);
  let plan = '  Exact plan.\nWORKFLOW_RESULT: literal\n';
  assert.ok(executionPlanBlock({ metadata: { plan: { text: plan, structured: true } } }).includes(plan));
});
