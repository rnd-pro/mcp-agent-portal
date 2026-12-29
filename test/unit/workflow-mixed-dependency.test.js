import { afterEach, it } from 'node:test';
import assert from 'node:assert/strict';

import { closeBoards, HUMAN, item, link, openBoard, stopBoard } from './fixtures/card-ordering-board.js';
import { pauseTree, resumeTree, TRACKER_PAUSE_REASON } from '../../src/node/orchestration/card-pause.js';

afterEach(closeBoards);

let adapterWait = 'WAIT_FOR: adapter | Verify consumer before joint acceptance.\nWORKFLOW_RESULT: completed';
let providerWait = 'WAIT_FOR: provider | Restore the missing shutdown export.\nWORKFLOW_RESULT: completed';

async function start({ manual = false } = {}) {
  let h = openBoard();
  await h.task('task');
  let parts = await h.call('task', {
    action: 'decompose', cardId: 'task',
    childItems: [
      item('provider', 'shop', { files: ['src/browser/'] }),
      item('adapter', 'shop', { files: ['test/chrome.js'] }),
    ],
  });
  assert.equal(parts.ok, true);
  await h.finish('task', 'Waiting for parts.\nWORKFLOW_RESULT: completed');
  await h.tick();
  assert.equal(h.runOf('provider')?.status, 'running');
  if (manual) {
    let result = await h.service.linkDependency({ cardId: 'provider', dependsOn: ['adapter'] }, HUMAN);
    assert.equal(result.ok, true);
  }
  await h.finish('provider', adapterWait);
  await h.tick();
  assert.equal(h.card('provider').lifecycle, 'blocked');
  assert.equal(h.runOf('adapter')?.status, 'running');
  return h;
}

async function split(h, dependsOn = []) {
  return h.call('adapter', {
    action: 'decompose',
    cardId: 'adapter',
    childItems: [item('shutdown', 'shop', { files: ['src/web-server.js'], dependsOn })],
  });
}

async function nested(options) {
  let h = await start(options);
  let result = await split(h);
  assert.equal(result.ok, true, JSON.stringify(result));
  await h.finish('adapter', 'Split.\nWORKFLOW_RESULT: needs_follow_up');
  await h.tick();
  assert.equal(h.runOf('shutdown')?.status, 'running');
  assert.equal(h.service.cardWaiting('adapter')?.cause, 'child_cards');
  return h;
}

it('rejects a proposed wave that would close a cycle through its parent before creating any child', async () => {
  let h = await start();
  let version = h.card('adapter').version;
  let result = await split(h, ['provider']);
  assert.equal(result.reason, 'dependency_cycle', result.detail);
  assert.equal(h.card('adapter').version, version);
  assert.equal(h.sg.get('workflowCards/shutdown') == null, true);
});

it('refuses the mixed cycle through both link and WAIT_FOR and retains the reason', async () => {
  let h = await nested();
  let result = await h.call('shutdown', link('shutdown', 'provider'));
  assert.equal(result.reason, 'dependency_cycle', result.detail);
  assert.match(result.detail, /shutdown.*provider.*adapter.*shutdown/);
  assert.equal(h.service.createOrUpdateCard({ id: 'shutdown', dependsOn: ['provider'] }).ok, false);
  await h.finish('shutdown', providerWait);
  let child = h.card('shutdown');
  assert.deepEqual(child.dependsOn, []);
  assert.match(child.metadata.orchestratorBlock.detail, /cycle.*shutdown.*provider.*adapter.*shutdown.*missing shutdown export/i);
});

// Simulate loading a board where the old writer saw only the two explicit edges.
async function legacyCycle(options) {
  let h = await nested(options);
  h.service.updateWorkflowBoard({
    patch: { mode: 'armed', automation: { pickup: 'auto', recovery: 'auto' } },
    actor: 'test', reason: 'Recover an armed board',
  });
  h.patchCard('provider', { columnId: 'in-progress' }, {
    orchestratorTurn: { at: h.clock.value, outcome: 'The cards this card waited for are done. Continue it.' },
  });
  let { executionChildren } = h.card('adapter').metadata;
  h.patchCard('adapter', {}, { executionChildren: [] });
  await h.finish('shutdown', providerWait);
  h.patchCard('adapter', {}, { executionChildren });
  assert.equal(h.card('shutdown').lifecycle, 'blocked');
  return h;
}

it('returns the old wait once and replaces it only on an authorized execute decision after restart', async () => {
  let h = await legacyCycle();
  await pauseTree(h.service, 'adapter', TRACKER_PAUSE_REASON, HUMAN);
  await h.tick();
  assert.equal(h.turns('provider').length, 1);
  resumeTree(h.service, 'adapter', TRACKER_PAUSE_REASON, HUMAN);
  h.service.releaseDependencies(h.board.id);
  await stopBoard(h);
  h = openBoard({ dir: h.dir, load: true });
  await h.tick();
  await h.tick();
  assert.equal(h.turns('provider').length, 2);
  assert.equal(h.runOf('provider').roleRouting.stage, 'orchestrate');
  assert.equal(h.runOf('provider').stageProtocol, 'tool');
  assert.equal(h.card('provider').dependsOn[0].cardId, 'adapter');
  assert.equal(h.card('shutdown').dependsOn[0].cardId, 'provider');
  assert.match(h.pool.calls.at(-1).prompt, /provider.*adapter.*shutdown.*provider/);
  assert.match(h.pool.calls.at(-1).prompt, /missing shutdown export/);
  assert.doesNotMatch(h.pool.calls.at(-1).prompt, /The cards this card waited for are done/);
  await h.finish('provider', 'Restore the export on the existing manager.\nNEXT_STAGE: execute');
  await h.tick();
  assert.deepEqual(h.card('provider').dependsOn, []);
  assert.equal(h.runOf('provider').roleRouting.stage, 'execute');
  assert.equal(h.turns('provider').length, 3);
  assert.equal(h.turns('shutdown').length, 1);
  assert.equal(h.card('shutdown').lifecycle, 'blocked');
  assert.equal(h.service.cardWaiting('adapter')?.cause, 'child_cards');
});

it('preserves a manual prerequisite even if the agent names it in WAIT_FOR', async () => {
  let h = await legacyCycle({ manual: true });
  let event = h.service.listEvents({ cardId: 'provider', eventTypes: ['dependency'], limit: 1 })[0];
  assert.equal(event.actor, HUMAN.principal.label);
  await h.tick();
  assert.equal(h.turns('provider').length, 1);
  assert.equal(h.card('provider').dependsOn[0].cardId, 'adapter');
});

it('does not treat a run signal as a wait for all the children', async () => {
  let h = await nested();
  let result = await h.service.linkDependency({
    cardId: 'shutdown', dependsOn: [{ cardId: 'provider', releaseWhen: 'run_success' }],
  }, HUMAN);
  assert.equal(result.ok, true, result.detail);
  assert.equal(h.card('shutdown').dependsOn[0].releaseWhen, 'run_success');
});

async function requestExecution() {
  let h = await legacyCycle();
  await h.tick();
  let run = h.runOf('provider');
  let decision = await h.call('provider', {
    action: 'request_stage', cardId: 'provider', runId: run.id, stage: 'execute', plan: 'Implement the shutdown export.',
  });
  assert.equal(decision.ok, true, JSON.stringify(decision));
  return h;
}

async function assertHeld(h) {
  await h.finish('provider', 'The plan is recorded.\nWORKFLOW_RESULT: completed');
  await h.tick();
  assert.equal(h.turns('provider').length, 2);
  assert.equal(h.card('provider').dependsOn[0].cardId, 'adapter');
  assert.match(h.service.cardWaiting('provider').message, /cycle/i);
}

it('keeps the wait if a member was paused after the request', async () => {
  let h = await requestExecution();
  await pauseTree(h.service, 'adapter', TRACKER_PAUSE_REASON, HUMAN);
  await assertHeld(h);
});

it('keeps the wait if the board was paused after the in-place request', async () => {
  let h = await requestExecution();
  let result = h.service.updateWorkflowBoard({ patch: { mode: 'paused' }, actor: 'test', reason: 'Hold all work' });
  assert.equal(result.board.mode, 'paused');
  await assertHeld(h);
  assert.match(h.service.cardWaiting('provider').message, /board_mode/);
});

it('keeps the prerequisite and reports a stop if no execution was authorized', async () => {
  let h = await legacyCycle();
  await h.tick();
  assert.equal(h.turns('provider').length, 2);
  await h.finish('provider', 'Cannot proceed without the contract.\nWORKFLOW_RESULT: needs_follow_up');
  await h.tick();
  await h.tick();
  assert.equal(h.turns('provider').length, 2);
  assert.equal(h.card('provider').dependsOn[0].cardId, 'adapter');
  assert.equal(h.service.cardWaiting('provider')?.reason, 'guard');
  assert.match(h.card('provider').metadata.orchestratorBlock.detail, /cycle.*provider.*adapter.*shutdown/i);
});
