import { randomUUID } from 'node:crypto';

import { RightRefusal } from './rights.js';

function assertOffered(candidate, offered) {
  if (['digest', 'commit', 'version'].some(field => candidate?.[field] !== offered[field])) {
    throw new RightRefusal('changed_since', 'The offered candidate changed after the preview; preview again');
  }
}

/**
 * MAIN names nothing: the candidate comes from the signed Development channel, and apply is bound to the one shown.
 * @type {import('./main-rights-service.js').RightHandler}
 */
export const updateRight = {
  async preview({ runtime }) {
    let candidate = await runtime.updates.check();
    if (!candidate) throw new RightRefusal('no_update', 'No update offered');
    let { version, commit, digest } = candidate;
    return { target: 'portal.development', change: { version, commit, digest } };
  },

  async apply({ runtime, assertMain }, { change }, { announce }) {
    let { updates } = runtime;
    assertOffered(await updates.stageDevelopment(change), change);
    let { previewId, candidate, plan } = await updates.plan({ digest: change.digest });
    assertOffered(candidate, change);
    // Staging downloads the app: the run may have ended meanwhile.
    assertMain();
    announce();
    await updates.start({
      ...change,
      previewId,
      snapshotId: plan.snapshotId,
      commandId: randomUUID(),
    });
  },
};
