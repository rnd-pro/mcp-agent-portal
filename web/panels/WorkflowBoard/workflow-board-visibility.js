import { isCardActive } from './workflow-card-telemetry.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const WINDOWS = {
  active: null,
  day: DAY_MS,
  week: 7 * DAY_MS,
  all: null,
};

const UNFINISHED = new Set([
  'paused',
  'pausing',
  'suspended',
  'blocked',
  'waiting',
  'waiting_for_owner',
  'needs_human',
  'needs_decision',
  'queued',
  'running',
  'admitting',
  'recovery_detected',
]);

/**
 * @typedef {object} VisibilityCard
 * @property {string} [id]
 * @property {string} [parentCardId]
 * @property {string} [projectId]
 * @property {{projectId?: string}} [entityRefs]
 * @property {boolean} [terminal]
 * @property {number|string|null} [settledAt]
 * @property {string} [lifecycle]
 * @property {string} [status]
 * @property {object|null} [waiting]
 * @property {VisibilityCard} [raw]
 */

/**
 * @param {string} value
 * @returns {string}
 */
export function normalizeBoardVisibility(value) {
  return typeof value === 'string' && Object.hasOwn(WINDOWS, value) ? value : 'active';
}

function settlementTime(card) {
  let value = card.settledAt ?? card.raw?.settledAt;
  if (value == null || value === '') return null;
  let time = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(time) && time > 0 ? time : null;
}

function hasUnfinishedWork(card) {
  if ((card.terminal ?? card.raw?.terminal) !== true || card.waiting || card.raw?.waiting || isCardActive(card)) {
    return true;
  }
  let lifecycle = String(card.lifecycle || card.raw?.lifecycle || '').toLowerCase();
  let status = String(card.status || card.raw?.status || '').toLowerCase();
  return UNFINISHED.has(lifecycle) || UNFINISHED.has(status);
}

/**
 * The cards above unfinished work: a settled parent stays with its unfinished children.
 * @param {VisibilityCard[]} cards
 * @returns {Set<string>}
 */
export function parentsOfUnfinishedWork(cards) {
  let parentOf = new Map(cards.map(card => [card.id, card.parentCardId]));
  let parents = new Set();
  for (let card of cards) {
    if (!hasUnfinishedWork(card)) continue;
    let parentId = card.parentCardId;
    while (parentId && !parents.has(parentId)) {
      parents.add(parentId);
      parentId = parentOf.get(parentId);
    }
  }
  return parents;
}

/**
 * @param {VisibilityCard} card
 * @returns {string}
 */
export function boardCardProjectId(card) {
  return String(
    card.projectId || card.entityRefs?.projectId || card.raw?.entityRefs?.projectId || '',
  ).trim();
}

/**
 * @param {VisibilityCard} card
 * @param {string} [visibility]
 * @param {number} [now]
 * @param {Set<string>} [archivedProjects]
 * @returns {boolean}
 */
export function isBoardCardVisible(card, visibility = 'active', now = Date.now(), archivedProjects = new Set()) {
  let view = normalizeBoardVisibility(visibility);
  if (view === 'all' || hasUnfinishedWork(card)) return true;
  let settledAt = settlementTime(card);
  if (settledAt === null) return true;
  if (view === 'active' && archivedProjects.has(boardCardProjectId(card))) return false;
  return settledAt >= now - (WINDOWS[view] ?? DAY_MS);
}

/**
 * @param {Array<{id: string, archived?: boolean, archivedAt?: number|string}>} [projects]
 * @returns {Set<string>}
 */
export function archivedBoardProjects(projects = []) {
  return new Set(projects
    .filter(project => project?.archived || project?.archivedAt)
    .map(project => project.id));
}

/**
 * @param {VisibilityCard[]} cards
 * @param {string} visibility
 * @param {number} [now]
 * @param {Set<string>} [archivedProjects]
 * @returns {number|null}
 */
export function nextBoardVisibilityChange(cards, visibility, now = Date.now(), archivedProjects = new Set()) {
  let view = normalizeBoardVisibility(visibility);
  let window = WINDOWS[view] ?? (view === 'active' ? DAY_MS : null);
  if (window === null) return null;
  let next = null;
  for (let card of cards) {
    if (hasUnfinishedWork(card) || !isBoardCardVisible(card, view, now, archivedProjects)) continue;
    let settledAt = settlementTime(card);
    if (settledAt === null) continue;
    let expires = settledAt + window + 1;
    if (expires > now && (next === null || expires < next)) next = expires;
  }
  return next;
}
