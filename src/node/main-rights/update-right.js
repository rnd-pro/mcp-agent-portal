import { isDeepStrictEqual } from 'node:util';

import { noticeRuntimeChange } from '../orchestration/runtime-signals.js';
import { DRAIN_DEADLINE_MS } from '../runtime-continuity/managed-restart.js';
import { runningRuns } from './restart-right.js';
import { MAIN_RIGHTS_STATE_PATH } from './right-record.js';
import { RightRefusal, storedRecord } from './rights.js';
import { assertOnMain, auditedCommit, authorizeUpdate, localProof, newestOperation } from './update-authorization.js';

function assertOffered(candidate, offered) {
  if (['digest', 'commit', 'version'].some(field => candidate?.[field] !== offered[field])) {
    throw new RightRefusal('changed_since', 'The offered candidate changed after the preview; preview again');
  }
}

/**
 * Resolves when the handover has begun, not when it has ended: the drain waits for the run this call belongs to. What
 * fails before is this call's answer; what fails later is the one result of the change (change-results.js).
 * @param {(steps: {onBegun: () => void}) => Promise<unknown>} start
 * @returns {Promise<void>}
 */
function begun(start) {
  return new Promise((resolve, reject) => {
    start({ onBegun: resolve }).then(() => resolve(), (error) => {
      console.error('[update-right] the update did not take place:', error.message);
      reject(error);
    });
  });
}

/**
 * Refuses when the stored proof is no longer the one that was shown.
 * @param {{sg: any, runtime: any, caller: any}} deps
 * @param {import('./update-authorization.js').RuntimeAuthorization} authorization
 * @param {import('./update-authorization.js').ProvenTests|null} [proven]
 * @returns {void}
 */
function assertProof(deps, authorization, proven = null) {
  let { cardId, commit } = authorization;
  if (!isDeepStrictEqual(localProof(deps, { cardId, commit, proven }), authorization)) {
    throw new RightRefusal('changed_since', 'The proof for this commit changed after the preview; preview again');
  }
}

/** Replace the app by the staged candidate. `confirm` runs last before the handover, `announce` gives its id. */
async function installStaged({ sg, runtime: { updates } }, { offered, authorization, prepare, confirm, announce }) {
  let { previewId, candidate, plan } = await updates.plan({ digest: offered.digest });
  assertOffered(candidate, offered);
  await prepare();
  confirm();
  let id = announce();
  noticeRuntimeChange(sg, {
    id,
    right: 'update',
    authorization,
    runs: runningRuns(sg),
    deadlineMs: DRAIN_DEADLINE_MS,
  });
  await begun(steps => updates.start({
    ...offered,
    previewId,
    snapshotId: plan.snapshotId,
    commandId: id,
  }, {
    ...steps,
    authorization,
    confirm,
  }));
}

/** The record is a file of its own. It counts only as what MAIN applied, which the history entry of the right holds. */
function assertRequest(sg, record) {
  let change = storedRecord(sg, MAIN_RIGHTS_STATE_PATH, record.id)?.change;
  if (record.commit !== record.authorization?.commit
    || ['commit', 'version', 'publicKey', 'authorization'].some(field => !isDeepStrictEqual(record[field], change?.[field]))) {
    throw new RightRefusal('request_changed', 'The stored publication is not the one MAIN applied');
  }
}

function offeredBy({ version, commit, candidate }) {
  return { version, commit, digest: candidate.digest };
}

/**
 * The steps of a publication that the server takes for MAIN after MAIN's own run has ended: the proof is read again each
 * time, and the installation is the one of the right.
 * @param {{sg: any, runtime: any}} deps
 * @returns {import('../runtime-continuity/development-publication.js').PublicationSteps}
 */
export function publicationSteps({ sg, runtime }) {
  let assertStored = (record) => {
    assertRequest(sg, record);
    let { authorization, newestOperation: seen } = record;
    assertProof({ sg, runtime, caller: { taskId: authorization.taskId } }, authorization, {
      testRunIds: authorization.testRunIds,
      newestOperation: seen,
    });
  };
  let prove = async (record) => {
    assertRequest(sg, record);
    await assertOnMain(runtime, record.commit);
    let seen = newestOperation(runtime);
    assertStored(record);
    return seen;
  };
  return {
    assertRequest: record => assertRequest(sg, record),
    assertStored,
    prove,
    async stage(record) {
      let offered = offeredBy(record);
      assertOffered(await runtime.updates.stageDevelopment(offered), offered);
    },
    async install(record) {
      await installStaged({ sg, runtime }, {
        offered: offeredBy(record),
        authorization: record.authorization,
        prepare: () => prove(record),
        confirm: () => assertStored(record),
        announce: () => record.id,
      });
    },
  };
}

/** @returns {Promise<string|null>} why publishing is off */
async function publicationOff(publication) {
  try {
    await publication.assertReady();
    return null;
  } catch (error) {
    if (!(error instanceof RightRefusal)) throw error;
    return `Automatic publication is off. ${error.message.replace(/\.$/, '')}.`;
  }
}

/** The publication of the commit the card's audit passed, or null when the signed candidate of that commit is offered. */
async function publicationPreview(deps, publication, { cardId, candidate }) {
  let commit = auditedCommit(deps.sg, cardId);
  if (candidate?.commit === commit) return null;
  let authorization = await authorizeUpdate(deps, { cardId, commit });
  let { version, publicKey, actions } = await publication.plan(commit);
  return { target: 'portal.development', change: { version, commit, authorization, publicKey, actions } };
}

async function candidatePreview(deps, { cardId, candidate }) {
  if (!candidate) throw new RightRefusal('no_update', 'No update offered');
  let { version, commit, digest } = candidate;
  let authorization = await authorizeUpdate(deps, { cardId, commit });
  return { target: 'portal.development', change: { version, commit, digest, authorization } };
}

/** Take the publication on. It takes longer than MAIN's run, so the answer is pending and the result comes by itself. */
async function publish(deps, { version, commit, authorization, publicKey }, announce) {
  let publication = deps.runtime.publication();
  if (!publication) throw new RightRefusal('publication_off', 'Automatic publication is off');
  await authorizeUpdate(deps, { cardId: authorization.cardId, commit });
  let planned = await publication.plan(commit);
  if (planned.version !== version || planned.publicKey !== publicKey) {
    throw new RightRefusal('changed_since', 'The release settings changed after the preview; preview again');
  }
  deps.assertMain();
  let seen = newestOperation(deps.runtime);
  assertProof(deps, authorization);
  publication.assertIdle();
  publication.begin({
    id: announce(),
    version,
    commit,
    authorization,
    publicKey,
    newestOperation: seen,
  });
}

/**
 * MAIN names the release card only: the candidate comes from the signed Development channel, the proof for its commit
 * from the server, and apply is bound to the ones shown. When the channel does not have the audited commit yet, the
 * server publishes it first (development-publication.js).
 * @type {import('./main-rights-service.js').RightHandler}
 */
export const updateRight = {
  async preview(deps, { cardId }) {
    let candidate = await deps.runtime.updates.check();
    let publication = deps.runtime.publication();
    publication?.assertIdle();
    let off = publication && await publicationOff(publication);
    if (publication && !off) {
      let preview = await publicationPreview(deps, publication, { cardId, candidate });
      if (preview) return preview;
    }
    try {
      let preview = await candidatePreview(deps, { cardId, candidate });
      return off ? { ...preview, notes: { publication: off } } : preview;
    } catch (error) {
      throw off && error instanceof RightRefusal ? new RightRefusal(error.code, `${error.message}. ${off}`) : error;
    }
  },

  async apply(deps, { change }, { announce }) {
    if (change.actions) return publish(deps, change, announce);
    let { authorization, ...offered } = change;
    let { cardId, commit } = authorization;
    deps.runtime.publication()?.assertIdle();
    assertOffered(await deps.runtime.updates.stageDevelopment(offered), offered);
    await installStaged(deps, {
      offered,
      authorization,
      prepare: () => authorizeUpdate(deps, { cardId, commit }),
      // Staging downloads and copies the app: the run may have ended and the proof may have changed meanwhile.
      confirm() {
        deps.assertMain();
        assertProof(deps, authorization);
      },
      announce,
    });
  },

  outcome({ runtime }, { id }) {
    return runtime.changeOutcome(id);
  },
};
