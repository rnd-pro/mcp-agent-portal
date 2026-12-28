// A wait for one running task or run (WAIT_FOR with an operation) while other news arrives. The news starts a turn, and the
// operation stays open beside it: only its own end, a new wait or the next stage of the card settles it.

/**
 * @typedef {object} Operation
 * @property {'run'|'task'} kind
 * @property {string} id
 * @property {string} actor
 */

/**
 * @param {object|null|undefined} metadata
 * @returns {{operation: Operation, reason: string, interrupted?: boolean}|null}
 */
export function openOperation(metadata) {
  return metadata?.orchestratorWait?.operation ? metadata.orchestratorWait : null;
}

/**
 * Whether the card starts nothing until its operation ends.
 * @param {object} card
 * @returns {boolean}
 */
export function operationHolds(card) {
  let wait = openOperation(card.metadata);
  return Boolean(wait) && !wait.interrupted;
}

/**
 * News wakes the card although its operation goes on.
 * @param {object} metadata
 * @param {boolean} [interrupted]
 * @returns {object} metadata
 */
export function withInterruptedOperation(metadata, interrupted = true) {
  let wait = openOperation(metadata);
  if (!wait || Boolean(wait.interrupted) === interrupted) return metadata;
  let { interrupted: _, ...rest } = wait;
  return {
    ...metadata,
    orchestratorWait: interrupted ? { ...rest, interrupted } : rest,
  };
}

/**
 * The metadata without a wait for other cards. An open operation stays.
 * @param {object} metadata
 * @returns {object}
 */
export function withoutCardWait(metadata) {
  if (openOperation(metadata)) return metadata;
  let { orchestratorWait: _, ...rest } = metadata;
  return rest;
}

/**
 * Prompt block with the operation that still runs.
 * @param {object} card
 * @returns {string}
 */
export function openOperationBlock(card) {
  let wait = openOperation(card.metadata);
  if (!wait) return '';
  let { kind, id, actor } = wait.operation;
  return [
    `\n\nThis card still waits for ${kind} ${id} of ${actor}: ${wait.reason}`,
    '- It goes on and its result returns to this card. Decide on the news now and do not start the same work again. Ending this turn without a next stage keeps the wait.',
  ].join('\n');
}
