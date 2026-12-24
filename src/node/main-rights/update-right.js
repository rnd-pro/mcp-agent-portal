import { isDeepStrictEqual } from 'node:util';

import { noticeRuntimeChange } from '../orchestration/runtime-signals.js';
import { DRAIN_DEADLINE_MS } from '../runtime-continuity/managed-restart.js';
import { runningRuns } from './restart-right.js';
import { RightRefusal } from './rights.js';
import { authorizeUpdate } from './update-authorization.js';

function assertOffered(candidate, offered) {
  if (['digest', 'commit', 'version'].some(field => candidate?.[field] !== offered[field])) {
    throw new RightRefusal('changed_since', 'The offered candidate changed after the preview; preview again');
  }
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
    if (!isDeepStrictEqual(await authorizeUpdate(deps, { cardId, commit }), authorization)) {
      throw new RightRefusal('changed_since', 'The proof for this commit changed after the preview; preview again');
    }
    // Staging downloads the app: the run may have ended meanwhile.
    assertMain();
    let id = announce();
    noticeRuntimeChange(sg, {
      id,
      right: 'update',
      authorization,
      runs: runningRuns(sg),
      deadlineMs: DRAIN_DEADLINE_MS,
    });
    await updates.start({
      ...offered,
      previewId,
      snapshotId: plan.snapshotId,
      commandId: id,
    }, { authorization });
  },

  outcome({ runtime }, { id }) {
    return runtime.changeOutcome(id);
  },
};
