import { readConfig } from '../config-store.js';
import { pluginServices } from '../plugins/plugin-services.js';
import { withinFolders } from './agent-scope.js';

/**
 * Revision-guarded delivery of a card's result to a Google Doc. A card names its result document in
 * `metadata.resultDocument` (`{ documentId }`). The first delegation of each task input revision records the
 * Doc revision the work starts from (`baseRevision`, the Docs `revisionId`). The close appends the result at the
 * end of the body with `writeControl.requiredRevisionId` set to that baseline, so Google itself refuses a write
 * onto a changed Doc, then reads the Doc back and checks that the revision advanced and the result is there.
 *
 * Each delivered block starts with a marker line naming the card run. A retry after an uncertain outcome (a
 * lost response, a stopped process) reads the Doc first: when the marker is there the earlier write landed and
 * nothing is written again. A Doc changed by someone else is a conflict for a person to decide, and a result
 * produced for an older task input revision is fenced: it is never written.
 *
 * Only an allowed document takes a result: one the installation lists, or one under a listed folder. A card
 * naming any other document is refused before any Google call to that document (`document_not_allowed`).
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
 * A Doc as the delivery reads it: its revision and its body text.
 * @typedef {object} DocState
 * @property {string} revision
 * @property {string} text
 */

/**
 * Why a read or write was refused, from the error the Docs adapter throws (`error.reason`): `revision_mismatch`
 * (Google refused the write because the Doc is no longer at the required revision), `document_missing` (wrong id
 * or no access), `permission_denied` (the identity or the queue permission may not write), `approval_required`
 * (Google holds the call for a person's approval). Anything else is an uncertain outcome.
 * @typedef {'revision_mismatch' | 'document_missing' | 'permission_denied' | 'approval_required'} DocRefusal
 */

const REFUSALS = new Set([
  'revision_mismatch',
  'document_missing',
  'permission_denied',
  'approval_required',
]);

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
 * The marker line that opens the block of one card run in the result document.
 * @param {string} cardId
 * @param {string} runId
 */
export function deliveryMarker(cardId, runId) {
  return `[agent-portal result ${cardId} ${runId}]`;
}

/**
 * The text appended for one card run: a blank line, the marker line and the result.
 * @param {string} marker
 * @param {string} text
 */
export function deliveryBlock(marker, text) {
  return `\n${marker}\n${text.trim()}\n`;
}

function refusalOf(error) {
  return REFUSALS.has(error?.reason) ? error.reason : null;
}

/**
 * @param {object} options
 * @param {(documentId: string) => Promise<DocState>} options.read the Doc's current revision and text
 * @param {(input: { documentId: string, block: string, requiredRevision: string }) => Promise<{ revision?: string|null }|unknown>} options.write
 *   appends `block` at the end of the body only while the Doc is at `requiredRevision`
 * @param {DeliveryJournal} options.journal exactly-once record per card run
 * @param {(documentId: string) => Promise<{ ok: boolean, message?: string }>} [options.allows] whether a document may
 *   take results; every document when omitted (the installation's delivery always passes its allow list)
 * @param {() => number} [options.now]
 */
export function createDocResultDelivery({ read, write, journal, allows = async () => ({ ok: true }), now = Date.now }) {
  /**
   * Whether the card's result document may take its result. A refusal names the reason and the document.
   * @param {object} card
   * @returns {Promise<{ ok: true } | { ok: false, reason: 'document_not_allowed', documentId: string, message: string }>}
   */
  async function admit(card) {
    let document = resultDocumentOf(card);
    if (!document) return { ok: true };
    let verdict = await allows(document.documentId);
    if (verdict.ok) return { ok: true };
    return {
      ok: false,
      reason: 'document_not_allowed',
      documentId: document.documentId,
      message: verdict.message ?? `Result document ${document.documentId} is not on the allow list.`,
    };
  }

  /**
   * The baseline to record before a delegation, or null when the card has no result document or its baseline
   * already belongs to this task input revision. A failed read records no baseline, so the close surfaces it
   * as a decision instead of writing blind.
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
    let admission = await admit(card);
    if (!admission.ok) {
      next.baseRevision = null;
      next.baselineError = admission.message;
      return next;
    }
    try {
      next.baseRevision = (await read(document.documentId)).revision;
      delete next.baselineError;
    } catch (error) {
      next.baseRevision = null;
      next.baselineError = error.message;
    }
    return next;
  }

  /**
   * Writes the result when the Doc still has its baseline revision and the result belongs to the card's
   * current task input revision. Statuses: `none` (no result document), `delivered` (`replay` when the journal
   * already holds it, `recovered` when an earlier pass wrote it without recording it), `stale` (an older task
   * input revision: never written), `conflict` (the Doc changed, no baseline, no result, or the read-back does
   * not show the write), `failed` (a refusal or an uncertain write; `attempted` marks a write that may have
   * landed, which the next pass checks by reading first).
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
    let marker = deliveryMarker(card.id, run.id);
    let base = {
      documentId: document.documentId,
      runId: run.id,
      baseRevision: document.baseRevision,
      marker,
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
    let readFailure = (error) => settle({
      status: 'failed',
      reason: refusalOf(error) ?? 'revision_unavailable',
      error: error.message,
      ...(recorded?.attempted || recorded?.status === 'writing' ? { attempted: true } : {}),
    });
    let admission = await admit(card);
    if (!admission.ok) {
      return settle({
        status: 'failed',
        reason: admission.reason,
        error: admission.message,
      });
    }
    let stale = staleOf();
    if (stale) {
      return settle({
        status: 'stale',
        ...stale,
      });
    }
    if (document.baseRevision === null) {
      let baselineError = card.metadata.resultDocument.baselineError;
      return settle({
        status: 'conflict',
        reason: 'missing_baseline',
        currentRevision: null,
        ...(baselineError ? { error: String(baselineError) } : {}),
      });
    }
    if (!text) {
      return settle({
        status: 'conflict',
        reason: 'no_result',
        currentRevision: null,
      });
    }
    let current;
    try {
      current = await read(document.documentId);
    } catch (error) {
      return readFailure(error);
    }
    // An earlier pass wrote this run's block and lost the answer: the marker is in the Doc, so it is delivered.
    if (current.text.includes(marker)) {
      return settle({
        status: 'delivered',
        recovered: true,
        revision: current.revision,
      });
    }
    if (current.revision !== document.baseRevision) {
      return settle({
        status: 'conflict',
        reason: 'document_changed',
        currentRevision: current.revision,
      });
    }
    // Awaiting the read let the task input change: the result is now stale.
    stale = staleOf();
    if (stale) {
      return settle({
        status: 'stale',
        ...stale,
      });
    }
    let block = deliveryBlock(marker, text);
    journal.set(key, {
      ...base,
      status: 'writing',
      at: now(),
    });
    let reply;
    try {
      reply = await write({
        documentId: document.documentId,
        block,
        requiredRevision: document.baseRevision,
      });
    } catch (error) {
      let refusal = refusalOf(error);
      if (refusal === 'revision_mismatch') {
        return settle({
          status: 'conflict',
          reason: 'document_changed',
          currentRevision: null,
          error: error.message,
        });
      }
      return settle({
        status: 'failed',
        reason: refusal ?? 'write_uncertain',
        error: error.message,
        ...(refusal ? {} : { attempted: true }),
      });
    }
    let after;
    try {
      after = await read(document.documentId);
    } catch (error) {
      return settle({
        status: 'conflict',
        reason: 'readback_unavailable',
        error: error.message,
        currentRevision: null,
        attempted: true,
      });
    }
    let advanced = after.revision !== document.baseRevision;
    let present = after.text.includes(block.trim());
    if (!advanced || !present) {
      return settle({
        status: 'conflict',
        reason: 'readback_mismatch',
        currentRevision: after.revision,
        readback: {
          advanced,
          present,
        },
        attempted: true,
      });
    }
    return settle({
      status: 'delivered',
      revision: after.revision,
      ...(reply && typeof reply === 'object' && reply.revision && reply.revision !== after.revision ? { replyRevision: reply.revision } : {}),
    });
  }

  return {
    admit,
    baseline,
    deliver,
  };
}

/**
 * The text of a Docs `documents.get` body (all tabs), joined from its text runs.
 * @param {object} document
 * @returns {string}
 */
export function documentText(document) {
  let parts = [];
  let walk = (node) => {
    if (Array.isArray(node)) {
      for (let item of node) walk(item);
      return;
    }
    if (!node || typeof node !== 'object') return;
    if (typeof node.textRun?.content === 'string') parts.push(node.textRun.content);
    for (let [name, value] of Object.entries(node)) {
      if (name !== 'textRun' && value && typeof value === 'object') walk(value);
    }
  };
  walk(document?.tabs ?? document?.body ?? []);
  return parts.join('');
}

/**
 * The refusal a Docs tool error stands for, or null for an uncertain outcome.
 * @param {{ code?: string, message?: string }} error
 * @returns {DocRefusal|null}
 */
export function docsRefusal(error) {
  let message = String(error?.message ?? '');
  if (error?.code === 'confirmation_required') return 'approval_required';
  if (error?.code === 'permission_denied' || error?.code === 'scope_missing') return 'permission_denied';
  if (/required ?revision|revision id|revisionid/i.test(message)) return 'revision_mismatch';
  if (/not found or unavailable|not found|NOT_FOUND|\b404\b/i.test(message)) return 'document_missing';
  if (/PERMISSION_DENIED|permission|\b403\b|insufficient/i.test(message)) return 'permission_denied';
  return null;
}

function idList(value) {
  return Array.isArray(value) ? value.map(item => String(item ?? '').trim()).filter(Boolean) : [];
}

function withRefusal(error) {
  error.reason = docsRefusal(error) ?? error.reason;
  return error;
}

/**
 * Whether a document is on an allow list (`{ files, folders }`): listed itself, or under a listed folder (a Drive
 * metadata read of its parents). Without an allow list no document passes.
 * @param {object} options
 * @param {() => { files?: unknown, folders?: unknown }} options.allowList read on every call
 * @param {string} options.settingName where the list is configured, for the refusal message
 * @param {{ get: (name: string) => any }} [options.services]
 * @returns {(documentId: string) => Promise<{ ok: boolean, message?: string }>}
 */
export function createDocumentAllowList({ allowList, settingName, services = pluginServices }) {
  return async (documentId) => {
    let allow = allowList() ?? {};
    let files = new Set(idList(allow.files));
    let folders = new Set(idList(allow.folders));
    if (files.has(documentId)) return { ok: true };
    if (!files.size && !folders.size) {
      return {
        ok: false,
        message: `No document is allowed: ${settingName} lists none.`,
      };
    }
    let parentsOf = services.get('googleWorkspace')?.parentsOf;
    if (folders.size && parentsOf) {
      try {
        if (await withinFolders(documentId, folders, parentsOf)) return { ok: true };
      } catch (error) {
        return {
          ok: false,
          message: `The folders of document ${documentId} could not be read: ${error.message}`,
        };
      }
    }
    return {
      ok: false,
      message: `Document ${documentId} is neither listed nor under a listed folder in ${settingName}.`,
    };
  };
}

/**
 * Read and revision-guarded append of a Google Doc through the queue's Docs permission of the Google Workspace
 * integration: `read_doc` and `update_doc` (one insertText at the end of the body with
 * `writeControl.requiredRevisionId`), or the tool names the settings give (`{ readTool, updateTool }`).
 * @param {object} options
 * @param {() => { readTool?: string, updateTool?: string }} options.settings read on every call
 * @param {{ get: (name: string) => any }} [options.services]
 * @returns {{ read: (documentId: string) => Promise<DocState>, write: (input: { documentId: string, block: string, requiredRevision: string }) => Promise<{ revision: string|null }> }}
 */
export function createWorkspaceDocsAccess({ settings, services = pluginServices }) {
  let docs = () => {
    let service = services.get('googleWorkspace') ?? null;
    if (!service) throw new Error('Google Workspace is not connected.');
    return service.client('queue', 'docs');
  };
  return {
    read: async (documentId) => {
      let value;
      try {
        value = await docs().callTool(settings().readTool ?? 'read_doc', {
          documentId,
        });
      } catch (error) {
        throw withRefusal(error);
      }
      let document = value?.content && typeof value.content === 'object' ? value.content : value;
      if (!document?.revisionId) throw new Error(`Google Docs returned no revision for ${documentId}.`);
      return {
        revision: String(document.revisionId),
        text: documentText(document),
      };
    },
    write: async ({ documentId, block, requiredRevision }) => {
      let value;
      try {
        value = await docs().callTool(settings().updateTool ?? 'update_doc', {
          documentId,
          requests: [
            {
              insertText: {
                text: block,
                endOfSegmentLocation: {},
              },
            },
          ],
          writeControl: {
            requiredRevisionId: requiredRevision,
          },
        });
      } catch (error) {
        throw withRefusal(error);
      }
      let reply = value?.content && typeof value.content === 'object' ? value.content : value;
      return {
        revision: reply?.writeControl?.requiredRevisionId ?? null,
      };
    },
  };
}

/**
 * The installation's delivery through the Google Workspace integration, or null while it is off. It reads the
 * Doc with the Docs `read_doc` tool and appends with `update_doc` (a `documents.batchUpdate` with one insertText
 * at the end of the body and `writeControl.requiredRevisionId`), both through the queue's Docs permission
 * (`permissions.queue.docs`: `write`). `plugins["google-workspace"].resultDelivery.allow` (`{ files, folders }`)
 * lists the documents and folders that may take results; a folder is matched through the Drive parents of the
 * document (a metadata read). Without an allow list no document takes a result. Other tool names can be set in
 * `plugins["google-workspace"].resultDelivery` (`{ readTool, updateTool }`).
 * @param {object} options
 * @param {DeliveryJournal} options.journal
 * @param {() => number} [options.now]
 * @param {{ get: (name: string) => any }} [options.services]
 * @param {object} [options.config]
 */
export function createWorkspaceDocResultDelivery({ journal, now, services = pluginServices, config = null }) {
  let settings = () => (config ?? readConfig())?.plugins?.['google-workspace']?.resultDelivery ?? {};
  let allows = createDocumentAllowList({
    allowList: () => settings().allow,
    settingName: 'plugins["google-workspace"].resultDelivery.allow',
    services,
  });
  return createDocResultDelivery({
    journal,
    now,
    allows,
    ...createWorkspaceDocsAccess({
      settings,
      services,
    }),
  });
}
