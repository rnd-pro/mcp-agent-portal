// Release tests outside the reconcile tick. A test may wait long for a host lease, so the release tail
// starts it here, goes on with the other cards and takes the result on a later pass. The tests only advise the
// commit decision, so a test still queued after QUEUE_LIMIT_MS is given up and the card goes on without it. A card has one
// entry, bound to the revision it tests. The entries belong to the board state, not to one board service: the
// HTTP routes read the board through their own service instances. A restart of the portal drops the entries
// and the tail starts over.

const SETTLE_GRACE_MS = 50;
const QUEUE_LIMIT_MS = 15 * 60_000;

/**
 * @typedef {object} ReleaseTestEntry
 * @property {Set<string>} revisions the revision the test started on and the one its suite left behind
 * @property {number} startedAt
 * @property {number|null} pid the process that holds the host lease
 * @property {AbortController} controller
 * @property {object|null} result
 * @property {boolean} taken the tail has read the result
 * @property {Promise<void>} suiteEnded the suite is over; its revision may still be read
 * @property {Promise<void>} settled
 */

/** @type {WeakMap<object, Map<string, ReleaseTestEntry>>} */
let entriesByState = new WeakMap();

function entriesOf(stateGraph) {
  let entries = entriesByState.get(stateGraph);
  if (!entries) {
    entries = new Map();
    entriesByState.set(stateGraph, entries);
  }
  return entries;
}

/**
 * @param {object} options
 * @param {object} options.stateGraph the board state the tests belong to
 * @param {(cwd: string, options: {signal: AbortSignal, onStart: (pid: number) => void}) => Promise<object>} options.run
 * @param {(pid: number) => object|null} options.readLease the host lease held by a process
 * @param {() => number} options.now
 * @param {() => void} options.onResult a result arrived after the pass that asked for it
 */
export function createReleaseTests({ stateGraph, run, readLease, now, onResult }) {
  let entries = entriesOf(stateGraph);

  function leaseOf(entry) {
    return entry.pid && !entry.result ? readLease(entry.pid) : null;
  }

  function start(cardId, { cwd, revision, readRevision }) {
    let controller = new AbortController();
    /** @type {ReleaseTestEntry} */
    let entry = {
      revisions: new Set([revision]),
      startedAt: now(),
      pid: null,
      controller,
      result: null,
      taken: false,
      suiteEnded: Promise.resolve(),
      settled: Promise.resolve(),
    };
    entries.set(cardId, entry);
    let suite = (async () => run(cwd, {
      signal: controller.signal,
      onStart: (pid) => { entry.pid = pid; },
    }))();
    entry.suiteEnded = suite.then(() => {}, () => {});
    let execute = async () => {
      let result;
      try {
        result = await suite;
        // A suite may write into its checkout; without this its own files would ask for another run forever.
        if (!controller.signal.aborted) entry.revisions.add(await readRevision());
      } catch (err) {
        result ??= { available: true, passed: false, reason: `unit tests could not run: ${err.message}` };
      }
      if (controller.signal.aborted) {
        if (entries.get(cardId) === entry && !entry.result) entries.delete(cardId);
      } else {
        entry.result = result;
      }
    };
    entry.settled = execute();
    return entry;
  }

  function giveUpOverdue(entry) {
    if (entry.result || now() - entry.startedAt < QUEUE_LIMIT_MS) return;
    let lease = leaseOf(entry);
    if (lease?.state !== 'waiting') return;
    entry.result = {
      available: true,
      passed: false,
      notRun: true,
      reason: `unit tests not run: no host resources for ${QUEUE_LIMIT_MS / 60_000} minutes (${lease.wait?.detail ?? 'queued'})`,
    };
    entry.controller.abort();
  }

  // The grace limits the suite only: reading the revision of an ended suite is short, so it is awaited.
  async function settledWithinGrace(entry) {
    let timer;
    let grace = new Promise((resolve) => { timer = setTimeout(resolve, SETTLE_GRACE_MS, false); });
    let ended = await Promise.race([entry.suiteEnded.then(() => true), grace]);
    clearTimeout(timer);
    if (ended) await entry.settled;
  }

  return {
    /**
     * The result of the card's test for this revision, or null while it is queued or running.
     * @param {string} cardId
     * @param {{cwd: string, revision: string, readRevision: () => Promise<string>}} work
     * @returns {Promise<object|null>}
     */
    async resultFor(cardId, work) {
      let entry = entries.get(cardId);
      if (entry && !entry.revisions.has(work.revision)) {
        if (entry.result) {
          entries.delete(cardId);
        } else {
          // Only a queued test is replaced; a running suite may itself have changed the checkout.
          if (leaseOf(entry)?.state !== 'waiting') return null;
          entry.controller.abort();
          await settledWithinGrace(entry);
          if (entries.has(cardId)) return null;
        }
        entry = undefined;
      }
      if (!entry) {
        entry = start(cardId, work);
        await settledWithinGrace(entry);
        if (!entry.result) entry.settled.then(onResult);
      }
      giveUpOverdue(entry);
      if (entry.result) entry.taken = true;
      return entry.result;
    },

    /**
     * What the card's test waits for, for the card's waiting record; null when no result is outstanding.
     * @param {string} cardId
     * @returns {{state: 'waiting'|'running', since: number, cause: string|null, message: string|null}|null}
     */
    waitOf(cardId) {
      let entry = entries.get(cardId);
      if (!entry || entry.taken) return null;
      let lease = leaseOf(entry);
      if (lease?.state !== 'waiting') {
        return { state: 'running', since: lease?.startedAt ?? entry.startedAt, cause: null, message: null };
      }
      return {
        state: 'waiting',
        since: lease.requestedAt,
        cause: lease.wait?.reason ?? null,
        message: `release tests: ${lease.wait?.detail ?? 'queued for host resources'}`,
      };
    },

    /** @param {(cardId: string) => boolean} needsTest */
    prune(needsTest) {
      for (let [cardId, entry] of entries) {
        if (needsTest(cardId)) continue;
        entry.controller.abort();
        if (entry.result) entries.delete(cardId);
      }
    },

    stop() {
      for (let entry of entries.values()) entry.controller.abort();
      entries.clear();
    },
  };
}
