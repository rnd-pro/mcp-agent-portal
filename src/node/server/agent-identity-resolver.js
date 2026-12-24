/**
 * Server-verified agent identity for MCP callers.
 *
 * The agent-pool runner mints a per-task secret at spawn and binds it to the
 * server-assigned slug in a shared on-disk map (see task-secret-store.js, the
 * sole owner of the hash format and store location). The spawned agent carries
 * the plaintext secret to this portal as the `X-Agent-Portal-Task-Secret`
 * request header. This module resolves that secret back to the verified slug so
 * the principal layer can mint a real `agentPrincipal` instead of the anonymous
 * read-only floor.
 *
 * Identity is server-derived only: a body/client-supplied `agent_slug` or
 * `actor` is never consulted here. Resolution is fail-closed — an absent,
 * empty, unknown, expired, or otherwise unresolvable secret yields null (the
 * caller then falls back to least privilege). The plaintext secret is never
 * logged or placed in any returned value.
 *
 * Reuse note: the parent already imports from the agent-pool-mcp package
 * (adapters, settings routes), so this binds the same TaskSecretStore that the
 * runner wrote rather than reimplementing the hash/path. Single source of truth.
 *
 * @module server/agent-identity-resolver
 */

import { getTaskSecretStore } from '../../../packages/agent-pool-mcp/src/runner/task-secret-store.js';
import { classifyCaller } from './principal.js';
import { localToolCaller, TOOL_TOKEN_HEADER } from './local-tool-token.js';

export const TASK_SECRET_HEADER = 'x-agent-portal-task-secret';

// Short positive cache to avoid a file read per tool call. The TTL is far below
// the secret's own lifetime (24h in task-secret-store.js), so a cached binding
// can never outlive the secret it stands for. Misses are never cached: an
// invalid secret pays a fresh lookup every time, so a later valid mint is seen.
const CACHE_TTL_MS = 5000;
const cache = new Map();

/**
 * Resolve a presented per-task secret to its server-verified binding: the slug and the Agent Pool task it
 * was minted for (the Portal looks up the task's route from it).
 *
 * @param {string} taskSecret - Plaintext secret from the request header.
 * @param {object} [opts]
 * @param {object} [opts.store] - TaskSecretStore override (tests).
 * @param {() => number} [opts.now] - Clock override (tests).
 * @param {boolean} [opts.fresh] - Read the store now: no cached positive binding, so a revoked or expired secret is
 *   refused on the very next call (used per tools/call on a WebSocket).
 * @returns {{slug: string, taskId: string|null, scope: object|null}|null} null when unresolvable; `scope` is the
 *   task's resolved access scope when the task was started with one.
 */
export function resolveVerifiedBinding(taskSecret, opts = {}) {
  if (!taskSecret || typeof taskSecret !== 'string') return null;

  let now = opts.now || (() => Date.now());

  let cached = !opts.store && !opts.fresh;
  if (cached) {
    let hit = cache.get(taskSecret);
    if (hit && hit.expiresAt > now()) return hit.binding;
    if (hit) cache.delete(taskSecret);
  }

  let binding = null;
  try {
    let store = opts.store || getTaskSecretStore();
    let entry = store.resolve(taskSecret);
    binding = entry?.serverAssignedSlug ? {
      slug: entry.serverAssignedSlug,
      taskId: entry.taskId ?? null,
      scope: entry.scope ?? null,
    } : null;
  } catch {
    // Unreadable store, parse error, or any lookup failure → least privilege.
    return null;
  }

  if (cached && binding) {
    cache.set(taskSecret, {
      binding,
      expiresAt: now() + CACHE_TTL_MS,
    });
  }
  return binding;
}

/**
 * Resolve a presented per-task secret to its server-verified slug.
 *
 * @param {string} taskSecret
 * @param {object} [opts] see resolveVerifiedBinding
 * @returns {string|null} The server-assigned slug, or null when unresolvable.
 */
export function resolveVerifiedSlug(taskSecret, opts = {}) {
  return resolveVerifiedBinding(taskSecret, opts)?.slug ?? null;
}

/** Clear the positive-resolution cache (tests only). */
export function _resetVerifiedSlugCache() {
  cache.clear();
}

let verifiedRunLookup = () => null;

/**
 * Wire the live-run lookup of the workflow board: verified task id to {runId, cardId, main}, or null.
 * `main` is MAIN's own orchestrator turn only: a card of MAIN can also hold other runs.
 * @param {(taskId: string) => {runId: string, cardId: string, main: boolean}|null} lookup
 */
export function setVerifiedRunLookup(lookup) {
  verifiedRunLookup = lookup;
}

/**
 * Limits of the live run of a verified task: the card's own approval mode and resource group, the same limits the
 * board applies to the children of that card. Null when the task has no live run on a card.
 * @param {string|null|undefined} taskId
 * @returns {{approvalMode: string|null, resourceGroup: string|null}|null}
 */
export function verifiedRunLimitsOf(taskId) {
  return verifiedRunOf(taskId)?.limits ?? null;
}

function verifiedRunOf(taskId) {
  if (!taskId) return null;
  try {
    return verifiedRunLookup(taskId) ?? null;
  } catch {
    // A failed run lookup counts as no live run: the caller keeps agent rights without MAIN.
    return null;
  }
}

/**
 * Caller of a per-task secret. An unresolvable secret is unidentified; a resolved one is an agent run whose MAIN
 * status comes from its live run, MAIN's own orchestrator turn, never from the role name.
 *
 * @param {string|undefined|null} secret plaintext secret, absent when undefined or null
 * @param {object} [deps]
 * @param {boolean} [deps.ownPage] owner page provenance, used only when no secret is presented
 * @param {object} [deps.store] TaskSecretStore override (tests)
 * @param {() => number} [deps.now] clock override (tests)
 * @returns {ReturnType<typeof classifyCaller>}
 */
export function callerFromTaskSecret(secret, deps = {}) {
  let secretPresented = secret !== undefined && secret !== null;
  let binding = secretPresented
    ? resolveVerifiedBinding(String(secret), { store: deps.store, now: deps.now, fresh: deps.fresh })
    : null;
  let run = binding ? verifiedRunOf(binding.taskId) : null;
  return classifyCaller({
    secretPresented,
    binding: binding ? { ...binding, runId: run?.runId ?? null } : null,
    localTool: deps.localTool ?? null,
    toolPresented: Boolean(deps.toolPresented),
    ownPage: Boolean(deps.ownPage),
    isMainTask: () => run?.main === true,
  });
}

/**
 * Caller of an HTTP request. Reads only the task-secret header and the page-provenance check the caller supplies;
 * body, client info and user agent are never consulted.
 *
 * @param {import('node:http').IncomingMessage} req
 * @param {object} [deps] see callerFromTaskSecret; `ownPage` is a predicate on the request here
 * @returns {ReturnType<typeof classifyCaller>}
 */
export function resolveRequestCaller(req, deps = {}) {
  let header = req?.headers?.[TASK_SECRET_HEADER];
  let toolHeader = req?.headers?.[TOOL_TOKEN_HEADER];
  let localTool = header === undefined && toolHeader !== undefined
    ? localToolCaller(toolHeader, deps.toolTokenDir)
    : null;
  return callerFromTaskSecret(header, {
    ...deps,
    localTool,
    toolPresented: toolHeader !== undefined && localTool === null,
    ownPage: Boolean(deps.ownPage?.(req)),
  });
}

/**
 * Tool-call context of a presented per-task secret, shared by every MCP transport: the verified slug, task id and
 * scope, and the caller. The WebSocket path passes fresh: true so that a revoked or expired secret, or a run that
 * has ended, is seen on the next call. `freshCaller` reads both again.
 * @param {string|undefined|null} taskSecret plaintext secret, absent when no header was presented
 * @param {object} [deps] see callerFromTaskSecret; fresh bypasses the positive cache
 * @returns {{verifiedSlug?: string, verifiedTaskId?: string, verifiedScope?: object, caller: ReturnType<typeof classifyCaller>, freshCaller: () => ReturnType<typeof classifyCaller>}}
 */
export function verifiedToolContext(taskSecret, deps = {}) {
  let binding = resolveVerifiedBinding(taskSecret, { fresh: deps.fresh });
  return {
    verifiedSlug: binding?.slug || undefined,
    verifiedTaskId: binding?.taskId || undefined,
    verifiedScope: binding?.scope || undefined,
    caller: callerFromTaskSecret(taskSecret, deps),
    freshCaller: () => callerFromTaskSecret(taskSecret, { ...deps, fresh: true }),
  };
}

/**
 * The verified context of an HTTP request or a socket upgrade, with the same fields as a tool call.
 * @param {import('node:http').IncomingMessage} req
 * @param {object} [deps] see resolveRequestCaller
 * @returns {ReturnType<typeof verifiedToolContext>}
 */
export function verifiedRequestContext(req, deps = {}) {
  let freshCaller = () => resolveRequestCaller(req, { ...deps, fresh: true });
  return {
    ...verifiedToolContext(req?.headers?.[TASK_SECRET_HEADER], { fresh: true }),
    caller: freshCaller(),
    freshCaller,
  };
}
