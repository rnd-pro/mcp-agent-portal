// What the files of one card are in a shared copy: its changed files until its commit, the files of the commit after it.
import { changedOf, filesRevision } from './copy-files.js';
import { heldBy, holderOf } from './file-claims.js';
import { createPreviewSource } from './preview-source.js';
import { landedCommit } from './shared-commit.js';

/** @typedef {import('./shared-copies.js').StoredCopy} StoredCopy */

/**
 * @param {{ recordOfCard: (card: any) => StoredCopy|null }} deps
 */
export function createCardRevisions({ recordOfCard }) {
  // The commit that holds the files of the card once they landed, also before it is recorded. A card that holds files again
  // has new work.
  async function commitOf(card, record) {
    let approval = card.metadata?.commitApproval;
    let landed = approval && !approval.committedSha ? await landedCommit(record.path, approval, card.id) : null;
    if (landed) return { sha: landed, paths: approval.paths };
    let last = card.metadata?.publication?.commits?.at(-1);
    return last && !heldBy(record, card.id).length ? { sha: last.sha, paths: last.paths } : null;
  }

  async function revisionOf(card) {
    let record = recordOfCard(card);
    if (!record) return null;
    let commit = await commitOf(card, record);
    let revision = await filesRevision(record.path, commit?.paths ?? heldBy(record, card.id), { commit: commit?.sha });
    let isDirty = !commit && revision.paths.length > 0;
    return { sha: commit?.sha ?? null, dirty: isDirty, digest: null, key: revision.key, commit: commit?.sha ?? null, paths: revision.paths };
  }

  /**
   * @param {any} card
   * @returns {Promise<boolean>} whether the card has changed files or a commit
   */
  async function hasWork(card) {
    let revision = await revisionOf(card);
    return !revision || revision.dirty || Boolean(revision.commit);
  }

  /**
   * Where a published preview of the card takes its files from.
   * @param {any} card
   */
  async function previewSource(card) {
    let record = recordOfCard(card);
    if (!record) return null;
    let commit = await commitOf(card, record);
    let held = heldBy(record, card.id);
    return createPreviewSource({
      dir: record.path,
      held,
      commit,
      paths: commit?.paths ?? await changedOf(record.path, held),
      ownCommits: (card.metadata?.publication?.commits ?? []).map(entry => entry.sha),
      otherHolder: file => [holderOf(record, file)].find(id => id && id !== card.id) ?? null,
    });
  }

  return {
    commitOf,
    revisionOf,
    hasWork,
    previewSource,
  };
}
