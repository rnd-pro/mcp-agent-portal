import { checkPassed } from '../../iso/workflow-board.js';
import { auditHolds, scopeRevision } from '../owner-controls/independent-audit.js';
import { auditRefusal } from '../workflow-commit-gate.js';

function landed(card, decision) {
  let { publication, commitApproval } = card.metadata;
  let ids = decision.commits;
  if (!Array.isArray(ids) || !ids.length || !Array.isArray(publication?.commits)) return false;
  let approvalRevision = decision.landedApprovalRevision ?? decision.artifactRevision;
  if (commitApproval?.artifactRevision !== approvalRevision
    || commitApproval.committedSha !== ids.at(-1)) return false;
  let published = new Set(publication.commits.map(entry => entry?.sha));
  return ids.every(id => typeof id === 'string' && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(id)
    && !/^0+$/.test(id) && published.has(id));
}

/**
 * Read the reviewed decision that closed the card. Git may already be on a later task.
 * @param {object} card
 * @param {object} audit board audit check
 * @param {object|null} verdict newest verdict for the delivered artifact
 * @returns {{commits: string[], noCommit: boolean}|null}
 */
export function reviewedDelivery(card, audit, verdict) {
  let decision = card.metadata?.commitDecision;
  if (!decision || card.metadata.commitDecisionPending || auditHolds(card)
    || !checkPassed(audit) || !decision.runId || audit?.runId !== decision.runId
    || decision.scopeRevision !== scopeRevision(card) || audit.scopeRevision !== decision.scopeRevision
    || audit.artifactRevision !== decision.artifactRevision
    || auditRefusal(verdict, decision.artifactRevision)) return null;
  if (Object.hasOwn(card.metadata, 'releasedArtifactRevision')
    && card.metadata.releasedArtifactRevision !== decision.artifactRevision) return null;
  if (decision.decision === 'no_commit' && !decision.commits?.length && !card.metadata.commitApproval?.committedSha) {
    return {
      commits: [],
      noCommit: true,
    };
  }
  if (decision.decision !== 'committed' || !landed(card, decision)) return null;
  return {
    commits: [...decision.commits],
    noCommit: false,
  };
}

/**
 * Include only branches connected by current recorded decomposition edges.
 * @param {object} root
 * @param {object[]} descendants
 * @param {(child: object, parent: object) => boolean} deliveredLink
 * @param {(card: object) => ReturnType<typeof reviewedDelivery>} deliveryOf
 * @returns {ReturnType<typeof reviewedDelivery>}
 */
export function descendantDelivery(root, descendants, deliveredLink, deliveryOf) {
  let cards = new Map(descendants.map(child => [child.id, child]));
  cards.set(root.id, root);
  let accepted = new Set([root.id]);
  let commits = new Set();
  let noCommit = false;
  let incomplete = false;
  for (let child of descendants) {
    let part = child;
    let path = new Set();
    while (part && !accepted.has(part.id) && !path.has(part.id)) {
      path.add(part.id);
      let parent = cards.get(part.parentCardId);
      part = parent && deliveredLink(part, parent) ? parent : null;
    }
    if (!part || !accepted.has(part.id)) continue;
    for (let id of path) accepted.add(id);
    let delivery = deliveryOf(child);
    if (!delivery) {
      incomplete ||= Boolean(child.metadata?.commitDecision || child.metadata?.commitApproval?.committedSha);
      continue;
    }
    for (let sha of delivery.commits) commits.add(sha);
    noCommit ||= delivery.noCommit;
  }
  if (!commits.size && (!noCommit || incomplete)) return null;
  return {
    commits: [...commits],
    noCommit: !commits.size,
  };
}
