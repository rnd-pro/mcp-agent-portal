import crypto from 'node:crypto';

// Review sets live in Portal server state (owner decision D3/D4: "Portal holds local UI state, drafts, Viewed and
// active review state"), one value per set under `reviewSets/<id>`, so they persist with the state graph and reach
// every client. The Portal is their only writer; Git stays the source of every revision they name.

export const REVIEW_SET_SCHEMA = 'agent-portal.review-set.v1';
export const REVIEW_STATE_SOURCE = 'review';
export const ROOT_ENTRY = 'root';
export const WORKTREE_ENTRY = 'worktree';

const ROOT_PATH = 'reviewSets';

/**
 * @typedef {object} ReviewCommit
 * @property {string} sha
 * @property {string} short
 * @property {string} subject
 * @property {string} date
 * @property {boolean} included
 * @property {string} reason the owner's reason for an exclusion
 */

/**
 * @typedef {object} ReviewEntry
 * @property {string} id 'root', or 'sub:<path>' for a submodule range
 * @property {string} kind 'repository' or 'submodule'
 * @property {string} label
 * @property {string} path folder relative to the project, '' for the project itself
 * @property {string|null} parent
 * @property {string} base commit id
 * @property {string} head commit id
 * @property {ReviewCommit[]} commits
 * @property {boolean} truncated
 * @property {boolean} [available] a submodule range whose objects are present
 * @property {string} [reason] why a submodule range is unavailable
 */

/**
 * @typedef {object} ReviewSet
 * @property {string} schema
 * @property {string} id
 * @property {string|null} cardId
 * @property {string|null} projectId
 * @property {string} title
 * @property {number} createdAt
 * @property {number} updatedAt
 * @property {ReviewEntry[]} entries
 * @property {Record<string, { entryId: string, path: string, blob: string, head: string, at: number }>} viewed
 * @property {Array<object>} comments
 * @property {Array<object>} rounds
 */

/**
 * The part of the board service that takes the message of a round.
 * @typedef {object} ReviewBoard
 * @property {(args: object, context: object) => any} replyToCard
 * @property {(args: object, context: object) => any} addCardComment
 * @property {(cardId: string) => { error: string }|null} closedCardRefusal
 */

/**
 * @param {string} prefix
 * @returns {string}
 */
export function makeReviewId(prefix) {
  return `${prefix}-${crypto.randomBytes(6).toString('hex')}`;
}

/**
 * @param {string} entryId
 * @param {string} filePath
 * @returns {string}
 */
export function viewedKey(entryId, filePath) {
  return `${entryId}|${filePath}`;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function setIdOf(value) {
  let id = String(value ?? '').trim();
  if (!/^[\w-]{1,80}$/.test(id)) throw new Error(`Invalid review set id: ${id}`);
  return id;
}

/**
 * @param {{ get: (path: string) => any, commit: (ops: Array<object>, source?: string) => any }} stateGraph
 */
export function createReviewStore(stateGraph) {
  // Mutations of one set run one at a time: a submit and a retry of the same round must never interleave.
  let queues = new Map();

  /**
   * @param {unknown} id
   * @returns {ReviewSet|null}
   */
  function get(id) {
    let value = stateGraph.get(`${ROOT_PATH}/${setIdOf(id)}`);
    return value ? structuredClone(value) : null;
  }

  /**
   * @returns {ReviewSet[]}
   */
  function list() {
    let all = stateGraph.get(ROOT_PATH) ?? {};
    return Object.values(all).filter((set) => set?.schema === REVIEW_SET_SCHEMA).map((set) => structuredClone(set));
  }

  /**
   * @param {string} cardId
   * @returns {ReviewSet[]}
   */
  function listByCard(cardId) {
    return list().filter((set) => set.cardId === cardId).sort((a, b) => a.createdAt - b.createdAt);
  }

  /**
   * @param {ReviewSet} set
   * @returns {ReviewSet}
   */
  function save(set) {
    set.updatedAt = Date.now();
    stateGraph.commit([
      {
        op: 'set',
        path: `${ROOT_PATH}/${setIdOf(set.id)}`,
        value: set,
      },
    ], REVIEW_STATE_SOURCE);
    return structuredClone(set);
  }

  /**
   * Runs `task` after every earlier task for the same set has settled.
   * @template T
   * @param {string} id
   * @param {() => Promise<T>} task
   * @returns {Promise<T>}
   */
  function exclusive(id, task) {
    let previous = queues.get(id) ?? Promise.resolve();
    let current = previous.then(task, task);
    let settled = current.catch(() => {});
    queues.set(id, settled);
    settled.then(() => {
      if (queues.get(id) === settled) queues.delete(id);
    });
    return current;
  }

  return {
    get,
    list,
    listByCard,
    save,
    exclusive,
  };
}

/**
 * @param {string} message
 * @param {string} [code] 'invalid' (400), 'not_found' (404) or 'not_delivered' (409)
 */
export function reviewError(message, code = 'invalid') {
  return Object.assign(new Error(message), { code });
}

/**
 * @param {ReviewSet} set
 */
export function currentRound(set) {
  return set.rounds[set.rounds.length - 1];
}

/**
 * @param {ReviewSet} set
 */
export function previousRound(set) {
  return set.rounds.filter((round) => round.status === 'submitted').at(-1) ?? null;
}

/**
 * @param {ReviewSet} set
 */
export function reviewSetSummary(set) {
  return {
    id: set.id,
    cardId: set.cardId,
    projectId: set.projectId,
    title: set.title,
    createdAt: set.createdAt,
    updatedAt: set.updatedAt,
    round: currentRound(set).number,
    rounds: set.rounds.map((round) => ({
      number: round.number,
      status: round.status,
      decision: round.decision ?? null,
      submittedAt: round.submittedAt ?? null,
      delivery: round.delivery ?? null,
      publication: round.publication ?? null,
    })),
  };
}
