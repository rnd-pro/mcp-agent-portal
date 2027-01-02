// A card that split its execution delivers the assembled parts. Every required part needs its own passed audit, and the
// audit of the whole counts only for the parts it saw.
import { auditHolds } from '../owner-controls/independent-audit.js';
import { isStoppedByPerson } from './next-actor.js';

/**
 * @typedef {object} UnfinishedPart
 * @property {string} id
 * @property {string} reason what the part lacks and who can add it
 */

/**
 * Bind the required work to its original identities. Reusing an id or moving a child cannot deliver it.
 * @param {object} parent
 * @param {object[]} children
 * @returns {Array<{id: string, createdAt: number, projectId: string|null}>}
 */
export function withParts(parent, children) {
  return [
    ...(parent.metadata?.executionChildren ?? []),
    ...children.map(({ id, createdAt, projectId }) => ({
      id,
      createdAt,
      projectId,
    })),
  ];
}

/**
 * @param {object} board
 * @param {(cardId: string) => object|null|undefined} board.cardOf
 * @param {(card: object) => 'done'|'rejected'|null} board.closedAs
 * @param {(card: object) => boolean} board.isOpen
 * @param {(cardId: string) => {passed: boolean, at: number}} board.auditOf
 */
export function createSplitDelivery({ cardOf, closedAs, isOpen, auditOf }) {
  function gapOf(part, ref, parent) {
    let name = `Required child ${ref.id} "${part.title}"`;
    if (part.createdAt !== ref.createdAt || part.projectId !== ref.projectId || part.parentCardId !== parent.id) {
      return `${name} is not the part this card ordered: it was moved or created again. Move it back or delete it.`;
    }
    if (closedAs(part) !== 'done') return `${name} is open in "${part.columnId}". Finish it, or reject it to deliver without it.`;
    if (auditHolds(part)) return `${name} waits for its independent audit.`;
    return auditOf(part.id).passed ? null
      : `${name} closed without a passed audit. Record its audit, reopen it, or reject it to deliver without it.`;
  }

  /**
   * @param {object} card
   * @param {Set<string>} [seen]
   * @returns {UnfinishedPart|null}
   */
  function unfinishedPart(card, seen = new Set()) {
    for (let ref of card.metadata?.executionChildren ?? []) {
      let part = cardOf(ref.id);
      // A deleted or rejected part, or one the owner stopped, is dropped: the audit of the assembled result judges the work without it.
      if (!part || isStoppedByPerson(part) || part.createdAt === ref.createdAt && closedAs(part) === 'rejected' && !isOpen(part)) continue;
      let reason = seen.has(ref.id) ? `Required child ${ref.id} is part of itself.` : gapOf(part, ref, card);
      if (reason) return { id: ref.id, reason };
      seen.add(ref.id);
      let below = unfinishedPart(part, seen);
      if (below) return below;
    }
    return null;
  }

  /**
   * The parts of a card that its result goes without, for the audit of the whole.
   * @param {object} card
   * @returns {object[]}
   */
  function rejectedParts(card) {
    return (card.metadata?.executionChildren ?? []).map(ref => cardOf(ref.id))
      .filter(part => part && closedAs(part) === 'rejected');
  }

  // The part that left or entered its last column after the audit of the whole.
  function changedPart(card, auditedAt, seen = new Set([card.id])) {
    for (let { id } of card.metadata?.executionChildren ?? []) {
      let part = seen.has(id) ? null : cardOf(id);
      if (!part) continue;
      seen.add(id);
      let at = Number(part.metadata?.enteredColumnAt);
      if (at > auditedAt) return { id, at };
      let below = changedPart(part, auditedAt, seen);
      if (below) return below;
    }
    return null;
  }

  /**
   * Why the passed audit of a split card no longer covers its parts, or null.
   * @param {object} card
   * @returns {{part: string, at: number, reason: string}|null}
   */
  function staleAudit(card) {
    if (!card.metadata?.executionChildren) return null;
    let { passed, at: auditedAt } = auditOf(card.id);
    let changed = passed ? changedPart(card, auditedAt) : null;
    return changed ? {
      part: changed.id,
      at: changed.at,
      reason: `Child ${changed.id} changed after the audit of the assembled result. Audit the result again.`,
    } : null;
  }

  /**
   * @param {object} card
   * @returns {string|null} why the card cannot close as done
   */
  function splitRefusal(card) {
    if (!card.metadata?.executionChildren) return null;
    let part = unfinishedPart(card);
    if (part) return part.reason;
    if (auditHolds(card) || !auditOf(card.id).passed) return 'The assembled result requires a passing audit.';
    return staleAudit(card)?.reason ?? null;
  }

  return {
    rejectedParts,
    splitRefusal,
    staleAudit,
    unfinishedPart,
  };
}
