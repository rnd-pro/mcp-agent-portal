// What a split card needs before it closes, and what its orchestrator hears while a sibling stands.
import { afterEach, it } from 'node:test';
import assert from 'node:assert/strict';

import { AGENT, HUMAN, MAIN, closeTasks, projectSplit } from './fixtures/tracker-task-board.js';

afterEach(closeTasks);

const PARTS = ['provision', 'routing', 'acceptance'];

let audit = h => h.service.createOrUpdateCard({ id: MAIN, checks: { audit: { status: 'passed' } } }, HUMAN.principal);
let complete = h => h.service.completeCard({ cardId: MAIN, reason: 'Verified' }, AGENT);

// All parts delivered; the orchestrator of the whole has read them and rests.
async function delivered() {
  let { h } = await projectSplit();
  await h.finish(MAIN, 'Split.\nWORKFLOW_RESULT: needs_follow_up');
  for (let id of PARTS) h.closeChild(id);
  await h.tick();
  return h;
}

it('refuses the old audit of the whole after a part was reopened and delivered again', async () => {
  let h = await delivered();
  assert.equal(audit(h).ok, true);
  h.closeChild('routing', { column: 'in-progress', audit: null });
  assert.match((await complete(h)).reason, /Required child routing "Step routing" is open in "in-progress"/);
  h.closeChild('routing');
  let refused = await complete(h);
  assert.equal(refused.error, 'execution_delivery');
  assert.match(refused.reason, /Child routing changed after the audit.*Audit the result again/);
  await h.tick();
  assert.equal(h.sg.get(`workflowChecks/${MAIN}`).checks.audit.status, 'stale');
  assert.equal(audit(h).ok, true);
  let accepted = await complete(h);
  assert.notEqual(accepted.error, 'execution_delivery');
});

it('refuses the old audit after a part was deleted or rejected', async () => {
  for (let drop of [
    h => h.service.deleteWorkItem({ cardId: 'routing' }, HUMAN),
    h => h.closeChild('routing', { column: 'rejected', audit: null }),
  ]) {
    let h = await delivered();
    audit(h);
    drop(h);
    assert.equal((await complete(h)).error, 'execution_delivery');
  }
});

it('names the missing audit of a part closed by hand, also in the stop', async () => {
  let { h } = await projectSplit();
  await h.finish(MAIN, 'Split.\nWORKFLOW_RESULT: needs_follow_up');
  for (let id of PARTS) h.closeChild(id, { audit: id === 'routing' ? null : 'passed' });
  await h.tick();
  let turn = h.runOf(MAIN);
  assert.equal(turn.status, 'running');
  let refused = h.service.requestWorkflowStage({
    cardId: MAIN, runId: turn.id, stage: 'audit', plan: 'Check the whole.',
  }, { ...AGENT, verifiedTaskId: turn.taskIds[0] });
  let reason = /Required child routing "Step routing" closed without a passed audit\. Record its audit, reopen it, or reject it/;
  assert.match(JSON.stringify(refused).replaceAll('\\"', '"'), reason);
  await h.finish(MAIN, 'It cannot be audited.\nWORKFLOW_RESULT: completed');
  assert.match(h.card().metadata.orchestratorBlock.detail, reason);
});

for (let cause of ['run_recovery', 'root_convergence', 'restart_cap', 'undecided']) {
  it(`reports a delivered part while a sibling is stopped by ${cause}`, async () => {
    let { h } = await projectSplit();
    await h.finish(MAIN, 'Split.\nWORKFLOW_RESULT: needs_follow_up');
    await h.tick();
    h.patchCard('acceptance', {
      orchestratorBlock: { cause, detail: 'It stands.', at: h.clock.value++ },
    }, { dependsOn: [], lifecycle: 'idle' });
    await h.finish('provision', 'Provisioned.\nWORKFLOW_RESULT: needs_follow_up');
    h.closeChild('provision');
    h.closeChild('routing');
    await h.tick();
    assert.equal(h.runOf(MAIN).status, 'running');
    let prompts = h.pool.calls.map(call => call.prompt).join('\n');
    assert.match(prompts, /"Step routing" closed as done/);
  });
}
