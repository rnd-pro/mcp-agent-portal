import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createBoardHarness } from './fixtures/orchestration-board.js';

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

  async function auditing(cardId) {
    harness.readyCard(cardId, { cwd: repo });
    await harness.service.orchestrateWorkItem({ cardId, force: true });
    await harness.finish(cardId, 'Plan: write the page.\nWORKFLOW_RESULT: completed\nNEXT_STAGE: execute');
    await harness.service.orchestrateWorkItem({ cardId, force: true });
    await harness.finish(cardId, 'Wrote the page.');
    await harness.service.requestWorkflowTransition({
      cardId,
      toColumnId: 'quality-audit',
      reason: 'Ready for review.',
    });
    await harness.service.orchestrateWorkItem({ cardId, force: true });
    let run = harness.runOf(cardId);
    assert.equal(run.routing.stage, 'audit');
    return run;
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
});
