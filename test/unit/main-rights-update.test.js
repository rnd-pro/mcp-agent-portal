import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';

import { MAIN_CALLER, contextOf, createRightsHarness } from './fixtures/main-rights.js';
import { commandHash } from '../../packages/agent-pool-mcp/src/operations/checkout-commit.js';
import { createDesktopUpdateController } from '../../src/node/runtime-continuity/desktop-update-controller.js';
import { createDesktopRuntimeRoutes } from '../../src/node/server/routes/desktop-runtime-routes.js';

const OFFER = Object.freeze({
  version: '1.0.0-alpha.9',
  commit: '1'.repeat(40),
  digest: 'a'.repeat(64),
  notes: 'Synthetic release',
});
const OTHER = Object.freeze({
  ...OFFER,
  version: '1.0.0-alpha.10',
  digest: 'b'.repeat(64),
});
const UPDATE = Object.freeze({ right: 'update', cardId: 'release' });
const TEST_RUN = Object.freeze({
  leaseId: 'op-1',
  commit: OFFER.commit,
  commandHash: commandHash(['npm', 'test']),
  exitReason: 'success',
  exitCode: 0,
});
const PATH = 'POST /api/runtime/continuity/desktop/';

let harness;
let world;
let updates;

/** The controller of the backend with a stubbed monitor, staging and handover. */
function createWorld() {
  let state = {
    offer: { ...OFFER, sourceUrl: 'https://signed.example/secret' },
    staged: OFFER,
    generation: 7,
    startError: null,
    stagings: [],
    starts: [],
    rowsAtStart: null,
    operations: [TEST_RUN],
    onMain: true,
    outcome: { ended: false, ok: false },
  };
  updates = createDesktopUpdateController({
    stateDir: () => '/synthetic',
    identity: () => ({ generation: state.generation }),
    discoverCandidate: async (_dir, selection) => {
      state.stagings.push(selection);
      return state.staged;
    },
    stageCandidate: async () => OFFER,
    continuity: () => ({
      desktopUpdates: { check: async () => state.offer },
      activation: {
        desktopPlan: async ({ digest }) => ({ ...state.staged, digest, candidate: state.staged, generation: state.generation, previousCommit: 'c' }),
        desktopStart: async (input) => {
          state.rowsAtStart = harness.rowKeys();
          state.starts.push(input);
          if (state.startError) throw state.startError;
          return { id: input.commandId, phase: 'stop_desktop' };
        },
      },
    }),
  });
  return state;
}

/** The done release card with the passed audit of the offered commit. */
function releaseCard({ columnId = 'done', audit = {} } = {}) {
  harness.readyCard('release');
  let card = harness.sg.get('workflowCards/release');
  harness.sg.commit([{
    op: 'set',
    path: 'workflowCards/release',
    value: {
      ...card,
      columnId,
      metadata: {
        ...card.metadata,
        independentAudit: { id: 'audit-1', status: 'approved', reviewer: 'code-reviewer', commit: OFFER.commit, ...audit },
      },
    },
  }], 'test');
}

async function ownerPost(action, body) {
  let req = Object.assign(Readable.from([JSON.stringify(body)]), {
    method: 'POST',
    headers: { host: '127.0.0.1:4321', origin: 'http://127.0.0.1:4321', 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
    socket: { remoteAddress: '127.0.0.1' },
  });
  let answer = {};
  let res = { writeHead: (status) => { answer.status = status; }, end: (text) => { answer.body = JSON.parse(text); } };
  await createDesktopRuntimeRoutes(updates)[PATH + action](req, res);
  return answer;
}

beforeEach(() => {
  world = createWorld();
  harness = createRightsHarness({
    updates,
    operationHistory: () => world.operations,
    commitOnMain: async commit => world.onMain && commit === OFFER.commit,
    changeOutcome: () => world.outcome,
  });
  releaseCard();
});

afterEach(() => harness.close());

describe('update right', () => {
  it('previews the offered candidate without staging and states what cannot be undone', async () => {
    let preview = await harness.call({ action: 'preview', ...UPDATE });
    let { authorization, ...offered } = preview.change;
    assert.deepEqual(offered, { version: OFFER.version, commit: OFFER.commit, digest: OFFER.digest });
    assert.deepEqual(authorization, {
      cardId: 'release',
      taskId: 'task-main',
      commit: OFFER.commit,
      audit: { id: 'audit-1', by: 'code-reviewer' },
      testRunIds: ['op-1'],
    });
    assert.equal(preview.undo, 'none');
    assert.match(preview.undoNote, /no undo after a successful update/);
    assert.equal(JSON.stringify(preview).includes('signed.example'), false);
    assert.deepEqual([world.stagings.length, world.starts.length], [0, 0]);
  });

  it('starts exactly the previewed candidate, after the journal row, and refuses the undo', async () => {
    let applied = await harness.applied(UPDATE);
    assert.equal(applied.ok, true);
    let { commandId, authorization, ...started } = world.starts[0];
    assert.match(commandId, /^[a-f0-9-]{36}$/);
    assert.equal(commandId, applied.recordId, 'the history entry and the handover share one id');
    assert.equal(authorization.cardId, 'release');
    assert.deepEqual(started, { digest: OFFER.digest, commit: OFFER.commit, version: OFFER.version });
    assert.equal(world.rowsAtStart.at(-1), 'main_right.apply:accepted');
    assert.equal((await harness.undo(applied.recordId)).ok, false);
    assert.equal(harness.rows().at(-1).reason, 'no_undo');
  });

  it('refuses while a part of the proof is missing, and starts nothing', async () => {
    let refusals = [];
    let refused = async (change) => {
      change();
      assert.equal((await harness.call({ action: 'preview', ...UPDATE })).ok, false);
      refusals.push(harness.rows().at(-1).reason);
      world.operations = [TEST_RUN];
      world.onMain = true;
      releaseCard();
    };
    await refused(() => releaseCard({ columnId: 'quality-audit' }));
    await refused(() => releaseCard({ audit: { status: 'changes_requested' } }));
    await refused(() => releaseCard({ audit: { commit: 'e'.repeat(40) } }));
    await refused(() => releaseCard({ audit: { commit: null } }));
    await refused(() => { world.operations = []; });
    await refused(() => { world.operations = [{ ...TEST_RUN, commit: 'e'.repeat(40) }]; });
    await refused(() => { world.operations = [{ ...TEST_RUN, commandHash: commandHash(['true']) }]; });
    await refused(() => { world.operations = [TEST_RUN, { ...TEST_RUN, exitReason: 'failed', exitCode: 1 }]; });
    await refused(() => { world.onMain = false; });
    assert.deepEqual(refusals, [
      'card_not_done', 'audit_missing', 'audit_other_commit', 'audit_other_commit',
      'tests_missing', 'tests_missing', 'tests_missing', 'tests_failed', 'not_on_main',
    ]);
    assert.equal((await harness.call({ action: 'preview', right: 'update' })).ok, false, 'a card is required');
    assert.equal(harness.rows().at(-1).reason, 'unknown_card');
    assert.equal(world.stagings.length, 0);
  });

  it('checks the proof again at the apply', async () => {
    let preview = await harness.call({ action: 'preview', ...UPDATE });
    world.operations = [];
    assert.equal((await harness.call({ action: 'apply', previewId: preview.previewId })).ok, false);
    preview = await (world.operations = [TEST_RUN], harness.call({ action: 'preview', ...UPDATE }));
    world.operations = [{ ...TEST_RUN, leaseId: 'op-2' }];
    assert.equal((await harness.call({ action: 'apply', previewId: preview.previewId })).ok, false);
    assert.equal(harness.rows().at(-1).reason, 'changed_since');
    assert.equal(world.starts.length, 0);
  });

  it('stays pending until the handover has ended', async () => {
    let { recordId } = await harness.applied(UPDATE);
    let entry = async () => (await harness.call({ action: 'list' })).history.find(item => item.id === recordId);
    assert.equal((await entry()).pending, true);
    world.outcome = { ended: true, ok: false };
    assert.deepEqual([(await entry()).pending, (await entry()).failed], [false, true]);
  });

  it('records a failed start', async () => {
    world.startError = new Error('drain deadline');
    assert.equal((await harness.applied(UPDATE)).ok, false);
    assert.deepEqual(harness.rowKeys().slice(-2), ['main_right.apply:accepted', 'main_right.apply:failed']);
    let { history } = await harness.call({ action: 'list' });
    assert.equal(history[0].failed, true);
  });

  it('refuses when nothing is offered, when the candidate changed, and when the run ended while staging', async () => {
    let preview = await harness.call({ action: 'preview', ...UPDATE });
    world.staged = OTHER;
    assert.equal((await harness.call({ action: 'apply', previewId: preview.previewId })).ok, false);
    world.staged = OFFER;
    preview = await harness.call({ action: 'preview', ...UPDATE });
    let calls = 0;
    let context = {
      ...contextOf(MAIN_CALLER),
      freshCaller: () => ({ ...MAIN_CALLER, main: ++calls < 3 }),
    };
    assert.equal((await harness.call({ action: 'apply', previewId: preview.previewId }, context)).ok, false);
    assert.equal(calls, 3);
    assert.equal(world.stagings.length, 2);
    world.offer = null;
    assert.match((await harness.call({ action: 'preview', ...UPDATE })).error, /No update offered/);
    assert.equal(world.starts.length, 0);
  });

  it('takes no source, path, address, digest, version or key from MAIN', async () => {
    for (let field of ['source', 'path', 'url', 'digest', 'version', 'commit', 'key', 'channel']) {
      assert.equal((await harness.call({ action: 'preview', ...UPDATE, [field]: 'x' })).ok, false, field);
    }
  });

  it('shares one handover with the owner', async () => {
    let first = await ownerPost('plan', { digest: OFFER.digest });
    assert.equal(first.status, 200);
    let preview = await harness.call({ action: 'preview', ...UPDATE });
    let start = {
      digest: OFFER.digest,
      commit: OFFER.commit,
      version: OFFER.version,
      previewId: first.body.previewId,
      commandId: '00000000-0000-4000-8000-000000000001',
    };
    let started = await ownerPost('start', start);
    assert.deepEqual(started, { status: 200, body: { ok: true, id: start.commandId, phase: 'stop_desktop' } }, 'a look by MAIN keeps the owner preview');
    assert.equal((await harness.call({ action: 'apply', previewId: preview.previewId })).ok, false);
    assert.equal(world.starts.length, 1);
    assert.deepEqual(await ownerPost('start', start), started, 'a repeated command answers the same');
  });
});

describe('the owner routes after the extraction', () => {
  it('answer as before', async () => {
    let publicOffer = { digest: OFFER.digest, commit: OFFER.commit, version: OFFER.version, notes: OFFER.notes };
    assert.deepEqual(await ownerPost('discover', {}), { status: 200, body: { candidate: publicOffer } });
    assert.deepEqual(await ownerPost('stage', { source: '/x' }), { status: 200, body: { candidate: publicOffer } });
    assert.deepEqual(await ownerPost('stage-development', OFFER), { status: 200, body: { candidate: publicOffer } });
    assert.deepEqual(await ownerPost('stage-development', { version: 'x' }), { status: 409, body: { error: 'A Development selection is required.' } });
    let { body } = await ownerPost('plan', { digest: OFFER.digest });
    assert.deepEqual(body.plan, { generation: 7, previousCommit: 'c', snapshotId: null });
    assert.deepEqual(await ownerPost('defer', {}), { status: 409, body: { error: 'The preview is stale or already used.' } });
    assert.deepEqual(await ownerPost('status', { previewId: body.previewId }), { status: 200, body: { ok: true, state: 'not_started' } });
    assert.deepEqual(await ownerPost('status', { previewId: body.previewId }), { status: 200, body: { ok: true, state: 'unknown' } });
    assert.deepEqual(await ownerPost('start', {}), { status: 409, body: { error: 'A command ID is required.' } });
  });
});
