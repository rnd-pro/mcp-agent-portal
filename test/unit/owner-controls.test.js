import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createBoardHarness } from './fixtures/orchestration-board.js';
import { TASK_RECORD_TTL_MS, restoreTaskRecordPurges } from '../../src/node/proxy/task-record-purge.js';
import { commitAuditOf } from '../../src/node/workflow-commit-gate.js';
import {
  OWNER_PAUSE_REASON,
  REASSIGNED_PAUSE_REASON,
  TRACKER_PAUSE_REASON,
  WORKFLOW_PAUSE_REASON,
} from '../../src/node/orchestration/card-pause.js';
import { HANDOFF_PAUSE_REASON } from '../../src/node/owner-controls/handoff.js';
import { derivePrincipal } from '../../src/node/server/principal.js';

function configHash(file) {
  return fs.existsSync(file) ? crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') : 'absent';
}

// Owner controls in the shared inspector (4F.15-4F.38): availability with a reason, preview, the same
// permission, revision and dedup rules as tracker events, handoff with one successor, model override
// within ceilings, and an independent audit that a stale approval cannot pass.
describe('owner controls', () => {
  let configDir;
  let configPath;
  let previousConfigPath;
  let harness;
  let stopRequests;

  before(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-controls-config-'));
    previousConfigPath = process.env.PORTAL_CONFIG_PATH;
    configPath = path.join(configDir, 'agent-portal.json');
    process.env.PORTAL_CONFIG_PATH = configPath;
  });

  after(() => {
    if (previousConfigPath === undefined) delete process.env.PORTAL_CONFIG_PATH;
    else process.env.PORTAL_CONFIG_PATH = previousConfigPath;
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    harness = createBoardHarness();
    stopRequests = [];
    let requestFromChild = harness.pool.proxy.requestFromChild;
    harness.pool.proxy.requestFromChild = async (server, method, payload, timeout) => {
      if (payload?.name === 'finish_task') stopRequests.push(payload.arguments.task_id);
      return requestFromChild(server, method, payload, timeout);
    };
  });

  afterEach(async () => {
    await harness.close();
    harness.remove();
  });

  let controls = () => harness.service.ownerControls;
  let action = (list, name) => list.actions.find(item => item.action === name);
  let command = (cardId, name, params = {}, extra = {}) => controls().apply({
    cardId,
    action: name,
    commandId: `${name}-${Math.random()}`,
    expectedVersion: harness.service.getCard(cardId).version,
    params,
    reason: `test ${name}`,
    ...extra,
  }, {});

  async function executing(cardId) {
    harness.readyCard(cardId);
    await harness.service.orchestrateWorkItem({ cardId, force: true });
    await harness.finish(cardId, 'Plan: do the work.\nWORKFLOW_RESULT: completed\nNEXT_STAGE: execute');
    await harness.service.orchestrateWorkItem({ cardId, force: true });
    let run = harness.runOf(cardId);
    assert.equal(run.routing.stage, 'execute');
    assert.equal(run.status, 'running');
    return run;
  }

  it('lists every action with the reason one is unavailable and refuses an unpermitted caller', () => {
    harness.readyCard('c1');
    let list = controls().list({ cardId: 'c1' }, {});
    assert.equal(action(list, 'change_priority').available, true);
    assert.equal(action(list, 'resume_branch').reason, 'not_paused');
    assert.equal(action(list, 'cancel_descendants').reason, 'no_open_descendants');
    assert.equal(action(list, 'request_audit').reason, 'nothing_to_audit');
    harness.readyCard('t1', { metadata: { tracker: { taskId: 'ROW-1', revision: 1 } } });
    assert.equal(action(controls().list({ cardId: 't1' }, {}), 'amend_scope').reason, 'tracker_row_unreachable', 'a tracker row is amended only through its queue');
    let anonymous = controls().list({ cardId: 'c1' }, { principal: derivePrincipal({ channel: 'unknown' }) });
    assert.ok(anonymous.actions.every(item => item.reason === 'not_permitted'), 'the server gate decides, not the view');
  });

  it('previews a change, rejects a stale or repeated command and logs before and after', async () => {
    harness.readyCard('c1');
    let preview = await controls().preview({ cardId: 'c1', action: 'change_priority', params: { priority: 'high' } }, {});
    assert.deepEqual([preview.available, preview.current, preview.proposed, preview.extraRuns], [true, 'normal', 'high', 0]);
    assert.deepEqual(preview.dependencies.affectedProjects, ['site']);
    let version = harness.service.getCard('c1').version;
    let stale = await controls().apply({ cardId: 'c1', action: 'change_priority', commandId: 'p1', expectedVersion: version - 1, params: { priority: 'high' } }, {});
    assert.deepEqual([stale.ok, stale.status, stale.current.version], [false, 'stale', version]);
    let applied = await controls().apply({ cardId: 'c1', action: 'change_priority', commandId: 'p1', expectedVersion: version, params: { priority: 'high' } }, {});
    assert.equal(applied.status, 'priority_changed');
    assert.equal(harness.service.getCard('c1').priority, 'high');
    let record = applied.event.sideEffects[0];
    assert.deepEqual([record.type, record.actor, record.before.priority, record.after.priority, record.outcome], ['owner_command', 'local-human', 'normal', 'high', 'priority_changed']);
    let again = await controls().apply({ cardId: 'c1', action: 'change_priority', commandId: 'p1', expectedVersion: harness.service.getCard('c1').version, params: { priority: 'low' } }, {});
    assert.equal(again.status, 'duplicate', 'a repeated click is applied once');
    assert.equal(harness.service.getCard('c1').priority, 'high');
  });

  it('resumes one named pause once after the tracker release and leaves a child paused', async () => {
    let cardId = 'root';
    let reason = 'Hold until the workflow fix is verified.';
    harness.readyCard(cardId);
    harness.readyCard('kid', { parentCardId: cardId });
    let pause = (id, text) => harness.service.controlWorkItem({ cardId: id, action: 'pause', reason: text });
    await pause('kid', OWNER_PAUSE_REASON);
    await pause(cardId, reason);
    await pause(cardId, TRACKER_PAUSE_REASON);
    harness.service.resumeWorkItem({ cardId, reason: TRACKER_PAUSE_REASON });
    let args = { cardId, action: 'resume_branch' };
    let preview = await controls().preview(args);
    assert.equal(preview.available, true);
    assert.equal(preview.current, reason);
    assert.deepEqual(preview.affected.map(row => row.cardId), [cardId]);
    let request = { ...args, expectedVersion: preview.version, commandId: 'resume-once' };
    let agent = { principal: derivePrincipal({ channel: 'mcp', verifiedSlug: 'worker' }) };
    assert.equal((await controls().apply(request, agent)).reason, 'not_permitted');
    assert.equal((await controls().apply({ ...request, expectedVersion: preview.version - 1 })).status, 'stale');
    let resumed = await controls().apply(request);
    assert.equal(resumed.status, 'resumed');
    assert.deepEqual(resumed.event.sideEffects[0].before.blockers, [reason]);
    assert.deepEqual(resumed.current.blockers, []);
    assert.deepEqual(harness.service.getCard(cardId).metadata.pauseReasons, []);
    assert.deepEqual(harness.service.getCard('kid').blockers, [OWNER_PAUSE_REASON]);
    assert.equal((await controls().apply(request)).status, 'duplicate');
    assert.deepEqual(harness.service.getCard('kid').blockers, [OWNER_PAUSE_REASON]);
  });

  it('does not infer a custom release for protected, ambiguous, inherited or ordinary blockers', async () => {
    let pause = (cardId, reason) => harness.service.controlWorkItem({ cardId, action: 'pause', reason });
    let protectedReasons = [
      TRACKER_PAUSE_REASON,
      REASSIGNED_PAUSE_REASON,
      WORKFLOW_PAUSE_REASON,
      HANDOFF_PAUSE_REASON,
    ];
    for (let [index, reason] of protectedReasons.entries()) {
      let id = `guard-${index}`;
      harness.readyCard(id);
      if (index === 0) harness.readyCard('kid', { parentCardId: id });
      await pause(id, reason);
      assert.equal((await command(id, 'resume_branch')).reason, 'not_paused');
      await pause(id, 'Hold');
      assert.equal((await command(id, 'resume_branch')).reason, 'not_paused');
      assert.deepEqual(harness.service.getCard(id).blockers, [reason, 'Hold']);
    }
    harness.readyCard('ordinary', { blockers: ['Hold'] });
    assert.equal((await command('ordinary', 'resume_branch')).reason, 'not_paused');
    await pause('kid', 'Wait');
    assert.equal((await command('kid', 'resume_branch')).reason, 'not_paused');
    assert.deepEqual(harness.service.getCard('kid').blockers, ['Wait']);
  });

  it('pauses and resumes a branch and cancels selected descendants without undoing a publication', async () => {
    harness.readyCard('root');
    harness.readyCard('kid-a', { parentCardId: 'root' });
    harness.readyCard('kid-b', { parentCardId: 'root' });
    harness.sg.merge('workflowCards/kid-b/metadata', {
      publication: { branch: 'agent-portal/kid-b', mergeCommit: 'abc' },
    }, 'test:published');
    let paused = await command('root', 'pause_branch');
    assert.deepEqual(paused.event.sideEffects[0].affected.sort(), ['kid-a', 'kid-b', 'root']);
    assert.ok(harness.service.getCard('kid-a').blockers.includes('Paused by the owner.'));
    assert.equal(action(controls().list({ cardId: 'root' }, {}), 'pause_branch').reason, 'nothing_to_pause');
    await command('root', 'resume_branch');
    assert.equal(harness.service.getCard('kid-a').blockers.includes('Paused by the owner.'), false);

    let preview = await controls().preview({ cardId: 'root', action: 'cancel_descendants', params: { cardIds: ['kid-b'] } }, {});
    assert.deepEqual(preview.affected.map(item => [item.cardId, item.keeps]), [['kid-b', 'publication']]);
    let invalid = await controls().preview({ cardId: 'root', action: 'cancel_descendants', params: { cardIds: ['root'] } }, {});
    assert.equal(invalid.reason, 'invalid_selection');
    await command('root', 'cancel_descendants', { cardIds: ['kid-b'] });
    let board = harness.service.ensureBoard();
    let kidB = harness.service.getCard('kid-b');
    assert.equal(board.columns.find(column => column.id === kidB.columnId).automation.closeKind, 'rejected');
    assert.equal(kidB.metadata.publication.mergeCommit, 'abc', 'the completed publication stays');
    assert.notEqual(harness.service.getCard('kid-a').columnId, kidB.columnId);
  });

  it('overrides the model of the next run within the ceilings and rejects a forbidden model', async () => {
    let before = configHash(configPath);
    await executing('m1');
    let forbidden = await controls().preview({ cardId: 'm1', action: 'override_model', params: { provider: 'claude', model: 'claude-opus-5-5' } }, {});
    assert.equal(forbidden.available, false);
    assert.equal(forbidden.reason, 'model_refused');
    assert.match(forbidden.detail, /premium/);
    let refused = await command('m1', 'override_model', { provider: 'claude', model: 'claude-opus-5-5' });
    assert.deepEqual([refused.ok, refused.reason], [false, 'model_refused']);
    let preview = await controls().preview({ cardId: 'm1', action: 'override_model', params: { provider: 'claude', model: 'claude-haiku-5-5' } }, {});
    assert.deepEqual([preview.available, preview.effect, preview.proposed.model], [true, 'next_run', 'claude-haiku-5-5']);
    let running = harness.runOf('m1');
    await command('m1', 'override_model', { provider: 'claude', model: 'claude-haiku-5-5' });
    assert.equal(harness.service.getCard('m1').model, 'claude-haiku-5-5');
    assert.equal(harness.runOf('m1').id, running.id, 'the running stage keeps its run and model');
    assert.equal(configHash(configPath), before, 'a task override never changes the defaults');
  });

  it('hands a running card to exactly one successor after the previous worker stopped', async () => {
    let run = await executing('h1');
    let eligible = action(controls().list({ cardId: 'h1' }, {}), 'handoff').choices;
    let to = eligible[0];
    assert.ok(to && !eligible.includes(run.routing.role), 'the running worker is not its own successor');
    await command('h1', 'override_model', { provider: 'claude', model: 'claude-haiku-5-5' });
    let pending = await command('h1', 'handoff', { agent: to });
    assert.equal(pending.status, 'handoff_pending', 'the pool has not confirmed the stop yet');
    assert.ok(run.taskIds.every(taskId => stopRequests.includes(taskId)));
    assert.equal(harness.sg.get(`workflowRuns/${run.id}`).status, 'stopped');
    let conflict = await command('h1', 'change_priority', { priority: 'high' });
    assert.deepEqual([conflict.status, conflict.reason], ['conflict', 'handoff_pending']);
    let callsBefore = harness.pool.calls.length;
    assert.deepEqual((await controls().reconcile({}, {})).handoffs, [], 'still pending while the task runs');

    for (let taskId of run.taskIds) harness.sg.merge(`tasks/${taskId}`, { status: 'cancelled' });
    assert.deepEqual((await controls().reconcile({}, {})).handoffs, ['h1']);
    let card = harness.service.getCard('h1');
    assert.equal(card.assignedAgent, to);
    assert.deepEqual([card.metadata.handoff.phase, card.metadata.handoff.from], ['complete', run.routing.role]);
    assert.equal(card.blockers.length, 0);
    await harness.service.drainWorkflowQueue(card.boardId, {});
    await controls().reconcile({}, {});
    await harness.service.drainWorkflowQueue(card.boardId, {});
    let started = harness.pool.calls.slice(callsBefore);
    assert.equal(started.length, 1, 'one successor');
    assert.equal(started[0].agent_slug, to);
    assert.equal(started[0].model, 'claude-haiku-5-5', 'the override takes effect at the next run');
    assert.match(started[0].prompt, /Handoff: you take over this card/);
  });

  for (let [name, answer] of [['with its verdict unread', 'All good.\nCOMPLETION_PROOF: PASS'], ['without an answer', null]]) {
    it(`ends an audit whose task ended ${name} and is gone, and lets a new one start`, async () => {
      harness.readyCard('a2');
      await harness.service.orchestrateWorkItem({ cardId: 'a2', force: true });
      await harness.finish('a2', 'Plan: write the page.');
      await command('a2', 'request_audit');
      let audit = () => harness.service.getCard('a2').metadata.independentAudit;
      let { taskId } = audit();
      await controls().reconcile({}, {});
      assert.equal(audit().status, 'running', 'the task has only just started');
      harness.sg.merge(`tasks/${taskId}`, { status: 'completed', completedAt: Date.now() - TASK_RECORD_TTL_MS - 1000, events: answer ? [{ text: answer }] : [] });
      if (!answer) {
        await controls().reconcile({}, {});
        assert.equal(audit().status, 'running', 'the answer can still arrive');
      }
      harness.sg.updateChatTask(audit().chatId, null);
      // A backend that starts later than the retention of the record.
      restoreTaskRecordPurges(harness.sg);
      assert.equal(harness.sg.get(`tasks/${taskId}`), undefined);
      await controls().reconcile({}, {});
      assert.deepEqual([audit().status, audit().taskId], ['failed', taskId]);
      assert.match(audit().error, /review task is gone/);
      await controls().reconcile({}, {});
      assert.equal(audit().status, 'failed');
      let deciding = commitAuditOf(harness.service.getCard('a2'), {}, harness.service.getRunsForCard('a2'), audit().artifactRevision);
      assert.notEqual(deciding?.status, 'approved');
      assert.equal((await command('a2', 'request_audit')).status, 'audit_requested');
      assert.deepEqual([audit().status, audit().attempts], ['running', 2]);
    });
  }

  it('reads no verdict from a review that only passed its soft timeout', async () => {
    harness.readyCard('a3');
    await harness.service.orchestrateWorkItem({ cardId: 'a3', force: true });
    await harness.finish('a3', 'Plan: write the page.');
    await command('a3', 'request_audit');
    let audit = () => harness.service.getCard('a3').metadata.independentAudit;
    let task = `tasks/${audit().taskId}`;
    harness.sg.merge(task, { status: 'running', softTimeout: true, pid: process.pid, events: [{ text: 'So far good.\nCOMPLETION_PROOF: PASS' }] });
    await controls().reconcile({}, {});
    assert.equal(audit().status, 'running');
    harness.sg.merge(task, { status: 'done', softTimeout: false, pid: null });
    await controls().reconcile({}, {});
    assert.equal(audit().status, 'approved');
  });

  it('holds acceptance for an independent audit and never closes on a stale approval', async () => {
    let repo = fs.mkdtempSync(path.join(os.tmpdir(), 'owner-audit-repo-'));
    let git = args => execFileSync('git', args, { cwd: repo, encoding: 'utf-8' });
    git(['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(repo, 'page.md'), 'one\n');
    git(['add', '-A']);
    git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'base']);
    try {
      harness.readyCard('a1', { cwd: repo });
      await harness.service.orchestrateWorkItem({ cardId: 'a1', force: true });
      await harness.finish('a1', 'Plan: write the page.');
      let requested = await command('a1', 'request_audit');
      assert.equal(requested.status, 'audit_requested');
      let review = harness.pool.calls.at(-1);
      assert.deepEqual([review.read_only, review.stage, review.agent_slug], [true, 'audit', 'qa-engineer']);
      assert.notEqual(review.chat_id, harness.service.getCard('a1').entityRefs.chatId, 'a distinct reviewer session');
      let audit = harness.service.getCard('a1').metadata.independentAudit;
      assert.equal(audit.status, 'running');
      assert.equal(action(controls().list({ cardId: 'a1' }, {}), 'request_audit').reason, 'audit_open');

      let closeFailures = async () => {
        let result = await harness.service.requestWorkflowTransition({ cardId: 'a1', toColumnId: 'done', reason: 'close' }, {});
        return (result.gateResult?.failures ?? []).map(item => item.gate);
      };
      assert.ok((await closeFailures()).includes('independent_audit'), 'acceptance is held');

      // The artifact changes before the reviewer's PASS arrives: the verdict does not count, the audit is stale
      // and the orchestrator is woken with the reason; no review starts by itself.
      let calls = harness.pool.calls.length;
      fs.writeFileSync(path.join(repo, 'page.md'), 'two\n');
      harness.sg.merge(`tasks/${audit.taskId}`, { status: 'completed', events: [{ text: 'All good.\nCOMPLETION_PROOF: PASS' }] });
      await controls().reconcile({}, {});
      let stale = harness.service.getCard('a1').metadata.independentAudit;
      assert.deepEqual([stale.status, stale.staleBecause, stale.attempts], ['stale', 'artifacts', 1]);
      assert.ok(stale.staleAt >= audit.requestedAt, 'the time it went stale is stored');
      assert.equal(stale.artifactRevision, audit.artifactRevision, 'the stale record keeps the reviewed revision');
      assert.match(harness.service.getCard('a1').metadata.comments.at(-1).body, /is stale: the artifacts changed/);
      assert.equal(harness.pool.calls.length, calls, 'no review starts by itself');
      assert.ok((await closeFailures()).includes('independent_audit'), 'a stale audit holds acceptance');
      await controls().reconcile({}, {});
      assert.equal(harness.pool.calls.length, calls, 'a stale audit is not woken again on each pass');

      let pass = async taskId => {
        harness.sg.merge(`tasks/${taskId}`, { status: 'completed', events: [{ text: 'Page checked.\nCOMPLETION_PROOF: PASS' }] });
        await controls().reconcile({}, {});
        return harness.service.getCard('a1');
      };
      let requestedAgain = await command('a1', 'request_audit');
      assert.equal(requestedAgain.status, 'audit_requested');
      let recheck = harness.service.getCard('a1').metadata.independentAudit;
      assert.deepEqual([recheck.status, recheck.attempts, recheck.supersedes], ['running', 2, stale.id]);
      assert.notEqual(recheck.taskId, audit.taskId);
      let approved = await pass(recheck.taskId);
      assert.equal(approved.metadata.independentAudit.status, 'approved');
      assert.match(approved.metadata.comments.at(-1).body, /Independent audit for local-human: approved/);

      // A later change of the artifacts makes the approval stale again.
      calls = harness.pool.calls.length;
      fs.writeFileSync(path.join(repo, 'page.md'), 'three\n');
      await controls().reconcile({}, {});
      let third = harness.service.getCard('a1').metadata.independentAudit;
      assert.deepEqual([third.status, third.staleBecause], ['stale', 'artifacts']);
      assert.equal(harness.pool.calls.length, calls);
      assert.ok((await closeFailures()).includes('independent_audit'));

      // A caller cannot forge the approval through a card update.
      harness.service.updateWorkItem({ cardId: 'a1', patch: { metadata: { independentAudit: { status: 'approved' } } } }, {});
      assert.equal(harness.service.getCard('a1').metadata.independentAudit.status, 'stale');

      await command('a1', 'request_audit');
      let current = harness.service.getCard('a1').metadata.independentAudit;
      assert.deepEqual([current.status, current.attempts], ['running', 3]);
      await pass(current.taskId);
      assert.equal((await closeFailures()).includes('independent_audit'), false, 'the current approval releases the hold');

      // An amended scope makes the approval stale as well.
      let amendPreview = await controls().preview({ cardId: 'a1', action: 'amend_scope', params: { acceptanceCriteria: ['Done', 'Linked from the index'] } }, {});
      assert.deepEqual(amendPreview.current.acceptanceCriteria, ['Done']);
      let amended = await command('a1', 'amend_scope', { acceptanceCriteria: ['Done', 'Linked from the index'] });
      assert.equal(amended.status, 'scope_amended');
      assert.deepEqual(harness.service.getCard('a1').acceptanceCriteria, ['Done', 'Linked from the index']);
      await controls().reconcile({}, {});
      let fourth = harness.service.getCard('a1').metadata.independentAudit;
      assert.deepEqual([fourth.status, fourth.staleBecause], ['stale', 'scope']);
      assert.ok((await closeFailures()).includes('independent_audit'));
    } finally {
      fs.rmSync(repo, { recursive: true, force: true });
    }
  });
});
