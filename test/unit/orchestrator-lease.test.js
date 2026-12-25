import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import { createBoardHarness } from './fixtures/orchestration-board.js';
import { createOrchestratorLeases } from '../../src/node/orchestration/orchestrator-lease.js';

const OTHER_PROCESS = fileURLToPath(new URL('./fixtures/orchestrator-turn-process.js', import.meta.url));

// Another Portal process on the same state directory, running one turn of project `site`.
function startOtherProcess(dir, projectId = 'site') {
  let child = spawn(process.execPath, [OTHER_PROCESS], {
    env: {
      ...process.env,
      ORCHESTRATION_STATE_DIR: dir,
      ORCHESTRATION_PROJECT: projectId,
    },
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  let lines = readline.createInterface({ input: child.stdout });
  let pending = [];
  let received = [];
  lines.on('line', (line) => {
    let message = JSON.parse(line);
    let waiter = pending.shift();
    if (waiter) waiter(message);
    else received.push(message);
  });
  let exited = new Promise(resolve => child.once('exit', resolve));
  return {
    child,
    exited,
    next: () => (received.length ? Promise.resolve(received.shift()) : new Promise(resolve => pending.push(resolve))),
    send: command => child.stdin.write(`${command}\n`),
  };
}

describe('project orchestrator turn lease across processes', () => {
  let harness;
  let other;

  beforeEach(() => {
    harness = createBoardHarness();
  });

  afterEach(async () => {
    if (other && other.child.exitCode === null && other.child.signalCode === null) {
      other.child.kill('SIGKILL');
      await other.exited;
    }
    other = null;
    await harness.close();
    harness.remove();
  });

  it('waits while another process runs a turn of the same project; other projects and workers go on', async () => {
    other = startOtherProcess(harness.dir);
    let started = await other.next();
    assert.equal(started.event, 'started');
    assert.equal(started.turns, 1, 'the other process runs its turn');

    harness.readyCard('same-project');
    harness.readyCard('other-project', { projectId: 'docs' });

    let waiting = await harness.service.orchestrateWorkItem({ cardId: 'same-project', force: true });
    assert.equal(waiting.waiting, true);
    assert.equal(waiting.refusal.reason, 'orchestrator_busy');
    assert.match(waiting.refusal.message, new RegExp(`another Portal process \\(pid ${started.pid}`));
    assert.equal(harness.runOf('same-project'), null, 'a wait, not a failed run');

    await harness.service.orchestrateWorkItem({ cardId: 'other-project', force: true });
    harness.service.updateWorkflowColumn({ columnId: 'ready', patch: { automation: { agents: ['orchestrator', 'backend-engineer'] } }, actor: 'test', reason: 'test' });
    harness.readyCard('worker', { assignedAgent: 'backend-engineer' });
    await harness.service.orchestrateWorkItem({ cardId: 'worker', force: true });
    let stages = harness.pool.calls.map(call => `${call.project_id ?? call.route?.projectId ?? ''}:${call.stage}`);
    assert.equal(harness.pool.calls.filter(call => call.stage === 'orchestrate').length, 1, 'only the other project turned');
    assert.ok(harness.pool.calls.some(call => call.stage === 'execute'), `an independent worker started: ${stages.join(', ')}`);

    other.send('finish');
    assert.equal((await other.next()).event, 'finished');
    let admitted = await harness.service.orchestrateWorkItem({ cardId: 'same-project', force: true, agent: 'orchestrator' });
    assert.notEqual(admitted.waiting, true, 'the turn starts once the other process released the session');
    assert.equal(harness.pool.calls.filter(call => call.stage === 'orchestrate').length, 2);
    other.send('exit');
    await other.exited;
  });

  it('takes over at once from a process that died mid-turn (restart), without waiting for the lease TTL', async () => {
    other = startOtherProcess(harness.dir);
    assert.equal((await other.next()).turns, 1);
    other.child.kill('SIGKILL');
    await other.exited;

    harness.readyCard('after-restart');
    let result = await harness.service.orchestrateWorkItem({ cardId: 'after-restart', force: true });
    assert.notEqual(result.waiting, true);
    assert.equal(harness.pool.calls.filter(call => call.stage === 'orchestrate').length, 1);
  });

  it('is re-entrant for its run, releases settled turns and breaks the leftover of a restarted service in this process', () => {
    let dir = path.join(harness.dir, 'leases');
    let active = new Set(['run-1']);
    let first = createOrchestratorLeases({ dir, isRunActive: runId => active.has(runId) });
    assert.equal(first.claim('site', 'run-1').ok, true);
    assert.equal(first.claim('site', 'run-1').ok, true, 're-entrant');
    let restarted = createOrchestratorLeases({ dir, isRunActive: runId => active.has(runId) });
    assert.equal(restarted.claim('site', 'run-2').ok, false, 'the turn still runs in this state');
    active.delete('run-1');
    assert.equal(restarted.claim('site', 'run-2').ok, true, 'a settled turn of the earlier instance is a leftover');
    assert.equal(restarted.holder('site').runId, 'run-2');
    assert.deepEqual(first.releaseSettled(), [], 'an instance releases only its own leases');
    active.add('run-2');
    assert.deepEqual(restarted.releaseSettled(), []);
    active.delete('run-2');
    assert.deepEqual(restarted.releaseSettled(), ['site']);
    assert.equal(fs.existsSync(path.join(dir, 'site.lease')), false);
  });

  it('still holds a lease whose file a late breaker moved aside, and can release it', () => {
    let dir = path.join(harness.dir, 'leases');
    let leases = () => createOrchestratorLeases({ dir, isRunActive: () => true });
    let first = leases();
    let second = leases();
    assert.equal(first.claim('site', 'run-1').ok, true);
    fs.renameSync(path.join(dir, 'site.lease'), path.join(dir, 'site.lease.broken.late'));
    assert.equal(first.holder('site').runId, 'run-1');
    assert.equal(first.claim('site', 'run-1').ok, true);
    assert.equal(second.claim('site', 'run-2').holder.runId, 'run-1');
    assert.equal(second.release('site', 'run-1'), false);
    assert.equal(first.release('site', 'run-1'), true);
    assert.deepEqual(fs.readdirSync(dir), []);
    assert.equal(second.claim('site', 'run-2').ok, true);
  });

  it('names its own lease while another process has a lock in its place', () => {
    let dir = path.join(harness.dir, 'leases');
    let leases = createOrchestratorLeases({ dir, isRunActive: () => true });
    let place = path.join(dir, 'site.lease');
    assert.equal(leases.claim('site', 'run-1').ok, true);
    let own = JSON.parse(fs.readFileSync(place, 'utf8'));
    fs.renameSync(place, `${place}.broken.late`);
    fs.writeFileSync(place, JSON.stringify({ ...own, instance: 'other', runId: 'run-2', token: 'other' }));
    assert.equal(leases.holder('site').runId, 'run-1');
    assert.equal(leases.claim('site', 'run-1').ok, true);
    assert.equal(leases.release('site', 'run-1'), true);
    assert.equal(leases.holder('site').runId, 'run-2');
  });

  it('closes the lease of a settled turn when the next turn replaces it', (t) => {
    let dir = path.join(harness.dir, 'leases');
    let active = new Set(['run-1']);
    let leases = createOrchestratorLeases({ dir, isRunActive: runId => active.has(runId) });
    let open = new Set();
    let { openSync, closeSync } = fs;
    t.mock.method(fs, 'openSync', (...args) => {
      let fd = openSync(...args);
      open.add(fd);
      return fd;
    });
    t.mock.method(fs, 'closeSync', (fd) => {
      closeSync(fd);
      open.delete(fd);
    });
    assert.equal(leases.claim('site', 'run-1').ok, true);
    assert.equal(open.size, 1);
    active.clear();
    active.add('run-2');
    assert.equal(leases.claim('site', 'run-2').ok, true);
    assert.equal(open.size, 1, 'only the lease of the new turn is open');
    assert.equal(leases.holder('site').runId, 'run-2');
    assert.equal(leases.release('site', 'run-2'), true);
    assert.equal(open.size, 0);
  });
});
