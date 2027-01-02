// The owner actions: availability with a reason code, preview and apply. Each action reuses a board path
// a tracker event uses too (pause, resume, retire, update, the queue), so there is one behavior for both
// sources. Reason codes are stable keys; the views translate them.
import { auditOpen, independentAuditOf } from './independent-audit.js';
import { createAuditRunner } from './audit-runner.js';
import { createHandoff, currentWorker, HANDOFF_PAUSE_REASON } from './handoff.js';
import {
  cardPauses,
  OWNER_PAUSE_REASON,
  ownerPauses,
  treePause,
  WORKFLOW_PAUSE_REASON,
} from '../orchestration/card-pause.js';
import { amendmentFor } from '../tracker-queue/amendments.js';
import { createRuntimeActivationAction } from './runtime-activation-action.js';

export const OWNER_ACTIONS = Object.freeze([
  'pause_branch',
  'resume_branch',
  'cancel_descendants',
  'change_priority',
  'amend_scope',
  'override_model',
  'handoff',
  'request_audit',
]);

const PRIORITIES = [
  'low',
  'normal',
  'high',
  'critical',
];
const SCOPE_FIELDS = {
  title: 'title',
  body: 'body',
  acceptanceCriteria: 'acceptanceCriteria',
};

function cardRow(card, extra = {}) {
  return {
    cardId: card.id,
    title: card.title,
    projectId: card.projectId ?? null,
    columnId: card.columnId,
    ...extra,
  };
}

function scopePatch(params) {
  return Object.fromEntries(Object.entries(SCOPE_FIELDS)
    .filter(([param]) => params[param] !== undefined && params[param] !== null && params[param] !== '')
    .map(([param, field]) => [
      field,
      params[param],
    ]));
}

/**
 * @param {object} options
 * @param {object} options.service
 * @param {object} options.stateGraph
 * @param {() => number} options.now
 * @param {import('./owner-controls.js').OwnerControlDeps} options.deps
 */
export function createOwnerActions({ service, stateGraph, now, deps }) {
  // Not a card action of the board views: Runtime Control offers it for the card that staged a release.
  let activateRuntime = createRuntimeActivationAction(deps.runtimeActivation ? { activation: deps.runtimeActivation } : {});
  let handoff = createHandoff({
    service,
    deps,
    now,
  });
  let audits = createAuditRunner({
    service,
    stateGraph,
    deps,
    now,
  });

  let open = (state, card) => !deps.isTerminal(state.board, card.columnId);
  let isRunning = card => deps.runsOf(card.id).some(run => ['requested', 'running', 'recovering'].includes(run.status));
  let branch = state => [
    state.card,
    ...state.descendants,
  ].filter(card => open(state, card));
  let pausable = state => branch(state).filter(card => !(card.blockers ?? []).includes(OWNER_PAUSE_REASON));
  // A custom pause belongs to the selected card. Never pass the board's wildcard resume reason.
  function resumePlan(state) {
    let { card } = state;
    let [reason] = cardPauses(card);
    let custom = typeof reason === 'string' && reason && reason === reason.trim()
      && !ownerPauses(card).length && reason !== WORKFLOW_PAUSE_REASON && reason !== HANDOFF_PAUSE_REASON;
    if (custom && !state.terminal && card.blockers.length === 1) {
      // An ancestor can pause after preview without changing this card's version. Never retarget its children.
      let inherited = treePause({ ...card, blockers: [] }, id => stateGraph.get(`workflowCards/${id}`));
      return { targets: inherited ? [] : [card], reason };
    }
    return {
      targets: branch(state).filter(item => cardPauses(item).includes(OWNER_PAUSE_REASON)),
      reason: OWNER_PAUSE_REASON,
    };
  }

  let openDescendants = state => state.descendants.filter(card => open(state, card));
  let eligibleWorkers = state => deps.stageAgents(state.board, state.card)
    .filter(agent => agent !== currentWorker(state));
  let trackerOf = state => state.card.metadata?.tracker ?? null;

  function selectedDescendants(state, params) {
    let candidates = openDescendants(state);
    if (!Array.isArray(params.cardIds)) return candidates;
    return candidates.filter(card => params.cardIds.includes(card.id));
  }

  function modelChoice(state, params) {
    let choice = {
      provider: params.provider ?? state.card.provider ?? null,
      model: params.model ?? null,
    };
    return {
      choice,
      check: choice.model ? deps.routeCheck(state.card, choice) : null,
    };
  }

  // Availability: null when available, else {reason, detail}.
  let checks = {
    pause_branch: state => (pausable(state).length ? null : { reason: state.terminal ? 'terminal' : 'nothing_to_pause' }),
    resume_branch: (state, params, context) => {
      let { targets, reason } = resumePlan(state);
      if (reason !== OWNER_PAUSE_REASON && deps.principalOf(context).kind !== 'human') {
        return { reason: 'not_permitted' };
      }
      return targets.length ? null : { reason: 'not_paused' };
    },
    cancel_descendants: (state, params) => {
      if (!openDescendants(state).length) return { reason: 'no_open_descendants' };
      if (Array.isArray(params.cardIds) && selectedDescendants(state, params).length !== params.cardIds.length) {
        return { reason: 'invalid_selection' };
      }
      return null;
    },
    change_priority: (state, params) => {
      if (state.terminal) return { reason: 'terminal' };
      if (params.priority === undefined) return null;
      if (!PRIORITIES.includes(params.priority)) return { reason: 'invalid_priority' };
      if (params.priority === (state.card.priority ?? 'normal')) return { reason: 'unchanged' };
      return null;
    },
    amend_scope: (state, params, context) => {
      if (state.terminal) return { reason: 'terminal' };
      // The row holds the owner's own words, also the sentence that needs no acceptance: an agent cannot write them.
      if (trackerOf(state) && ['agent', 'mcp'].includes(deps.principalOf(context).kind)) return { reason: 'not_permitted' };
      // A tracker task's scope belongs to its row: the amendment is written there, through the queue that
      // claimed the task, and reaches the card as a new input revision. Without that queue it cannot.
      if (trackerOf(state) && !amendmentFor(trackerOf(state).sourceId)) {
        return { reason: 'tracker_row_unreachable', detail: trackerOf(state).sourceId ?? null };
      }
      if (Object.keys(params).length && !Object.keys(scopePatch(params)).length) return { reason: 'empty_scope' };
      return null;
    },
    override_model: (state, params) => {
      if (state.terminal) return { reason: 'terminal' };
      if (state.card.resourceGroup) return { reason: 'resource_group_route', detail: state.card.resourceGroup };
      let { check } = modelChoice(state, params);
      if (check && !check.ok) return { reason: 'model_refused', detail: check.refusal?.message ?? check.refusal?.reason ?? null };
      return null;
    },
    handoff: (state, params) => {
      if (state.terminal) return { reason: 'terminal' };
      let eligible = eligibleWorkers(state);
      if (!eligible.length) return { reason: 'no_eligible_worker' };
      if (params.agent !== undefined && !eligible.includes(params.agent)) return { reason: 'ineligible_worker', detail: params.agent };
      return null;
    },
    request_audit: state => {
      if (state.terminal) return { reason: 'terminal' };
      if (auditOpen(state.card)) return { reason: 'audit_open' };
      if (!state.runs.some(run => run.status === 'completed')) return { reason: 'nothing_to_audit' };
      if (!audits.reviewerFor(state)) return { reason: 'no_distinct_reviewer' };
      return null;
    },
    activate_runtime: (state, params) => activateRuntime.check(state, params),
  };

  function unavailable(action, state, params = {}, context = {}) {
    let blocked = checks[action](state, params, context);
    return blocked ? {
      reason: blocked.reason,
      detail: blocked.detail ?? null,
    } : null;
  }

  // Choices the views offer for an action.
  function options(action, state) {
    if (action === 'change_priority') {
      return {
        choices: PRIORITIES,
        current: state.card.priority ?? 'normal',
      };
    }
    if (action === 'handoff') {
      return {
        choices: eligibleWorkers(state),
        current: currentWorker(state),
      };
    }
    if (action === 'cancel_descendants') {
      return {
        choices: openDescendants(state).map(card => card.id),
      };
    }
    if (action === 'override_model') {
      return {
        current: {
          provider: state.card.provider ?? null,
          model: state.card.model ?? null,
        },
      };
    }
    if (action === 'request_audit') {
      return {
        current: audits.reviewerFor(state),
      };
    }
    return {};
  }

  function dependencies(state) {
    let byId = new Map(state.cards.map(card => [
      card.id,
      card,
    ]));
    let edge = (card, relation) => cardRow(card, {
      relation,
      crossProject: (card.projectId ?? null) !== (state.card.projectId ?? null),
      open: open(state, card),
    });
    let upstream = (state.card.dependsOn ?? [])
      .map(item => byId.get(item.cardId))
      .filter(Boolean)
      .map(card => edge(card, 'depends_on'));
    let downstream = state.cards
      .filter(card => (card.dependsOn ?? []).some(item => item.cardId === state.card.id))
      .map(card => edge(card, 'blocks'));
    return {
      upstream,
      downstream,
      // MAIN coordinates these projects for a change of this card (4E.8).
      affectedProjects: [...new Set([
        state.card.projectId,
        ...downstream.map(item => item.projectId),
      ].filter(Boolean))],
    };
  }

  let previews = {
    // New work stops now; a running stage stops at its next safe checkpoint and resumes its session later.
    pause_branch: state => ({
      affected: pausable(state).map(card => cardRow(card, { running: isRunning(card), suspends: isRunning(card), current: 'active', proposed: 'paused' })),
      effect: pausable(state).some(isRunning) ? 'suspend_checkpoint' : 'now',
      extraRuns: 0,
    }),
    resume_branch: state => {
      let { targets, reason } = resumePlan(state);
      return {
        affected: targets.map(card => cardRow(card, { current: 'paused', proposed: 'active' })),
        ...(reason === OWNER_PAUSE_REASON ? {} : { current: reason, proposed: 'active' }),
        effect: 'now',
        extraRuns: targets.length,
      };
    },
    cancel_descendants: (state, params) => ({
      affected: selectedDescendants(state, params).map(card => cardRow(card, {
        running: isRunning(card),
        current: card.columnId,
        proposed: 'cancelled',
        // Completed external actions stay: a published branch or merge is not undone.
        keeps: card.metadata?.publication ? 'publication' : null,
      })),
      effect: 'now',
      extraRuns: 0,
    }),
    change_priority: (state, params) => ({
      affected: [
        cardRow(state.card, { current: state.card.priority ?? 'normal', proposed: params.priority ?? null }),
      ],
      current: state.card.priority ?? 'normal',
      proposed: params.priority ?? null,
      // The upstream cards this one waits for inherit the higher priority in the queue.
      inheritedBy: (state.card.dependsOn ?? []).map(item => item.cardId),
      effect: 'next_admission',
      extraRuns: 0,
    }),
    amend_scope: (state, params) => ({
      affected: [
        cardRow(state.card, { running: state.running }),
      ],
      current: {
        title: state.card.title,
        body: state.card.body,
        acceptanceCriteria: state.card.acceptanceCriteria ?? [],
      },
      proposed: scopePatch(params),
      // A tracker task: the row changes and its next input revision replans the card; a result of the
      // current revision is fenced. Otherwise a running stage works on the old scope: it stops and runs again.
      source: trackerOf(state) ? {
        sourceId: trackerOf(state).sourceId ?? null,
        taskId: trackerOf(state).taskId ?? null,
        rowKey: trackerOf(state).rowKey ?? null,
        revision: trackerOf(state).revision ?? null,
        nextRevision: (trackerOf(state).revision ?? 1) + 1,
      } : null,
      effect: trackerOf(state) ? 'new_revision' : state.running ? 'restart_stage' : 'next_run',
      extraRuns: state.running ? 1 : 0,
    }),
    override_model: (state, params) => {
      let { choice, check } = modelChoice(state, params);
      return {
        affected: [
          cardRow(state.card, { running: state.running }),
        ],
        current: {
          provider: state.card.provider ?? null,
          model: state.card.model ?? null,
        },
        proposed: check?.ok ? {
          provider: check.route.provider,
          model: check.route.model,
          tier: check.route.tier,
        } : choice,
        refusal: check && !check.ok ? check.refusal : null,
        // The running stage keeps its model; the next run starts with the new one.
        effect: 'next_run',
        extraRuns: 0,
      };
    },
    handoff: (state, params) => ({
      affected: [
        cardRow(state.card, { running: state.running, current: currentWorker(state), proposed: params.agent ?? null }),
      ],
      current: currentWorker(state),
      proposed: params.agent ?? null,
      effect: state.running ? 'after_stop' : 'now',
      extraRuns: 1,
    }),
    request_audit: state => ({
      affected: [
        cardRow(state.card),
      ],
      proposed: {
        reviewer: audits.reviewerFor(state),
        readOnly: true,
      },
      // Acceptance waits for the review; the reviewer is one extra run of the audit stage.
      effect: 'hold_acceptance',
      extraRuns: 1,
    }),
    activate_runtime: state => activateRuntime.preview(state),
  };

  async function preview(action, state, params = {}) {
    return previews[action](state, params);
  }

  let appliers = {
    async pause_branch(state, params, context) {
      let targets = pausable(state);
      for (let card of targets) {
        await service.controlWorkItem({ cardId: card.id, action: 'pause', reason: OWNER_PAUSE_REASON }, context);
      }
      return { outcome: 'paused', affected: targets.map(card => card.id) };
    },
    async resume_branch(state, params, context) {
      let { targets, reason } = resumePlan(state);
      for (let card of targets) {
        let result = service.resumeWorkItem({ cardId: card.id, reason }, context);
        if (result.ok === false) return { ok: false, outcome: 'refused', detail: result.error ?? result.reason };
      }
      return { outcome: 'resumed', affected: targets.map(card => card.id) };
    },
    async cancel_descendants(state, params, context) {
      // Deepest first, so a parent never waits for a child that is about to be cancelled.
      let targets = selectedDescendants(state, params).reverse();
      for (let card of targets) {
        await service.retireWorkItem({ cardId: card.id, reason: context.commandReason ?? 'Cancelled by the owner.' }, context);
      }
      return { outcome: 'cancelled', affected: targets.map(card => card.id) };
    },
    async change_priority(state, params, context) {
      let result = service.updateWorkItem({
        cardId: state.card.id,
        patch: { priority: params.priority },
        expectedVersion: state.card.version,
      }, context);
      return { ok: result.ok !== false, outcome: result.ok === false ? 'refused' : 'priority_changed' };
    },
    async amend_scope(state, params, context) {
      let tracker = trackerOf(state);
      if (tracker) {
        let amended = await amendmentFor(tracker.sourceId)({
          taskId: tracker.taskId,
          patch: scopePatch(params),
          expectedFingerprint: tracker.fingerprint ?? null,
        });
        if (amended.ok) return { outcome: 'row_amended', detail: `revision ${amended.revision}` };
        let stale = amended.reason === 'stale_revision' || amended.reason === 'edit_settling';
        return { ok: false, outcome: stale ? 'stale_revision' : 'refused', detail: amended.reason ?? null };
      }
      if (state.running) {
        await service.controlWorkItem({ cardId: state.card.id, action: 'stop', reason: 'The owner amended the scope.', continues: true }, context);
      }
      let current = service.getCard(state.card.id);
      let result = service.updateWorkItem({
        cardId: current.id,
        patch: scopePatch(params),
        expectedVersion: current.version,
      }, context);
      if (result.ok === false) return { ok: false, outcome: 'refused' };
      if (state.running) service.enqueueWorkflowCard({ cardId: current.id }, context);
      return { outcome: 'scope_amended' };
    },
    async override_model(state, params, context) {
      let { check } = modelChoice(state, params);
      if (!check?.ok) return { ok: false, outcome: 'refused' };
      // A task override: the card's own provider and model. The policy and its defaults stay as they are.
      let result = service.updateWorkItem({
        cardId: state.card.id,
        patch: {
          provider: check.route.provider,
          model: check.route.model,
        },
        expectedVersion: state.card.version,
      }, context);
      return { ok: result.ok !== false, outcome: result.ok === false ? 'refused' : 'model_overridden' };
    },
    async handoff(state, params, context) {
      let to = params.agent ?? eligibleWorkers(state)[0];
      return handoff.start(state, to, context);
    },
    async request_audit(state, params, context) {
      let audit = await audits.start(state, {
        requestedBy: context.actor,
        reason: context.commandReason,
        previous: independentAuditOf(state.card),
      }, context);
      return { ok: audit.status !== 'failed', outcome: audit.status === 'failed' ? 'audit_not_started' : 'audit_requested', detail: audit.error ?? null };
    },
    async activate_runtime(state, params, context) {
      return activateRuntime.apply(state, params, context);
    },
  };

  /** The cards whose running work an action stops or suspends. */
  function stoppedCards(action, state, params) {
    if (action === 'pause_branch') return pausable(state);
    if (action === 'cancel_descendants') return selectedDescendants(state, params);
    return ['amend_scope', 'handoff'].includes(action) ? [state.card] : [];
  }

  async function apply(action, state, params, context) {
    return appliers[action](state, params, context);
  }

  return {
    intentOf: action => (action === 'activate_runtime' ? activateRuntime.intent : 'card.control'),
    unavailable,
    options,
    dependencies,
    preview,
    stoppedCards,
    apply,
    continueHandoff: (state, runtimeTasks, context) => handoff.advance(state, runtimeTasks, context),
    continueAudit: (state, runtimeTasks, context) => audits.advance(state, runtimeTasks, context),
  };
}
