// The claims of a card at the start of its runs and during them, in the terms of the workflow board.
import path from 'node:path';

import { isResultOnlyCard } from '../../iso/workflow-board.js';

/** @typedef {ReturnType<typeof import('./shared-copies.js').createSharedCopies>} SharedCopies */

const NO_FILES = 'This project works in one shared copy, and the card names no files, so nothing can be held for it. Name every file it changes '
  + 'or creates with claim_files, then start it again.';

/**
 * @param {object} deps
 * @param {SharedCopies} deps.copies
 * @param {(card: any, args: object) => string[]} deps.scopeOf the files of a card as absolute paths in its copy
 * @param {(cardId: string) => any} deps.getCard
 * @param {(args: object) => string} deps.cardIdOf
 * @param {(context: object) => any} deps.principalOf
 * @param {(card: any, principal: any) => object|null} deps.controlRefusal why the caller may not decide on the card
 * @param {(cardId: string) => any[]} deps.activeRuns
 * @param {(card: any, files: string[], context: object) => Promise<object>} deps.extendAssigned
 * @param {(card: any, files: string[]) => void} deps.saveFiles writes the files of a card, for its next start
 * @param {(cardId: string, kind: string, detail: string, eventId: string) => void} deps.notify
 */
export function createRunClaims({ copies, scopeOf, getCard, cardIdOf, principalOf, controlRefusal, activeRuns, extendAssigned, saveFiles, notify }) {
  // Relative to the copy. A path outside it stays recognizable and is refused by the claim.
  function filesOf(card, args) {
    return [...new Set(scopeOf(card, args).map(file => path.relative(card.metadata.worktree.path, file)))];
  }

  function notStarted(card, run, stage, { reason, routing = null }) {
    return {
      ok: false,
      sideEffects: [{
        type: 'delegate_task',
        status: routing ? 'failed' : 'waiting',
        chatId: card.entityRefs.chatId,
        goalId: card.entityRefs.goalId,
        taskId: null,
        runId: run.id,
        error: reason,
        ...(routing ? {} : { admission: { notStarted: true, reason: 'file_claims', message: reason } }),
      }],
      taskIds: [],
      chatId: card.entityRefs.chatId,
      goalId: card.entityRefs.goalId,
      routing: routing && { refused: true, kind: 'file_claims', reason: routing, message: reason, stage },
    };
  }

  /**
   * Holds the files of a card for an editing run. Only a card that delivers a report starts without any: its run writes
   * in the folder of the card, which the run guard allows beside the held files.
   * @param {any} card
   * @param {any} run
   * @param {string} stage
   * @param {object} args the start arguments, which can name files too
   * @returns {Promise<object|null>} the answer of a delegation that did not start: the card waits, or the orchestrator decides
   */
  async function admit(card, run, stage, args) {
    let files = filesOf(card, args);
    if (!files.length && !copies.heldFiles(card).length && !isResultOnlyCard(card)) {
      return notStarted(card, run, stage, { reason: NO_FILES, routing: 'no_files' });
    }
    let answer = await copies.hold(card, files);
    if (answer.granted === true) return null;
    return notStarted(card, run, stage, { reason: answer.reason, routing: answer.kind === 'wait' ? null : answer.kind });
  }

  /**
   * Records the start of a run in the copy.
   * @param {any} card
   * @param {any} run
   * @param {string} stage
   * @param {object} args
   * @param {{ edits: boolean }} options
   * @returns {Promise<object|null>} as `admit`
   */
  async function begin(card, run, stage, args, { edits }) {
    let reason = await copies.startRun(card, { runId: run.id, edits, files: edits ? filesOf(card, args) : [] });
    return reason ? notStarted(card, run, stage, { reason }) : null;
  }

  /**
   * The board action `claim_files`: a run holds more files for its card, or the orchestrator gives files to a card. The
   * files are also saved on the card, so its next start needs no new list.
   * @param {{ files?: unknown, adopt?: unknown, replace?: unknown, expectedVersion?: number, expected_version?: number }} args
   * @param {{ verifiedTaskId?: string, callerContext?: { verifiedTaskId?: string } }} [context]
   */
  async function claimFiles(args = {}, context = {}) {
    let card = getCard(cardIdOf(args));
    let principal = principalOf(context);
    let editing = new Map(copies.records().flatMap(record => record.runs).filter(run => run.edits).map(run => [run.runId, run]));
    let taskId = context.verifiedTaskId ?? context.callerContext?.verifiedTaskId;
    let ownRun = taskId ? activeRuns(card.id).find(run => editing.has(run.id) && run.taskIds?.includes(taskId)) : null;
    let refusal = ownRun ? null : controlRefusal(card, principal);
    if (refusal) return refusal;
    let refuse = (error, reason) => ({ ok: false, error, cardId: card.id, reason });
    if (!Array.isArray(args.files) || !args.files.length || args.files.some(file => typeof file !== 'string' || !file.trim())) {
      return refuse('files_required', 'files is a list of file paths relative to the repository');
    }
    if (ownRun && editing.get(ownRun.id).reportOnly) {
      return refuse('orchestrator_required', 'this run started without files to write a report, so it changes no file of the project; '
        + 'name the files and the reason in your answer, and the project orchestrator decides');
    }
    if (ownRun && (args.adopt === true || args.replace === true)) {
      return refuse('orchestrator_required', 'only the project orchestrator adopts changes that no card holds or replaces the files of a card; '
        + 'name the files in your answer');
    }
    let files = args.files.map(file => file.trim());
    if (card.metadata?.assignedCheckout && !card.metadata.worktree) {
      let expected = args.expectedVersion ?? args.expected_version;
      if (expected != null && Number(expected) !== card.version) {
        return refuse('files_refused', 'The card version changed. Reload the card before adding files.');
      }
      if (args.adopt || args.replace) return refuse('files_refused', 'Add named files without replacing the assigned scope or adopting changes.');
      return extendAssigned(card, files, context);
    }
    let save = () => {
      let latest = getCard(card.id);
      saveFiles(latest, args.replace === true ? files : [...new Set([...latest.files ?? [], ...files])]);
    };
    if (!card.metadata?.worktree?.shared) {
      if (card.metadata?.worktree || !copies.isSharedProject(card.projectId)) {
        return refuse('no_shared_copy', 'the card has a working copy of its own, where it needs no claims');
      }
      save();
      return { ok: true, cardId: card.id, held: [], note: 'The next start of the card holds the files.' };
    }
    let answer = await copies.hold(card, files, { adopt: args.adopt === true });
    if (answer.granted === true) {
      save();
      return { ok: true, cardId: card.id, files: answer.paths, held: copies.heldFiles(card) };
    }
    if (answer.kind === 'cycle') {
      notify(card.id, 'needs_decision', answer.reason, `file-claims-cycle:${ownRun?.id ?? 'request'}:${[...args.files].sort().join(',')}`);
    }
    return refuse({ wait: 'files_held', cycle: 'files_held_in_a_cycle', refused: 'files_refused' }[answer.kind], answer.reason);
  }

  return { admit, begin, claimFiles, notStarted };
}
