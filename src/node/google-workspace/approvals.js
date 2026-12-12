import fs from 'node:fs';
import path from 'node:path';

import { PRODUCTS } from './permissions.js';

/** @typedef {'ALLOW_TOOL_ALWAYS' | 'ALLOW_RESOURCE_ALWAYS'} ApprovalChoice */
/** @typedef {Partial<Record<import('./permissions.js').WorkspaceProduct, Record<string, ApprovalChoice>>>} ApprovalSettings */

/**
 * Saved answers the portal may give to Google's "allow this app?" prompt: always for this tool, or always for
 * this file. "Always for this owner" (`ALLOW_OWNER_ALWAYS`, every file of that owner) and one-off answers are
 * never given.
 */
export const APPROVAL_CHOICES = [
  'ALLOW_TOOL_ALWAYS',
  'ALLOW_RESOURCE_ALWAYS',
];

const RESOURCE_ARGUMENTS = [
  'spreadsheetId',
  'documentId',
  'fileId',
];

/**
 * The `approvals` setting (`{ sheets: { get_values: 'ALLOW_TOOL_ALWAYS' } }`) without unknown products or
 * choices; dropped entries are reported once.
 * @param {any} config
 * @param {(message: string) => void} [warn]
 * @returns {ApprovalSettings}
 */
export function normalizeApprovals(config, warn = message => console.error(`[google-workspace] ${message}`)) {
  /** @type {ApprovalSettings} */
  let approvals = {};
  for (let [product, tools] of Object.entries(config ?? {})) {
    if (!PRODUCTS.includes(product)) {
      warn(`approvals for unknown product "${product}" are ignored.`);
      continue;
    }
    for (let [tool, choice] of Object.entries(tools ?? {})) {
      if (!APPROVAL_CHOICES.includes(choice)) {
        warn(`approval "${choice}" for ${product} ${tool} is ignored (allowed: ${APPROVAL_CHOICES.join(', ')}).`);
        continue;
      }
      approvals[product] ??= {};
      approvals[product][tool] = choice;
    }
  }
  return approvals;
}

/**
 * The file a tool call is about, for the record of a per-file approval.
 * @param {object} args
 * @returns {string | null}
 */
export function approvalResource(args) {
  let key = RESOURCE_ARGUMENTS.find(name => typeof args?.[name] === 'string');
  return key ? args[key] : null;
}

/**
 * Approvals the portal answered on Google's prompts (`approvals.json` in the plugin's state folder), so the
 * owner can see what Google has saved for this account: Google has no place to review them.
 * @param {object} options
 * @param {string} options.filePath
 * @param {() => number} [options.now]
 */
export function createApprovalLog({ filePath, now = Date.now }) {
  function read() {
    try {
      let entries = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return Array.isArray(entries) ? entries : [];
    } catch {
      return [];
    }
  }

  return {
    /** @returns {Array<{ product: string, tool: string, choice: ApprovalChoice, resource: string | null, at: string }>} */
    list: read,

    /**
     * @param {{ product: string, tool: string, choice: ApprovalChoice, resource: string | null }} entry
     */
    record(entry) {
      let entries = read().filter(item => !(item.product === entry.product && item.tool === entry.tool && item.resource === entry.resource));
      entries.push({
        ...entry,
        at: new Date(now()).toISOString(),
      });
      fs.mkdirSync(path.dirname(filePath), {
        recursive: true,
      });
      fs.writeFileSync(filePath, `${JSON.stringify(entries, null, 2)}\n`);
    },
  };
}
