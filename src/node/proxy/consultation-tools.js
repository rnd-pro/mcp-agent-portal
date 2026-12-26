// Consultation: a bounded child request an agent run sends through the Portal. The peer answers once, on
// the consult stage route of the resource policy, and the answer goes back to the run that asked, which
// owns the decision. Agent Pool `consult_peer` runs it as a child of the initiator's task (its cost is
// added to that task) and refuses it beyond the delegation limits: a consultation from a consultation,
// more than maxConsultations per initiator, or past maxSpendUsd of their cost. The mode (advisory by
// default, investigative or review) and the resources it reads come from the resource policy layers
// (modelRouting.consultations), the initiator's task scope and the request; Agent Pool resolves and
// enforces them (consultation-modes.js, consultation-guard.js).
import { resolveRoute } from '../resource-policy/resolve-route.js';
import { recordConsultationAnswer } from '../chat-events/consultation-events.js';
import { chatOfTask, stateGraphOf } from '../chat-events/task-chat.js';
import { CONSULTATION_MODES, CONSULTATION_RESOURCES } from '../../../packages/agent-pool-mcp/src/runner/consultation-modes.js';
import { consultationTarget } from '../../../packages/agent-pool-mcp/src/tools/consult-route.js';
import { runCeilingSeconds } from '../../../packages/agent-pool-mcp/src/runner/config.js';

import { taskHistory } from '../orchestration/task-history.js';
import { savedSessionOf } from '../session-id.js';

const activeConsultations = new Set();

async function consultantChatFor(proxyManager, parentTaskId, projectId, route, args) {
  if (!parentTaskId) return null;
  let sg = await stateGraphOf(proxyManager?.stateGraph ?? proxyManager?.workflowBoardService?.orchestration?.stateGraph);
  let run = typeof sg.get === 'function' ? taskHistory(sg).byTask.get(parentTaskId) : null;
  let parentChatId = chatOfTask(proxyManager, sg, parentTaskId) ?? run?.sessionChatId ?? run?.chatId;
  if (!parentChatId) return null;
  let parent = sg.getChat(parentChatId);
  let workItemKey = run?.cardId ?? parent?.workItemKey ?? parentTaskId;
  let scope = JSON.stringify([parent?.projectId ?? projectId, route.provider, route.model, args.mode ?? 'advisory',
    [...(Array.isArray(args.resources) ? args.resources : [])].sort(), args.cwd ?? run?.workingDir]);
  let existing = sg.listChats().find(chat => chat.agent === 'consultant' && chat.workItemKey === workItemKey
    && chat.consultationScope === scope && !chat.archivedAt);
  if (existing) return { sg, chatId: existing.id, sessionId: savedSessionOf(sg.getChat(existing.id)), grant: existing.consultationGrant };
  let created = sg.createChat({
    name: 'Consultant',
    agent: 'consultant',
    parentChatId,
    workItemKey,
    projectId: projectId ?? parent?.projectId ?? null,
  }, 'consultation');
  sg.merge(`chats/${created.id}`, { consultationScope: scope }, 'consultation');
  return { sg, chatId: created.id, sessionId: null };
}

const ANSWER_MARGIN_SECONDS = 90;
// The peer's limits count from its start (Agent Pool excludes a wait for capacity), so the request also
// allows for that wait. Past it the caller gets no verdict; the peer's result stays on its task.
const CAPACITY_WAIT_SECONDS = 1800;

export const CONSULTATION_TOOLS = [
  {
    name: 'request_consultation',
    description: 'Ask a peer for one review of a proposal and get its verdict (AGREE, SUGGEST_CHANGES or DISAGREE) back in this call. Modes: advisory (default) answers from your context without tools; investigative reads the granted resources (Team Memory, project files, Project Graph, git) and returns its evidence; review independently checks an artifact against its acceptance criteria. The resource policy sets the default and allowed modes and resources. Every mode is read-only and never acts for you. The peer runs on the consult route as a child of your run: its cost is counted on your run, and the delegation limits apply. You keep the decision and the implementation. Use it when a second opinion changes the decision; do not consult for routine work.',
    inputSchema: {
      type: 'object',
      properties: {
        context: {
          type: 'string',
          description: 'What the work is, its constraints and requirements.',
        },
        proposal: {
          type: 'string',
          description: 'The proposal or decision to review.',
        },
        previous_rounds: {
          type: 'string',
          description: 'Summary of earlier rounds when you revised the proposal.',
        },
        projectId: {
          type: 'string',
          description: 'Agent Portal project ID, for the project limits and route.',
        },
        cwd: {
          type: 'string',
          description: 'Checkout the peer may read.',
        },
        timeout: {
          type: 'number',
          description: 'Run time in seconds, at most the consult route\'s hard limit.',
        },
        mode: {
          type: 'string',
          enum: CONSULTATION_MODES,
          description: 'advisory, investigative or review; default: the resource policy\'s.',
        },
        resources: {
          type: 'array',
          items: {
            type: 'string',
            enum: CONSULTATION_RESOURCES,
          },
          description: 'Resources an investigative or review consultation may read, within the granted ones; default: every granted one.',
        },
        acceptance: {
          type: 'string',
          description: 'Acceptance criteria of the artifact (review).',
        },
        artifacts: {
          type: 'string',
          description: 'Artifact paths and revisions to review (review).',
        },
      },
      required: [
        'context',
        'proposal',
      ],
    },
  },
];

export function isConsultationTool(toolName = '') {
  return CONSULTATION_TOOLS.some(tool => tool.name === toolName);
}

function refused(text, structuredContent = {}) {
  return {
    content: [{ type: 'text', text }],
    structuredContent,
    isError: true,
  };
}

/**
 * @param {object} proxyManager
 * @param {string} toolName
 * @param {object} args
 * @param {object} options
 * @param {string} options.source `mcp-http` for an agent run through the hub, else the Portal's own session
 * @param {{verifiedTaskId?: string, verifiedSlug?: string}} [options.context] the hub session's verified binding
 * @param {typeof resolveRoute} [options.resolve]
 * @param {typeof recordConsultationAnswer} [options.record] the answer as an event in the initiator's chat
 */
export async function handleConsultationTool(proxyManager, toolName, args = {}, {
  source,
  context = {},
  resolve = resolveRoute,
  record = recordConsultationAnswer,
} = {}) {
  if (!isConsultationTool(toolName)) return refused(`Unknown consultation tool: ${toolName}`);
  if (typeof proxyManager?.requestFromChild !== 'function') return refused('Agent Pool is not available.');
  // A hub caller is an agent run: without a verified task binding there is no initiator to return the
  // answer to or count its cost on.
  let parentTaskId = context.verifiedTaskId ?? null;
  if (source === 'mcp-http' && !parentTaskId) {
    return refused('A consultation needs the verified task of the run that asks; this session has none.', {
      reason: 'no_initiator',
    });
  }
  let projectId = args.projectId ?? args.project_id ?? null;
  let target = consultationTarget();
  let route = resolve({
    stage: 'consult',
    projectId,
    ...(target ? { provider: target.provider, model: target.model } : {}),
  });
  if (route.refused) return refused(route.message, { routing: route });
  if (target) route = { ...route, ...target.binding };
  let consultant = await consultantChatFor(proxyManager, parentTaskId, projectId, route, args);
  if (consultant && activeConsultations.has(consultant.chatId)) return refused('Consultant is already reviewing this task.');
  if (consultant) activeConsultations.add(consultant.chatId);
  try {
    let ceilingSeconds = runCeilingSeconds(route.limits?.hardSeconds ?? 0);
    let answer = await proxyManager.requestFromChild('agent-pool', 'tools/call', {
      name: 'consult_peer',
      arguments: {
        context: args.context,
        proposal: args.proposal,
        ...(args.previous_rounds ? { previous_rounds: args.previous_rounds } : {}),
        ...(args.cwd ? { cwd: args.cwd } : {}),
        ...(args.timeout ? { timeout: args.timeout } : {}),
        ...(args.mode ? { mode: args.mode } : {}),
        ...(Array.isArray(args.resources) ? { resources: args.resources } : {}),
        ...(args.acceptance ? { acceptance: args.acceptance } : {}),
        ...(args.artifacts ? { artifacts: args.artifacts } : {}),
        route,
        ...(consultant?.sessionId ? { session_id: consultant.sessionId, consultation_grant: consultant.grant } : {}),
        ...(parentTaskId ? { parent_task_id: parentTaskId } : {}),
        ...(projectId ? { project_id: projectId } : {}),
        wait: true,
      },
    }, (ceilingSeconds + ANSWER_MARGIN_SECONDS + CAPACITY_WAIT_SECONDS) * 1000);
    await record(answer, {
      proxyManager,
      parentTaskId,
      agent: context.verifiedSlug ?? null,
    }).catch(error => console.warn(`[consultation] the answer was not recorded in the chat: ${error.message}`));
    if (consultant && answer?.structuredContent?.parentTaskId === parentTaskId && !answer.structuredContent.refused) {
      let result = answer?.structuredContent;
      let returned = result?.sessionId ?? null;
      if (returned && result.consultationGrant) consultant.sg.merge('chats/' + consultant.chatId, { consultationGrant: result.consultationGrant }, 'consultation');
      let known = consultant.sg.getChat(consultant.chatId)?.messages?.some(message =>
        message.role === 'agent' && message.taskId === result.taskId);
      if (result.taskId && !known && result.status === 'done') {
        consultant.sg.appendChatMessage(consultant.chatId, { role: 'user', text: args.proposal, taskId: result.taskId });
        consultant.sg.appendChatMessage(consultant.chatId, { role: 'agent', text: result.response, taskId: result.taskId });
      }
      if (returned && returned !== consultant.sessionId) consultant.sg.updateChatSession?.(consultant.chatId, returned);
      await record(answer, { proxyManager, parentTaskId, agent: 'consultant', chatId: consultant.chatId })
        .catch(error => console.warn(`[consultation] the answer was not recorded in the consultant chat: ${error.message}`));
    }
    if (answer?.structuredContent?.consultationGrant) delete answer.structuredContent.consultationGrant;
    if (answer?.structuredContent?.sessionId) delete answer.structuredContent.sessionId;
    return answer;
  } finally {
    if (consultant) activeConsultations.delete(consultant.chatId);
  }
}
