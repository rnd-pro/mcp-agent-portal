import { randomUUID } from 'node:crypto';

import { appendJournalEvent } from '../orchestration/orchestration-journal.js';
import { hasPageHeaders, isApprovedNetworkRequest, localPageRefusal, pageSameOriginRefusal } from './network-auth.js';
import { resolveRequestCaller } from './agent-identity-resolver.js';
import { CALLER_TYPE, callerRefusal } from './principal.js';
import { guardedToolNamed } from './caller-actions.js';
import { json } from './routes/http.js';

const CALLER_EVENT_TYPE = 'caller.action';

const CALLER_RESULT_STATUS = {
  refused: 'blocked',
  failed: 'failed',
};

/**
 * The owner's own page: a browser page-request with same-origin or trusted-origin provenance, from this machine or
 * from a network browser whose session the server approved.
 * @param {import('node:http').IncomingMessage} req
 * @returns {boolean}
 */
export function localOwnerPage(req) {
  if (!req?.headers || !hasPageHeaders(req)) return false;
  if (localPageRefusal(req) === null) return true;
  return isApprovedNetworkRequest(req) && pageSameOriginRefusal(req) === null;
}

/**
 * Journal one caller decision in the existing orchestration journal. Holds only caller type, name, task and run
 * ids, the action, its target and the result; never the secret or the request body.
 *
 * @param {object} stateGraph
 * @param {object} input
 * @param {{type: string, name: string, taskId: string|null, runId: string|null, main: boolean}} input.caller
 * @param {string} input.action
 * @param {string} input.target
 * @param {'accepted'|'refused'|'failed'} input.result
 * @param {string|null} input.reason
 * @returns {{event: object, created: boolean}}
 */
export function recordCallerAction(stateGraph, { caller, action, target, result, reason }) {
  let at = Date.now();
  return appendJournalEvent(stateGraph, {
    id: `caller-${randomUUID()}`,
    eventType: CALLER_EVENT_TYPE,
    boardId: null,
    cardId: null,
    reason: `${action} ${result}`,
    status: CALLER_RESULT_STATUS[result] ?? 'accepted',
    records: [{
      type: 'caller-action',
      caller: {
        type: caller.type,
        name: caller.name,
        taskId: caller.taskId,
        runId: caller.runId,
      },
      action,
      target,
      result,
      reason,
    }],
    at,
    actor: caller.type,
  }, 'caller-audit', { durable: true });
}

/**
 * Journal the refusal of a chat run request the transport gate answers 403 before the route runs. Only an identified
 * agent run is recorded, so an owner page refused by the gate adds no row.
 * @param {object} stateGraph
 * @param {object} req
 * @param {object} [deps] caller resolution overrides (tests)
 * @returns {object|null} the refused agent caller, null when none was recorded
 */
export function journalChatRunGate(stateGraph, req, deps = {}) {
  let caller = resolveRequestCaller(req, { ownPage: localOwnerPage, ...deps });
  if (caller.type !== CALLER_TYPE.AGENT_RUN) return null;
  journalOrLog(stateGraph, { caller, action: 'chat.run', target: 'chat.run', result: 'refused', reason: 'HTTP 403' });
  return caller;
}

function outcomeOf(res) {
  let status = res.statusCode ?? 200;
  if (status >= 400) return { result: status === 403 ? 'refused' : 'failed', reason: `HTTP ${status}` };
  if (res.callerVerdict) return { result: 'refused', reason: res.callerVerdict };
  if (res.callerFailed) return { result: 'failed', reason: 'tool_error' };
  return { result: 'accepted', reason: null };
}

export function journalOrLog(stateGraph, input) {
  try {
    recordCallerAction(stateGraph, input);
  } catch (err) {
    console.error(`[CallerAudit] could not journal ${input.action} on ${input.target}: ${err.message}`);
  }
}

/**
 * Run a route handler under the caller rules of one action and journal exactly one row from its final outcome.
 * An identified caller the action refuses is answered 403 and the handler does not run. Otherwise the handler
 * runs and the row records the response: a status of 400 or more is failed (403 refused), a verdict marked with
 * markVerdict is refused with its reason code, anything else accepted. A
 * handler that throws is recorded as failed and rethrown. Only the caller type, name, ids, action, target, result
 * and a status-code reason are journaled.
 *
 * @param {object} input
 * @param {object} input.stateGraph
 * @param {import('node:http').IncomingMessage} input.req
 * @param {import('node:http').ServerResponse} input.res
 * @param {string} input.action
 * @param {string} input.target
 * @param {object} [input.deps] forwarded to resolveRequestCaller
 * @param {() => unknown} work the route handler, awaited
 * @returns {Promise<void>}
 */
export async function runCallerAction({ stateGraph, req, res, action, target, deps = {} }, work) {
  let caller = resolveRequestCaller(req, { ownPage: localOwnerPage, ...deps });
  let refusal = callerRefusal(caller, action);
  if (refusal) {
    journalOrLog(stateGraph, { caller, action, target, result: 'refused', reason: refusal });
    json(res, { error: refusal }, 403);
    return;
  }
  try {
    await work();
  } catch (err) {
    journalOrLog(stateGraph, { caller, action, target, result: 'failed', reason: 'exception' });
    throw err;
  }
  journalOrLog(stateGraph, { caller, action, target, ...outcomeOf(res) });
}

/**
 * Guard one tool call that changes limit or settings state: a refused caller never reaches the tool, and every
 * request leaves exactly one row. A tool answer flagged as an error is journaled as failed, not accepted.
 * @param {object} input
 * @param {object} input.stateGraph
 * @param {object} input.caller
 * @param {string} input.action
 * @param {string} input.target
 * @param {() => Promise<any>} work the tool call, awaited only when the caller may act
 * @returns {Promise<{refusal: string|null, result: any}>}
 */
export async function guardToolCall({ stateGraph, caller, action, target }, work) {
  let refusal = callerRefusal(caller, action);
  if (refusal) {
    journalOrLog(stateGraph, { caller, action, target, result: 'refused', reason: refusal });
    return { refusal, result: null };
  }
  let result;
  try {
    result = await work();
  } catch (err) {
    journalOrLog(stateGraph, { caller, action, target, result: 'failed', reason: 'exception' });
    throw err;
  }
  let failed = result?.isError === true;
  journalOrLog(stateGraph, { caller, action, target, result: failed ? 'failed' : 'accepted', reason: failed ? 'tool_error' : null });
  return { refusal: null, result };
}

/**
 * Journal the refusal of a group tool that the MCP path turns away as internal, for every caller.
 * @param {object} stateGraph
 * @param {object|null|undefined} caller
 * @param {string} toolName
 * @returns {void}
 */
export function journalInternalToolRefusal(stateGraph, caller, toolName) {
  let guarded = guardedToolNamed(toolName);
  if (!guarded) return;
  journalOrLog(stateGraph, {
    caller: caller ?? { type: 'unidentified', name: 'unidentified', taskId: null, runId: null },
    action: guarded.action,
    target: guarded.target,
    result: 'refused',
    reason: 'internal_tool',
  });
}

/**
 * Wrap the handlers listed in a route action table with runCallerAction. Routes without an entry are returned as is.
 *
 * @param {Record<string, (req: any, res: any) => unknown>} routes
 * @param {Record<string, {action: string, target: string}>} actions keyed by the route key
 * @param {() => object} stateGraphOf
 * @returns {Record<string, (req: any, res: any) => Promise<void>>}
 */
export function withCallerAudit(routes, actions, stateGraphOf) {
  return Object.fromEntries(Object.entries(routes).map(([key, handler]) => {
    let spec = actions[key];
    if (!spec) return [key, handler];
    return [key, (req, res) => runCallerAction({
      stateGraph: stateGraphOf(),
      req,
      res,
      action: spec.action,
      target: spec.target,
    }, () => handler(req, res))];
  }));
}
