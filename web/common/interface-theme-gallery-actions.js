// Gallery actions for interface entries: approve, revoke, switch on and return. Each one calls the Portal's own
// routes or the page switch; the gallery re-reads the status afterwards and shows what the Portal reports.
import { returnToStandardInterface, switchToInterfaceTheme } from './interface-theme-start.js';

const API = '/api/interface-themes';

/**
 * @param {string} action approve | revoke
 * @param {Record<string, string>} body
 * @returns {Promise<{ ok: true } | { ok: false, reason: string }>}
 */
async function postAction(action, body) {
  try {
    let response = await fetch(`${API}/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    let result = await response.json().catch(() => ({}));
    if (response.ok && result.ok) return { ok: true };
    return { ok: false, reason: result.reason ?? result.error ?? `HTTP ${response.status}` };
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

/**
 * Approves the exact package the owner was shown. The Portal refuses a digest that no longer matches the folder.
 * @param {Record<string, any>} entry
 * @returns {Promise<{ ok: true } | { ok: false, reason: string }>}
 */
export function approveInterfaceEntry(entry) {
  return postAction('approve', { id: entry.interfaceId, packageDigest: entry.packageDigest });
}

/**
 * @param {Record<string, any>} entry
 * @returns {Promise<{ ok: true } | { ok: false, reason: string }>}
 */
export function revokeInterfaceEntry(entry) {
  return postAction('revoke', { id: entry.interfaceId });
}

/**
 * The page switch itself. The gallery asks about unsaved text around the whole action (see guardedLeave).
 * @param {Record<string, any>} entry
 * @returns {Promise<Record<string, unknown>>} the page switch result: state, reason and themeId
 */
export function switchToInterfaceEntry(entry) {
  return switchToInterfaceTheme(entry.interfaceId);
}

/**
 * @returns {Promise<Record<string, unknown>>}
 */
export function returnFromInterface() {
  return returnToStandardInterface();
}
