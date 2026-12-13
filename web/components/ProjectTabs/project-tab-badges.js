import { tPortal } from '../../common/localization.js';

/**
 * Tab badges for a project's summary counts; symbiote-ui hides the zero ones.
 * @param {{running?: number, decision?: number, error?: number, unseen?: number}} [counts]
 * @returns {Array<{kind: string, count: number, label: string}>}
 */
export function tabBadges(counts = {}) {
  return ['running', 'decision', 'error', 'unseen'].map((kind) => {
    let count = Number(counts?.[kind]) || 0;
    return {
      kind,
      count,
      label: tPortal(`tabs.${kind}`, { count }),
    };
  });
}

/**
 * Whether a project has anything that needs a look: running work, a decision, an error or new results.
 * @param {object} [counts]
 * @returns {boolean}
 */
export function isActiveProject(counts = {}) {
  return tabBadges(counts).some((badge) => badge.count > 0);
}
