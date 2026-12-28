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
    harness.service.updateWorkflowBoard({
      patch: { mode: 'autonomous', automation: { worktreeIsolation: true } },
      reason: 'Verify audit pins against a card worktree.',
    });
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

  let returnDetail = cardId => harness.service.getCard(cardId).metadata.escalation?.lastEscalation?.detail;
  let auditStatus = cardId => harness.sg.get(`workflowChecks/${cardId}`)?.checks?.audit?.status;

  it('returns a card whose audit did not complete, and starts a new audit only on an order', async () => {
    await auditingOnTicks('re1');
    await ends('re1', NO_VERDICT);
    let turns = runsOf('re1', 'orchestrate').length;
    await tick(2);
    assert.equal(runsOf('re1', 'orchestrate').length, turns + 1);
    let { orchestratorReturns } = harness.service.getCard('re1').metadata;
    assert.deepEqual([orchestratorReturns.count, orchestratorReturns.cause], [1, 'audit_failed']);
    await tick(6, {
      re1: 'Nothing to do now.\nWORKFLOW_RESULT: completed',
    });
    assert.equal(runsOf('re1', 'audit').length, 1);
    assert.notEqual(auditStatus('re1'), 'passed');
  });

  it('starts a new audit when the orchestrator orders it', async () => {
    await auditingOnTicks('re2');
    await ends('re2', NO_VERDICT);
    await tick(2);
    await harness.finish('re2', 'Audit it again.\nWORKFLOW_RESULT: completed\nNEXT_STAGE: audit');
    await tick(1);
    assert.deepEqual(runsOf('re2', 'audit').map(run => run.status), ['error', 'running']);
  });

  async function changedByAudit(cardId) {
    let run = harness.runOf(cardId);
    fs.appendFileSync(path.join(run.readOnlyCheck.cwd, 'page.md'), 'by the auditor\n');
    await harness.finish(cardId, 'Looks good.\nCOMPLETION_PROOF: PASS\nWORKFLOW_RESULT: completed');
  }

  it('returns a card whose audit changed the files', async () => {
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
    // The upstream waits for its own decision all this time. MAIN has read the stop.
    hold({
      cause: 'route_stopped',
      actor: 'MAIN',
      at: harness.clock.value,
      detail: 'Held.',
    });
    await tick(24, wait);
    assert.equal(returns(), 1);
    assert.equal(harness.service.getCard('down').metadata.orchestratorBlock ?? null, null);

    // The owner was asked about that stop, and the answer lets the card go on.
    harness.service.replyToCard({
      cardId: 'up',
      body: 'Go on.',
    });
    await tick(2, wait);
    await harness.finish('up', 'Audit it again.\nWORKFLOW_RESULT: completed\nNEXT_STAGE: audit');
    await tick(1, wait);
    assert.equal(harness.runOf('up').roleRouting.stage, 'audit');
    await changedByAudit('up');
    await tick(4, wait);
    assert.equal(returns(), 2, 'another failed run is news');
  });

  // The board keeps the ended task, as in real life: a later tick reads the answer from there.
  async function ends(cardId, text, task = {}) {
    let tasks = harness.runOf(cardId).taskIds.map(id => ({
      id,
      status: 'error',
      completedAt: harness.clock.value,
      events: text ? [
        {
          text,
        },
      ] : [],
      ...task,
    }));
    for (let item of tasks) harness.sg.merge(`tasks/${item.id}`, item, 'test');
    await harness.service.reconcileWorkflowRuntimeTasks({ boardId: harness.board.id }, new Map(tasks.map(item => [item.id, item])));
  }

  let commit = (cwd, args) => gitIn(cwd, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-q', '-m', 'x', ...args]);
  let executable = cwd => fs.chmodSync(path.join(cwd, 'page.md'), 0o755);
  let FAIL = 'The page is wrong.\nCOMPLETION_PROOF: FAIL\nWORKFLOW_RESULT: completed';
  let PASS = 'Looks good.\nCOMPLETION_PROOF: PASS\nWORKFLOW_RESULT: completed';
  let endings = {
    'a FAIL and a changed file mode': [FAIL, 'completed', executable, /it changed the checkout[^]*The page is wrong/],
    'a FAIL and an empty commit': [FAIL, 'completed', cwd => commit(cwd, ['--allow-empty']), /it changed the checkout[^]*The page is wrong/],
    'a FAIL and a commit of the work': [FAIL, 'completed', cwd => commit(cwd, []), /it changed the checkout[^]*The page is wrong/],
    'a FAIL and an error of its task': [FAIL, 'error', () => {}, /it ended as error[^]*The page is wrong/],
    'a PASS and a changed file mode': [PASS, 'completed', executable, /it changed the checkout[^]*Looks good/],
    'a PASS and an error of its task': [PASS, 'error', () => {}, /it ended as error[^]*Looks good/],
    'no verdict and a changed file mode': [NO_VERDICT, 'completed', executable, /it changed the checkout[^]*could not finish/],
    'verdicts that contradict each other': [`${FAIL}\nCOMPLETION_PROOF: PASS`, 'error', () => {}, /The page is wrong/],
    'a FAIL in prose': [`The work fails the review.\n${NO_VERDICT}`, 'error', () => {}, /fails the review/],
    'a FAIL in lower case': [`verdict: fail\n${NO_VERDICT}`, 'error', () => {}, /verdict: fail/],
    'a FAIL in another language': [`Urteil: nicht bestanden.\n${NO_VERDICT}`, 'error', () => {}, /nicht bestanden/],
    'a FAIL without a result line': ['The work fails the review.', 'error', () => {}, /fails the review/],
    'a PASS without a result line and a changed file mode': ['Looks good.\nCOMPLETION_PROOF: PASS', 'completed', executable, /it changed the checkout[^]*Looks good/],
    'an error alone': [null, 'error', () => {}, /Rejected: the page is wrong[^]*no readable answer/, {
      error: 'Rejected: the page is wrong',
    }],
    'no answer at all': [null, 'error', () => {}, /it ended as error[^]*no readable answer/],
    'a FAIL only in the error text': [NO_VERDICT, 'error', () => {}, /The verdict is FAIL[^]*could not finish/, {
      error: 'The verdict is FAIL',
    }],
    'a FAIL only in an earlier event': [NO_VERDICT, 'error', () => {}, /could not finish/, {
      events: [
        {
          text: FAIL,
        },
        {
          text: NO_VERDICT,
        },
      ],
    }],
    'a FAIL only in the response of its task': [NO_VERDICT, 'error', () => {}, /could not finish[^]*The page is wrong/, {
      result: {
        response: FAIL,
      },
    }],
    'a provider limit': [NO_VERDICT, 'error', () => {}, /Usage limit reached[^]*could not finish/, {
      error: 'Usage limit reached',
      providerLimit: {
        until: 40 * 60_000,
      },
    }],
  };
  for (let [name, [text, status, change, detail, task]] of Object.entries(endings)) {
    it(`returns a card once and starts no second audit after ${name}`, async () => {
      let run = await auditingOnTicks('v1');
      change(run.readOnlyCheck.cwd);
      await ends('v1', text, {
        status,
        ...task,
      });
      assert.notEqual(harness.runOf('v1').status, 'completed');
      let turns = runsOf('v1', 'orchestrate').length;
      await tick(3);
      assert.equal(runsOf('v1', 'audit').length, 1);
      assert.equal(runsOf('v1', 'orchestrate').length, turns + 1);
      assert.match(returnDetail('v1'), detail);
      assert.notEqual(auditStatus('v1'), 'passed');
    });
  }

  it('returns a card whose audit said FAIL only in an earlier message', async () => {
    let run = await auditingOnTicks('v2');
    let { chatId } = harness.service.getCard('v2').entityRefs;
    for (let text of [FAIL, NO_VERDICT]) {
      harness.sg.appendChatMessage(chatId, {
        role: 'agent',
        text,
        taskId: run.taskIds[0],
      });
    }
    await ends('v2', null);
    let turns = runsOf('v2', 'orchestrate').length;
    await tick(3);
    assert.deepEqual([runsOf('v2', 'audit').length, runsOf('v2', 'orchestrate').length], [1, turns + 1]);
    assert.match(returnDetail('v2'), /Its last answer:\nI could not finish/);
    assert.ok(returnDetail('v2').includes(`in chat ${chatId}`), 'the return names the whole record');
    assert.notEqual(auditStatus('v2'), 'passed');
  });

  it('returns a card whose audit an earlier version kept for a repeat', async () => {
    let run = await auditingOnTicks('v3');
    await ends('v3', NO_VERDICT);
    harness.sg.merge(`workflowRuns/${run.id}`, {
      auditEnd: {
        verdict: 'none',
        answer: null,
        limitedUntil: null,
      },
    }, 'test');
    let turns = runsOf('v3', 'orchestrate').length;
    await tick(3);
    assert.deepEqual([runsOf('v3', 'audit').length, runsOf('v3', 'orchestrate').length], [1, turns + 1]);
    assert.notEqual(auditStatus('v3'), 'passed');
  });

  // The pool has no free place, so a start waits in the queue.
  function fillPool(refusal = {}) {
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
            ...refusal,
          },
        },
      };
    };
    return () => {
      harness.pool.proxy.requestFromChild = request;
    };
  }

  let queued = cardId => Object.values(harness.sg.get('workflowQueueEntries') ?? {}).filter(entry => entry.cardId === cardId).length;

  let control = (cardId, action) => harness.service.controlWorkItem({
    cardId,
    action,
  });

  for (let action of ['stop', 'cancel']) {
    it(`does not start an ordered audit that waits in the queue after a ${action}`, async () => {
      await auditingOnTicks('qu');
      await ends('qu', NO_VERDICT);
      await tick(2);
      let free = fillPool();
      await harness.finish('qu', 'Audit it again.\nWORKFLOW_RESULT: completed\nNEXT_STAGE: audit');
      await tick(1);
      assert.equal(queued('qu'), 1);
      assert.equal((await control('qu', action)).ok, true);
      assert.equal(queued('qu'), 0);
      assert.equal(harness.service.getCard('qu').lifecycle, 'idle');
      free();
      await tick(4);
      assert.equal(runsOf('qu', 'audit').length, 1);
      if (action === 'cancel') return assert.equal(columnOf('qu'), 'rejected');

      // An order after the stop starts an audit again.
      await harness.service.orchestrateWorkItem({
        cardId: 'qu',
        force: true,
      });
      assert.equal(harness.runOf('qu').status, 'running');
    });

    it(`keeps a ${action} after an ended audit${action === 'stop' ? ', and tells its result to the next turn' : ''}`, async () => {
      await auditingOnTicks('be');
      await ends('be', `The page is wrong.\n${NO_VERDICT}`);
      await control('be', action);
      let turns = runsOf('be', 'orchestrate').length;
      await tick(4);
      assert.deepEqual([runsOf('be', 'audit').length, runsOf('be', 'orchestrate').length], [1, turns]);
      if (action === 'cancel') return assert.equal(columnOf('be'), 'rejected');

      await harness.service.replyToCard({
        cardId: 'be',
        body: 'Go on.',
      });
      await tick(1);
      assert.equal(runsOf('be', 'orchestrate').length, turns + 1);
      assert.match(harness.pool.calls.at(-1).prompt, /"notCounted":"it ended as error"[^]*The page is wrong/);
      assert.equal(runsOf('be', 'audit').length, 1);
    });
  }

  for (let isForced of [false, true]) {
    it(`keeps a cancel after a pause when its blocker is cleared${isForced ? ' and the recovery is reconciled' : ''}`, async () => {
      await auditingOnTicks('rec');
      await ends('rec', NO_VERDICT);
      let turns = runsOf('rec', 'orchestrate').length;
      await control('rec', 'pause');
      await control('rec', 'cancel');
      harness.clock.value += 60_000;
      harness.service.updateWorkItem({
        cardId: 'rec',
        blockers: [],
      });
      await harness.service.reconcileWorkflowRecovery({
        boardId: harness.board.id,
        force: isForced,
      });
      await tick(6);
      assert.deepEqual([runsOf('rec', 'audit').length, runsOf('rec', 'orchestrate').length], [1, turns]);
    });
  }

  it('starts no audit without an order when a dependency of the card is satisfied', async () => {
    await auditingOnTicks('down');
    await ends('down', NO_VERDICT);
    await control('down', 'stop');
    harness.readyCard('up', {
      cwd: repo,
    });
    harness.service.linkDependency({
      cardId: 'down',
      dependsOn: [
        {
          cardId: 'up',
          releaseWhen: 'run_success',
        },
      ],
    });
    assert.equal(harness.service.getCard('down').lifecycle, 'blocked');
    await harness.service.orchestrateWorkItem({
      cardId: 'up',
      force: true,
    });
    await harness.finish('up', 'Done.\nWORKFLOW_RESULT: completed');
    await tick(3);
    assert.notEqual(harness.service.getCard('down').lifecycle, 'blocked');
    assert.deepEqual([runsOf('down', 'audit').length, queued('down')], [1, 0]);
  });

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

  // Metadata of the upstream that keeps the board from returning it: the dependent still hears of the failed audit.
  let holds = {
    'waits for its return': {},
    'has a rejected owner audit': {
      independentAudit: {
        id: 'review-1',
        status: 'changes_requested',
        completedAt: 1,
      },
    },
    'waits for a commit decision': {
      commitDecisionPending: {
        runId: 'run-1',
        at: 1,
      },
    },
  };
  for (let [name, hold] of Object.entries(holds)) {
    it(`returns a dependent once when the audit of its upstream did not complete and the upstream ${name}`, async () => {
      await auditingOnTicks('up');
      let returns = waitsForUp();
      let { metadata } = harness.sg.get('workflowCards/up');
      harness.sg.merge('workflowCards/up', {
        metadata: {
          ...metadata,
          ...hold,
        },
      }, 'test');
      await ends('up', NO_VERDICT);
      await tick(2, WAIT);
      assert.equal(returns(), 1);
      await harness.service.reconcileWorkflowRecovery({
        boardId: harness.board.id,
        force: true,
      });
      await tick(12, WAIT);
      assert.equal(returns(), 1);
      assert.equal(runsOf('up', 'audit').length, 1);
    });
  }

  it('returns a dependent when a stop follows an audit that did not complete', async () => {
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

  let review = cardId => harness.service.getCard(cardId).metadata.independentAudit;

  // The owner asks for a review of the resting card; its reviewer ends with the given answer.
  async function ownerReview(cardId, answer) {
    let result = await harness.service.ownerControls.apply({
      cardId,
      action: 'request_audit',
      commandId: `review-${harness.clock.value}`,
      expectedVersion: harness.service.getCard(cardId).version,
      params: {},
      reason: 'A second look.',
    }, {});
    assert.equal(result.status, 'audit_requested');
    if (answer) await endReview(cardId, answer);
  }

  async function endReview(cardId, answer) {
    harness.sg.merge(`tasks/${review(cardId).taskId}`, {
      status: 'completed',
      completedAt: harness.clock.value,
      events: [
        {
          text: answer,
        },
      ],
    }, 'test');
    await harness.service.ownerControls.reconcile({}, {});
  }

  function changeWork(cardId) {
    fs.appendFileSync(path.join(harness.service.getCard(cardId).metadata.worktree.path, 'page.md'), 'later\n');
  }

  // The turn that reads the note of the review orders a new audit, and that one runs.
  async function orderedAudit(cardId) {
    await harness.service.replyToCard({
      cardId,
      body: 'Audit it again.',
    });
    await tick(1);
    assert.equal(harness.runOf(cardId).roleRouting.stage, 'orchestrate');
    await harness.finish(cardId, 'Audit it.\nWORKFLOW_RESULT: completed\nNEXT_STAGE: audit');
    await tick(1);
    assert.deepEqual([harness.runOf(cardId).roleRouting.stage, harness.runOf(cardId).status], ['audit', 'running']);
  }

  async function assertReturnedOnce(cardId, turns) {
    let audits = runsOf(cardId, 'audit').length;
    await tick(6, {
      [cardId]: 'Nothing to do now.\nWORKFLOW_RESULT: completed',
    });
    assert.deepEqual([runsOf(cardId, 'orchestrate').length, runsOf(cardId, 'audit').length], [turns + 1, audits]);
  }

  let reviews = {
    approved: cardId => ownerReview(cardId, 'Good.\nCOMPLETION_PROOF: PASS'),
    changes_requested: cardId => ownerReview(cardId, 'Not good.\nCOMPLETION_PROOF: FAIL'),
    failed: cardId => ownerReview(cardId, 'I could not tell.'),
    stale: async cardId => {
      await ownerReview(cardId, 'Good.\nCOMPLETION_PROOF: PASS');
      changeWork(cardId);
      await harness.service.ownerControls.reconcile({}, {});
    },
  };
  for (let [status, settle] of Object.entries(reviews)) {
    it(`returns a card with a review of the owner that is ${status} when its ordered audit did not complete`, async () => {
      await auditingOnTicks('ow');
      await ends('ow', NO_VERDICT);
      await settle('ow');
      assert.equal(review('ow').status, status);
      await orderedAudit('ow');
      await ends('ow', NO_VERDICT);
      let turns = runsOf('ow', 'orchestrate').length;
      assert.equal(review('ow').status, status);
      await assertReturnedOnce('ow', turns);
    });
  }

  it('waits for an open review of the owner, and returns the ended audit after it', async () => {
    await auditingOnTicks('ow');
    await ends('ow', NO_VERDICT);
    await ownerReview('ow');
    let turns = runsOf('ow', 'orchestrate').length;
    await tick(3);
    assert.deepEqual([review('ow').status, runsOf('ow', 'orchestrate').length], ['running', turns]);
    harness.sg.merge('workflowCards/ow', {
      metadata: {
        ...harness.sg.get('workflowCards/ow').metadata,
        independentAudit: {
          ...review('ow'),
          status: 'pending',
        },
      },
    }, 'test');
    await tick(2);
    assert.equal(runsOf('ow', 'orchestrate').length, turns);
    harness.sg.merge('workflowCards/ow', {
      metadata: {
        ...harness.sg.get('workflowCards/ow').metadata,
        independentAudit: {
          ...review('ow'),
          status: 'running',
        },
      },
    }, 'test');
    await endReview('ow', 'I could not tell.');
    assert.equal(review('ow').status, 'failed');
    await assertReturnedOnce('ow', turns);
  });

  let decisions = {
    'waits for a commit decision': {
      commitDecisionPending: {
        runId: 'run-1',
        at: 1,
      },
    },
    'has a commit decision that does not close it': {
      commitDecision: {
        decision: 'no_commit',
        reason: 'Nothing to commit.',
        at: 1,
      },
    },
  };
  for (let [name, decision] of Object.entries(decisions)) {
    it(`returns a card that ${name} when its audit did not complete`, async () => {
      await auditingOnTicks('cd');
      harness.sg.merge('workflowCards/cd', {
        metadata: {
          ...harness.sg.get('workflowCards/cd').metadata,
          ...decision,
        },
      }, 'test');
      await ends('cd', NO_VERDICT);
      await assertReturnedOnce('cd', runsOf('cd', 'orchestrate').length);
    });
  }

  for (let line of ['WORKFLOW_RESULT: completed', 'WORKFLOW_RESULT: rejected', 'WORKFLOW_RESULT: needs_follow_up', 'WORKFLOW_RESULT: completed\nNEXT_STAGE: audit', '']) {
    it(`returns a card whose audit was cancelled outside the board after "${line.replace('\n', ' ')}"`, async () => {
      await auditingOnTicks('ca');
      await ends('ca', `I could not finish.\n${line}`, {
        status: 'cancelled',
      });
      assert.equal(harness.runOf('ca').status, 'cancelled');
      assert.equal(harness.service.getCard('ca').columnId, 'quality-audit');
      await assertReturnedOnce('ca', runsOf('ca', 'orchestrate').length);
    });
  }

  for (let action of ['stop', 'cancel']) {
    it(`stays quiet after a ${action} of a running audit`, async () => {
      await auditingOnTicks('sq');
      let turns = runsOf('sq', 'orchestrate').length;
      await control('sq', action);
      await tick(4);
      assert.notEqual(harness.runOf('sq').status, 'running');
      assert.deepEqual([runsOf('sq', 'audit').length, runsOf('sq', 'orchestrate').length], [1, turns]);
    });
  }

  let columnOf = cardId => harness.service.getCard(cardId).columnId;

  // The audit passed, and the turn that reads it ends with or without the decision that closes the card.
  async function passed(cardId, { isDecided = false, hasEnded = true } = {}) {
    await auditingOnTicks(cardId);
    await ends(cardId, PASS, {
      status: 'completed',
    });
    await harness.service.reconcileTick.tickOnce();
    assert.equal(auditStatus(cardId), 'passed');
    assert.ok(harness.service.getCard(cardId).metadata.commitDecisionPending);
    await tick(1);
    assert.equal(harness.runOf(cardId).roleRouting.stage, 'orchestrate');
    if (isDecided) await decide(cardId);
    if (hasEnded) await harness.finish(cardId, 'Read.\nWORKFLOW_RESULT: completed');
  }

  async function decide(cardId) {
    let result = await harness.service.completeCard({
      cardId,
      reason: 'Nothing to commit.',
    });
    assert.equal(result.ok, true);
  }

  let order = (cardId, args = {}) => harness.service.orchestrateWorkItem({
    cardId,
    force: true,
    ...args,
  });

  let moments = {
    before: false,
    after: true,
  };
  let supersedings = {
    'ends as error with a FAIL': cardId => ends(cardId, FAIL),
    'completes with a FAIL': cardId => ends(cardId, FAIL, {
      status: 'completed',
    }),
    'completes without a verdict': cardId => ends(cardId, NO_VERDICT, {
      status: 'completed',
    }),
    'is cancelled': cardId => ends(cardId, NO_VERDICT, {
      status: 'cancelled',
    }),
  };
  for (let [moment, isDecided] of Object.entries(moments)) {
    let arrange = async cardId => {
      await passed(cardId, { isDecided });
      await order(cardId);
    };

    for (let [name, end] of Object.entries(supersedings)) {
      it(`keeps a passed card open when an audit ordered ${moment} its decision ${name}`, async () => {
        await arrange('ps');
        let turns = runsOf('ps', 'orchestrate').length;
        assert.equal(harness.runOf('ps').roleRouting.stage, 'audit');
        await end('ps');
        let result = await harness.service.completeCard({
          cardId: 'ps',
          reason: 'Nothing to commit.',
        });
        assert.equal(result.ok, false);
        await tick(6, {
          ps: 'Nothing to do now.\nWORKFLOW_RESULT: completed',
        });
        assert.equal(columnOf('ps'), 'quality-audit');
        assert.equal(runsOf('ps', 'orchestrate').length, turns + 1);
      });
    }

    for (let [action, column] of [['stop', 'quality-audit'], ['cancel', 'rejected']]) {
      it(`keeps a passed card in ${column} and quiet after a ${action} of an audit ordered ${moment} its decision`, async () => {
        await arrange('ps');
        let turns = runsOf('ps', 'orchestrate').length;
        await control('ps', action);
        await tick(6);
        assert.deepEqual([columnOf('ps'), runsOf('ps', 'orchestrate').length], [column, turns]);
      });
    }

    it(`closes a passed card when an audit ordered ${moment} its decision passes too`, async () => {
      await arrange('ps');
      await ends('ps', PASS, {
        status: 'completed',
      });
      await harness.service.reconcileTick.tickOnce();
      if (!isDecided) {
        await tick(1);
        await decide('ps');
        await harness.finish('ps', 'Read.\nWORKFLOW_RESULT: completed');
      }
      await tick(2);
      assert.equal(columnOf('ps'), 'done');
    });

    it(`starts an audit ordered ${moment} the decision again when its start failed`, async () => {
      await passed('ps', { isDecided });
      let request = harness.pool.proxy.requestFromChild;
      harness.pool.proxy.requestFromChild = async (server, method, params, timeout) => {
        if (params?.name === 'delegate_task') throw new Error('The pool did not answer.');
        return request(server, method, params, timeout);
      };
      await order('ps');
      assert.deepEqual([harness.runOf('ps').status, harness.runOf('ps').taskIds], ['failed', []]);
      harness.pool.proxy.requestFromChild = request;
      await tick(4);
      assert.equal(columnOf('ps'), 'quality-audit');
      assert.deepEqual(runsOf('ps', 'audit').map(run => run.status), ['completed', 'failed', 'running']);
    });

    it(`keeps a passed card open while an audit ordered ${moment} its decision waits in the queue`, async () => {
      await passed('ps', { isDecided });
      let free = fillPool();
      await order('ps');
      assert.equal(queued('ps'), 1);
      await tick(3);
      assert.equal(columnOf('ps'), 'quality-audit');
      free();
      await tick(2);
      assert.deepEqual([harness.runOf('ps').roleRouting.stage, harness.runOf('ps').status], ['audit', 'running']);
    });
  }

  // Another card takes the one place of the board, so an order of an audit waits.
  async function limited() {
    let limit = value => harness.service.updateWorkflowBoard({
      automation: {
        globalParallelLimit: value,
      },
    }, { gatedBy: 'board.control' });
    harness.readyCard('other', {
      projectId: 'shop',
    });
    await order('other');
    limit(1);
    return () => limit(99);
  }

  let waits = {
    'the limit of the board': limited,
    'a time the pool named': () => {
      let until = Date.now() + 60 * 60_000;
      return fillPool({
        reason: 'provider_limit',
        until,
      });
    },
  };
  let orders = {
    'a person after the decision': async start => {
      await passed('ps', { isDecided: true });
      let free = await start();
      await order('ps', { force: false });
      return free;
    },
    'a person without a decision': async start => {
      await passed('ps');
      let free = await start();
      await order('ps', { force: false });
      return free;
    },
    'the orchestrator': async start => {
      await passed('ps', { hasEnded: false });
      let free = await start();
      await harness.finish('ps', 'Audit it again.\nWORKFLOW_RESULT: completed\nNEXT_STAGE: audit');
      return free;
    },
  };
  for (let [wait, start] of Object.entries(waits)) {
    for (let [who, ordered] of Object.entries(orders)) {
      it(`takes no older pass while an audit ordered by ${who} waits for ${wait}`, async () => {
        let free = await ordered(start);
        await tick(1);
        assert.equal(queued('ps'), 1);
        await tick(4);
        assert.deepEqual([auditStatus('ps'), columnOf('ps'), queued('ps')], ['stale', 'quality-audit', 1]);
        let result = await harness.service.completeCard({
          cardId: 'ps',
          reason: 'Nothing to commit.',
        });
        assert.equal(result.ok, false);
        free();
        for (let entry of Object.values(harness.sg.get('workflowQueueEntries'))) {
          harness.sg.merge(`workflowQueueEntries/${entry.admissionId}`, {
            notBefore: null,
            capacityWait: null,
          }, 'test');
        }
        await tick(2);
        assert.deepEqual(runsOf('ps', 'audit').map(run => run.status), ['completed', 'running']);
        assert.equal(auditStatus('ps'), 'stale');
        await ends('ps', PASS, {
          status: 'completed',
        });
        await harness.service.reconcileTick.tickOnce();
        assert.equal(auditStatus('ps'), 'passed');
      });
    }
  }

  let blockOf = cardId => harness.service.getCard(cardId).metadata.orchestratorBlock?.cause;

  for (let [moment, isDecided] of Object.entries(moments)) {
    it(`goes on with an audit ordered ${moment} the decision when its place in the queue got lost`, async () => {
      await passed('ps', { isDecided });
      let free = fillPool();
      await order('ps', { force: false });
      free();
      let [entry] = Object.values(harness.sg.get('workflowQueueEntries'));
      harness.sg.commit([
        {
          op: 'delete',
          path: `workflowQueueEntries/${entry.admissionId}`,
        },
        {
          op: 'merge',
          path: 'workflowCards/ps',
          value: {
            lifecycle: 'idle',
          },
        },
      ], 'test');
      await tick(2);
      assert.deepEqual([harness.runOf('ps').roleRouting.stage, harness.runOf('ps').status], ['audit', 'running']);
    });

    it(`tells what to do after a stop of a waiting audit ordered ${moment} the decision`, async () => {
      await passed('ps', { isDecided });
      let free = fillPool();
      await order('ps', { force: false });
      await control('ps', 'stop');
      free();
      let turns = runsOf('ps', 'orchestrate').length;
      await tick(4);
      assert.deepEqual([columnOf('ps'), queued('ps'), runsOf('ps', 'orchestrate').length], ['quality-audit', 0, turns]);
      await harness.service.replyToCard({
        cardId: 'ps',
        body: 'What is next?',
      });
      await tick(1);
      assert.match(harness.pool.calls.at(-1).prompt, /"latestAudit":\{[^}]*"matchesCurrentArtifact":false,"verdict":null/);
      await harness.finish('ps', 'Nothing to do now.\nWORKFLOW_RESULT: completed');
      await tick(2);
      assert.equal(blockOf('ps'), 'undecided');
    });

    it(`stops a card whose audit ordered ${moment} the decision ended badly when its turn names no next step`, async () => {
      await passed('ps', { isDecided });
      await order('ps');
      await ends('ps', NO_VERDICT);
      let turns = runsOf('ps', 'orchestrate').length;
      await tick(8, {
        ps: 'Nothing to do now.\nWORKFLOW_RESULT: completed',
      });
      assert.deepEqual([blockOf('ps'), runsOf('ps', 'orchestrate').length], ['undecided', turns + 1]);
    });
  }

  it('closes a passed card on its decision when nothing else was ordered', async () => {
    await passed('ps', { isDecided: true });
    await tick(1);
    assert.equal(columnOf('ps'), 'done');
  });

  it('goes on with the board when a stored audit run has no list of tasks', async () => {
    let run = await auditingOnTicks('bad');
    await ends('bad', NO_VERDICT);
    let damaged = { ...harness.sg.get(`workflowRuns/${run.id}`) };
    delete damaged.taskIds;
    harness.sg.set(`workflowRuns/${run.id}`, damaged, 'test');
    await auditingOnTicks('ok');
    await ends('ok', NO_VERDICT);
    await assertReturnedOnce('ok', runsOf('ok', 'orchestrate').length);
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
            actor: 'MAIN',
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
