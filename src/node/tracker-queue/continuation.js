// How a claimed row continues earlier work: when a finished task runs again, which card already holds a task
// that was started before, and the input revision its next run works on. A task that was started before and has
// no recognised card is never started as a second card: the row asks its owner.

/** @typedef {import('./tracker-rows.js').TrackerTask} TrackerTask */
/** @typedef {import('./queue-journal.js').JournalEntry} JournalEntry */

/**
 * The card a dispatcher holds for a task.
 * @typedef {object} HeldCard
 * @property {string} sessionId
 * @property {number} [revision] the last input revision the card took
 * @property {boolean} [closed]
 */

/**
 * @typedef {object} Continuation
 * @property {string|null} question why the task cannot start without its owner; null when it can
 * @property {boolean} continued the task was started before: its start date and progress stay
 * @property {string} [sessionId] the card to continue
 * @property {number} revision the input revision of the next run
 */

const DEFAULT_START_STATUSES = new Set(['new']);
const FINISHED_STATES = new Set(['done', 'failed', 'cancelled']);

/**
 * @param {string[]} [eligibleStatuses]
 * @returns {string} the start status to name to the owner
 */
export function startStatusOf(eligibleStatuses = []) {
  return eligibleStatuses.find(status => DEFAULT_START_STATUSES.has(status.toLowerCase())) ?? eligibleStatuses[0] ?? 'New';
}

/**
 * @param {JournalEntry|undefined} entry
 * @returns {boolean}
 */
export function isFinished(entry) {
  return Boolean(entry && FINISHED_STATES.has(entry.state));
}

/**
 * @param {object} context
 * @param {import('./tracker-queue.js').TrackerDispatcher} context.dispatcher
 * @param {import('./tracker-rows.js').TrackerFieldMap} context.fields
 * @param {ReturnType<typeof import('./queue-journal.js').createQueueJournal>} context.journal
 * @param {Set<string>|null} context.eligibleStatuses lower case
 */
export function createContinuation({ dispatcher, fields, journal, eligibleStatuses }) {
  let startStatuses = eligibleStatuses ?? DEFAULT_START_STATUSES;
  // The field that tells a started task. A session shared with the output may hold any text.
  let startField = fields.startedAt || (fields.session !== fields.output ? fields.session : '');

  /**
   * Whether a status is the owner's request to start or continue the task.
   * @param {string} status
   * @returns {boolean}
   */
  function asksToRun(status) {
    return startStatuses.has(status.toLowerCase());
  }

  function statusChanged(task, entry) {
    return task.status !== (entry.lastStatus ?? entry.claimedStatus ?? task.status);
  }

  /**
   * A finished task runs again only when its owner set a start status after it finished: the status the row had
   * at the finish is not a request, however often it is polled.
   * @param {TrackerTask} task
   * @param {JournalEntry} entry
   * @returns {boolean}
   */
  function reopens(task, entry) {
    return asksToRun(task.status) && Boolean(entry.statusLeft || statusChanged(task, entry));
  }

  /**
   * Remember that a finished row left its final status, so a later return to that status is a request.
   * @param {TrackerTask} task
   * @param {JournalEntry|undefined} entry
   */
  function noteStatusLeft(task, entry) {
    if (!isFinished(entry) || entry.statusLeft || !statusChanged(task, entry)) return;
    journal.put({
      ...entry,
      statusLeft: true,
    });
  }

  // Without `locate` the dispatcher itself keeps one session per task id.
  function heldCard(task, entry) {
    if (dispatcher.locate) return dispatcher.locate(task, entry?.sessionId);
    return {
      card: entry?.sessionId ? {
        sessionId: entry.sessionId,
      } : null,
      problem: null,
    };
  }

  function questionFor(problem) {
    let options = [
      ...(fields.session ? [`write the id of its card in "${fields.session}"`] : []),
      startField && startField !== fields.session
        ? `clear "${startField}" to start a new card`
        : 'give the row a new id to start a new card',
    ];
    return `${problem} To continue, ${options.join(' or ')}, then set the start status again.`;
  }

  /**
   * @param {TrackerTask} task the claimed row
   * @param {JournalEntry|undefined} entry what the journal held before the claim
   * @param {string} fingerprint the row's input now
   * @returns {Continuation}
   */
  function continuationOf(task, entry, fingerprint) {
    // An entry that only asked for the card says nothing about earlier work.
    let earlier = entry?.askedForCard ? undefined : entry;
    let { card, problem } = heldCard(task, earlier);
    let started = startField ? Boolean(String(task.fields[startField] ?? '').trim()) : Boolean(earlier?.sessionId);
    // A task claimed here and never dispatched has a start date and no card yet.
    let hadCard = started && Boolean(!earlier || earlier.sessionId || task.sessionId);
    if (dispatcher.locate && !problem && !card && hadCard) problem = 'This task was started before, but its card was not found here.';
    let current = earlier?.fingerprint === fingerprint && !isFinished(earlier)
      && !(card?.closed && asksToRun(task.status));
    return {
      question: problem ? questionFor(problem) : null,
      continued: Boolean(card) || started,
      sessionId: card?.sessionId,
      revision: Math.max(earlier?.revision ?? 0, card?.revision ?? 0) + (current ? 0 : 1),
    };
  }

  return {
    asksToRun,
    reopens,
    noteStatusLeft,
    continuationOf,
  };
}
