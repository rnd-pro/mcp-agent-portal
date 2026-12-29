import { openPreview } from '../../iso/design-preview.js';
import { getChat } from '../config-store.js';
import { lastWorkflowResult } from '../workflow-run-markers.js';

const OUTPUT_EXCERPT_LIMIT = 3500;

/**
 * @param {string|null} chatId
 * @param {{reason?: string}|null} [decision] reviewed delivery that supersedes a request for more work
 * @returns {string}
 */
export function answerExcerpt(chatId, decision = null) {
  if (!chatId) return '';
  try {
    let chat = getChat(chatId);
    let messages = Array.isArray(chat?.messages) ? chat.messages : [];
    let last = messages.filter(m => m?.role === 'agent' || m?.role === 'assistant').at(-1);
    let raw = String(last?.text ?? last?.content ?? '').trim();
    if (decision && lastWorkflowResult(raw) === 'needs_follow_up') raw = String(decision.reason ?? '').trim();
    if (!raw) return '';
    let cleaned = raw.replace(/\n*WORKFLOW_RESULT:\s*\S+[\s\S]*$/i, '').trim();
    if (!cleaned) return '';
    return cleaned.length > OUTPUT_EXCERPT_LIMIT
      ? `${cleaned.slice(0, OUTPUT_EXCERPT_LIMIT - 1).trimEnd()}…`
      : cleaned;
  } catch {
    return '';
  }
}

function commitShas(card) {
  let decision = card.metadata?.commitDecision;
  if (decision?.decision === 'committed') return decision.commits;
  return (card.metadata?.publication?.commits ?? []).slice(-1).map(entry => entry.sha);
}

/**
 * The finish message replaces the row's earlier answer: it names the commit, or the reason for none. The owner
 * answer and receipts stay on the card and are never folded into it.
 * @param {object} card
 * @param {string|null} failureNotice
 * @returns {{notification?: string, commitId?: string}}
 */
export function finishNotification(card, failureNotice) {
  let decision = card.metadata?.commitDecision;
  let shas = commitShas(card);
  let commitNote = decision?.decision === 'no_commit'
    ? `No commit: ${decision.reason}`
    : shas.length ? `Commit: ${shas.join(', ')}` : null;
  let preview = openPreview(card);
  let previewNote = preview ? `Preview: ${preview.link}` : null;
  let notes = [failureNotice, commitNote, previewNote].filter(Boolean);
  return {
    ...(notes.length ? { notification: notes.join(' ') } : {}),
    ...(decision?.decision === 'no_commit'
      ? { commitId: '' }
      : shas.length ? { commitId: shas.join(', ') } : {}),
  };
}

// A single card's progress by the stage it reached: 0 before execute, 40 in execute, 75 from audit on. The decision
// lane sits after those stages but says nothing about them, so a card held there keeps the percentage it showed.
/**
 * @param {Record<string, any>} board
 * @param {Record<string, any>} column
 * @returns {number|undefined}
 */
export function singleCardProgress(board, column) {
  if (column?.automation?.action === 'await_human') return undefined;
  let columns = board.columns ?? [];
  let position = columns.indexOf(column);
  let reached = action => {
    let at = columns.findIndex(item => item.automation?.action === action);
    return at !== -1 && position >= at;
  };
  if (reached('audit')) return 75;
  if (reached('execute')) return 40;
  return 0;
}

const STAGE_LIMIT = 120;
// Waits that end with the orchestrator's next turn: the card rests in its column until it decides.
export const ORCHESTRATOR_WAITS = new Set(['return', 'commit_decision']);

/**
 * @param {string} text
 * @returns {string}
 */
export function oneLine(text) {
  let line = String(text ?? '').split('\n')[0].trim();
  return line.length > STAGE_LIMIT ? `${line.slice(0, STAGE_LIMIT - 1).trimEnd()}…` : line;
}

/**
 * @param {Record<string, any>} card
 * @param {Record<string, any>|null} rejectedChild
 * @returns {string}
 */
export function failureDetailOf(card, rejectedChild) {
  return card.metadata?.escalation?.lastEscalation?.detail || (rejectedChild ? `delegated card ${rejectedChild.id} was rejected` : '');
}

/**
 * @param {Record<string, any>} card
 * @returns {string}
 */
export function commitOutput(card) {
  let decision = card.metadata?.commitDecision;
  if (decision?.decision === 'no_commit') return `; no commit: ${decision.reason}`;
  let shas = commitShas(card);
  if (!shas.length) return '';
  let publication = card.metadata.publication;
  let label = shas.length === 1 ? 'commit' : 'commits';
  let base = publication?.baseRef ? ` (base ${publication.baseRef})` : '';
  return `; ${label} ${shas.map(sha => sha.slice(0, 12)).join(', ')}${publication?.branch ? ' on ' + publication.branch : ''}${base}`;
}
