import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { MAIN_CALLER, contextOf, createRightsHarness } from './fixtures/main-rights.js';
import { commandHash } from '../../packages/agent-pool-mcp/src/operations/checkout-commit.js';
import { appendHistory, readHistory } from '../../packages/agent-pool-mcp/src/operations/operation-records.js';
import { admissionHold } from '../../src/node/runtime-continuity/admission-hold.js';
import { createDesktopUpdateController } from '../../src/node/runtime-continuity/desktop-update-controller.js';
import { createRuntimeDrain } from '../../src/node/runtime-continuity/drain.js';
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
    lateError: null,
    beforeConfirm: null,
    drain: null,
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
        desktopStart: async ({ confirm, onBegun, ...input }) => {
          if (state.startError) throw state.startError;
          state.beforeConfirm?.();
          confirm?.();
          state.rowsAtStart = harness.rowKeys();
          state.starts.push(input);
          let drained = state.drain?.({ drainId: input.commandId });
          onBegun?.();
          if (await drained) throw new Error('The runtime did not drain before the deadline.');
          if (state.lateError) throw state.lateError;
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
        independentAudit: audit && { id: 'audit-1', taskId: 'task-audit', status: 'approved', completedAt: 1000, reviewer: 'code-reviewer', commit: OFFER.commit, ...audit },
      },
    },
  }], 'test');
}

/** The audit stage of the board for the release card: its check and the stored audit run. */
function boardAudit({ check = {}, run = {}, updatedAt = null } = {}) {
  harness.sg.commit([{
    op: 'set',
    path: 'workflowChecks/release',
    value: { cardId: 'release', checks: { audit: { status: 'passed', signedBy: 'board-auditor', at: 2000, ...check } }, updatedAt },
  }, {
    op: 'set',
    path: 'workflowRuns/run-audit',
    value: {
      id: 'run-audit',
      cardId: 'release',
      status: 'completed',
      completedAt: 2000,
      leaseOwner: 'board-auditor',
      roleRouting: { stage: 'audit' },
      auditRevision: { commit: OFFER.commit, passedAt: 2000 },
      ...run,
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

  it('refuses a success that waited after the later failure left the history', async (t) => {
    let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'main-rights-history-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    let at = 1_000_000;
    let refusal = async (entry) => {
      appendHistory(dir, [{ endedAt: at, capacityWait: null, ...entry }], 200, at);
      at += 1;
      world.operations = readHistory(dir);
      let { ok } = await harness.call({ action: 'preview', ...UPDATE });
      return ok === false ? harness.rows().at(-1).reason : 'accepted';
    };
    let capacityWait = { startedAt: at - 900, endedAt: at - 800, attempts: 1, phases: [] };
    assert.equal(await refusal({ ...TEST_RUN, startCommit: OFFER.commit, capacityWait }), 'accepted');
    assert.equal(await refusal({ ...TEST_RUN, leaseId: 'op-2', startCommit: OFFER.commit, exitReason: 'failed', exitCode: 1 }), 'tests_failed');
    for (let index = 0; index < 199; index += 1) appendHistory(dir, [{ leaseId: `later-${index}`, endedAt: at, exitReason: 'success', exitCode: 0 }], 200, at);
    assert.equal(await refusal({ leaseId: 'last', exitReason: 'success', exitCode: 0 }), 'tests_missing');
  });

  it('takes the audit of the board only with its stored run, and the newest audit decides', async () => {
    let withoutOwnerAudit = () => releaseCard({ audit: null });
    let answer = async (prepare) => {
      releaseCard();
      harness.sg.commit([
        { op: 'delete', path: 'workflowChecks/release' },
        { op: 'delete', path: 'workflowRuns/run-audit' },
      ], 'test');
      prepare();
      let preview = await harness.call({ action: 'preview', ...UPDATE });
      return preview.ok ? preview.change.authorization.audit.id : harness.rows().at(-1).reason;
    };
    let other = { commit: 'e'.repeat(40), passedAt: 2000 };
    assert.deepEqual([
      await answer(() => { withoutOwnerAudit(); boardAudit(); }),
      await answer(() => { withoutOwnerAudit(); boardAudit({ run: { auditRevision: null } }); }),
      await answer(() => { withoutOwnerAudit(); boardAudit({ run: { leaseOwner: 'somebody' } }); }),
      await answer(() => { withoutOwnerAudit(); boardAudit({ run: { cardId: 'another' } }); }),
      await answer(() => releaseCard({ audit: { id: null } })),
      await answer(() => releaseCard({ audit: { taskId: null } })),
    ], ['run-audit', 'audit_missing', 'audit_missing', 'audit_missing', 'audit_missing', 'audit_missing']);
    assert.deepEqual([
      await answer(() => boardAudit()),
      await answer(() => boardAudit({ run: { auditRevision: other } })),
      await answer(() => boardAudit({ check: { status: 'failed' }, run: { auditRevision: null } })),
      await answer(() => boardAudit({ check: { status: 'stale' } })),
      await answer(() => boardAudit({ check: { status: 'failed', at: 500 }, run: { auditRevision: null, completedAt: 500 } })),
      await answer(() => boardAudit({ check: { status: 'failed', at: null }, run: { auditRevision: null, completedAt: 500 }, updatedAt: 500 })),
      await answer(() => boardAudit({ check: { status: 'failed', at: null }, run: { auditRevision: null, completedAt: 500 }, updatedAt: 3000 })),
      await answer(() => boardAudit({ check: { status: 'failed', at: null }, run: { auditRevision: null, completedAt: 500 } })),
      await answer(() => boardAudit({ check: { at: 500 }, run: { status: 'running', completedAt: null, auditRevision: null } })),
      await answer(() => { boardAudit(); releaseCard({ audit: { status: 'changes_requested', completedAt: 3000 } }); }),
      await answer(() => { boardAudit(); releaseCard({ audit: { completedAt: 3000, commit: other.commit } }); }),
    ], ['run-audit', 'audit_other_commit', 'audit_superseded', 'audit_superseded', 'audit-1',
      'audit-1', 'audit_superseded', 'audit_superseded', 'audit_superseded',
      'audit_missing', 'audit_other_commit']);
  });

  it('counts a failed run whose checkout was changed by it, and never as a success', async () => {
    let refusal = async (operations) => {
      world.operations = operations;
      await harness.call({ action: 'preview', ...UPDATE });
      return harness.rows().at(-1).reason;
    };
    let dirty = { ...TEST_RUN, leaseId: 'op-2', commit: null, startCommit: OFFER.commit };
    assert.equal(await refusal([TEST_RUN, { ...dirty, exitReason: 'failed', exitCode: 1 }]), 'tests_failed');
    assert.equal(await refusal([dirty]), 'tests_missing');
  });

  it('asks GitHub first and reads what is stored after the answer', async () => {
    harness.stubs.commitOnMain = async () => {
      await new Promise(resolve => setTimeout(resolve, 5));
      world.operations = [];
      return true;
    };
    assert.equal((await harness.call({ action: 'preview', ...UPDATE })).ok, false);
    assert.equal(harness.rows().at(-1).reason, 'tests_missing');
  });

  it('refuses directly when the proof changes while the app is prepared', async () => {
    world.beforeConfirm = () => releaseCard({ audit: { status: 'changes_requested' } });
    let applied = await harness.applied(UPDATE);
    assert.deepEqual([applied.ok, world.starts.length], [false, 0]);
    assert.match(applied.error, /no passed independent audit/);
    let { history } = await harness.call({ action: 'list' });
    assert.deepEqual([history[0].failed, history[0].pending], [true, false]);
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

  it('answers pending when the handover fails after it has begun, and takes the result from its record', async () => {
    world.lateError = new Error('drain deadline');
    let applied = await harness.applied(UPDATE);
    assert.deepEqual([applied.ok, applied.pending], [true, true]);
    let entry = async () => (await harness.call({ action: 'list' })).history[0];
    assert.deepEqual([(await entry()).pending, (await entry()).failed], [true, false]);
    world.outcome = { ended: true, ok: false };
    assert.deepEqual([(await entry()).pending, (await entry()).failed], [false, true]);
  });

  it('answers MAIN before the drain ends, because the drain waits for the run of MAIN itself', async () => {
    let runMain = (value) => harness.sg.commit([{ op: 'set', path: 'tasks/task-main', value }], 'test');
    let asked = [];
    let drain = createRuntimeDrain({
      stateGraph: harness.sg,
      callPool: async (_name, args) => {
        asked.push([args.task_id, args.release ?? false]);
        return { content: [{ type: 'text', text: '{"requested":true}' }] };
      },
      pollMs: 5,
    });
    let ended;
    let deadlineMs = 2_000;
    let start = ({ drainId }) => {
      ended = drain.drain({ drainId, reason: 'test', deadlineMs });
      return ended.then(async (record) => {
        if (record.outcome === 'drained') return false;
        await drain.release();
        return true;
      });
    };
    world.drain = start;
    runMain({ status: 'running' });
    let applied = await harness.applied(UPDATE);
    assert.deepEqual([applied.ok, applied.pending, asked], [true, true, [['task-main', false]]]);
    assert.equal(harness.sg.get('tasks/task-main').status, 'running', 'the answer comes while MAIN still runs');
    assert.equal(admissionHold().drainId, applied.recordId);
    runMain({ status: 'done', suspended: { sessionId: 's1' } });
    let record = await ended;
    assert.deepEqual([record.outcome, record.counts.suspended], ['drained', 1]);
    await drain.release();

    world = createWorld();
    harness.stubs.updates = updates;
    deadlineMs = 30;
    world.drain = start;
    runMain({ status: 'running' });
    assert.equal((await harness.applied(UPDATE)).pending, true);
    assert.equal((await ended).outcome, 'deadline');
    while (admissionHold()) await new Promise(resolve => setTimeout(resolve, 5));
    assert.deepEqual(asked.at(-1), ['task-main', true], 'the run of MAIN goes on');
  });

  it('records a refused start', async () => {
    world.startError = new Error('bundle not writable');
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
    assert.deepEqual(await ownerPost('defer', {}), { status: 409, body: { error: 'The preview is stale or already used.', code: 'preview_stale' } });
    assert.deepEqual(await ownerPost('status', { previewId: body.previewId }), { status: 200, body: { ok: true, state: 'not_started' } });
    assert.deepEqual(await ownerPost('status', { previewId: body.previewId }), { status: 200, body: { ok: true, state: 'unknown' } });
    assert.deepEqual(await ownerPost('start', {}), { status: 409, body: { error: 'A command ID is required.' } });
  });
});
