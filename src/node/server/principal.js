/**
 * Authenticated principal layer for the workflow board control plane.
 *
 * Identity is server-derived, never taken from a request payload. `derivePrincipal`
 * is the single chokepoint that turns a transport descriptor into a least-privilege
 * principal; the legacy free-text `actor` only survives as a derived audit label.
 *
 * @module server/principal
 */

/**
 * Capability slugs granted to principals. Enforcement (the gate engine) lands in
 * Phase 2 (S6); this module only defines and assigns them.
 */
export const CAP = {
  READ: 'board:read',
  WRITE_CARD: 'board:write-card',
  TRANSITION: 'board:transition',
  ORCHESTRATE: 'board:orchestrate',
  CONTROL: 'board:control',
  DEFINE: 'board:define',
  AUTHOR: 'board:author',
  AUDIT: 'board:audit',
  DAEMON: 'board:daemon',
  // Activating a staged Portal release restarts the runtime every agent runs in: a person's decision only.
  // The one exception holds no capability: MAIN's update right (main-rights/update-right.js).
  RUNTIME_ACTIVATE: 'runtime:activate',
  // Approving, deferring, rejecting or reopening an improvement proposal: a person's decision only.
  PROPOSAL_DECIDE: 'proposal:decide',
};

const HUMAN_CAPABILITIES = [
  CAP.READ,
  CAP.WRITE_CARD,
  CAP.TRANSITION,
  CAP.ORCHESTRATE,
  CAP.CONTROL,
  CAP.DEFINE,
  CAP.AUTHOR,
  CAP.AUDIT,
  CAP.RUNTIME_ACTIVATE,
  CAP.PROPOSAL_DECIDE,
];

const AGENT_CAPABILITIES = [
  CAP.READ,
  CAP.WRITE_CARD,
  CAP.TRANSITION,
  CAP.ORCHESTRATE,
  CAP.CONTROL,
];

function normalizeTransport(transport = {}) {
  return transport && typeof transport === 'object' ? transport : {};
}

function textOrNull(value) {
  if (value === undefined || value === null) return null;
  let text = String(value).trim();
  return text.length > 0 ? text : null;
}

/**
 * Read-only floor for unauthenticated callers. Fail-closed: no write, transition,
 * author, or audit capability.
 * @param {object} transport
 */
export function anonymousPrincipal(transport = {}) {
  return {
    kind: 'anonymous',
    id: 'anonymous',
    capabilities: [CAP.READ],
    label: 'anonymous',
    transport: normalizeTransport(transport),
  };
}

/**
 * Unverified local MCP client (e.g. the operator's IDE connection, with no per-task
 * secret). Under the same-uid trust model a local loopback HTTP request already maps to
 * a FULL human principal, so a local MCP client granted READ + WRITE_CARD is strictly
 * LESS privileged than what the same operator already has via the UI — it can submit and
 * edit work items (drop an idea into the board), but it cannot transition, orchestrate,
 * control, author policy, or sign audits. Identity stays server-derived (a fixed id,
 * never a payload value), so this grants intake without enabling identity laundering.
 * @param {object} transport
 */
export function mcpClientPrincipal(transport = {}) {
  return {
    kind: 'mcp',
    id: 'mcp-client',
    capabilities: [CAP.READ, CAP.WRITE_CARD],
    label: 'mcp-client',
    transport: normalizeTransport(transport),
  };
}

/**
 * Privileged bootstrap identity under the accepted same-uid trust model. Separated
 * duty (splitting AUTHOR/AUDIT out) is a later slice.
 * @param {{ id?: string, label?: string, transport?: object }} input
 */
export function humanPrincipal({ id, label, transport } = {}) {
  return {
    kind: 'human',
    id: textOrNull(id) ?? 'human',
    capabilities: [...HUMAN_CAPABILITIES],
    label: textOrNull(label) ?? 'human',
    transport: normalizeTransport(transport),
  };
}

/**
 * Agent identity. Agents execute work; they cannot author boards/policy (no DEFINE,
 * no AUTHOR) or sign audits (no AUDIT). `slug` is server-assigned, never payload text.
 * @param {{ slug: string, label?: string, transport?: object }} input
 */
export function agentPrincipal({ slug, label, transport } = {}) {
  let id = textOrNull(slug) ?? 'anonymous';
  return {
    kind: 'agent',
    id,
    capabilities: [...AGENT_CAPABILITIES],
    label: textOrNull(label) ?? `mcp:${id}`,
    transport: normalizeTransport(transport),
  };
}

/**
 * Board self-driven automation identity. Schedule-driven slot/step bookkeeping only —
 * no arbitrary transition or grant rights.
 * @param {object} transport
 */
export function daemonPrincipal(transport = {}) {
  return {
    kind: 'daemon',
    id: 'daemon',
    capabilities: [CAP.DAEMON],
    label: 'daemon',
    transport: normalizeTransport({ channel: 'daemon', ...normalizeTransport(transport) }),
  };
}

/**
 * Single chokepoint that derives a principal from a transport descriptor. Identity
 * is decided here from server-verified provenance only — body-supplied `actor`,
 * `agent_slug`, or any payload identity is ignored entirely.
 *
 * @param {{ channel?: string, human?: boolean, id?: string, label?: string, verifiedSlug?: string }} transport
 * @returns {{ kind: string, id: string, capabilities: string[], label: string, transport: object }}
 */
export function derivePrincipal(transport = {}) {
  let normalized = normalizeTransport(transport);
  let channel = textOrNull(normalized.channel);

  if (channel === 'http-session' && normalized.human === true) {
    return humanPrincipal({ id: normalized.id, label: normalized.label, transport: normalized });
  }
  if (channel === 'loopback') {
    return humanPrincipal({
      id: normalized.id ?? 'local-human',
      label: textOrNull(normalized.label) ?? 'local-human',
      transport: normalized,
    });
  }
  if (channel === 'mcp') {
    let verifiedSlug = textOrNull(normalized.verifiedSlug);
    if (verifiedSlug) {
      return agentPrincipal({ slug: verifiedSlug, label: normalized.label, transport: normalized });
    }
    // No server-verified slug → the local intake floor: a local MCP client may read and submit/edit
    // work items, but not drive (transition/orchestrate/control) or author (define/author/audit) the
    // board. Strictly less than the loopback-human rights the same local operator already holds.
    return mcpClientPrincipal(normalized);
  }
  if (channel === 'daemon') {
    return daemonPrincipal(normalized);
  }
  return anonymousPrincipal(normalized);
}

/**
 * Frozen intent → capability map (S6). Every mutating board intent declares the single
 * capability that authorizes it. Two of those — DEFINE and AUTHOR — are policy-authorship
 * capabilities: a principal that lacks them does not get a hard block, it gets
 * `pendingApproval` (inv 8: a policy edit by a non-author defaults to approval, not denial).
 * An intent type absent from this map fails closed.
 */
export const INTENT_CAPABILITY = {
  read: CAP.READ,
  'card.write': CAP.WRITE_CARD,
  'card.comment': CAP.WRITE_CARD,
  'card.transition': CAP.TRANSITION,
  'card.orchestrate': CAP.ORCHESTRATE,
  'card.control': CAP.CONTROL,
  'card.answer': CAP.CONTROL,
  'checks.write.floor': CAP.AUDIT,
  'checks.write.basic': CAP.WRITE_CARD,
  'policy.define': CAP.DEFINE,
  'policy.author': CAP.AUTHOR,
  'board.control': CAP.CONTROL,
  'daemon.bookkeeping': CAP.DAEMON,
  'runtime.activate': CAP.RUNTIME_ACTIVATE,
  'proposal.record': CAP.WRITE_CARD,
  'proposal.decide': CAP.PROPOSAL_DECIDE,
};

// Policy-authorship capabilities: absence yields pendingApproval, not a hard block.
const POLICY_AUTHORSHIP_CAPABILITIES = new Set([CAP.DEFINE, CAP.AUTHOR]);

/**
 * Frozen mutation-policy entrypoint and single gate engine (S6). Maps `intent.type` to its
 * required capability and decides the verdict purely from `principal.capabilities`:
 *   - holds the capability        → `{ ok: true, verdict: 'accepted' }`
 *   - lacks an operational cap     → `{ ok: false, verdict: 'blocked', reason, capability }`
 *   - lacks a policy-authorship cap (DEFINE/AUTHOR) → `{ ok: false, verdict: 'pendingApproval', reason, capability }`
 *   - unknown intent type          → fail closed `{ ok: false, verdict: 'blocked', reason: 'unknown intent', capability: null }`
 *
 * Identity is read ONLY from `principal`; `intent` and `context` never supply or override it.
 *
 * @param {{ type: string, boardId?: string, cardId?: string, fromColumnId?: string, toColumnId?: string, capability?: string }} intent
 * @param {{ kind: string, id: string, capabilities: string[], label: string, transport: object }} principal
 * @param {{ board?: object, card?: object, now?: number }} [context]
 * @returns {{ ok: boolean, verdict: 'accepted'|'blocked'|'pendingApproval'|'rolledBack', reason?: string, capability?: string }}
 */
export function evaluateIntent(intent, principal, context) {
  void context;
  let type = textOrNull(intent?.type);
  let required = type ? INTENT_CAPABILITY[type] : undefined;
  if (!required) {
    return { ok: false, verdict: 'blocked', reason: 'unknown intent', capability: null };
  }
  let held = Array.isArray(principal?.capabilities) ? principal.capabilities : [];
  if (held.includes(required)) {
    return { ok: true, verdict: 'accepted' };
  }
  let verdict = POLICY_AUTHORSHIP_CAPABILITIES.has(required) ? 'pendingApproval' : 'blocked';
  return {
    ok: false,
    verdict,
    reason: `Principal "${principal?.label ?? 'unknown'}" lacks capability ${required} for intent ${type}.`,
    capability: required,
  };
}

/**
 * Who asked for a state change. Derived from server-verified provenance only (a task secret, a tool credential,
 * the owner's page headers); payload fields never decide it.
 */
export const CALLER_TYPE = {
  OWNER_PAGE: 'owner_page',
  AGENT_RUN: 'agent_run',
  LOCAL_TOOL: 'local_tool',
  UNIDENTIFIED: 'unidentified',
};

function unidentifiedCaller() {
  return { type: CALLER_TYPE.UNIDENTIFIED, name: 'unidentified', taskId: null, runId: null, main: false };
}

/**
 * Classify a request's caller. An uncertain match is unidentified: a presented task secret that does not resolve
 * stays unidentified even when page headers are also present.
 *
 * @param {object} input
 * @param {boolean} [input.secretPresented] a task secret header was sent
 * @param {{slug: string, taskId?: string|null, runId?: string|null}|null} [input.binding] resolved secret binding
 * @param {{name: string}|null} [input.localTool] verified named local tool credential
 * @param {boolean} [input.ownPage] the request carries the owner's page provenance
 * @param {(binding: object) => boolean} [input.isMainTask] true when the binding is MAIN's own live orchestrator turn
 * @returns {{type: string, name: string, taskId: string|null, runId: string|null, main: boolean}}
 */
export function classifyCaller({
  secretPresented = false,
  binding = null,
  localTool = null,
  toolPresented = false,
  ownPage = false,
  isMainTask = () => false,
} = {}) {
  if (secretPresented) {
    if (!binding?.slug) return unidentifiedCaller();
    return {
      type: CALLER_TYPE.AGENT_RUN,
      name: binding.slug,
      taskId: binding.taskId ?? null,
      runId: binding.runId ?? null,
      main: Boolean(isMainTask(binding)),
    };
  }
  if (localTool?.name) {
    return { type: CALLER_TYPE.LOCAL_TOOL, name: localTool.name, taskId: null, runId: null, main: false };
  }
  if (toolPresented) return unidentifiedCaller();
  if (ownPage) {
    return { type: CALLER_TYPE.OWNER_PAGE, name: 'owner', taskId: null, runId: null, main: false };
  }
  return unidentifiedCaller();
}

/**
 * Actions an identified agent run may not perform. The ones that end or suspend the running tasks of every project
 * are open to MAIN's own live orchestrator turn only.
 * Unlisted actions are not limited by caller type.
 */
const AGENT_RUN_REFUSALS = {
  'process.stop': () => true,
  'process.restart': caller => !caller.main,
  'process.replace': () => true,
  'process.agent_pool': caller => !caller.main,
  'continuity.drain': caller => !caller.main,
  'continuity.release': caller => !caller.main,
  'settings.limits': () => true,
  'state.reset': () => true,
};

/**
 * Actions only the owner's own page may perform: a person decides them in the app window. Every other caller is
 * refused, an unidentified one included.
 */
const OWNER_PAGE_ACTIONS = Object.freeze({
  'interface.theme': 'approve, revoke, start or end an interface theme',
});

const REFUSAL_PHRASES = Object.freeze({
  'process.stop': 'stop the Portal backend',
  'process.restart': 'restart the Portal backend',
  'process.replace': 'prepare or replace the Portal app',
  'process.agent_pool': 'replace or remove the server that runs the tasks',
  'continuity.drain': 'suspend the running tasks of every project',
  'continuity.release': 'lift a drain of the runtime',
  'settings.limits': 'change settings that decide its own limits',
  'state.reset': 'reset Portal state',
});

/**
 * @param {{type: string, name: string, main: boolean}} caller
 * @param {string} action
 * @returns {string|null} refusal reason, null when allowed
 */
export function callerRefusal(caller, action) {
  if (Object.hasOwn(OWNER_PAGE_ACTIONS, action) && caller?.type !== CALLER_TYPE.OWNER_PAGE) {
    return `Caller "${caller?.name ?? 'unidentified'}" is refused: only the owner's Portal page may ${OWNER_PAGE_ACTIONS[action]}.`;
  }
  if (caller?.type !== CALLER_TYPE.AGENT_RUN) return null;
  let refuses = AGENT_RUN_REFUSALS[action];
  if (!refuses || !refuses(caller)) return null;
  return `Agent run "${caller.name}" is refused: it cannot ${REFUSAL_PHRASES[action]}.`;
}
