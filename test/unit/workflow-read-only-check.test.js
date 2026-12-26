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

  async function ends(cardId, text, task = {}) {
    let run = harness.runOf(cardId);
    await harness.service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, new Map(run.taskIds.map(id => [id, {
      id,
      status: 'error',
      completedAt: harness.clock.value,
      events: [
        {
          text,
        },
      ],
      ...task,
    }])));
  }

  let commit = (cwd, args) => gitIn(cwd, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'x', ...args]);
  let executable = cwd => fs.chmodSync(path.join(cwd, 'page.md'), 0o755);
  let FAIL = 'The page is wrong.\nCOMPLETION_PROOF: FAIL\nWORKFLOW_RESULT: completed';
  let PASS = 'Looks good.\nCOMPLETION_PROOF: PASS\nWORKFLOW_RESULT: completed';
  let endings = {
    'a FAIL and a changed file mode': [FAIL, 'completed', executable, /verdict FAIL: it changed the checkout[^]*The page is wrong/],
    'a FAIL and an empty commit': [FAIL, 'completed', cwd => commit(cwd, ['--allow-empty']), /verdict FAIL: it changed the checkout/],
    'a FAIL and a commit of the work': [FAIL, 'completed', cwd => commit(cwd, []), /verdict FAIL: it changed the checkout/],
    'a FAIL and an error of its task': [FAIL, 'error', () => {}, /verdict FAIL[^]*The page is wrong/],
    'a PASS and a changed file mode': [PASS, 'completed', executable, /verdict PASS, which does not count: it changed the checkout/],
    'a PASS and an error of its task': [PASS, 'error', () => {}, /verdict PASS, which does not count/],
    'no verdict and a changed file mode': [NO_VERDICT, 'completed', executable, /gave no verdict: it changed the checkout/],
    'verdicts that contradict each other': [`${FAIL}\nCOMPLETION_PROOF: PASS`, 'error', () => {}, /gave no readable verdict/],
    'a verdict that is cut off': ['The page is wrong.\nWORKFLOW_RESULT: completed\nCOMPLETION_PROOF: FA', 'error', () => {}, /gave no readable verdict/],
    'a verdict inside a sentence': [`My verdict is **FAIL**.\n${NO_VERDICT}`, 'error', () => {}, /gave no readable verdict/],
  };
  for (let [name, [text, status, change, detail]] of Object.entries(endings)) {
    it(`returns a card without a repeat after ${name}`, async () => {
      let run = await auditingOnTicks('v1');
      change(run.readOnlyCheck.cwd);
      await ends('v1', text, {
        status,
      });
      assert.notEqual(harness.runOf('v1').status, 'completed');
      let turns = runsOf('v1', 'orchestrate').length;
      await tick(3);
      assert.equal(runsOf('v1', 'audit').length, 1);
      assert.equal(runsOf('v1', 'orchestrate').length, turns + 1);
      assert.match(harness.service.getCard('v1').metadata.escalation.lastEscalation.detail, detail);
      assert.notEqual(harness.sg.get('workflowChecks/v1')?.checks?.audit?.status, 'passed');
    });
  }

  it('repeats an audit after a provider limit only when the limit is over', async () => {
    await auditingOnTicks('li');
    let until = harness.clock.value + 40 * 60_000;
    await ends('li', NO_VERDICT, {
      error: 'Usage limit reached',
      providerLimit: {
        until,
      },
    });
    await tick(7);
    assert.ok(harness.clock.value < until);
    assert.equal(runsOf('li', 'audit').length, 1);
    await tick(2);
    assert.equal(runsOf('li', 'audit').length, 2);
    assert.equal(harness.service.getCard('li').metadata.orchestratorReturns, undefined);
  });

  // The pool has no free place, so a start waits in the queue.
  function fillPool() {
    let request = harness.pool.proxy.requestFromChild;
    harness.pool.proxy.requestFromChild = async (server, method, params, timeout) => {
      if (params?.name !== 'delegate_task') return request(server, method, params, timeout);
      let message = 'No free place';
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: message,
          },
        ],
        structuredContent: {
          admission: {
            notStarted: true,
            reason: 'capacity',
            message,
          },
        },
      };
    };
    return () => {
      harness.pool.proxy.requestFromChild = request;
    };
  }

  let queued = cardId => Object.values(harness.sg.get('workflowQueueEntries') ?? {}).filter(entry => entry.cardId === cardId).length;

  for (let action of ['stop', 'cancel']) {
    it(`does not start a repeat that waits in the queue after a ${action}`, async () => {
      await auditingOnTicks('qu');
      await ends('qu', NO_VERDICT);
      let free = fillPool();
      await tick(1);
      assert.equal(queued('qu'), 1);
      let audits = runsOf('qu', 'audit').length;
      assert.equal((await harness.service.controlWorkItem({
        cardId: 'qu',
        action,
      })).ok, true);
      assert.equal(queued('qu'), 0);
      assert.equal(harness.service.getCard('qu').lifecycle, 'idle');
      free();
      await tick(4);
      assert.equal(runsOf('qu', 'audit').length, audits);

      // An order after the stop starts an audit again.
      await harness.service.orchestrateWorkItem({
        cardId: 'qu',
        force: true,
      });
      assert.equal(harness.runOf('qu').status, 'running');
    });

    it(`does not repeat an audit after a ${action} that comes before the next tick`, async () => {
      await auditingOnTicks('be');
      await ends('be', NO_VERDICT);
      await harness.service.controlWorkItem({
        cardId: 'be',
        action,
      });
      await tick(4);
      assert.equal(runsOf('be', 'audit').length, 1);
    });
  }

  function waitsForUp() {
    harness.readyCard('down', {
      cwd: repo,
    });
    link();
    return () => harness.service.getCard('down').metadata.orchestratorReturns?.count ?? 0;
  }

  function link() {
    harness.service.linkDependency({
      cardId: 'down',
      dependsOn: [
        {
          cardId: 'up',
          condition: 'run_success',
        },
      ],
    });
  }

  const WAIT = {
    down: 'WAIT_FOR: up | its audit\nWORKFLOW_RESULT: completed',
  };

  it('returns a dependent only when the repeat has failed too', async () => {
    await auditingOnTicks('up');
    let returns = waitsForUp();
    await ends('up', NO_VERDICT);
    assert.equal(returns(), 0, 'the repeat is still to come');
    let free = fillPool();
    await tick(1);
    assert.equal(returns(), 0, 'the repeat waits in the queue');
    free();
    await tick(2);
    assert.deepEqual([harness.runOf('up').roleRouting.stage, harness.runOf('up').status, returns()], ['audit', 'running', 0]);
    await ends('up', NO_VERDICT);
    await tick(2, WAIT);
    assert.equal(returns(), 1);
  });

  it('returns a dependent when a stop ends the repeat', async () => {
    await auditingOnTicks('up');
    let returns = waitsForUp();
    await ends('up', NO_VERDICT);
    await harness.service.controlWorkItem({
      cardId: 'up',
      action: 'stop',
    });
    await tick(2, WAIT);
    assert.equal(returns(), 1);
  });

  let unlinks = {
    'unlink call': () => harness.service.unlinkDependency({
      cardId: 'down',
      dependsOnCardId: 'up',
    }),
    'card update': () => harness.service.updateWorkItem({
      cardId: 'down',
      dependsOn: [],
    }),
  };
  for (let [name, unlink] of Object.entries(unlinks)) {
    it(`returns a dependent again when its dependency was removed by a ${name} and linked again`, async () => {
      await auditingOnTicks('up');
      let returns = waitsForUp();
      await changedByAudit('up');
      let { metadata } = harness.sg.get('workflowCards/up');
      harness.sg.merge('workflowCards/up', {
        metadata: {
          ...metadata,
          orchestratorBlock: {
            cause: 'route_stopped',
            at: harness.clock.value,
            detail: 'Held.',
          },
        },
      }, 'test');
      await tick(3, WAIT);
      assert.equal(returns(), 1);
      unlink();
      assert.deepEqual(harness.service.getCard('down').dependsOn, []);
      link();
      await tick(3, WAIT);
      assert.equal(returns(), 2);
    });
  }
});
