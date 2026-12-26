import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createBoardHarness } from './fixtures/orchestration-board.js';
import { scopeRevision } from '../../src/node/owner-controls/independent-audit.js';
import { workingContentRevision } from '../../src/node/project-graph/technical-context.js';

// P5 option B (4A.8): every stage the policy lists in readOnlyStages gets the worktree check the
// independent audit has, because a shell command can write without an edit tool.
describe('read-only stage worktree check', () => {
  let configDir;
  let previousConfigPath;
  let harness;
  let repo;

  before(() => {
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'read-only-check-config-'));
    previousConfigPath = process.env.PORTAL_CONFIG_PATH;
    process.env.PORTAL_CONFIG_PATH = path.join(configDir, 'agent-portal.json');
    fs.writeFileSync(process.env.PORTAL_CONFIG_PATH, JSON.stringify({
      agentPortal: {
        modelRouting: {
          readOnlyStages: [
            'audit',
          ],
        },
      },
    }));
  });

  after(() => {
    if (previousConfigPath === undefined) delete process.env.PORTAL_CONFIG_PATH;
    else process.env.PORTAL_CONFIG_PATH = previousConfigPath;
    fs.rmSync(configDir, { recursive: true, force: true });
  });

  beforeEach(() => {
    harness = createBoardHarness();
    repo = fs.mkdtempSync(path.join(os.tmpdir(), 'read-only-check-repo-'));
    let git = args => execFileSync('git', args, { cwd: repo, encoding: 'utf-8' });
    git(['init', '-q', '-b', 'main']);
    fs.writeFileSync(path.join(repo, 'page.md'), 'one\n');
    git(['add', '-A']);
    git(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'base']);
  });

  afterEach(async () => {
    await harness.close();
    harness.remove();
    fs.rmSync(repo, { recursive: true, force: true });
  });

  async function auditing(cardId, work = _worktree => {}) {
    harness.readyCard(cardId, { cwd: repo });
    await harness.service.orchestrateWorkItem({ cardId, force: true });
    await harness.finish(cardId, 'Plan: write the page.\nWORKFLOW_RESULT: completed\nNEXT_STAGE: execute');
    await harness.service.orchestrateWorkItem({ cardId, force: true });
    work(harness.service.getCard(cardId).metadata.worktree.path);
    await harness.finish(cardId, 'Wrote the page.');
    await harness.service.requestWorkflowTransition({
      cardId,
      toColumnId: 'quality-audit',
      reason: 'Ready for review.',
    });
    if (harness.runOf(cardId)?.roleRouting?.stage !== 'audit') {
      await harness.service.orchestrateWorkItem({ cardId, force: true });
    }
    let run = harness.runOf(cardId);
    assert.equal(run.routing.stage, 'audit');
    return run;
  }

  function auditTasks(run) {
    return new Map(run.taskIds.map(id => [id, {
      id, status: 'completed', completedAt: 2000,
      events: [{ text: 'Looks good.\nCOMPLETION_PROOF: PASS' }],
    }]));
  }

  function enableAutonomousAudit() {
    harness.service.updateWorkflowBoard({
      mode: 'autonomous',
      automation: {
        publishMode: 'after_audit',
        daemonFloorSignWaiver: { approver: 'local-human', reason: 'Test board' },
      },
    }, { gatedBy: 'board.control' });
  }

  it('pins a read-only stage checkout and fails the run that changed it', async () => {
    let run = await auditing('ro1');
    assert.ok(run.readOnlyCheck?.before, 'the checkout is pinned before the run starts');
    assert.equal(harness.pool.calls.at(-1).stage ?? harness.pool.calls.at(-1).route?.stage, 'audit');
    let executeRun = Object.values(harness.sg.get('workflowRuns')).find(item => item.cardId === 'ro1' && item.routing?.stage === 'execute');
    assert.equal(executeRun.readOnlyCheck, null, 'a writing stage is not pinned');

    // The reviewer writes through the shell, then reports a PASS.
    fs.appendFileSync(path.join(run.readOnlyCheck.cwd, 'page.md'), 'edited by the reviewer\n');
    await harness.finish('ro1', 'Looks good.\nCOMPLETION_PROOF: PASS');
    let settled = harness.sg.get(`workflowRuns/${run.id}`);
    assert.equal(settled.status, 'failed');
    assert.equal(settled.readOnlyCheck.changed, true);
    assert.notEqual(settled.readOnlyCheck.after, settled.readOnlyCheck.before);
    let event = Object.values(harness.sg.get('workflowTransitions')).find(item => (item.sideEffects ?? []).some(effect => effect.runId === run.id && effect.readOnlyChanged));
    assert.match(event.reason, /read-only stage changed its checkout/);
    let board = harness.service.ensureBoard();
    let card = harness.service.getCard('ro1');
    assert.notEqual(board.columns.find(column => column.id === card.columnId).automation?.action, 'close', 'the card does not close on that verdict');
  });

  it('completes a read-only run that left its checkout as it was', async () => {
    let run = await auditing('ro2');
    await harness.finish('ro2', 'Looks good.\nCOMPLETION_PROOF: PASS');
    let settled = harness.sg.get(`workflowRuns/${run.id}`);
    assert.equal(settled.status, 'completed');
    assert.deepEqual([settled.readOnlyCheck.changed, settled.readOnlyCheck.after], [false, settled.readOnlyCheck.before]);
  });

  it('does not sign content changed after the audit finished', async () => {
    let run = await auditing('ro3');
    assert.ok(run.auditRevision?.artifactRevision);
    await harness.finish('ro3', 'Looks good.\nCOMPLETION_PROOF: PASS');
    fs.appendFileSync(path.join(run.readOnlyCheck.cwd, 'page.md'), 'changed after review\n');
    enableAutonomousAudit();
    await harness.service.reconcileWorkflowRuntimeTasks(
      { boardId: harness.board.id }, auditTasks(run), { drive: true },
    );
    let card = harness.service.getCard('ro3');
    assert.equal(card.metadata?.resultAudit, undefined);
    let checks = harness.sg.get('workflowChecks/ro3')?.checks;
    assert.notEqual(checks?.audit?.status, 'passed');
    assert.notEqual(card.columnId, 'done');
  });

  it('names no commit for an audit of changes that are not committed', async () => {
    let audited = await auditing('ro5', worktree => fs.appendFileSync(path.join(worktree, 'page.md'), 'work\n'));
    assert.ok(audited.auditRevision.artifactRevision);
    assert.equal(audited.auditRevision.commit, null);
  });

  it('records the pinned revision when an unchanged audit passes', async () => {
    let run = await auditing('ro4');
    await harness.finish('ro4', 'Looks good.\nCOMPLETION_PROOF: PASS');
    let before = harness.service.getCard('ro4');
    assert.equal(scopeRevision(before), run.auditRevision.scopeRevision);
    let revision = await workingContentRevision(
      before.metadata.worktree.path, before.metadata.worktree.baseSha,
    );
    assert.equal(revision, run.auditRevision.artifactRevision);
    enableAutonomousAudit();
    await harness.service.reconcileWorkflowRuntimeTasks(
      { boardId: harness.board.id }, auditTasks(run), { drive: true },
    );
    let card = harness.service.getCard('ro4');
    let checks = harness.sg.get('workflowChecks/ro4')?.checks;
    assert.equal(checks?.audit?.artifactRevision, run.auditRevision.artifactRevision);
    let head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: before.metadata.worktree.path, encoding: 'utf-8' }).trim();
    assert.deepEqual([run.auditRevision.commit, checks.audit.commit], [head, head]);
    if (card.metadata?.resultAudit) {
      assert.equal(card.metadata.resultAudit.artifactRevision, run.auditRevision.artifactRevision);
    }
  });

  function gitIn(cwd, args) {
    return execFileSync('git', args, { cwd, encoding: 'utf-8' });
  }

  function runsOf(cardId, stage) {
    return Object.values(harness.sg.get('workflowRuns')).filter(run => run.cardId === cardId && run.roleRouting?.stage === stage);
  }

  // The work of the card is staged, with a new file.
  function stagedWork(worktree) {
    fs.appendFileSync(path.join(worktree, 'page.md'), 'work\n');
    fs.writeFileSync(path.join(worktree, 'new.sh'), 'new\n');
    gitIn(worktree, ['add', '-A']);
  }

  // Out of the staging area, a file that Git ignores is no part of the work any more.
  function stagedIgnoredWork(worktree) {
    fs.writeFileSync(path.join(worktree, '.gitignore'), '*.dat\n');
    fs.writeFileSync(path.join(worktree, 'kept.dat'), 'data\n');
    stagedWork(worktree);
    gitIn(worktree, ['add', '-f', 'kept.dat']);
  }

  it('names a change of the staging area alone, and takes the verdict', async () => {
    let run = await auditing('st1', stagedWork);
    gitIn(run.readOnlyCheck.cwd, ['reset', '-q']);
    await harness.finish('st1', 'Looks good.\nCOMPLETION_PROOF: PASS');
    let settled = harness.sg.get(`workflowRuns/${run.id}`);
    assert.deepEqual([settled.status, settled.readOnlyCheck.changed, settled.readOnlyCheck.stagingOnly], ['completed', false, true]);
    assert.ok(Object.values(harness.sg.get('workflowTransitions')).some(item => /Only the staging area of its checkout changed/.test(item.reason)));
    enableAutonomousAudit();
    await harness.service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, auditTasks(run), { drive: true });
    assert.equal(harness.sg.get('workflowChecks/st1').checks.audit.status, 'passed');
  });

  let changes = {
    'a changed file': cwd => fs.appendFileSync(path.join(cwd, 'page.md'), 'more\n'),
    'a changed new file': cwd => fs.appendFileSync(path.join(cwd, 'new.sh'), 'more\n'),
    'a removed file': cwd => fs.rmSync(path.join(cwd, 'new.sh')),
    'an added file': cwd => fs.writeFileSync(path.join(cwd, 'other.md'), 'x\n'),
    'the mode of a committed file': cwd => fs.chmodSync(path.join(cwd, 'page.md'), 0o755),
    'the mode of a new file': cwd => fs.chmodSync(path.join(cwd, 'new.sh'), 0o755),
    'a commit with the same files': cwd => gitIn(cwd, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '--allow-empty', '-m', 'x']),
  };
  for (let [name, change] of Object.entries(changes)) {
    it(`fails an audit that emptied the staging area and left ${name}`, async () => {
      let run = await auditing('st2', stagedWork);
      gitIn(run.readOnlyCheck.cwd, ['reset', '-q']);
      change(run.readOnlyCheck.cwd);
      await harness.finish('st2', 'Looks good.\nCOMPLETION_PROOF: PASS');
      let settled = harness.sg.get(`workflowRuns/${run.id}`);
      assert.deepEqual([settled.status, settled.readOnlyCheck.changed, settled.readOnlyCheck.stagingOnly], ['failed', true, undefined]);
    });
  }

  it('fails an audit that took a file Git ignores out of the staging area', async () => {
    let run = await auditing('st3', stagedIgnoredWork);
    gitIn(run.readOnlyCheck.cwd, ['reset', '-q']);
    await harness.finish('st3', 'Looks good.\nCOMPLETION_PROOF: PASS');
    assert.equal(harness.sg.get(`workflowRuns/${run.id}`).readOnlyCheck.changed, true);
  });

  // The turn of the card that reads the finished execute run has ended before the audit does.
  async function auditingOnTicks(cardId) {
    enableAutonomousAudit();
    let run = await auditing(cardId, stagedWork);
    let card = harness.sg.get(`workflowCards/${cardId}`);
    harness.sg.merge(`workflowCards/${cardId}`, {
      metadata: { ...card.metadata, returns: card.metadata.returns.map(item => ({ ...item, consumedAt: harness.clock.value })) },
    }, 'test');
    return run;
  }

  async function tick(count, answers = {}) {
    for (let pass = 0; pass < count; pass += 1) {
      harness.clock.value += 5 * 60_000;
      await harness.service.reconcileTick.tickOnce();
      for (let [cardId, answer] of Object.entries(answers)) {
        let run = harness.runOf(cardId);
        if (run?.status === 'running' && run.roleRouting.stage === 'orchestrate') await harness.finish(cardId, answer);
      }
    }
  }

  const NO_VERDICT = 'I could not finish.\nWORKFLOW_RESULT: completed';

  it('repeats an audit that failed on unchanged content once, then returns the card to the orchestrator', async () => {
    let run = await auditingOnTicks('re1');
    await harness.finish('re1', NO_VERDICT, 'error');
    assert.equal(harness.runOf('re1').status, 'error');
    await tick(1);
    let [, again, ...others] = runsOf('re1', 'audit');
    assert.deepEqual([again?.status, others.length], ['running', 0]);
    assert.equal(again.auditRevision.artifactRevision, run.auditRevision.artifactRevision);
    assert.equal(harness.service.getCard('re1').metadata.orchestratorReturns, undefined, 'the repeat is no return');
    await harness.finish('re1', NO_VERDICT, 'error');
    let turns = runsOf('re1', 'orchestrate').length;
    await tick(2);
    assert.equal(runsOf('re1', 'audit').length, 2, 'no third audit');
    assert.equal(runsOf('re1', 'orchestrate').length, turns + 1);
    let { orchestratorReturns } = harness.service.getCard('re1').metadata;
    assert.deepEqual([orchestratorReturns.count, orchestratorReturns.cause], [1, 'audit_failed']);
    assert.notEqual(harness.sg.get('workflowChecks/re1')?.checks?.audit?.status, 'passed');

    await harness.finish('re1', 'Audit it again.\nWORKFLOW_RESULT: completed\nNEXT_STAGE: audit');
    await tick(1);
    assert.equal(runsOf('re1', 'audit').at(-1).status, 'running', 'the orchestrator can order a new audit');
    assert.equal(runsOf('re1', 'audit').length, 3);
  });

  async function changedByAudit(cardId) {
    let run = harness.runOf(cardId);
    fs.appendFileSync(path.join(run.readOnlyCheck.cwd, 'page.md'), 'by the auditor\n');
    await harness.finish(cardId, 'Looks good.\nCOMPLETION_PROOF: PASS\nWORKFLOW_RESULT: completed');
  }

  it('returns a card whose audit changed the files, without a repeat', async () => {
    await auditingOnTicks('up');
    await changedByAudit('up');
    let turns = runsOf('up', 'orchestrate').length;
    await tick(2);
    assert.equal(runsOf('up', 'audit').length, 1, 'other content than the audited one is not audited by itself');
    assert.equal(runsOf('up', 'orchestrate').length, turns + 1);
    let { metadata } = harness.service.getCard('up');
    assert.equal(metadata.orchestratorReturns?.cause, 'audit_failed');
    assert.match(metadata.escalation.lastEscalation.detail, /changed the checkout it had to read/);
  });

  it('returns a dependent once for one failed run of its upstream', async () => {
    await auditingOnTicks('up');
    harness.readyCard('down', { cwd: repo });
    harness.service.linkDependency({
      cardId: 'down',
      dependsOn: [
        {
          cardId: 'up',
          condition: 'run_success',
        },
      ],
    });
    let returns = () => harness.service.getCard('down').metadata.orchestratorReturns?.count ?? 0;
    let hold = orchestratorBlock => {
      let { metadata } = harness.sg.get('workflowCards/up');
      harness.sg.merge('workflowCards/up', {
        metadata: {
          ...metadata,
          orchestratorBlock,
        },
      }, 'test');
    };
    let wait = { down: 'WAIT_FOR: up | its audit\nWORKFLOW_RESULT: completed' };
    await changedByAudit('up');
    // The upstream waits for its own decision all this time.
    hold({
      cause: 'route_stopped',
      at: harness.clock.value,
      detail: 'Held.',
    });
    await tick(24, wait);
    assert.equal(returns(), 1);
    assert.equal(harness.service.getCard('down').metadata.orchestratorBlock ?? null, null);

    hold(null);
    await tick(2, wait);
    await harness.finish('up', 'Audit it again.\nWORKFLOW_RESULT: completed\nNEXT_STAGE: audit');
    await tick(1, wait);
    assert.equal(harness.runOf('up').roleRouting.stage, 'audit');
    await changedByAudit('up');
    await tick(4, wait);
    assert.equal(returns(), 2, 'another failed run is news');
  });
});
