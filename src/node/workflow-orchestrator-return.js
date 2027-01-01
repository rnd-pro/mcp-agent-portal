// The orchestrator return channel. The board moves no card on an outcome: the card stays in its column and only
// the orchestrator (or a person) moves it. A card outside the orchestrate column carries metadata.orchestratorTurn
// while the orchestrator's turn on it is due or running. A worker, an auditor, a child card or a board guard never
// parks a card for a person: every step outcome it cannot settle (an audit FAIL, a refused route, an unreadable
// mandatory context, a failed result delivery, a blocked dependency) returns the card to its project orchestrator, which alone decides
// the next action. The anti-loop cap bounds the channel: past it a durable guard stops
// waking the orchestrator again. Only the orchestrator's own `WORKFLOW_RESULT: needs_human` asks a person earlier.
import { normalizeWorkflowBoardAutomation } from '../iso/workflow-board.js';

// A transiently unreadable mandatory context (a Google Drive 5xx) is retried by the admission queue this many times,
// with a growing delay, before the card returns to the orchestrator as an unresolved context.
export const CONTEXT_RETRY_LIMIT = 6;
// A task text that could not be built, such as after a failed read, is tried again this many times.
export const PROMPT_RETRY_LIMIT = 3;
const CONTEXT_RETRY_BASE_MS = 30 * 1000;
// The first wait after a failed start. With the limit of six attempts the retries outlast an hour.
export const START_RETRY_BASE_MS = 5 * 60 * 1000;
const CONTEXT_RETRY_MAX_MS = 15 * 60 * 1000;

/**
 * @param {object} board
 * @returns {number} returns to the orchestrator one card may take before automatic retries stop
 */
export function orchestratorReturnCap(board) {
  return normalizeWorkflowBoardAutomation(board?.automation).orchestratorReturnCap;
}

/**
 * Returns to the orchestrator since the card's audit last passed: audit and release reworks plus board returns.
 * @param {object} card
 * @param {number} cap
 * @returns {number}
 */
export function orchestratorReturnCount(card, cap = 8) {
  let metadata = card?.metadata ?? {};
  let total = (Number(metadata.reworkCycles) || 0) + (Number(metadata.orchestratorReturns?.count) || 0);
  let credits = cap < 8 ? 0 : Number(metadata.reworkProgress?.credits) || 0;
  return Math.max(0, total - credits);
}

/**
 * @param {object|null} progress
 * @param {string|null} revision independently verified artifact revision
 * @returns {object} persisted revision history and progress credits
 */
export function recordReworkRevision(progress, revision) {
  let seen = Array.isArray(progress?.seen) ? [...progress.seen] : [];
  let credits = Number(progress?.credits) || 0;
  if (revision && !seen.includes(revision)) {
    if (seen.length && progress?.last) credits++;
    seen.push(revision);
  }
  return { seen, credits, last: revision || null };
}

/**
 * Whether a run is a turn of the project orchestrator (the orchestrate stage), the only stage that may ask a person.
 * @param {object|null|undefined} run
 * @returns {boolean}
 */
export function isOrchestratorRun(run) {
  return (run?.roleRouting?.stage ?? run?.routing?.stage ?? null) === 'orchestrate';
}

/**
 * Whether a run is an orchestrator turn that reads its card and decides on it. A diagnosis reads one failed run only: the
 * replies and results on the card wait for the turn after it.
 * @param {object|null|undefined} run
 * @returns {boolean}
 */
export function isDecidingTurn(run) {
  return isOrchestratorRun(run) && !run.diagnostic;
}

/**
 * The escalation detail of a return: the outcome plus the count against the cap and the orchestrator's choices.
 * @param {string} detail
 * @param {number} count
 * @param {number} cap
 * @returns {string}
 */
export function orchestratorReturnDetail(detail, count, cap) {
  return `${detail} Returned to the orchestrator (${count} of ${cap} returns before automatic retries stop): `
    + 'decide the next action (rework with corrections, another route or skill, consult a stronger model on a '
    + 'technical stall, the next stage, or reject); ask the owner only for a genuine owner decision.';
}

/**
 * The card metadata with an orchestrator turn due in place; outcomes of an earlier, not yet started turn stay.
 * @param {object} metadata
 * @param {string|null} outcome
 * @param {number} at
 * @returns {object}
 */
export function withOrchestratorTurn(metadata, outcome, at) {
  let prior = metadata?.orchestratorTurn;
  return {
    ...metadata,
    orchestratorTurn: {
      at: prior?.at ?? at,
      outcome: [...new Set([prior?.outcome, outcome].filter(Boolean))].join('\n') || null,
    },
  };
}

/**
 * The same minimal completion call in help, argument refusals and the orchestrator brief.
 * @param {string} cardId
 * @returns {{action: string, cardId: string, reason: string}}
 */
export function completionExample(cardId = 'card-id') {
  return {
    action: 'complete_card',
    cardId,
    reason: '<describe the verified result and any required delivery evidence>',
  };
}

export const GIT_MERGE_GUIDANCE = 'For an authorized pull request merge, the project orchestrator calls workflow_board with only '
  + 'action="commit_card", cardId, the current runId and gitMerge {number, head, base, auditCardId}. '
  + 'Use a positive PR number and distinct full lowercase 40-character SHAs for the PR head and current main base. '
  + 'The independent audit on this or a directly linked card must cover that head against current main with applicable checks. '
  + 'Reuse verified host tests for the reviewed execution or the recorded successful test operation on that commit. '
  + 'If this card needs a PR checkout, use gitPrepare {number, head, base} instead of gitMerge. '
  + 'It binds the existing clean linked PR branch read-only. Request a short execute stage to inspect that revision. '
  + 'Repeat gitPrepare to get the binding for an independent test witness. For external results add only its signed receipt '
  + 'to gitPrepare, then request independent audit. Do not sign for the witness or repeat completed suites. '
  + 'After a lost reply, submit the identical request to reconcile. A merge is separate from a close decision.';

// The run guard admits the close commands, and the board accepts them, only after a passed audit opened the decision.
function closeInstructions(card, { columnId, auditColumnId, isMain, armedDelivery }) {
  let pending = card.metadata?.commitDecisionPending;
  let call = '- Call `workflow_board` with only these fields (boardId optional). Correct rejected arguments in this turn.\n'
    + JSON.stringify(completionExample(card.id));
  if (pending?.resultOnly) {
    return [
      '- This independently reviewed report needs only `complete_card` with a reason. No Git, publish or transition request.',
      call,
    ];
  }
  if (pending && !armedDelivery) {
    return [
      '- after a passing audit, use `commit_review` and `commit_card` only when changes need committing;',
      '- verify any remaining acceptance criteria, including remote delivery only when required, before calling `complete_card` with a reason;',
      '- `complete_card` also closes a no-commit result;',
      '- if interrupted after committing, verify outstanding delivery evidence before retrying `complete_card` on this card. Do not repeat Git operations;',
      call,
    ];
  }
  if (isMain) return [];
  let closed = '- the close decision is not open in this turn: do not call `commit_review`, `commit_card` or `complete_card` to close the card;';
  if (armedDelivery) {
    let { publishColumnId, closeColumnId } = armedDelivery;
    let committed = card.metadata?.commitApproval?.committedSha;
    let entry = columnId === publishColumnId ? ''
      : `With the independent audit check, use gated \`transition\` from "${auditColumnId}" to "${publishColumnId}". `;
    return [
      !pending ? closed : committed
        ? '- Reuse the recorded commit. Do not repeat Git operations. Verify required delivery and record it with `complete_card`.'
        : '- Use `commit_review` and `commit_card` for the reviewed files before moving. Reuse a recorded commit. Verify required delivery, record it with `complete_card`, then finish by the board transitions below.',
      pending ? call : '',
      '- This board is armed. Reuse a current PASS on unchanged work. Read the recorded checks before requesting more work.',
      '- Do not ask the owner to repeat a recorded review. Resolve missing evidence with the responsible role. Never sign your own checks.',
      publishColumnId && closeColumnId
        ? `- ${entry}`
          + `Only after authorized delivery and clean diff and hygiene checks, transition from "${publishColumnId}" `
          + `to "${closeColumnId}". Stop on refusal. These transitions grant no Git or publication authority.`
        : '- Inspect the configured transitions and report any missing delivery route.',
    ];
  }
  return [
    closed,
    auditColumnId
      ? '- to finish the card, also without changes, request the audit stage. Its PASS opens the close decision in your next turn;' : '',
  ];
}

/**
 * Prompt block of an orchestrator turn on a card that rests outside the orchestrate column.
 * @param {object} card
 * @param {{columnId: string, auditColumnId: string|null, stageProtocol?: string,
 *   isMain?: boolean, armedDelivery?: {publishColumnId?: string, closeColumnId?: string}|null}} position
 * @returns {string}
 */
export function orchestratorPositionBlock(card, position) {
  let { columnId, auditColumnId, stageProtocol, isMain = false, armedDelivery } = position;
  let outcome = card.metadata?.orchestratorTurn?.outcome;
  return [
    '',
    '',
    `Card position: the card stays in column "${columnId}". The board moves no card on an outcome; you decide and move it.`,
    `For card commands that accept boardId, use cardId "${card.id}" and boardId "${card.boardId}".`,
    stageProtocol !== 'tool'
      ? '- start or redo execution: provide the full plan and request `NEXT_STAGE: execute`;' : '',
    '- Before repeating execution, identify new evidence and the concrete correction or changed route. Do not repeat a stalled plan. If the same blocker persists, consult or report the blocker and wait without naming a stage.',
    auditColumnId && stageProtocol !== 'tool'
      ? '- send it to the audit, or audit it again: request `NEXT_STAGE: audit`;' : '',
    stageProtocol !== 'tool'
      ? '- On a handoff, put `WORKFLOW_RESULT:` before the final standalone stage directive.' : '',
    ...closeInstructions(card, {
      columnId,
      armedDelivery,
      auditColumnId,
      isMain,
    }),
    '- discard it: `WORKFLOW_RESULT: rejected`.',
    outcome ? `Outcome to decide on:\n${outcome}` : '',
  ].filter(Boolean).join('\n');
}

/**
 * The reason recorded on a guarded return.
 * @param {string} cardId
 * @param {string} detail the outcome that would have returned the card once more
 * @param {number} returns
 * @param {number} cap
 * @returns {string}
 */
export function orchestratorBlockReason(cardId, detail, returns, cap) {
  return `${cardId} returned to the orchestrator ${returns} times without a passing audit (cap ${cap}); `
    + `automatic retries stopped until new input. Last outcome: ${detail}`;
}

/**
 * The retry delay of a transiently unreadable context after `attempts` earlier waits.
 * @param {number} attempts
 * @returns {number}
 */
export function contextRetryDelayMs(attempts, base = CONTEXT_RETRY_BASE_MS) {
  return Math.min(base * 2 ** Math.max(0, attempts), CONTEXT_RETRY_MAX_MS);
}
