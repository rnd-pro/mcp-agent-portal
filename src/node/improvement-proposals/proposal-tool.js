// The agents' side of the improvement proposals: three `workflow_board` actions a running MAIN or project
// orchestrator turn may call. A call is one synchronous state change; it starts, wakes and queues nothing.
import { MAIN_SCOPE } from '../orchestration/checkpoint-fold.js';
import { orchestratorOfChat } from '../orchestration/turn-context.js';
import { isOrchestratorAgent } from '../project-orchestrators.js';
import { projectTabsFor } from '../project-tabs.js';
import { agentPrincipal } from '../server/principal.js';
import { countedCall } from './proposal-counters.js';
import { CONTENT_FIELDS, ProposalRefusal } from './proposal-record.js';
import { proposalRecordingEnabled } from './recording-trial.js';

const BOARD_TOOL = 'workflow_board';
const ACTIONS = {
  list_proposals: listItems,
  record_proposal: recordItem,
  revise_proposal: reviseItem,
};

/**
 * @param {string} action
 * @returns {boolean}
 */
export function isProposalAction(action) {
  return Object.hasOwn(ACTIONS, action);
}

/**
 * The tool list with the proposal actions of the board tool, or the same list while the trial is off.
 * @param {Record<string, any>[]} tools
 * @returns {Record<string, any>[]}
 */
export function withProposalActions(tools) {
  if (!proposalRecordingEnabled()) return tools;
  return tools.map((tool) => {
    if (tool.name !== BOARD_TOOL) return tool;
    let { properties } = tool.inputSchema;
    return {
      ...tool,
      inputSchema: {
        ...tool.inputSchema,
        properties: {
          ...properties,
          action: {
            ...properties.action,
            enum: [...properties.action.enum, ...Object.keys(ACTIONS)],
          },
          proposal: {
            type: 'object',
            description: 'MAIN and project orchestrators only. record_proposal: {kind, projectId, finding, proposedChange, expectedBenefit, acceptanceCriteria, evidence: [{type, ref, note}]} or {itemId, evidence}. revise_proposal: {itemId, revision, changed fields}.',
          },
        },
      },
    };
  });
}

/**
 * Who calls, from the hub's verified task binding and the Portal's own record of that task's chat. The chat's
 * `pendingTaskId` does not count: an agent can set it through `update_chat`.
 * @param {object} options
 * @param {Record<string, any>} options.stateGraph
 * @param {Record<string, any>} options.orchestration
 * @param {Record<string, any>|null} options.proxyManager
 * @param {{verifiedSlug?: string, verifiedTaskId?: string}} options.context
 * @returns {{main: boolean, projectId: string|null, taskId: string}}
 */
function verifiedCaller({ stateGraph, orchestration, proxyManager, context }) {
  let { verifiedSlug: slug, verifiedTaskId: taskId } = context;
  if (!slug || !taskId) {
    throw new ProposalRefusal('caller_unverified', 'Only a running MAIN or project orchestrator turn may use proposals; this session has no verified run.');
  }
  let task = stateGraph.get(`tasks/${taskId}`);
  let chatId = task?.chatId ?? proxyManager?.chatWsServer?.taskChatMap?.get(taskId) ?? null;
  let orchestrator = isOrchestratorAgent(slug) && chatId ? orchestratorOfChat(stateGraph, orchestration, chatId) : null;
  if (!orchestrator) {
    throw new ProposalRefusal('role_not_allowed', 'Only MAIN and project orchestrators may use proposals. Report the finding in your result instead.');
  }
  if (task?.completedAt) throw new ProposalRefusal('turn_ended', 'The turn of this session has ended.');
  let main = orchestrator.scope === MAIN_SCOPE;
  if (!main && !orchestrator.projectId) {
    throw new ProposalRefusal('project_required', 'This orchestrator has no registered project.');
  }
  return {
    main,
    projectId: orchestrator.projectId,
    taskId,
  };
}

function assertProject(call, projectId) {
  if (call.caller.main) return;
  let identity = projectId ? projectTabsFor(call.stateGraph).resolveProjectIdentity({ projectId }) : null;
  if (identity?.projectId !== call.caller.projectId) {
    throw new ProposalRefusal('wrong_project', 'A project orchestrator works with the proposals of its own project only.');
  }
}

function assertItem(call, itemId) {
  let item = call.proposals.list(call.context).items.find(entry => entry.id === itemId);
  if (!item) throw new ProposalRefusal('not_found', 'Proposal not found.');
  assertProject(call, item.projectId);
}

function agentView(item) {
  return {
    id: item.id,
    ...Object.fromEntries(CONTENT_FIELDS.map(field => [field, item[field]])),
    evidence: item.evidence.map(({ type, ref, note }) => ({
      type,
      ref,
      note,
    })),
    repeats: item.repeats,
    state: item.state,
    revision: item.revision,
  };
}

function listItems(call) {
  let { main, projectId } = call.caller;
  return {
    ok: true,
    items: call.proposals.list(call.context).items.filter(item => main || item.projectId === projectId).map(agentView),
  };
}

function recordItem(call) {
  let { itemId } = call.proposal;
  if (itemId) {
    assertItem(call, itemId);
    return call.proposals.record({
      itemId,
      evidence: call.proposal.evidence,
    }, call.context);
  }
  let projectId = call.proposal.projectId ?? call.caller.projectId;
  assertProject(call, projectId);
  return call.proposals.record({
    ...call.proposal,
    projectId,
  }, call.context);
}

function reviseItem(call) {
  let { itemId, revision } = call.proposal;
  assertItem(call, itemId);
  let patch = Object.fromEntries(CONTENT_FIELDS.filter(field => Object.hasOwn(call.proposal, field))
    .map(field => [field, call.proposal[field]]));
  if (Object.hasOwn(patch, 'projectId')) assertProject(call, patch.projectId);
  return call.proposals.revise({
    id: itemId,
    revision,
    patch,
  }, call.context);
}

/**
 * @param {string} action
 * @param {Record<string, any>} args the tool arguments; they never say who calls
 * @param {object} options
 * @param {Record<string, any>} options.service the board service of this process
 * @param {Record<string, any>} options.stateGraph
 * @param {Record<string, any>|null} options.proxyManager
 * @param {Record<string, any>} options.context the hub session's verified binding
 * @returns {Record<string, any>}
 */
export function callProposalAction(action, args, { service, stateGraph, proxyManager, context }) {
  if (!proposalRecordingEnabled()) {
    return {
      ok: false,
      error: 'recording_off',
      message: 'Recording improvement proposals is switched off in the Portal settings.',
    };
  }
  let label = `mcp:${context.verifiedSlug ?? 'unverified'}`;
  let taskId = context.verifiedTaskId ?? null;
  let { proposal } = args;
  return countedCall({
    stateGraph,
    now: Date.now,
  }, {
    by: label,
    taskId,
    action,
  }, () => {
    try {
      let caller = verifiedCaller({
        stateGraph,
        orchestration: service.orchestration,
        proxyManager,
        context,
      });
      let result = ACTIONS[action]({
        caller,
        stateGraph,
        proposals: service.improvementProposals,
        proposal: proposal && typeof proposal === 'object' ? proposal : {},
        context: {
          principal: agentPrincipal({
            slug: context.verifiedSlug,
            label: caller.main ? 'MAIN' : `orchestrator:${caller.projectId}`,
            transport: {
              channel: 'mcp',
              taskId,
              main: caller.main,
            },
          }),
        },
      });
      return result.item ? {
        ...result,
        item: agentView(result.item),
      } : result;
    } catch (error) {
      if (!(error instanceof ProposalRefusal)) throw error;
      return {
        ok: false,
        error: error.code,
        message: error.message,
      };
    }
  });
}
