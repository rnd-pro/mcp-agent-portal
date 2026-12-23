import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { reviewVerdict } from '../../src/node/owner-controls/independent-audit.js';
import { boundedPlanText, PLAN_TEXT_LIMIT } from '../../src/node/project-orchestrators.js';
import { extractFinalAgentResponse } from '../../src/node/proxy/task-router-text.js';
import { ANSWER_TURN_SEPARATOR, boundedAnswer, decidingTurn } from '../../src/node/run-answer-turns.js';
import {
  auditVerdict, continueRunsReason, lastWorkflowResult, nextStageRequest,
} from '../../src/node/workflow-run-markers.js';

const REMARK = 'The background task has finished. Nothing new needs action.';

function turns(...texts) {
  return texts.join(`\n\n${ANSWER_TURN_SEPARATOR}\n\n`);
}

describe('final answer of a run with several turns', () => {
  it('keeps the decision of the report after a closing remark', () => {
    assert.equal(nextStageRequest(turns('Plan: repair the lamp.\n\nNEXT_STAGE: execute', REMARK)), 'execute');
    assert.equal(auditVerdict(turns('COMPLETION_PROOF: PASS\nWORKFLOW_RESULT: completed', REMARK)), 'pass');
    assert.equal(reviewVerdict(turns('Checked.\nCOMPLETION_PROOF: PASS', REMARK)), 'approved');
  });

  it('lets a later turn with markers replace the earlier decision', () => {
    let answer = turns('COMPLETION_PROOF: FAIL\nWORKFLOW_RESULT: blocked', 'Rerun is clean.\nCOMPLETION_PROOF: PASS');
    assert.equal(auditVerdict(answer), 'pass');
    assert.equal(reviewVerdict(answer), 'approved');
    assert.equal(lastWorkflowResult(answer), null, 'markers of two turns are not combined');
    assert.equal(nextStageRequest(turns('NEXT_STAGE: execute', 'WORKFLOW_RESULT: needs_follow_up')), null);
  });

  it('reads an answer without markers from its last turn', () => {
    assert.equal(decidingTurn(turns('Interim.', REMARK)), REMARK);
    assert.equal(decidingTurn(null), '');
  });

  it('leaves contradictory markers of one turn without a verdict, also around a horizontal rule', () => {
    assert.equal(auditVerdict('COMPLETION_PROOF: FAIL\n\n---\n\nCOMPLETION_PROOF: PASS'), null);
  });

  it('cuts one turn at its start limit and keeps the report beside a closing remark', () => {
    let report = `Report ${'x'.repeat(5000)}`;
    assert.equal(boundedAnswer(report, 4000), report.slice(0, 4000));
    let bounded = boundedAnswer(turns(report, REMARK), 4000);
    assert.equal(bounded.length, 4000);
    assert.ok(bounded.startsWith('Report x'));
    assert.ok(bounded.endsWith(REMARK));
  });

  it('keeps the newest report when long interim turns fill the limit', () => {
    let report = 'Final report.\nWORKFLOW_RESULT: completed';
    let answer = turns('a'.repeat(3000), 'b'.repeat(3000), report);
    let bounded = boundedAnswer(answer, 4000);
    assert.ok(bounded.length <= 4000);
    assert.ok(bounded.endsWith(report));
    assert.equal(lastWorkflowResult(bounded), 'completed');
    assert.ok(boundedPlanText(turns('a'.repeat(PLAN_TEXT_LIMIT), 'Final plan.')).includes('Final plan.'));
  });

  it('does not strip an earlier turn as a progress preface', () => {
    let answer = turns(
      'I\'ll verify the lamp.\nI\'m checking the shade.\nThe lamp is repaired.',
      '## Update\n\nWORKFLOW_RESULT: completed',
    );
    assert.equal(extractFinalAgentResponse(`## Agent Response\n\n${answer}\n\n## Stats\n- Exit code: 0`), answer);
  });
});

describe('the line that continues past the run limit', () => {
  it('is read in every form a model writes it', () => {
    for (let line of [
      'CONTINUE_RUNS: clear the cache',
      'CONTINUE_RUNS : clear the cache',
      '   continue_runs: clear the cache',
      '- CONTINUE_RUNS: clear the cache',
      '* `CONTINUE_RUNS: clear the cache`',
      '1. **CONTINUE_RUNS:** clear the cache',
      '**CONTINUE_RUNS: clear the cache**',
      '**CONTINUE_RUNS**: clear the cache',
      '`CONTINUE_RUNS:` clear the cache',
    ]) assert.equal(continueRunsReason(`Read.\n${line}\r\nWORKFLOW_RESULT: completed`), 'clear the cache', line);
  });

  it('needs a reason of its own at the start of a line', () => {
    for (let line of [
      'CONTINUE_RUNS:',
      '**CONTINUE_RUNS:**',
      '`CONTINUE_RUNS: <what changes now>`',
      'I write no CONTINUE_RUNS: line',
    ]) assert.equal(continueRunsReason(`${line}\nWORKFLOW_RESULT: completed`), null, line);
  });

  it('keeps its turn after a closing remark', () => {
    assert.equal(continueRunsReason(turns('**CONTINUE_RUNS:** clear the cache', REMARK)), 'clear the cache');
  });
});
