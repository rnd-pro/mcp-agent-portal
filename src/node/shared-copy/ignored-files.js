// The end of a claim on a new file that Git ignores now: it cannot be committed or parked.
import { ABSENT, heldAt, ignoredOf, saveState } from './copy-files.js';
import { heldBy, withoutClaims } from './file-claims.js';

/**
 * @param {object} deps
 * @param {(id: string) => import('./shared-copies.js').StoredCopy} deps.recordOf
 * @param {(id: string, change: (record: import('./shared-copies.js').StoredCopy) => any) => any} deps.update
 * @param {() => number} deps.now
 * @param {(cardId: string) => boolean} deps.isRunning
 * @param {(cardId: string, text: string, eventId: string) => void} deps.tell
 * @param {(cardId: string, paths: string[]) => void} deps.forgetFiles
 */
export function createIgnoredRelease({
  recordOf, update, now, isRunning, tell, forgetFiles,
}) {
  async function savedCommit(dir, files) {
    try {
      let { commit } = await saveState(dir, now(), files);
      return { commit, kept: commit ? await heldAt(dir, commit, files) : new Map() };
    } catch (error) {
      console.error(`[shared-copy] the ignored files in ${dir} were not saved: ${error.message}`);
      return { commit: null, kept: new Map() };
    }
  }

  /**
   * Saves the ignored files once more, ends their claims and tells the cards. The files stay on disk. A card whose editing run
   * works keeps its files to the end of the run.
   * @param {string} id
   * @returns {Promise<import('./file-claims.js').Claim[]>} the claims that ended
   */
  return async function releaseIgnored(id) {
    let { path: dir, claims } = recordOf(id);
    let ignored = await ignoredOf(dir, claims.map(claim => claim.path));
    let isEditing = cardId => isRunning(cardId) && recordOf(id).runs.some(run => run.edits && run.cardId === cardId);
    let free = () => recordOf(id).claims.filter(claim => ignored.includes(claim.path) && !isEditing(claim.cardId));
    if (!free().length) return [];
    let { commit, kept } = await savedCommit(dir, ignored);
    let released = free();
    for (let cardId of new Set(released.map(claim => claim.cardId))) {
      let files = heldBy({ ...recordOf(id), claims: released }, cardId);
      update(id, record => withoutClaims(record, cardId, files));
      forgetFiles(cardId, files);
      let names = files.map(file => `${file} (${(kept.get(file) ?? ABSENT) === ABSENT ? 'not saved' : `saved in commit ${commit}`})`);
      tell(cardId, `Git ignores these new files now, so the card no longer holds them and no commit takes them: ${names.join(', ')}. They stay on disk.`,
        `file-claims-ignored:${commit ?? now()}:${cardId}`);
    }
    return released;
  };
}
