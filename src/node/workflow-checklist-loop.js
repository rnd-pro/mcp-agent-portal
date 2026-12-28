// The board side of the checklist loop (src/iso/workflow-checklist.js): it reads the card's recorded facts, keeps
// `metadata.checklist` and queues the executor again. Off unless the board sets `automation.checklistLoop.enabled`.
import { normalizeWorkflowBoardAutomation } from '../iso/workflow-board.js';
import {
  CONTINUATION_MESSAGE,
  assignChecklist,
  checklistAuditBlock,
  checklistBudgetBreach,
  checklistPlanBlock,
  checklistReport,
  checklistStateBlock,
  checklistWorkBlock,
  decideChecklistRound,
  normalizeChecklistLoop,
  normalizeChecklistRound,
  reopenChecklist,
} from '../iso/workflow-checklist.js';
import { scopeRevision } from './owner-controls/independent-audit.js';

const RECOVERY_STATUSES = ['recovery_detected', 'clear'];
const NEW_PLAN_OPENING = 'REWORK of the work above. Follow the current plan and work on these checklist items:';

/**
 * @param {object} deps
 * @param {(cardId: string) => object[]} deps.runsOf runs of a card, oldest first
 * @param {(run: object, card: object) => {gate: string, reason: string}[]} deps.auditFailures why the audit cannot start
 * @param {() => object[]} deps.cards
 * @param {(board: object, card: object) => object} deps.enqueue
 * @param {(board: object, card: object) => string|null} deps.stageOf
 * @param {(card: object) => boolean} deps.replyPending an undelivered return the orchestrator has to read
 * @param {(card: object) => boolean} deps.busy a run, a queue entry, a pause or an escalation owns the next step
 * @returns {object}
 */
export function createChecklistLoop({
  runsOf,
  auditFailures,
  cards,
  enqueue,
  stageOf,
  replyPending,
  busy,
}) {
  let settingsOf = board => normalizeWorkflowBoardAutomation(board?.automation).checklistLoop ?? null;

  /**
   * The checklist while the loop is on and the card still states the task it was assigned for. A continuation that
   * is already decided still runs after either changed, else nothing would drive the card; its end returns it.
   */
  function current(board, card, runId = null) {
    let checklist = card.metadata?.checklist;
    let settings = settingsOf(board);
    if (!checklist || !settings) return null;
    let valid = settings.enabled && checklist.scope === scopeRevision(card);
    return valid || continuationDue(card, checklist, runId) ? checklist : null;
  }

  function executorRuns(card, checklist, extra = null) {
    return [...runsOf(card.id).filter(run => run.id !== extra?.id), ...(extra ? [extra] : [])]
      .filter(run => run.roleRouting?.stage === 'execute' && Number(run.startedAt) >= checklist.assignedAt);
  }

  /** The continuation is due only until any later run of the card exists, so it starts once. */
  function continuationDue(card, checklist, exceptRunId = null) {
    if (!checklist?.continueAfter) return false;
    let latest = runsOf(card.id).filter(run => run.id !== exceptRunId && !RECOVERY_STATUSES.includes(run.status)).at(-1);
    return latest?.id === checklist.continueAfter;
  }

  return {
    assign(board, card, metadata, planRunId, at) {
      if (!settingsOf(board)?.enabled) return;
      let checklist = assignChecklist(metadata.plan?.text, {
        planRunId,
        scope: scopeRevision(card),
        revision: runsOf(card.id).findLast(run => run.verification?.artifactRevision)?.verification.artifactRevision ?? null,
        at,
      });
      if (checklist) metadata.checklist = checklist;
      else delete metadata.checklist;
    },

    /** The context size from which an executor rework starts a new session, also while the loop is off or never set. */
    sessionTokenLimit(board) {
      return (settingsOf(board) ?? normalizeChecklistLoop({})).freshSessionTokens;
    },

    /**
     * How the executor run `runId` starts, or null without a checklist. The previous run's context size decides
     * about its session; an unknown size keeps the session.
     */
    round(board, card, runId, contextTokens) {
      let checklist = current(board, card, runId);
      if (!checklist) return null;
      let limit = this.sessionTokenLimit(board);
      return {
        continues: continuationDue(card, checklist, runId) ? checklist.continueAfter : null,
        freshSession: limit !== null && contextTokens >= limit,
        previousContextTokens: contextTokens,
      };
    },

    /** Decides after a completed executor run and records the decision on it. */
    settle(board, card, run, text, options) {
      let decision = this.decide(board, card, run, text, options);
      if (decision) {
        run.checklistRound = normalizeChecklistRound({
          ...run.checklistRound,
          idle: decision.idle,
          next: decision.next,
          reason: decision.reason,
        });
      }
      return decision;
    },

    decide(board, card, run, text, { steer }) {
      let checklist = current(board, card);
      if (!checklist || run.roleRouting?.stage !== 'execute') return null;
      let decision = decideChecklistRound(checklist, {
        runId: run.id,
        text,
        revision: run.verification?.artifactRevision ?? null,
        runs: executorRuns(card, checklist, run),
      }, settingsOf(board));
      if (!steer || replyPending(card) || card.metadata?.orchestratorBlock) {
        return {
          checklist: {
            ...decision.checklist,
            continueAfter: null,
          },
          next: null,
          idle: decision.idle,
        };
      }
      let failures = decision.next === 'audit' ? auditFailures(run, card) : [];
      if (!failures.length) return decision;
      return {
        checklist: decision.checklist,
        next: 'orchestrator',
        idle: decision.idle,
        reason: 'audit_refused',
        detail: `All checklist items are marked, but the audit cannot start: ${failures.map(item => item.reason).join(' ')}`,
      };
    },

    namesFailure(board, card, text, reported = false) {
      return Boolean(current(board, card)) && (reported || checklistReport(text).some(line => line.status === 'FAIL'));
    },

    reopen(board, card, run, text) {
      let checklist = current(board, card);
      let settings = settingsOf(board);
      if (!checklist || checklistBudgetBreach(executorRuns(card, checklist), settings)) return null;
      return reopenChecklist(checklist, {
        runId: run.id,
        text,
      }, settings);
    },

    enqueuePending(board) {
      if (!settingsOf(board)) return;
      for (let card of cards()) {
        if (card.boardId !== board.id || !continuationDue(card, current(board, card))) continue;
        if (stageOf(board, card) !== 'execute' || card.blockers?.length || card.metadata.orchestratorBlock
          || card.metadata.awaitingHuman || replyPending(card) || busy(card)) continue;
        enqueue(board, structuredClone(card));
      }
    },

    /** The card metadata after an owner stop or cancel between two runs, or null when no continuation is due. */
    withdraw(card) {
      if (!continuationDue(card, card.metadata?.checklist)) return null;
      return {
        ...card.metadata,
        checklist: {
          ...card.metadata.checklist,
          continueAfter: null,
        },
      };
    },

    brief(board, card, runId, delta) {
      let checklist = current(board, card, runId);
      if (!checklist) return delta;
      let due = continuationDue(card, checklist, runId);
      return {
        ...delta,
        reason: due && !checklist.afterAudit ? null : delta.reason,
        opening: checklistWorkBlock(checklist, due ? CONTINUATION_MESSAGE : NEW_PLAN_OPENING),
      };
    },

    promptBlock(board, card, stage, runId) {
      if (stage === 'orchestrate') return settingsOf(board)?.enabled ? `\n\n${checklistPlanBlock()}` : '';
      let checklist = current(board, card, runId);
      if (!checklist) return '';
      if (stage === 'audit') return `\n\n${checklistAuditBlock(checklist)}`;
      if (stage !== 'execute') return '';
      let opening = continuationDue(card, checklist, runId) ? CONTINUATION_MESSAGE : undefined;
      return ['', checklistStateBlock(checklist), checklistWorkBlock(checklist, opening)].filter((block, index) => !index || block)
        .join('\n\n');
    },
  };
}
