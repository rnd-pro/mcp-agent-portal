import { pluginServices } from '../plugins/plugin-services.js';
import { withinFolders } from './folder-ancestry.js';

/**
 * Google Docs access through the Google Workspace integration: reading a Doc's revision and text, a
 * revision-guarded append at the end of its body, the refusals a Docs call can end in, and the document allow
 * list. Result delivery (doc-result-delivery.js) and review publication (review/review-publication.js) build on it.
 */

/**
 * A Doc as a reader sees it: its revision and its body text.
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
 * The refusal an adapter error carries (`error.reason`), or null for an uncertain outcome.
 * @param {any} error
 * @returns {DocRefusal|null}
 */
export function refusalOf(error) {
  return REFUSALS.has(error?.reason) ? error.reason : null;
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
