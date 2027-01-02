// Inspector facts of one card, derived from its own records (runs, events, metadata) and the board's
// cards: usage of the card and of its whole tree without double counting, time, attempts, rework,
// first-pass acceptance, owner interventions, routing decisions and the execution tree. Pure and shared
// by the server and the web inspector; every value is measured, none is enforced.
import { openPreview } from './design-preview.js';
import { isRecoveryRecord } from './workflow-board.js';

const ORCHESTRATION_STAGES = new Set([
  'classify',
  'scope',
  'orchestrate',
]);
const REVIEW_STAGES = new Set([
  'audit',
]);
const READ_ONLY_CHECK_STATES = {
  true: 'changed',
  false: 'unchanged',
};
const ROUTE_CHECK_ACTIONS = {
  stop: 'stopped, unauthorized',
  alert: 'allowed deviation, alert',
  fail: 'allowed deviation, failed',
};
const RUNNING_STATUSES = new Set([
  'requested',
  'running',
  'recovering',
]);
const COMPLETED_RUN_STATUSES = new Set([
  'completed',
  'error',
  'failed',
  'cancelled',
  'stopped',
  'lost',
]);

function asArray(value) {
  return Array.isArray(value) ? value : [];
}

function finiteOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  let number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function text(value) {
  return String(value ?? '').trim();
}

function rawRun(run) {
  return run?.raw && typeof run.raw === 'object' ? { ...run.raw, ...run } : run ?? {};
}

function recordReview(state, entry) {
  if (!state.firstReviewSeen) {
    state.firstPassAccepted = { pass: true, fail: false }[entry.verdict] ?? null;
    state.firstReviewSeen = true;
  }
  state.failedArtifact = entry.verdict === 'fail' ? entry.artifact ?? null : null;
  state.requestedExecute = false;
}

function reviewWorkMetrics(card) {
  let entries = asArray(card.workReviewFacts).slice().sort((a, b) => a.at - b.at);
  let state = {
    firstPassAccepted: null,
    firstReviewSeen: false,
    failedArtifact: null,
    requestedExecute: false,
    reworkCycles: 0,
  };
  for (let entry of entries) {
    if (entry.review) {
      recordReview(state, entry);
    } else if (state.failedArtifact && entry.request === 'execute' && entry.stage === 'orchestrate') {
      state.requestedExecute = true;
    } else if (entry.stage === 'execute' && state.requestedExecute && entry.artifact) {
      if (state.failedArtifact !== entry.artifact) state.reworkCycles += 1;
      state.failedArtifact = null;
      state.requestedExecute = false;
    }
  }
  return { firstPassAccepted: state.firstPassAccepted, reworkCycles: state.reworkCycles };
}

function runStage(run) {
  return text(run?.roleRouting?.stage ?? run?.routing?.stage ?? run?.stage) || null;
}

/**
 * The share a run's tokens belong to: orchestration (classify, scope, orchestrate turns), review
 * (audit) or execution (everything else that ran a model).
 * @param {object} run
 * @returns {'orchestration'|'review'|'execution'}
 */
export function runUsageShare(run) {
  let stage = runStage(run);
  if (ORCHESTRATION_STAGES.has(stage)) return 'orchestration';
  if (REVIEW_STAGES.has(stage)) return 'review';
  return 'execution';
}

/**
 * A card's own usage split by share, with the parts that are inside `tokens` (sub-agents, helper,
 * cache reads, preparation context) and the parts that are not (consultations), and the subscription
 * usage apart from the API-equivalent estimate. The recovery record lists the tasks of the other runs and
 * is left out.
 * @param {object[]} runs
 * @returns {object}
 */
export function cardUsageShares(runs = []) {
  let shares = {
    tokens: 0,
    runs: 0,
    orchestration: 0,
    execution: 0,
    review: 0,
    subagentTokens: 0,
    helperTokens: 0,
    cacheRead: 0,
    preparationTokens: 0,
    consultTokens: 0,
    consultations: 0,
    subscriptionTokens: 0,
    subscriptionRuns: 0,
    otherBillingTokens: 0,
    unknownBillingTokens: 0,
    cost: null,
    unknownCostRuns: 0,
  };
  for (let item of asArray(runs)) {
    let run = rawRun(item);
    if (isRecoveryRecord(run)) continue;
    let tokens = finiteOrNull(run.tokens);
    let usage = run.usage && typeof run.usage === 'object' ? run.usage : {};
    if (tokens === null && !Object.keys(usage).length && !run.routing) continue;
    shares.runs += 1;
    let total = tokens ?? 0;
    shares.tokens += total;
    shares[runUsageShare(run)] += total;
    shares.subagentTokens += finiteOrNull(usage.subagentTokens) ?? 0;
    shares.helperTokens += finiteOrNull(usage.helperTokens) ?? 0;
    shares.cacheRead += finiteOrNull(usage.cacheRead) ?? 0;
    shares.consultTokens += finiteOrNull(usage.consultTokens) ?? 0;
    shares.consultations += finiteOrNull(usage.consultations) ?? 0;
    shares.preparationTokens += finiteOrNull(run.preparation?.cost?.tokens) ?? 0;
    if (text(run.routing?.billing) === 'subscription') {
      shares.subscriptionTokens += total;
      shares.subscriptionRuns += 1;
    } else if (run.routing?.billing === 'api') {
      shares.otherBillingTokens += total;
    } else {
      shares.unknownBillingTokens += total;
    }
    let cost = finiteOrNull(run.cost);
    if (cost === null) shares.unknownCostRuns += 1;
    else shares.cost = (shares.cost ?? 0) + cost;
  }
  return shares;
}

const ADDITIVE_FIELDS = [
  'tokens',
  'runs',
  'orchestration',
  'execution',
  'review',
  'subagentTokens',
  'helperTokens',
  'cacheRead',
  'preparationTokens',
  'consultTokens',
  'consultations',
  'subscriptionTokens',
  'subscriptionRuns',
  'otherBillingTokens',
  'unknownBillingTokens',
  'unknownCostRuns',
];

/**
 * Own usage of the card and the aggregate over its tree: each card is counted once by its own runs,
 * whatever path reaches it, so a child is never added twice and a consultation (a separate share of the
 * run that asked) is never added to tokens.
 * @param {object} card
 * @param {Map<string, object>} cardsById
 * @param {(card: object) => object} [sharesOf] a card's own shares (the server's projection carries them)
 * @returns {{own: object, total: object, cards: number}}
 */
export function aggregateTreeUsage(card, cardsById = new Map(), sharesOf = item => cardUsageShares(item.runs)) {
  let own = sharesOf(card);
  let total = {
    ...own,
  };
  let seen = new Set([
    card.id,
  ]);
  let queue = [...asArray(card.childCardIds)];
  while (queue.length) {
    let id = queue.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    let child = cardsById.get(id);
    if (!child) continue;
    let shares = sharesOf(child);
    for (let field of ADDITIVE_FIELDS) total[field] += shares[field];
    if (shares.cost !== null) total.cost = (total.cost ?? 0) + shares.cost;
    queue.push(...asArray(child.childCardIds));
  }
  return {
    own,
    total,
    cards: seen.size,
  };
}

// Owner command outcomes that changed nothing: a refusal, a stale revision, an audit that did not start.
const UNAPPLIED_OWNER_OUTCOMES = new Set([
  'refused',
  'stale_revision',
  'audit_not_started',
]);

function eventEffects(event) {
  return asArray(event?.sideEffects ?? event?.raw?.sideEffects);
}

/**
 * The owner command a card event records, or null.
 * @param {object} event
 * @returns {object|null}
 */
export function eventOwnerCommand(event) {
  return eventEffects(event).find(effect => effect?.type === 'owner_command') ?? null;
}

/**
 * Owner interventions on a card: owner commands that took effect, and open decisions a person answered (in
 * the Portal or on the tracker row). Comments and replies that close no decision are not interventions.
 * @param {object[]} events the card's events with their side effects
 * @returns {{commands: number, decisions: number, total: number}}
 */
export function ownerInterventions(events = []) {
  let commands = 0;
  let decisions = 0;
  for (let event of asArray(events)) {
    let command = eventOwnerCommand(event);
    if (command) {
      if (!UNAPPLIED_OWNER_OUTCOMES.has(text(command.outcome))) commands += 1;
      continue;
    }
    if (eventEffects(event).some(effect => effect?.type === 'return' && effect.source === 'human' && effect.resolved === true)) decisions += 1;
  }
  return {
    commands,
    decisions,
    total: commands + decisions,
  };
}

function runTimestamp(value) {
  if (typeof value === 'number') return Number.isSafeInteger(value) && value >= 0 ? value : null;
  if (typeof value !== 'string') return null;
  let timestamp = Date.parse(value);
  if (!Number.isFinite(timestamp) || timestamp < 0) return null;
  let iso = new Date(timestamp).toISOString();
  return value === iso || value === iso.replace('.000Z', 'Z') ? timestamp : null;
}

function hasCompletedRun(run) {
  let status = text(run.status);
  if (RUNNING_STATUSES.has(status)) return false;
  return run.completedAt != null || COMPLETED_RUN_STATUSES.has(status);
}

function completedStageTime(runs, stage) {
  let seen = new Set();
  let total = null;
  for (let run of runs) {
    if (runStage(run) !== stage) continue;
    if (!hasCompletedRun(run)) continue;
    let id = text(run.id);
    if (!id) return null;
    if (seen.has(id)) continue;
    seen.add(id);
    let start = runTimestamp(run.startedAt);
    let end = runTimestamp(run.completedAt);
    if (start === null || end === null || end < start) return null;
    total = (total ?? 0) + (end - start);
  }
  return total;
}

/**
 * Time, attempts, rework, first-pass acceptance and owner interventions of a card.
 * @param {object} card
 * @param {{now?: number}} [options]
 * @returns {object}
 */
export function cardWorkMetrics(card, { now = Date.now() } = {}) {
  let runs = asArray(card.runs).map(rawRun);
  let settled = card.terminal ?? Boolean(card.metadata?.resolution);
  let endAt = settled
    ? finiteOrNull(card.settledAt) ?? finiteOrNull(card.metadata?.resolution?.at)
    : now;
  let activeMs = 0;
  for (let run of runs) {
    let start = finiteOrNull(run.startedAt);
    if (start === null) continue;
    let fallbackEnd = RUNNING_STATUSES.has(text(run.status))
      ? endAt ?? start : finiteOrNull(run.updatedAt) ?? start;
    let end = finiteOrNull(run.completedAt) ?? fallbackEnd;
    activeMs += Math.max(0, end - start);
  }
  let createdAt = finiteOrNull(card.createdAt);
  let elapsedMs = createdAt === null || endAt === null ? null : Math.max(0, endAt - createdAt);
  let executeRuns = runs.filter(run => runStage(run) === 'execute').length;
  let auditRuns = runs.filter(run => runStage(run) === 'audit').length;
  let interventions = ownerInterventions(card.events);
  let review = reviewWorkMetrics(card);
  return {
    activeMs,
    executeMs: completedStageTime(runs, 'execute'),
    auditMs: completedStageTime(runs, 'audit'),
    waitingMs: elapsedMs === null ? null : Math.max(0, elapsedMs - activeMs),
    attempts: runs.length,
    executeRuns,
    auditRuns,
    reworkRuns: review.reworkCycles,
    reworkCycles: review.reworkCycles,
    firstPassAccepted: review.firstPassAccepted,
    interventions: interventions.total,
    ownerCommands: interventions.commands,
    answeredDecisions: interventions.decisions,
  };
}

/**
 * @typedef {object} RoutingDecision
 * @property {string|null} runId
 * @property {string|null} stage
 * @property {string|null} model
 * @property {string|null} tier
 * @property {boolean} refused
 * @property {boolean} readOnly
 * @property {string} reason
 * @property {{approvedBy: string, reason: string, decision?: string, source?: string}|null} authorization
 * @property {object} sources
 */

/**
 * The reason of every routing decision on the card, newest first: the run's stage, model, tier, the
 * layer each value came from and the stated reason, or the refusal.
 * @param {object} card
 * @returns {RoutingDecision[]}
 */
export function routingDecisions(card) {
  return asArray(card.runs).map(rawRun)
    .filter(run => run.routing)
    .sort((a, b) => (finiteOrNull(b.startedAt) ?? 0) - (finiteOrNull(a.startedAt) ?? 0))
    .map(run => ({
      runId: run.id ?? null,
      stage: runStage(run),
      model: text(run.routing.model) || null,
      tier: text(run.routing.tier) || null,
      refused: run.routing.refused === true,
      readOnly: run.routing.readOnly === true,
      reason: text(run.routing.message ?? run.routing.reason),
      authorization: run.routing.authorization ?? null,
      sources: run.routing.sources && typeof run.routing.sources === 'object' ? run.routing.sources : {},
    }));
}

/**
 * @typedef {object} RunNode
 * @property {'subagent'|'consultation'} kind
 * @property {string|null} runId
 * @property {string|null} stage
 * @property {string} id
 * @property {string|null} [type]
 * @property {string|null} [description]
 * @property {number|null} [tokens]
 */

/**
 * @typedef {object} ExecutionTree
 * @property {Array<{id: string, title: string, columnId: string|null, depth: number}>} children
 * @property {RunNode[]} runNodes
 * @property {number} subagents
 * @property {number} consultations
 */

/**
 * The execution tree under a card: child cards with their state, and per run the native sub-agents and
 * consultations it started (those stay inside the run) as nodes of that run.
 * @param {object} card
 * @param {Map<string, object>} cardsById
 * @returns {ExecutionTree}
 */
export function executionTree(card, cardsById = new Map()) {
  let children = [];
  let seen = new Set([
    card.id,
  ]);
  let walk = (ids, depth) => {
    for (let id of asArray(ids)) {
      if (seen.has(id)) continue;
      seen.add(id);
      let child = cardsById.get(id);
      children.push({
        id,
        title: text(child?.title) || id,
        columnId: child?.columnId ?? null,
        depth,
      });
      if (child) walk(child.childCardIds, depth + 1);
    }
  };
  walk(card.childCardIds, 1);
  let shares = cardUsageShares(card.runs);
  let runs = asArray(card.runs).map(rawRun);
  let subagents = runs.reduce((sum, run) => sum + (finiteOrNull(run.usage?.subagents) ?? 0), 0);
  let runNodes = runs.flatMap(run => [
    ...asArray(run.usage?.subagentItems).map(/** @returns {RunNode} */ item => ({
      kind: 'subagent',
      runId: run.id ?? null,
      stage: runStage(run),
      id: text(item.id),
      type: text(item.type) || null,
      description: text(item.description) || null,
      tokens: finiteOrNull(item.tokens),
    })),
    ...asArray(run.usage?.consultationTaskIds).map(/** @returns {RunNode} */ taskId => ({
      kind: 'consultation',
      runId: run.id ?? null,
      stage: runStage(run),
      id: text(taskId),
    })),
  ]);
  return {
    children,
    runNodes,
    subagents,
    consultations: shares.consultations,
  };
}

/**
 * The evidence a card's result rests on, as references to open: the published commit and merge, the design preview, the
 * Project Graph records of each phase with their revision, the read-only checkout checks, the models each
 * run used against its route, an owner pause of a running stage, the independent audit with its artifact
 * revision, and the tracker delivery.
 * @param {object} card
 * @returns {Array<{kind: string, ref: string, detail: string|null}>}
 */
export function cardEvidence(card) {
  let metadata = card.metadata ?? {};
  let evidence = [];
  let publication = metadata.publication;
  if (publication?.commit) {
    evidence.push({
      kind: 'commit',
      ref: text(publication.commit).slice(0, 12),
      detail: [publication.branch, publication.mergeCommit ? `merge ${text(publication.mergeCommit).slice(0, 12)} into ${publication.baseRef ?? '?'}` : ''].filter(Boolean).join(', ') || null,
    });
  }
  let preview = openPreview(card);
  if (preview) {
    evidence.push({
      kind: 'preview',
      ref: text(preview.link),
      detail: `source revision ${preview.sourceRevision}, permission ${preview.rule.document}@${preview.rule.revision}, ${new Date(preview.publishedAt).toISOString()}`,
    });
  }
  for (let [phase, record] of Object.entries(metadata.technicalContext ?? {})) {
    if (!record || typeof record !== 'object') continue;
    evidence.push({
      kind: 'technicalContext',
      ref: text(record.revision?.key ?? record.revision?.sha ?? record.revision) || '-',
      detail: `${phase}: ${asArray(record.commands).length} commands`,
    });
  }
  for (let run of asArray(card.runs).map(rawRun)) {
    if (!run.readOnlyCheck?.before) continue;
    evidence.push({
      kind: 'readOnlyCheck',
      ref: text(run.readOnlyCheck.after ?? run.readOnlyCheck.before),
      detail: `${runStage(run) ?? 'run'} ${run.id ?? '-'}: ${READ_ONLY_CHECK_STATES[run.readOnlyCheck.changed] ?? 'pending'}`,
    });
  }
  for (let run of asArray(card.runs).map(rawRun)) {
    let check = run.routeCheck;
    if (check?.requested) {
      evidence.push({
        kind: 'routeCheck',
        ref: `${check.requested} -> ${asArray(check.actual).join(', ') || '-'}`,
        detail: `${runStage(run) ?? 'run'} ${run.id ?? '-'}: ${ROUTE_CHECK_ACTIONS[check.action] ?? 'as routed'}`,
      });
    }
    let suspension = run.suspension;
    if (suspension?.requestedAt) {
      evidence.push({
        kind: 'suspension',
        ref: text(run.id) || '-',
        detail: suspension.settledAt ? 'task finished before the requested checkpoint'
          : suspension.reachedAt ? `suspended at a safe checkpoint${suspension.sessionId ? `, session ${suspension.sessionId}` : ''}` : 'suspension requested, the next safe checkpoint not reached yet',
      });
    }
  }
  let audit = metadata.independentAudit;
  if (audit) {
    evidence.push({
      kind: 'audit',
      ref: text(audit.artifactRevision) || '-',
      detail: `${audit.status ?? '?'}, scope ${audit.scopeRevision ?? '?'}`,
    });
  }
  let tracker = metadata.tracker;
  if (tracker?.taskId) {
    evidence.push({
      kind: 'tracker',
      ref: `${tracker.taskId}@${tracker.revision ?? '?'}`,
      detail: tracker.sourceId ? `${tracker.sourceId} row ${tracker.rowKey ?? '?'}` : null,
    });
  }
  return evidence;
}

function runRecency(run) {
  return Date.parse(run?.updatedAt ?? '') || Number(run?.updatedAt) || Date.parse(run?.startedAt ?? '') || Number(run?.startedAt) || 0;
}

/**
 * The newest run of a card by its update time: the projection's `runs` and its singular `run`.
 * @param {object} card
 * @returns {object|null}
 */
export function newestCardRun(card = {}) {
  let runs = [
    ...asArray(card?.runs),
    ...(card?.run && (card.run.id || card.run.status) ? [card.run] : []),
  ];
  return runs.reduce((latest, run) => (!latest || runRecency(run) > runRecency(latest) ? run : latest), null);
}

// Who paused a card. A pause is a blocker whose text names its source, listed in the service-owned
// `metadata.pauseReasons`; several pauses can hold one card, and each is lifted only by its own source.
// A paused card holds its whole tree: no card below it starts work.
export const WORKFLOW_PAUSE_REASON = 'Paused by workflow control.';
export const OWNER_PAUSE_REASON = 'Paused by the owner.';
export const TRACKER_PAUSE_REASON = 'Paused in the tracker.';
export const REASSIGNED_PAUSE_REASON = 'Reassigned in the tracker; it continues only after a fresh claim.';

// The owner's own pauses: a card edit or a board resume never lifts them.
const OWNER_REASONS = new Set([
  OWNER_PAUSE_REASON,
  TRACKER_PAUSE_REASON,
  REASSIGNED_PAUSE_REASON,
]);

// Cards paused before `pauseReasons` existed are known by these texts.
const KNOWN_REASONS = new Set([
  ...OWNER_REASONS,
  WORKFLOW_PAUSE_REASON,
]);

/**
 * The pauses that hold a card itself.
 * @param {object|null|undefined} card
 * @returns {string[]}
 */
export function cardPauses(card) {
  let marked = card?.metadata?.pauseReasons ?? [];
  return (card?.blockers ?? []).filter(blocker => marked.includes(blocker) || KNOWN_REASONS.has(blocker));
}

/**
 * The pauses only the owner's side lifts.
 * @param {object|null|undefined} card
 * @returns {string[]}
 */
export function ownerPauses(card) {
  return cardPauses(card).filter(reason => OWNER_REASONS.has(reason));
}

/**
 * The pauses a resume leaves on a card. A workflow or board resume lifts every pause but the owner's.
 * @param {object} card
 * @param {string} reason the pause being lifted
 * @returns {string[]}
 */
export function pausesAfterResume(card, reason) {
  return reason === WORKFLOW_PAUSE_REASON ? ownerPauses(card) : cardPauses(card).filter(item => item !== reason);
}

/**
 * The status a task shows. Agent Pool records a paused task that reached its safe checkpoint as done, with the
 * `suspended` record beside it; that task shows as suspended. Error, cancelled and lost keep their own status.
 * @param {{status?: string, suspended?: object|null}|null|undefined} task
 * @returns {string}
 */
export function taskDisplayStatus(task) {
  let status = text(task?.status);
  return status === 'done' && task?.suspended ? 'suspended' : status;
}

/**
 * Where a paused run stands: 'suspending' while it runs to its next safe checkpoint, 'suspended' once it
 * reached one, 'paused' for a pause without a suspension record or a worker that ended before the checkpoint; null for a
 * run that is not paused.
 * @param {object|null} run
 * @returns {'suspending'|'suspended'|'paused'|null}
 */
export function runPauseState(run) {
  if (text(run?.status).toLowerCase() !== 'paused') return null;
  let suspension = rawRun(run).suspension;
  if (suspension?.reachedAt) return 'suspended';
  if (suspension?.requestedAt && !suspension.settledAt) return 'suspending';
  return 'paused';
}
