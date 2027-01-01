// What the end of a failed run, or of a turn that recovers one, leaves on its card: a diagnosis, one approved attempt, a
// normal deciding turn or a stop.
import { isCardReply, isWakeDrivingReturn } from '../../iso/workflow-board.js';
import { sentence } from '../run-answer-turns.js';
import { orchestratorReturnCount, withOrchestratorTurn } from '../workflow-orchestrator-return.js';
import { unpackStopDetail } from '../workflow-run-controls.js';
import { outOfCredits, providerLimitWait, threadBusy } from '../workflow-run-error.js';
import { RUN_LOST_REASON_QUIET } from '../workflow-run-liveness.js';
import { lastWorkflowResult } from '../workflow-run-markers.js';
import { MAIN_SCOPE } from './checkpoint-fold.js';
import { isPersonReply } from './card-replies.js';
import { approvedRecovery, mainDiagnosticCheckpoint, recoveryDecision, recoveryFacts, recoveryRequest, repeatedRecovery, yieldsToNews } from './run-recovery.js';

export const REPLACED = 'recovery_replaced';

/**
 * @typedef {object} RecoverySettlement
 * @property {object} metadata
 * @property {string} [detail]
 * @property {boolean} [wake] the card starts its next recovery turn now
 * @property {boolean} [cleared] the recovery is over and the run counts as any other
 */

/**
 * @param {object} deps
 * @param {(chatId: string) => object|null} deps.readChat
 * @param {(card: object) => boolean} deps.isMain
 * @param {(card: object) => string} deps.scopeOf the revision of the task a recovery belongs to
 * @param {(card: object) => number} deps.returnCapOf
 * @param {(run: object, tasks: Map<string, object>) => {text: string}|null} deps.finalAnswerOf
 * @param {(card: object, reason: string, marker: object, at: number) => object} deps.blockMetadata
 * @param {(taskId: string) => object|null|undefined} deps.taskRecordOf the stored record of a task, with a limit that was reported late
 */
export function createRecoverySettlement({ readChat, isMain, scopeOf, returnCapOf, finalAnswerOf, blockMetadata, taskRecordOf }) {
  /**
   * The replies and child results that a turn has to read before the card goes on or rests. The notice of an earlier stop
   * is no news, and an agent cannot start a failed MAIN again.
   * @param {object} card
   * @param {string} [failedRunId] a run that took the replies along and failed with them
   * @returns {object[]}
   */
  function newsOf(card, failedRunId) {
    return (card.metadata?.returns ?? []).filter(item => !item.eventId.startsWith('guard-')
      && (isWakeDrivingReturn(item) || (failedRunId && isCardReply(item) && item.readBy === failedRunId))
      && !(isMain(card) && item.eventId.startsWith('agent-reply-')));
  }

  let hasNews = card => newsOf(card).length > 0;
  // The return limit stops the loops of agents. A person is always heard.
  let mayReturn = (card, news) => news.some(isPersonReply)
    || (news.length > 0 && orchestratorReturnCount(card, returnCapOf(card)) < returnCapOf(card));

  /**
   * The card with one normal deciding turn due instead of its recovery. The returns stay open: only a turn that started
   * has read them.
   * @param {object} card
   * @param {string} why
   * @param {number} at
   * @param {object} [recovery]
   * @returns {object} metadata
   */
  function withDecidingTurn(card, why, at, recovery = card.metadata.runRecovery) {
    let { runRecovery, orchestratorTurn, escalation, ...metadata } = card.metadata;
    metadata.orchestratorReturns = {
      ...metadata.orchestratorReturns,
      count: (Number(metadata.orchestratorReturns?.count) || 0) + 1,
      cause: REPLACED,
      at,
    };
    return withOrchestratorTurn(metadata, recoveryFacts(recovery, why), at);
  }

  let creditsStop = (provider, runId) => `${provider} has no credits left, so ${runId} ended without its work. Add credits or choose another provider or model for the card, then reply.`;
  let isMoved = (card, recovery) => scopeOf(card) !== recovery.scope || card.columnId !== recovery.columnId;

  /**
   * The metadata of a card whose open recovery nothing may start any more, or null while it is valid.
   * @param {object} card
   * @param {number} at
   * @returns {object|null}
   */
  function replacedRecovery(card, at) {
    let recovery = card.metadata?.runRecovery;
    if (!recovery) return null;
    if (isMoved(card, recovery)) return withDecidingTurn(card, 'The task or its column changed since the run failed.', at);
    // The report of the limit came after the run was judged as failed. It ended for no reason of its own.
    let record = recovery.phase === 'diagnose' ? taskRecordOf(recovery.taskId) : null;
    if (outOfCredits(record) && !hasNews(card)) {
      let { runRecovery, orchestratorTurn, escalation, ...metadata } = card.metadata;
      return stoppedMetadata({ ...card, metadata }, creditsStop(record.provider ?? recovery.provider, recovery.runId), at, {
        runId: recovery.runId, code: 'provider_credits',
      });
    }
    // The orchestrator can run on another provider. Agent Pool holds every start on the limited one.
    if (record?.providerLimit?.until) return withDecidingTurn(card, 'A provider limit ended the run.', at);
    return hasNews(card) && yieldsToNews(recovery)
      ? withDecidingTurn(card, 'The card has news since the run failed.', at) : null;
  }

  /**
   * The stop of a recovery with the level that ended it.
   * @param {object} card
   * @param {string} detail
   * @param {number} at
   * @param {object} marker
   * @returns {object} metadata
   */
  function stoppedMetadata(card, detail, at, marker) {
    let recovery = card.metadata?.runRecovery;
    return blockMetadata(card, detail, {
      cause: 'run_recovery',
      code: 'run_recovery',
      sourceRunId: recovery?.runId ?? marker.runId,
      actor: recovery?.owner === MAIN_SCOPE ? 'MAIN' : 'Project orchestrator',
      nextAction: detail,
      wakeOn: 'new evidence on the original card',
      ...marker,
    }, at);
  }

  /**
   * A child result is new evidence: it gives a card whose recovery had stopped one deciding turn. A missing conversation
   * reads nothing, and a stop by control stays.
   * @param {object} card
   * @param {number} at
   * @returns {object} metadata
   */
  function wokenByNews(card, at) {
    let { orchestratorBlock: block, ...metadata } = card.metadata;
    if (block?.cause !== 'run_recovery' || block.missingSession || block.byControl) return card.metadata;
    metadata.returns = metadata.returns.filter(item => item.consumedAt || !item.eventId.startsWith('guard-'));
    return withOrchestratorTurn(metadata, block.detail, at);
  }

  function taskOf(run, tasks) {
    let task = tasks.get(run.taskIds[0]);
    if (task?.sessionId || !run.sessionChatId) return task;
    let chat = readChat(run.sessionChatId);
    return chat?.pendingTaskId && run.taskIds.includes(chat.pendingTaskId) ? { ...task, sessionId: chat.sessionId } : task;
  }

  // Whether the end of an ordinary run goes its usual way.
  function needsNoDiagnosis(run, tasks, ts, { failed, limited, unavailable }) {
    if (!failed || ['cancelled', 'stopped'].includes(run.status)) return true;
    let task = taskOf(run, tasks);
    // An explicit blocked result without an error is an answer: its question goes the usual way.
    if (!run.error && !run.stopped && !task?.resumeFailure && !run.lostReason) {
      let answer = finalAnswerOf(run, tasks);
      if (answer && lastWorkflowResult(answer.text) === 'blocked') return true;
    }
    // A run that its time limit or a stop request ended needs no diagnosis: its stage has ended.
    if (run.stopped || run.stopRequest) return true;
    if (unavailable) return false;
    // An audit that did not complete has its own return to the orchestrator (returnEndedAudit).
    if (run.roleRouting?.stage === 'audit') return true;
    // A stale heartbeat without a provider result stays on the bounded transport path.
    return limited || (!task?.resumeFailure && (threadBusy(run.error, ts)
      || (run.lostReason === RUN_LOST_REASON_QUIET && !run.error)));
  }

  /**
   * One failure leads to one decision at one level: the project orchestrator for a worker, MAIN for a project
   * orchestrator. No worker can issue its own replay.
   * @param {object} card
   * @param {object} run the run with its final status
   * @param {Map<string, object>} tasks
   * @param {number} ts
   * @param {object} [end]
   * @param {boolean} [end.unavailable] the run could not start
   * @param {boolean} [end.interrupted] the worker was lost, which says nothing about its work
   * @param {boolean} [end.uncounted] a pause of the owner outlived the worker
   * @param {object} [end.context] the recovery turn did not fit the context window: its stop keeps the recovery
   * @returns {RecoverySettlement|null} null when the run is no matter of a recovery
   */
  function settle(card, run, tasks, ts, { unavailable = false, interrupted = false, uncounted = false, context = null } = {}) {
    let recovery = card.metadata?.runRecovery;
    let task = taskOf(run, tasks);
    let failed = ['error', 'failed'].includes(run.status) || unavailable;
    let limited = !unavailable && providerLimitWait(run, tasks) !== null;
    let creditsOf = failed ? outOfCredits(task) : null;
    if (!recovery && !creditsOf && needsNoDiagnosis(run, tasks, ts, { failed, limited, unavailable })) return null;

    let metadata = { ...card.metadata };
    delete metadata.orchestratorTurn;
    if (!metadata.orchestratorWait?.operation) delete metadata.orchestratorWait;
    delete metadata.escalation;
    let replaced = why => ({ detail: why, metadata: withDecidingTurn({ ...card, metadata }, why, ts, recovery ?? recoveryRequest(run, task, card, scopeOf(card))) });
    let stop = (detail, { missingSession = null, final = false, code = undefined } = {}) => {
      if (!final && !missingSession && mayReturn(card, newsOf(card, failed && !code ? run.id : undefined))) {
        return replaced(detail);
      }
      return {
        detail,
        metadata: stoppedMetadata({ ...card, metadata }, detail, ts, {
          runId: run.id,
          ...(run.projectOrchestrator === MAIN_SCOPE ? { actor: 'Portal operator' } : {}),
          ...(missingSession ? { missingSession } : {}),
          ...(code ? { code } : {}),
          ...(context && recovery ? {
            context,
            recovery,
          } : {}),
        }),
      };
    };
    if (['cancelled', 'stopped'].includes(run.status)) {
      return stop('Recovery was cancelled. Confirm the current task and evidence before continuing.', { final: true });
    }
    // Another start would end the same way. The answer of a person or of the level above names what changed.
    if (creditsOf) return stop(creditsStop(creditsOf, run.id), { code: 'provider_credits' });
    if (recovery && isMoved(card, recovery)) return replaced('The task or its column changed since the run failed.');
    if (recovery && (run.recoveryFor !== recovery.runId || run.recoveryDecision !== (recovery.decision?.decisionRunId ?? null))) {
      return stop('The recovery target changed. Inspect the latest card revision and failed run before continuing.');
    }
    let repeated = limited || interrupted ? repeatedRecovery(recovery, task, run, limited ? 'limitedRuns' : 'lostRuns', uncounted) : null;
    if (repeated) return { detail: run.error, metadata: { ...card.metadata, runRecovery: repeated }, wake: true };

    let retry = recovery?.phase === 'approved';
    let worked = retry && (!failed || (run.stopped && !recovery.interrupted));
    if (worked && !recovery.interrupted) {
      delete metadata.runRecovery;
      if (recovery.inPlace) metadata.orchestratorTurn = card.metadata.orchestratorTurn;
      return { cleared: true, metadata };
    }
    if (failed && !worked) return failure();
    // MAIN restored a project diagnostic turn. Its only authority is the original diagnosis.
    return decision(worked ? recovery.interrupted : recovery);

    function failure() {
      let request = recoveryRequest(run, task, card, scopeOf(card));
      let missingSession = run.projectOrchestrator === MAIN_SCOPE && request.evidence === 'missing_reported' ? request.sessionId : null;
      if (!request.owner || isMain(card)) {
        let checkpoint = unavailable ? null : mainDiagnosticCheckpoint(run, task, request, recovery);
        if (checkpoint && readChat(request.chatId)?.sessionId === checkpoint.checkpointSessionId) {
          let detail = `MAIN must reconcile interrupted turn ${run.id} before continuing.`;
          return { detail, metadata: withOrchestratorTurn({ ...metadata, runRecovery: checkpoint }, detail, ts), wake: true };
        }
        return stop(`MAIN failed on ${run.id}: ${sentence(request.error)} Inspect its context and repair access before replying on this card.`, { missingSession });
      }
      if (retry || (recovery?.phase === 'diagnose' && recovery.owner === MAIN_SCOPE)) {
        return stop(run.unpackFailed ? unpackStopDetail(card.title, request.error)
          : `Recovery of ${recovery.runId} failed on ${run.id}: ${sentence(request.error)} Repair the cause and supply new evidence before resuming.`, { missingSession });
      }
      if (recovery) request.interrupted = recovery;
      let owner = request.owner === MAIN_SCOPE ? 'MAIN' : 'Project orchestrator';
      let detail = `${owner} must diagnose ${run.id} (${request.evidence}): ${request.error}`;
      return { detail, metadata: withOrchestratorTurn({ ...metadata, runRecovery: request }, detail, ts), wake: true };
    }

    function decision(target) {
      if (target.mainInterruption && (run.requestedSessionId !== target.checkpointSessionId
        || (task?.sessionId && task.sessionId !== target.checkpointSessionId))) {
        return stop('The MAIN diagnostic conversation changed. Verify its identity before accepting a decision.');
      }
      let made = task?.id === run.taskIds[0] && ['done', 'completed'].includes(task.status)
        ? recoveryDecision(target, { ...run, recoveryFor: target.runId }, task.recoveryFinal) : null;
      if (!made) {
        return stop(`No valid recovery decision for ${target.runId} from ${run.id}. Review its evidence and supply a corrected recovery brief.`);
      }
      if (made.action === 'blocked') return stop(`${sentence(made.cause)} ${made.brief}`);
      let approved = approvedRecovery(target, made);
      if (hasNews(card) && yieldsToNews(approved)) {
        return {
          detail: made.brief,
          metadata: withDecidingTurn({ ...card, metadata }, 'The card has news since the run failed.', ts, approved),
        };
      }
      metadata.runRecovery = approved;
      return {
        metadata: target.inPlace ? withOrchestratorTurn(metadata, made.brief, ts) : metadata,
        wake: true,
        detail: made.brief,
      };
    }
  }

  return {
    replacedRecovery,
    settle,
    stoppedMetadata,
    wokenByNews,
  };
}
