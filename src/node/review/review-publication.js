import { readConfig } from '../config-store.js';
import { pluginServices } from '../plugins/plugin-services.js';
import { createDocumentAllowList, createWorkspaceDocsAccess } from '../google-workspace/doc-result-delivery.js';

// Publication of a submitted review round to the task's review record, a Google Doc (owner decision D3). It is a
// record, not a gate: an unavailable publication leaves the round closed and its batch delivered, with a reason and
// Retry. Each attempt reads the Doc first, so a round whose marker is already there is never appended twice, and the
// append is guarded by the revision read just before it; a guard that fails twice stops the attempt.

export const PUBLICATION_STATUS = {
  published: 'published',
  notPublished: 'not_published',
};

const REFUSAL_REASONS = new Set([
  'revision_mismatch',
  'document_missing',
  'permission_denied',
  'approval_required',
]);

/**
 * @param {string} documentId
 * @returns {string}
 */
export function reviewRecordLink(documentId) {
  return `https://docs.google.com/document/d/${encodeURIComponent(documentId)}/edit`;
}

function refused(reason, message, extra = {}) {
  return {
    status: PUBLICATION_STATUS.notPublished,
    reason,
    message,
    ...extra,
  };
}

function reasonOf(error) {
  return REFUSAL_REASONS.has(error?.reason) ? error.reason : 'unreachable';
}

/**
 * @param {object} options
 * @param {(documentId: string) => Promise<{ revision: string, text: string }>} options.read
 * @param {(input: { documentId: string, block: string, requiredRevision: string }) => Promise<any>} options.write
 * @param {(documentId: string) => Promise<{ ok: boolean, message?: string }>} [options.allows]
 */
export function createReviewRoundPublisher({ read, write, allows = async () => ({ ok: true }) }) {
  /**
   * @param {{ documentId: string|null, marker: string, text: string }} input text starts with the marker line
   * @returns {Promise<object>} published (with revision and link) or not_published (with reason and message)
   */
  async function publish({ documentId, marker, text }) {
    if (!documentId) return refused('no_review_record', 'No review record document is set for this review.');
    let admission = await allows(documentId);
    if (!admission.ok) return refused('document_not_allowed', admission.message || 'The review record is not on the allow list.', { documentId });
    let base = {
      documentId,
      link: reviewRecordLink(documentId),
    };
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      let current;
      try {
        current = await read(documentId);
      } catch (error) {
        return refused(reasonOf(error), error.message, base);
      }
      if (current.text.includes(marker)) {
        return {
          ...base,
          status: PUBLICATION_STATUS.published,
          revision: current.revision,
          recovered: true,
        };
      }
      try {
        await write({
          documentId,
          block: `\n${text}`,
          requiredRevision: current.revision,
        });
      } catch (error) {
        if (error?.reason === 'revision_mismatch' && attempt === 1) continue;
        if (error?.reason === 'revision_mismatch') return refused('revision_guard', 'The review record changed during both attempts.', base);
        return refused(reasonOf(error), error.message, base);
      }
      let after;
      try {
        after = await read(documentId);
      } catch (error) {
        return refused('not_confirmed', `The append could not be read back: ${error.message}`, base);
      }
      if (!after.text.includes(marker)) return refused('not_confirmed', 'The review record does not show the round after the append.', base);
      return {
        ...base,
        status: PUBLICATION_STATUS.published,
        revision: after.revision,
      };
    }
    return refused('revision_guard', 'The review record changed during both attempts.', base);
  }

  return {
    publish,
  };
}

/**
 * The installation's review record target and publisher. Settings: `plugins["google-workspace"].reviewLog`
 * (`{ documentId, readTool, updateTool }`); the document must also be on `resultDelivery.allow`, the same allow list
 * that admits result documents. A card can name its own record in `metadata.reviewRecord.documentId`.
 * @param {object} [options]
 * @param {{ get: (name: string) => any }} [options.services]
 * @param {object|null} [options.config]
 */
export function createWorkspaceReviewPublisher({ services = pluginServices, config = null } = {}) {
  let workspace = () => (config ?? readConfig())?.plugins?.['google-workspace'] ?? {};
  let settings = () => workspace().reviewLog ?? {};
  let publisher = createReviewRoundPublisher({
    ...createWorkspaceDocsAccess({
      settings,
      services,
    }),
    allows: createDocumentAllowList({
      allowList: () => workspace().resultDelivery?.allow,
      settingName: 'plugins["google-workspace"].resultDelivery.allow',
      services,
    }),
  });
  return {
    /**
     * @param {object|null} card
     * @returns {string|null}
     */
    documentFor(card) {
      let own = card?.metadata?.reviewRecord?.documentId;
      let id = typeof own === 'string' && own.trim() ? own.trim() : settings().documentId;
      return typeof id === 'string' && id.trim() ? id.trim() : null;
    },
    publish: publisher.publish,
  };
}
