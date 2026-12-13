import { readConfig } from '../config-store.js';
import { pluginServices } from '../plugins/plugin-services.js';
import { createWorkspaceRevisionReader } from '../team-memory/cloud-team-memory.js';

/**
 * Revision-guarded delivery of a card's result to a Google Doc. A card names its result document in
 * `metadata.resultDocument` (`{ documentId }`). The first delegation of each task input revision records the
 * Doc revision the work starts from (`baseRevision`); the close writes the result only while the Doc still has
 * that revision. A Doc changed by someone else is a conflict for a person to decide, and a result produced
 * for an older task input revision is fenced: it is never written.
 */

/**
 * @typedef {object} ResultDocument
 * @property {string} documentId
 * @property {string|null} baseRevision the Doc revision the current work started from
 * @property {number|null} inputRevision the task input revision the baseline belongs to
 * @property {number|null} baselinedAt
 */

/**
 * @typedef {object} DeliveryJournal
 * @property {(key: string) => object|null} get
 * @property {(key: string, entry: object) => void} set
 */

/**
 * @param {object} card
 * @returns {ResultDocument|null}
 */
export function resultDocumentOf(card) {
  let value = card?.metadata?.resultDocument;
  let documentId = typeof value?.documentId === 'string' ? value.documentId.trim() : '';
  if (!documentId) return null;
  return {
    documentId,
    baseRevision: value.baseRevision == null ? null : String(value.baseRevision),
    inputRevision: Number.isInteger(value.inputRevision) ? value.inputRevision : null,
    baselinedAt: Number.isFinite(value.baselinedAt) ? value.baselinedAt : null,
  };
}

/**
 * @param {object} options
 * @param {(documentId: string) => Promise<string>} options.revisionOf the Doc's current revision
 * @param {(input: { documentId: string, text: string, card: object, run: object }) => Promise<unknown>} options.write
 * @param {DeliveryJournal} options.journal exactly-once record per card run
 * @param {() => number} [options.now]
 */
export function createDocResultDelivery({ revisionOf, write, journal, now = Date.now }) {
  /**
   * The baseline to record before a delegation, or null when the card has no result document or its baseline
   * already belongs to this task input revision. A failed revision read records no baseline, so the close
   * surfaces it as a decision instead of writing blind.
   * @param {object} card
   * @param {number|null} inputRevision
   */
  async function baseline(card, inputRevision) {
    let document = resultDocumentOf(card);
    if (!document) return null;
    if (document.baseRevision !== null && document.inputRevision === inputRevision) return null;
    let next = {
      ...card.metadata.resultDocument,
      inputRevision,
      baselinedAt: now(),
    };
    try {
      next.baseRevision = await revisionOf(document.documentId);
      delete next.baselineError;
    } catch (error) {
      next.baseRevision = null;
      next.baselineError = error.message;
    }
    return next;
  }

  /**
   * Writes the result when the Doc still has its baseline revision and the result belongs to the card's
   * current task input revision. Statuses: `none` (no result document), `delivered` (`replay` when an earlier
   * pass wrote it), `stale` (an older task input revision: never written), `conflict` (the Doc changed, or the
   * baseline or an earlier write cannot be confirmed), `failed` (the write failed with the Doc unchanged: the
   * next pass retries).
   * @param {object} input
   * @param {object} input.card
   * @param {object} input.run the run whose result is delivered
   * @param {string|null} input.text
   * @param {() => number|null} input.currentInputRevision read right before the write
   */
  async function deliver({ card, run, text, currentInputRevision }) {
    let document = resultDocumentOf(card);
    if (!document) return { status: 'none' };
    let key = `${card.id}:${run.id}`;
    let recorded = journal.get(key);
    if (recorded?.status === 'delivered') {
      return {
        ...recorded,
        replay: true,
      };
    }
    let base = {
      documentId: document.documentId,
      runId: run.id,
      baseRevision: document.baseRevision,
    };
    let staleOf = () => {
      let cardRevision = currentInputRevision();
      let runRevision = run.inputRevision ?? null;
      if (cardRevision === null) return null;
      if (runRevision !== null && runRevision !== cardRevision) {
        return {
          runRevision,
          cardRevision,
        };
      }
      if (document.inputRevision !== null && document.inputRevision !== cardRevision) {
        return {
          runRevision: document.inputRevision,
          cardRevision,
        };
      }
      return null;
    };
    let settle = (entry) => {
      let result = {
        ...base,
        ...entry,
        at: now(),
      };
      journal.set(key, result);
      return result;
    };
    let stale = staleOf();
    if (stale) {
      return settle({
        status: 'stale',
        ...stale,
      });
    }
    if (document.baseRevision === null) {
      return settle({
        status: 'conflict',
        reason: 'missing_baseline',
        currentRevision: null,
      });
    }
    if (!text) {
      return settle({
        status: 'conflict',
        reason: 'no_result',
        currentRevision: null,
      });
    }
    let currentRevision;
    try {
      currentRevision = await revisionOf(document.documentId);
    } catch (error) {
      return settle({
        status: 'failed',
        reason: 'revision_unavailable',
        error: error.message,
      });
    }
    if (currentRevision !== document.baseRevision) {
      // An earlier pass may have written and stopped before recording it: the changed revision cannot be
      // told apart from someone else's edit, so a person decides.
      return settle({
        status: 'conflict',
        reason: recorded?.status === 'writing' ? 'unconfirmed_write' : 'document_changed',
        currentRevision,
      });
    }
    // Awaiting the revision read let the task input change: the result is now stale.
    stale = staleOf();
    if (stale) {
      return settle({
        status: 'stale',
        ...stale,
      });
    }
    journal.set(key, {
      ...base,
      status: 'writing',
      at: now(),
    });
    try {
      await write({
        documentId: document.documentId,
        text,
        card,
        run,
      });
    } catch (error) {
      return settle({
        status: 'failed',
        reason: 'write_failed',
        error: error.message,
      });
    }
    let revision = null;
    try {
      revision = await revisionOf(document.documentId);
    } catch {}
    return settle({
      status: 'delivered',
      revision,
    });
  }

  return {
    baseline,
    deliver,
  };
}

/**
 * The installation's delivery through the Google Workspace integration, or null while it is off. The write
 * uses the queue's Docs permission (`permissions.queue.docs`) and the Docs MCP tool named in
 * `plugins["google-workspace"].resultDelivery` (`{ tool, documentArg?, textArg? }`).
 * @param {object} options
 * @param {DeliveryJournal} options.journal
 * @param {() => number} [options.now]
 * @param {{ get: (name: string) => any }} [options.services]
 * @param {object} [options.config]
 */
export function createWorkspaceDocResultDelivery({ journal, now, services = pluginServices, config = null }) {
  let workspace = () => services.get('googleWorkspace') ?? null;
  let settings = () => (config ?? readConfig())?.plugins?.['google-workspace']?.resultDelivery ?? {};
  let unavailable = () => {
    throw new Error('Google Workspace is not connected.');
  };
  return createDocResultDelivery({
    journal,
    now,
    revisionOf: async (documentId) => {
      let service = workspace() ?? unavailable();
      return createWorkspaceRevisionReader(service)(documentId);
    },
    write: async ({ documentId, text }) => {
      let service = workspace() ?? unavailable();
      let {
        tool,
        documentArg = 'documentId',
        textArg = 'text',
      } = settings();
      if (!tool) throw new Error('No Google Docs tool is configured for result delivery (plugins["google-workspace"].resultDelivery.tool).');
      return service.client('queue', 'docs').callTool(tool, {
        [documentArg]: documentId,
        [textArg]: text,
      });
    },
  });
}
