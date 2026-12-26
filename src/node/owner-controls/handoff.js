// Handoff of a card to another eligible worker. An idle card changes owner at once. A running card first
// stops taking new work (paused) and its stage is stopped; the handoff stays pending until Agent Pool
// reports every stopped task ended, so the previous worker has no execution authority left. Then the
// accepted work and the uncertain writes (the worktree's uncommitted changes) are recorded with the scope
// and the evidence, the new owner is set once and the card goes back to the queue: exactly one successor.
import { scopeRevision } from './independent-audit.js';

export const HANDOFF_PAUSE_REASON = 'Handed off: waiting for the previous worker to stop.';

const ENDED_TASK_STATUSES = new Set([
  'completed',
  'done',
  'failed',
  'error',
  'cancelled',
  'canceled',
  'stopped',
  'finished',
  'timeout',
  'lost',
]);

const RUNNING_RUN_STATUSES = new Set([
  'requested',
  'running',
  'recovering',
]);

/**
 * The worker that owns the card now: its assigned agent, else the agent of its latest run.
 * @param {{card: object, runs: object[]}} state
 * @returns {string|null}
 */
export function currentWorker(state) {
  let latest = state.runs.at(-1);
  return state.card.assignedAgent ?? latest?.routing?.role ?? latest?.leaseOwner ?? null;
}

/**
 * @param {object} handoff
 * @param {Map<string, object>} runtimeTasks
 * @returns {boolean} every task of the previous worker has ended
 */
export function previousWorkerStopped(handoff, runtimeTasks) {
  return (handoff.taskIds ?? []).every(taskId => ENDED_TASK_STATUSES.has(String(runtimeTasks.get(taskId)?.status ?? '')));
}

/**
 * @param {object} options
 * @param {object} options.service
 * @param {import('./owner-controls.js').OwnerControlDeps} options.deps
 * @param {() => number} options.now
 */
export function createHandoff({ service, deps, now }) {
  async function complete(state, handoff, context) {
    let card = service.getCard(state.card.id);
    let revision = await deps.artifactRevision(card);
    let worktree = card.metadata?.worktree ?? null;
    let completed = {
      ...handoff,
      phase: 'complete',
      completedAt: now(),
      scope: {
        title: card.title,
        acceptanceCriteria: card.acceptanceCriteria ?? [],
        scopeRevision: scopeRevision(card),
      },
      checkpoint: {
        columnId: card.columnId,
        branch: worktree?.branch ?? null,
        revision: revision?.key ?? null,
        // Uncommitted changes of the stopped stage: kept in place, the successor reconciles them.
        uncertainWrites: Boolean(revision?.dirty),
      },
      evidence: deps.runsOf(card.id)
        .filter(run => run.status === 'completed')
        .map(run => ({
          runId: run.id,
          stage: run.routing?.stage ?? null,
          completedAt: run.completedAt ?? null,
        })),
    };
    let flags = (card.recoveryFlags ?? []).filter(flag => flag !== 'blocked');
    deps.writeCard(card.id, {
      assignedAgent: handoff.to,
      blockers: (card.blockers ?? []).filter(blocker => blocker !== HANDOFF_PAUSE_REASON),
      recoveryFlags: flags,
      metadata: {
        handoff: completed,
      },
    }, context);
    if (!state.terminal) service.enqueueWorkflowCard({ cardId: card.id }, context);
    return completed;
  }

  /**
   * @param {object} state
   * @param {string} to
   * @param {object} context
   * @returns {Promise<{outcome: string, detail?: string}>}
   */
  async function start(state, to, context) {
    let handoff = {
      id: `handoff-${state.card.id}-${now()}`,
      from: currentWorker(state),
      to,
      requestedBy: context.actor,
      requestedAt: now(),
      reason: context.commandReason ?? null,
      phase: 'stopping',
      taskIds: state.runs
        .filter(run => RUNNING_RUN_STATUSES.has(run.status))
        .flatMap(run => run.taskIds ?? []),
    };
    if (!state.running) {
      await complete(state, handoff, context);
      return {
        outcome: 'handed_off',
      };
    }
    deps.writeCard(state.card.id, {
      metadata: {
        handoff,
      },
    }, context);
    await service.controlWorkItem({
      cardId: state.card.id,
      action: 'pause',
      reason: HANDOFF_PAUSE_REASON,
    }, context);
    let stop = await service.controlWorkItem({
      cardId: state.card.id,
      action: 'stop',
      reason: `Handoff to ${to}.`,
      continues: true,
    }, context);
    let failed = (stop.sideEffects ?? []).filter(effect => effect.status === 'failed');
    let continued = await advance(state, deps.runtimeTasks(), context);
    return {
      outcome: continued ? 'handed_off' : 'handoff_pending',
      ...(failed.length ? { detail: `stop not confirmed for ${failed.map(effect => effect.taskId).join(', ')}` } : {}),
    };
  }

  /**
   * Complete a pending handoff once the previous worker stopped.
   * @param {object} state
   * @param {Map<string, object>} runtimeTasks
   * @param {object} context
   * @returns {Promise<object|null>} the completed handoff, or null while it is pending
   */
  async function advance(state, runtimeTasks, context) {
    let handoff = service.getCard(state.card.id).metadata?.handoff;
    if (handoff?.phase !== 'stopping') return null;
    if (!previousWorkerStopped(handoff, runtimeTasks)) return null;
    return complete(state, handoff, context);
  }

  return {
    start,
    advance,
  };
}

/**
 * The successor's briefing in the run prompt: scope, checkpoint and evidence of the handoff.
 * @param {object} card
 * @returns {string}
 */
export function handoffPromptBlock(card) {
  let handoff = card.metadata?.handoff;
  if (handoff?.phase !== 'complete' || handoff.to !== card.assignedAgent) return '';
  let evidence = (handoff.evidence ?? []).map(item => `${item.stage ?? 'run'} ${item.runId}`).join(', ') || 'none';
  return [
    '',
    '',
    `Handoff: you take over this card from ${handoff.from ?? 'the previous worker'} (scope revision ${handoff.scope?.scopeRevision ?? 'unknown'}).`,
    `- Checkpoint: column ${handoff.checkpoint?.columnId ?? 'unknown'}, branch ${handoff.checkpoint?.branch ?? 'none'}, revision ${handoff.checkpoint?.revision ?? 'unknown'}.`,
    handoff.checkpoint?.uncertainWrites
      ? '- The previous worker left uncommitted changes: inspect `git status` and `git diff`, keep what is correct and finish or redo only the affected part.'
      : '- The previous worker left no uncommitted changes.',
    `- Accepted work (completed runs): ${evidence}. Do not redo it.`,
  ].join('\n');
}
