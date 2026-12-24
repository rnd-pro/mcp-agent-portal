import { isDeepStrictEqual } from 'node:util';

import { noticeRuntimeChange } from '../orchestration/runtime-signals.js';
import { DRAIN_DEADLINE_MS } from '../runtime-continuity/managed-restart.js';
import { runningRuns } from './restart-right.js';
import { RightRefusal } from './rights.js';
import { authorizeUpdate, localProof } from './update-authorization.js';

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
 * MAIN names the release card only: the candidate comes from the signed Development channel, the proof for its commit
 * from the server, and apply is bound to the ones shown.
 * @type {import('./main-rights-service.js').RightHandler}
 */
export const updateRight = {
  async preview(deps, { cardId }) {
    let candidate = await deps.runtime.updates.check();
    if (!candidate) throw new RightRefusal('no_update', 'No update offered');
    let { version, commit, digest } = candidate;
    let authorization = await authorizeUpdate(deps, { cardId, commit });
    return { target: 'portal.development', change: { version, commit, digest, authorization } };
  },

  async apply(deps, { change }, { announce }) {
    let { sg, runtime: { updates }, assertMain } = deps;
    let { authorization, ...offered } = change;
    let { cardId } = authorization;
    let { commit } = offered;
    assertOffered(await updates.stageDevelopment(offered), offered);
    let { previewId, candidate, plan } = await updates.plan({ digest: offered.digest });
    assertOffered(candidate, offered);
    await authorizeUpdate(deps, { cardId, commit });
    // Staging downloads and copies the app: the run may have ended and the proof may have changed meanwhile.
    let confirm = () => {
      assertMain();
      if (!isDeepStrictEqual(localProof(deps, { cardId, commit }), authorization)) {
        throw new RightRefusal('changed_since', 'The proof for this commit changed after the preview; preview again');
      }
    };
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
  },

  outcome({ runtime }, { id }) {
    return runtime.changeOutcome(id);
  },
};
