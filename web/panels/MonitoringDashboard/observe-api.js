import { getJson, postJson } from '../../common/http.js';

const ENDPOINT = '/api/observe';

/**
 * @typedef {{
 *   source: string, id?: string, status?: string, stage?: string, detail?: string
 * }} ObserveEvidence
 * @typedef {{path?: string, revision?: string|null, text?: string, unavailable?: boolean}} ObserveReflection
 * @typedef {{costUsd: number|null, durationMs: number|null, review: string|null}} ObserveMetrics
 * @typedef {ObserveMetrics & {runCount: number}} ObserveComparison
 * @typedef {{
 *   id: string, projectId: string, cardId: string, runId: string, taskId: string,
 *   revision: number, classification: string, confidence: string,
 *   evidence: ObserveEvidence[], summary: string, reflection: ObserveReflection|null,
 *   metrics: ObserveMetrics, verified?: boolean
 * }} ObserveObservation
 * @typedef {{
 *   observationId: string, cardId: string, status: string,
 *   comparison: {baseline: ObserveComparison, outcome: ObserveComparison,
 *     delta: {costUsd: number|null, durationMs: number|null}}
 * }} ObserveOutcome
 * @typedef {{
 *   id: string, mode: 'observe'|'improve', projectIds: string[], signals: string[],
 *   status: string, expiresAt: number, remainingUsd: number|null, tasksCreated: number,
 *   maxTasks: number, costUsd: number, observations: ObserveObservation[]
 * }} ObserveSession
 * @typedef {{durationMs: number, costUsd: number, tasks: number}} ObserveLimits
 * @typedef {{
 *   ok: boolean, error?: string, session?: ObserveSession|null, limits?: ObserveLimits,
 *   observation?: ObserveObservation, outcomes?: ObserveOutcome[], cardId?: string
 * }} ObserveReply
 * @typedef {{
 *   mode: 'observe'|'improve', projectIds: string[], signals: string[],
 *   durationMs: number, costUsd: number, maxTasks: number
 * } | {
 *   sessionId: string, projectId?: string, cardId?: string, runId?: string,
 *   revision?: number, observationId?: string, confirmDefect?: boolean
 * }} ObserveInput
 */

/** @returns {Promise<ObserveReply>} */
export function readObserve() {
  return getJson(ENDPOINT, { timeoutMs: 10000 });
}

/**
 * @param {'session'|'inspect'|'stop'|'resume'|'improve'} action
 * @param {ObserveInput} input
 * @returns {Promise<ObserveReply>}
 */
export function writeObserve(action, input) {
  return postJson(ENDPOINT + '/' + action, input, { timeoutMs: 20000 });
}
