import {
  DEFAULT_WORKFLOW_BOARD_ID, DISCUSSION_CARD_ID, normalizeWorkflowCardInput,
} from '../../iso/workflow-board.js';
import { proposalCounters } from './proposal-counters.js';
import { proposalRecordingEnabled, proposalRowsEnabled } from './recording-trial.js';
import { trackerRowsStatus } from './tracker-rows.js';
import { PROPOSAL } from '../google-workspace/linked-files.js';
import { MAIN_SCOPE } from '../orchestration/checkpoint-fold.js';
import { projectTabsFor } from '../project-tabs.js';
import { withOrchestratorTurn } from '../workflow-orchestrator-return.js';
import {
  CONTENT_FIELDS, DECISIONS, EDITABLE_STATES, findingKey, newEvidence, proposalContent, ProposalRefusal, taskCardInput,
} from './proposal-record.js';

/**
 * @typedef {import('./proposal-record.js').Proposal} Proposal
 * @typedef {import('./proposal-record.js').ProposalTask} ProposalTask
 * @typedef {{id: string, revision: number}} ProposalPick
 * @typedef {{ok: true, item: Proposal, taskCardId?: string, duplicate?: boolean}} ProposalAccepted
 * @typedef {{ok: false, error: string, message: string, item?: Proposal|null}} ProposalRefused
 * @typedef {ProposalAccepted|ProposalRefused} ProposalResult
 */

const ROOT = 'improvementProposals';
const CARD_TITLE = 'Improvement proposals';

/**
 * The items of the permanent discussion card. They live in their own private collection, so no card edit reaches
 * them. Nothing here starts a run except an approval, which creates one ordinary task card.
 * @param {Record<string, any>} deps board internals (workflow-board-service.js)
 */
export function createImprovementProposals(deps) {
  let { stateGraph, now, gate, resolvePrincipal, sourceForPrincipal, ensureBoard } = deps;
  let read = id => (typeof id === 'string' && Object.hasOwn(stateGraph.get(ROOT) ?? {}, id)
    ? structuredClone(stateGraph.get(`${ROOT}/${id}`)) : null);
  /** @returns {Proposal[]} */
  let all = () => Object.values(structuredClone(stateGraph.get(ROOT) ?? {}));

  // One commit holds the items and the card with their new counts, so an open board refreshes.
  function save(items, principal) {
    let byId = new Map(all().map(item => [item.id, item]));
    for (let item of items) byId.set(item.id, item);
    let counts = {};
    for (let { state } of byId.values()) counts[state] = (counts[state] ?? 0) + 1;
    let board = ensureBoard(DEFAULT_WORKFLOW_BOARD_ID);
    let current = stateGraph.get(`workflowCards/${DISCUSSION_CARD_ID}`);
    let columnId = current?.columnId ?? deps.decisionColumnId(board);
    if (!columnId) throw new ProposalRefusal('no_decision_column', 'The board has no decision column.');
    let at = now();
    let card = normalizeWorkflowCardInput({
      ...(current ?? {
        title: CARD_TITLE,
        kind: 'discussion',
        boardId: board.id,
      }),
      columnId,
      metadata: {
        ...current?.metadata,
        proposals: counts,
      },
      version: (current?.version ?? 0) + 1,
    }, {
      id: DISCUSSION_CARD_ID,
      actor: principal.label,
      now: at,
      updatedAt: at,
    });
    stateGraph.commit([
      ...items.map(item => ({
        op: 'set',
        path: `${ROOT}/${item.id}`,
        value: item,
      })),
      {
        op: 'set',
        path: `workflowCards/${DISCUSSION_CARD_ID}`,
        value: card,
      },
    ], sourceForPrincipal(principal), { durable: true });
  }

  function changed(item, values, principal, action, detail = null, before = undefined) {
    let at = now();
    let next = {
      ...item,
      ...values,
      updatedAt: at,
    };
    next.history = [
      ...item.history,
      {
        at,
        by: principal.label,
        action,
        revision: next.revision,
        detail,
        ...(principal.transport?.taskId ? { taskId: principal.transport.taskId } : {}),
        ...(before ? { before } : {}),
      },
    ];
    return next;
  }

  /**
   * Runs a mutation and turns its refusal into a result with the current item.
   * @param {string} intent
   * @param {Record<string, any>} context
   * @param {string|null} id
   * @param {(principal: Record<string, any>) => ProposalAccepted} mutate
   * @returns {ProposalResult}
   */
  function guarded(intent, context, id, mutate) {
    let principal = resolvePrincipal(context);
    let verdict = gate(intent, principal);
    if (!verdict.ok) {
      return {
        ok: false,
        error: 'not_allowed',
        message: verdict.failures[0].reason,
      };
    }
    try {
      return mutate(principal);
    } catch (error) {
      if (!(error instanceof ProposalRefusal)) throw error;
      return {
        ok: false,
        error: error.code,
        message: error.message,
        item: read(id),
      };
    }
  }

  function resolvedProject(projectId) {
    if (!projectId) return null;
    let identity = projectTabsFor(stateGraph).resolveProjectIdentity({ projectId });
    return identity.status === 'resolved' ? identity.projectId : null;
  }

  let withProjectName = item => ({
    ...item,
    projectName: stateGraph.get('projects')?.[resolvedProject(item.projectId)]?.name ?? null,
  });

  function checkedContent(input) {
    let content = proposalContent(input);
    return {
      ...content,
      projectId: resolvedProject(content.projectId) ?? content.projectId,
    };
  }

  function existing(id) {
    let item = read(id);
    if (!item) throw new ProposalRefusal('not_found', 'Proposal not found.');
    return item;
  }

  function atRevision(id, revision) {
    let item = existing(id);
    if (item.revision !== revision) {
      throw new ProposalRefusal('stale_revision', `Proposal ${id} is at revision ${item.revision}, not ${revision}.`);
    }
    return item;
  }

  /**
   * Records a finding. A finding the card already holds (`itemId`, or the same finding in the same project) gets
   * the new sources, in any state, so a rejected idea does not come back as new.
   * @param {Record<string, any>} input
   * @param {Record<string, any>} [context]
   */
  function record(input, context = {}) {
    return guarded('proposal.record', context, input.itemId ?? null, (principal) => {
      let content = input.itemId ? null : checkedContent(input);
      let key = content ? findingKey(content.projectId, content.finding) : null;
      let known = content ? all().find(item => item.keys.includes(key)) : existing(input.itemId);
      let added = newEvidence(stateGraph, input.evidence, {
        held: known?.evidence,
        at: now(),
        by: principal.label,
        main: principal.transport?.main === true,
      });
      if (known) {
        if (!added.length) return { ok: true, item: known, duplicate: true };
        let next = changed(known, {
          evidence: [...known.evidence, ...added],
          repeats: known.repeats + 1,
        }, principal, 'repeated');
        save([next], principal);
        return { ok: true, item: next, duplicate: true };
      }
      let at = now();
      let item = changed({
        id: deps.newId('proposal'),
        ...content,
        keys: [key],
        evidence: added,
        repeats: 1,
        state: 'open',
        revision: 1,
        tasks: [],
        history: [],
        createdAt: at,
        updatedAt: at,
      }, {}, principal, 'recorded');
      save([item], principal);
      return { ok: true, item };
    });
  }

  /**
   * Changes the content of an item that is not decided for good. An approved item is locked.
   * @param {ProposalPick & {patch: Record<string, any>}} input
   * @param {Record<string, any>} [context]
   */
  function revise({ id, revision, patch }, context = {}) {
    return guarded('proposal.record', context, id, (principal) => {
      let item = atRevision(id, revision);
      if (!EDITABLE_STATES.includes(item.state)) {
        throw new ProposalRefusal('locked', `A proposal in state ${item.state} cannot be changed.`);
      }
      let content = checkedContent({
        ...item,
        ...patch,
      });
      let fields = CONTENT_FIELDS.filter(field => JSON.stringify(content[field]) !== JSON.stringify(item[field]));
      if (!fields.length) return { ok: true, item };
      let key = findingKey(content.projectId, content.finding);
      let other = all().find(candidate => candidate.id !== item.id && candidate.keys.includes(key));
      if (other) throw new ProposalRefusal('duplicate_finding', `Proposal ${other.id} already holds this finding.`);
      let next = changed(item, {
        ...content,
        keys: [...new Set([...item.keys, key])],
        revision: item.revision + 1,
      }, principal, 'revised', fields.join(', '), Object.fromEntries(fields.map(field => [field, item[field]])));
      save([next], principal);
      return { ok: true, item: next };
    });
  }

  /**
   * The owner defers, rejects or reopens the revision on screen. No task is created.
   * @param {ProposalPick & {decision: string, reason?: string}} input
   * @param {Record<string, any>} [context]
   */
  function decide({ id, revision, decision, reason }, context = {}) {
    return guarded('proposal.decide', context, id, (principal) => {
      let rule = Object.hasOwn(DECISIONS, decision) ? DECISIONS[decision] : null;
      if (!rule) throw new ProposalRefusal('invalid_decision', 'Choose defer, reject or reopen.');
      settle();
      let item = atRevision(id, revision);
      if (item.state === rule.to) return { ok: true, item, duplicate: true };
      if (!rule.from.includes(item.state)) {
        throw new ProposalRefusal('wrong_state', `A proposal in state ${item.state} cannot take ${decision}.`);
      }
      let next = changed(item, { state: rule.to }, principal, decision, String(reason ?? '').trim() || null);
      save([next], principal);
      return { ok: true, item: next };
    });
  }

  // The write-ahead half of an approval: durable before the card exists, and in one synchronous step, so a second
  // approval or a retry after a crash finds the same reserved task.
  function reserve(item, principal) {
    if (!['open', 'needs_review'].includes(item.state)) {
      throw new ProposalRefusal('wrong_state', `A proposal in state ${item.state} cannot be approved.`);
    }
    let projectId = resolvedProject(item.projectId);
    if (!projectId) throw new ProposalRefusal('project_required', 'The target project is not registered.');
    if (!item.acceptanceCriteria.length) {
      throw new ProposalRefusal('criteria_required', 'The proposal has no acceptance criteria.');
    }
    let task = {
      cardId: `${item.id}-task-${item.tasks.length + 1}`,
      projectId,
      revision: item.revision,
      status: 'reserved',
      approvedBy: principal.label,
      approvedAt: now(),
      settledAt: null,
      reason: null,
    };
    let next = changed(item, {
      state: 'approved',
      tasks: [...item.tasks, task],
    }, principal, 'approved', task.cardId);
    save([next], principal);
    return next;
  }

  // The card starts in the orchestrate column of its project. When MAIN takes the root cards of that column, a
  // card there would lose its project, so it gets its orchestrator turn in the scope column instead.
  function placedCard(item, task) {
    let board = ensureBoard(DEFAULT_WORKFLOW_BOARD_ID);
    let input = {
      ...taskCardInput(item, task),
      boardId: board.id,
    };
    let columnId = deps.columnIdByAction(board, 'orchestrate');
    let column = board.columns.find(candidate => candidate.id === columnId);
    if (column && column.automation?.coordinator !== MAIN_SCOPE) {
      return {
        ...input,
        columnId,
      };
    }
    return {
      ...input,
      columnId: deps.columnIdByAction(board, 'scope') ?? undefined,
      metadata: withOrchestratorTurn(input.metadata, 'The owner approved this improvement proposal.', now()),
    };
  }

  // The card is written before the first await of createWorkItem, so no other approval runs in between.
  async function createTask(item, context, principal) {
    let task = item.tasks.at(-1);
    let started = null;
    let refusal = null;
    let card = stateGraph.get(`workflowCards/${task.cardId}`);
    if (!card) {
      started = deps.createWorkItem(placedCard(item, task), {
        ...context,
        principal,
        textSource: PROPOSAL,
      });
      card = stateGraph.get(`workflowCards/${task.cardId}`);
      if (!card) refusal = 'The board did not accept the task card.';
    } else if (card.metadata?.proposal?.id !== item.id) {
      refusal = `Card ${task.cardId} is not the task of this proposal.`;
    }
    if (!refusal) {
      let fresh = read(item.id);
      fresh.tasks.at(-1).status = 'created';
      save([fresh], principal);
    } else {
      // No task exists, so the approval is taken back and the owner can approve again.
      let fresh = read(item.id);
      save([changed(fresh, {
        state: 'needs_review',
        revision: fresh.revision + 1,
        tasks: fresh.tasks.slice(0, -1),
      }, principal, 'not_started', refusal)], principal);
    }
    try {
      await started;
    } catch (error) {
      // A task card that exists is approved work: when its first start fails, the board's own passes start it.
      refusal &&= error.message;
    }
    if (refusal) throw new ProposalRefusal('task_not_created', refusal);
  }

  /**
   * @param {ProposalPick} pick
   * @param {Record<string, any>} context
   * @returns {Promise<ProposalResult>}
   */
  async function approveOne(pick, context) {
    let reserved = guarded('proposal.decide', context, pick?.id, (principal) => {
      let item = existing(pick.id);
      let task = item.tasks.at(-1);
      if (item.state === 'approved' && task.revision === pick.revision) {
        return { ok: true, item, duplicate: true, taskCardId: task.cardId };
      }
      item = reserve(atRevision(pick.id, pick.revision), principal);
      return { ok: true, item, taskCardId: item.tasks.at(-1).cardId };
    });
    if (reserved.ok === false || reserved.item.tasks.at(-1).status !== 'reserved') return reserved;
    let { taskCardId, duplicate } = reserved;
    try {
      await createTask(reserved.item, context, resolvePrincipal(context));
    } catch (error) {
      if (!(error instanceof ProposalRefusal)) throw error;
      return {
        ok: false,
        error: error.code,
        message: error.message,
        item: read(pick.id),
      };
    }
    return {
      ok: true,
      item: read(pick.id),
      taskCardId,
      ...(duplicate ? { duplicate } : {}),
    };
  }

  /**
   * "Approve and start": one task card per approved item. Each item is answered on its own; the rest stay open.
   * @param {{items: ProposalPick[]}} input
   * @param {Record<string, any>} [context]
   * @returns {Promise<{results: ({id: string} & ProposalResult)[]}>}
   */
  async function approve({ items }, context = {}) {
    settle();
    let results = [];
    for (let pick of items) {
      results.push({
        id: pick.id,
        ...await approveOne(pick, context),
      });
    }
    return { results };
  }

  // A decomposed task closes while its children still work, so they decide together. A task that is only waiting,
  // also for a person, is not over.
  function outcomeOf(task) {
    let card = stateGraph.get(`workflowCards/${task.cardId}`);
    if (!card) return { status: 'failed', reason: 'The task card was removed.' };
    let cards = [card, ...deps.descendantCardsOf(card.id)];
    if (!cards.every(deps.cardIsTerminal)) return null;
    let failed = cards.find(member => !deps.cardSucceeded(member));
    if (!failed) return { status: 'done', reason: null };
    return {
      status: 'failed',
      reason: failed.metadata?.resolution?.reason ?? `Card ${failed.id} was rejected.`,
    };
  }

  // Brings the outcome of finished tasks to their items. A failure raises the revision, so an approval that was
  // sent for the earlier attempt cannot start another one.
  function settle() {
    let settled = [];
    let principal = resolvePrincipal({ principal: deps.daemonPrincipal() });
    for (let item of all()) {
      let task = item.tasks.at(-1);
      if (item.state !== 'approved' || task.status !== 'created') continue;
      let outcome = outcomeOf(task);
      if (!outcome) continue;
      let done = outcome.status === 'done';
      settled.push(changed(item, {
        state: done ? 'done' : 'needs_review',
        revision: done ? item.revision : item.revision + 1,
        tasks: [...item.tasks.slice(0, -1), {
          ...task,
          ...outcome,
          settledAt: now(),
        }],
      }, principal, done ? 'done' : 'failed', outcome.reason ?? task.cardId));
    }
    if (settled.length) save(settled, principal);
  }

  /** Board pass: outcomes, then the approvals a crash left without their card. */
  async function reconcile() {
    settle();
    for (let item of all()) {
      if (item.state !== 'approved' || item.tasks.at(-1).status !== 'reserved') continue;
      await createTask(item, {}, deps.daemonPrincipal());
    }
  }

  /**
   * The items, newest first, with whether each one's project is registered, the trial switch, its counters and the
   * state of the tracker rows.
   * @param {Record<string, any>} [context]
   * @param {{since?: number}} [options] counts only what happened since this time
   */
  function list(context = {}, { since } = {}) {
    if (!gate('read', resolvePrincipal(context)).ok) return { items: [] };
    settle();
    let items = all();
    return {
      recording: proposalRecordingEnabled(),
      trackerRows: trackerRowsStatus(stateGraph, proposalRowsEnabled()),
      counters: proposalCounters(stateGraph, items, {
        since,
        cardId: DISCUSSION_CARD_ID,
      }),
      items: items
        .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id))
        .map(item => ({
          ...withProjectName(item),
          keys: undefined,
        })),
    };
  }

  return {
    list,
    /** The items with the outcome of their tasks and the names of their projects, for the Portal's own tracker rows. */
    settledItems() {
      settle();
      return all().map(withProjectName);
    },
    record,
    revise,
    decide,
    approve,
    reconcile,
  };
}
