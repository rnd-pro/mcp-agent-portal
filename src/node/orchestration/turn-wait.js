import { boundedAnswer, sentence } from '../run-answer-turns.js';

const WAIT_LINE = /^[ \t]*WAIT_FOR[ \t]*:[ \t]*(.*)$/gm;
const REASON_LIMIT = 500;

export const TECHNICAL_WAIT_RULE = 'Route technical checks to an authorized project executor or tool. '
  + 'For browser verification respect guard refusals and return the evidence or failure to this card. '
  + 'Use a project child for new work. For an existing operation use WAIT_FOR: <task or run id> | '
  + '<check needed and why> before WORKFLOW_RESULT: completed. Name one task delegated by this turn '
  + 'or one active upstream run. Never name your own card, run or task. Never invent a pending check, '
  + 'ask the owner to run routine tests or assume approval. Ask only for a real owner decision.';

/**
 * @param {string} answer
 * @param {object} run
 * @param {object} options
 * @returns {object|null}
 */
export function declaredWait(answer, run, { cardTarget, operationTarget, at }) {
  let lines = [...answer.matchAll(WAIT_LINE)];
  if (!lines.length) return null;
  let line = lines[0][1];
  let split = line.indexOf('|');
  let reason = boundedAnswer(line.slice(split + 1).trim(), REASON_LIMIT);
  let names = line.slice(0, split).split(',').map(id => id.trim());
  let wait = { runId: run.id, at, reason, waitingFor: [], rejected: [] };
  if (lines.length !== 1 || split < 1 || !reason || names.includes('')) {
    wait.rejected.push('Invalid WAIT_FOR. Name the real target and a reason on one line.');
    return wait;
  }
  if (names.some(id => /[\\/\s]/.test(id))) {
    wait.rejected.push('Invalid WAIT_FOR target list. Use only board or operation IDs.');
    return wait;
  }
  let own = new Set([run.id, run.cardId, ...(run.taskIds ?? [])]);
  for (let id of new Set(names)) {
    if (own.has(id)) {
      wait.self = true;
      wait.rejected.push(`Self dependency refused. This turn cannot wait for ${id}.`);
      continue;
    }
    let target = cardTarget(id);
    if (target?.ok) {
      wait.waitingFor.push(id);
      continue;
    }
    let operation = !target && operationTarget(id);
    if (operation?.kind && names.length > 1) {
      wait.rejected.push(`This turn cannot wait for ${id} together with other targets. Name one task or run alone in WAIT_FOR.`);
    } else if (operation?.kind) {
      wait.operation = operation;
      wait.waitingFor.push(id);
    } else {
      let why = target?.reason ?? operation?.reason ?? `${id} is not a card, an eligible run or a delegated task.`;
      wait.rejected.push(`This turn cannot wait for ${id}. ${why}`);
    }
  }
  return wait;
}

/**
 * @param {object} input
 * @returns {object}
 */
export function missingDecision({ waiting, main, answer }) {
  let actor = main ? 'MAIN' : 'Project orchestrator';
  let nextAction = main
    ? 'Route the check or work to an authorized project child or link a real prerequisite.'
    : 'Request the next authorized stage or link a real prerequisite.';
  let message = waiting?.rejected.join(' ') || 'No stage decision or actionable wait.';
  let detail = waiting?.reason || answer?.match(/^ESCALATION_DETAIL:[ \t]*(.+)$/m)?.[1];
  let reason = detail ? `${message} Reason: ${sentence(boundedAnswer(detail, REASON_LIMIT))}` : message;
  return {
    code: waiting?.self ? 'invalid_self_wait' : waiting ? 'invalid_wait' : 'missing_decision',
    actor,
    nextAction,
    wakeOn: 'new input or authorized restart',
    detail: `${actor}: ${reason} ${nextAction} Resume on new input or authorized restart.`,
  };
}
