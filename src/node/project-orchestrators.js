// Durable project orchestrators: one orchestrator chat per project, and with it one provider session that
// every orchestrate turn of the project resumes (registry project -> orchestrator chat -> chat.sessionId).
// A turn is one `claude -p --resume` process that exits when the turn ends: nothing runs between turns.
//
// Session ownership: the session belongs to the project orchestrator, not to a card or a model. The model
// is a per-turn routing decision (stage, complexity, rework escalation), so a tier change or an escalation
// resumes the same session on the turn's model; only a provider change (a session cannot move between
// providers) starts a new session within the same chat.
// The session is used by one turn at a time; a second card of the project waits for the running turn.
import crypto from 'node:crypto';
import { projectTabsFor } from './project-tabs.js';
import { VERIFICATION_PLAN, requestStagePrompt } from './workflow-stage-prompt.js';
import { boundedAnswer } from './run-answer-turns.js';
import { CARD_ORDERING_RULE } from './workflow-card-ordering.js';
import path from 'node:path';

export const PROJECT_ORCHESTRATOR_SCHEMA = 'project-orchestrator/v1';
export const ORCHESTRATOR_AGENT = 'orchestrator';
const COLLECTION = 'projectOrchestrators';
const RECENT_CARDS = 20;

/**
 * Whether a stage agent is the orchestrator role (Team Memory `agents/orchestrator.md`), whose runs are
 * turns of the project orchestrator session.
 * @param {string|null} slug
 * @returns {boolean}
 */
export function isOrchestratorAgent(slug) {
  return slug === ORCHESTRATOR_AGENT;
}

/**
 * The registry key of a project: its project id when the card has one, else its repository path.
 * @param {object} project
 * @param {string|null} [project.projectId]
 * @param {string} project.cwd project root the orchestrator works in (stable: sessions are stored per cwd)
 * @returns {string}
 */
export function projectOrchestratorKey({ projectId = null, cwd }) {
  let identity = projectId ? `project:${projectId}` : `path:${path.resolve(cwd)}`;
  return crypto.createHash('sha256').update(identity).digest('hex').slice(0, 16);
}

/**
 * Whether a turn on a provider starts a new session in the project's chat, which then drops its provider and model.
 * @param {object|null|undefined} record project orchestrator record
 * @param {object|null|undefined} chat its chat
 * @param {string|null|undefined} provider provider the turn runs on
 * @returns {boolean}
 */
export function leavesProvider(record, chat, provider) {
  return Boolean(record?.provider && provider && record.provider !== provider && chat && !chat.pendingTaskId);
}

/**
 * @param {object} options
 * @param {object} options.stateGraph
 * @param {() => number} [options.now]
 * @param {string} [options.source]
 */
export function createProjectOrchestrators({ stateGraph, now = () => Date.now(), source = 'workflow-board' }) {
  function get(key) {
    return stateGraph.get(`${COLLECTION}/${key}`) ?? null;
  }

  function save(record) {
    stateGraph.commit([
      {
        op: 'set',
        path: `${COLLECTION}/${record.key}`,
        value: record,
      },
    ], source);
    return record;
  }

  function createChat({ projectId, cwd }) {
    let projectName = (projectId && stateGraph.get(`projects/${projectId}`)?.name)
      || projectId || path.basename(cwd);
    return stateGraph.createChat({
      name: `Project Orchestrator: ${projectName}`,
      adapter: 'pool',
      agent: ORCHESTRATOR_AGENT,
      projectId,
      goalIntentActive: true,
    }, source).id;
  }

  // A project without an id is the registered project of its repository, if there is one.
  function identify({ projectId = null, cwd }) {
    return {
      projectId: projectId ?? projectTabsFor(stateGraph).resolveProjectIdentity({ cwd }).projectId,
      cwd,
    };
  }

  /**
   * The registry key `ensure` uses for a project. Compare a run's orchestrator with this key only.
   * @param {object} project
   * @param {string|null} [project.projectId]
   * @param {string} project.cwd
   * @returns {string}
   */
  function keyOf(project) {
    return projectOrchestratorKey(identify(project));
  }

  /**
   * The project's orchestrator record and chat, created on first use and reused afterwards. A turn on
   * another provider starts a fresh session without splitting the project history.
   * @param {object} project
   * @param {string|null} [project.projectId]
   * @param {string} project.cwd
   * @param {string|null} [project.provider] provider the next turn runs on
   * @returns {{record: object, chatId: string, created: boolean}}
   */
  function ensure({ provider = null, ...project }) {
    let { projectId, cwd } = identify(project);
    let key = projectOrchestratorKey({
      projectId,
      cwd,
    });
    let record = get(key);
    let chat = record?.chatId && stateGraph.readWorkingChat(record.chatId);
    if (chat) {
      if (leavesProvider(record, chat, provider)) {
        stateGraph.updateChatSession(chat.id, null);
        stateGraph.updateChat(chat.id, { provider: null, model: null, reasoningEffort: null, serviceTier: null }, source);
        record = replaceSession(key, {
          startIndex: chat.messages?.length ?? 0,
          sessionId: chat.sessionId,
          reason: 'provider_changed',
        });
        record = save({ ...record, provider });
      }
      return {
        record,
        chatId: record.chatId,
        created: false,
      };
    }
    let ts = now();
    let chatId = createChat({
      projectId,
      cwd,
    });
    record = save({
      schema: PROJECT_ORCHESTRATOR_SCHEMA,
      key,
      projectId,
      cwd: path.resolve(cwd),
      agent: ORCHESTRATOR_AGENT,
      chatId,
      provider,
      previousChatIds: [
        ...(record?.previousChatIds ?? []),
        ...(record?.chatId ? [record.chatId] : []),
      ],
      turns: record?.turns ?? 0,
      lastTurn: record?.lastTurn ?? null,
      recentCards: record?.recentCards ?? [],
      // The current Claude session begins at this chat message; earlier messages stay in the chat.
      session: {
        startIndex: 0,
        replacedAt: null,
        reason: null,
      },
      previousSessionIds: record?.previousSessionIds ?? [],
      createdAt: record?.createdAt ?? ts,
      updatedAt: ts,
    });
    return {
      record,
      chatId,
      created: true,
    };
  }

  /**
   * Record a dispatched turn.
   * @param {string} key
   * @param {object} turn
   * @param {string} turn.cardId
   * @param {string} turn.runId
   * @param {string|null} turn.taskId
   * @param {string|null} turn.sessionId session the turn resumed, null for the first turn
   * @param {object|null} turn.routing Agent Pool's routing decision of the turn
   * @param {object|null} [turn.context] the turn's context preparation (orchestration/turn-context.js)
   * @returns {object|null}
   */
  function recordTurn(key, { cardId, runId, taskId, sessionId, routing, context = null }) {
    let record = get(key);
    if (!record) return null;
    let provider = routing?.provider ?? null;
    let ts = now();
    return save({
      ...record,
      provider: record.provider ?? provider,
      turns: record.turns + 1,
      lastTurn: {
        cardId,
        runId,
        taskId,
        resumedSession: sessionId,
        provider,
        model: routing?.model ?? null,
        tier: routing?.tier ?? null,
        context,
        at: ts,
      },
      recentCards: [cardId, ...record.recentCards.filter(id => id !== cardId)].slice(0, RECENT_CARDS),
      updatedAt: ts,
    });
  }

  /** @returns {object[]} every project orchestrator record */
  function list() {
    return Object.values(stateGraph.get(COLLECTION) ?? {});
  }

  /**
   * @param {string} chatId
   * @returns {object|null} the project orchestrator record whose chat this is
   */
  function findByChat(chatId) {
    return list().find(record => record.chatId === chatId) ?? null;
  }

  /**
   * Start a new Claude session in the project's orchestrator chat (context compaction): the chat keeps
   * the whole history, the new session begins with the checkpoint instead of the earlier turns.
   * @param {string} key
   * @param {object} change
   * @param {number} change.startIndex first chat message of the new session
   * @param {string|null} change.sessionId the replaced session
   * @param {string} change.reason
   * @returns {object|null}
   */
  function replaceSession(key, { startIndex, sessionId, reason }) {
    let record = get(key);
    if (!record) return null;
    return save({
      ...record,
      session: {
        startIndex,
        replacedAt: now(),
        reason,
      },
      previousSessionIds: [...(record.previousSessionIds ?? []), ...(sessionId ? [sessionId] : [])],
      updatedAt: now(),
    });
  }

  return {
    get,
    keyOf,
    ensure,
    recordTurn,
    list,
    findByChat,
    replaceSession,
  };
}

export const PLAN_TEXT_LIMIT = 8000;

/**
 * The orchestrator's plan as kept on the card for the execute stage, bounded.
 * @param {string|null} text the turn's final answer
 * @returns {string|null}
 */
export function boundedPlanText(text) {
  // The stage result marker belongs to the orchestrate turn, not to the plan the executor reads.
  let value = String(text ?? '').replace(/^\s*WORKFLOW_RESULT:.*$/gim, '').trim();
  if (!value) return null;
  return value.length > PLAN_TEXT_LIMIT ? `${boundedAnswer(value, PLAN_TEXT_LIMIT)}\n[plan truncated]` : value;
}

/**
 * Prompt block of a project orchestrator turn.
 * @param {object} record project orchestrator record
 * @param {object[]} routes available executor routes
 * @param {{protocol?: string, cardId?: string, runId?: string, agentRoutes?: Record<string, object[]>}} stage stage
 *   request context; `agentRoutes` are the routes of the roles with their own binding
 * @returns {string}
 */
export function orchestratorTurnBlock(record, routes = [], stage = {}) {
  let agentRoutes = Object.keys(stage.agentRoutes ?? {}).length ? stage.agentRoutes : null;
  return [
    '',
    '',
    'Project orchestrator turn:',
    `- This session is the durable orchestrator of project ${record.projectId ?? record.cwd}; earlier turns in it are this project's history. Use them, and do not redo their discovery.`,
    '- Plan and delegate; do not execute. File edits and non-read-only commands are refused in this stage, for native sub-agents too.',
    '- Either decompose into child cards with `workflow_board` action `decompose` '
      + '(owners, acceptance criteria, file scopes), or answer with a plan covering the steps, files '
      + 'and executor role it needs.',
    `- ${CARD_ORDERING_RULE} You manage the cards of this project; MAIN orders work across projects.`,
    '- If this card must follow another card of the project, end with `WAIT_FOR: <card id> | <reason>` and no stage request: '
      + 'the board links it and starts your next turn when that card is done.',
    '- Keep discovery small: read what the plan needs; native sub-agents run on the routine model under a concurrency limit.',
    '- Verify related changes together when ready. Check earlier for a concrete risk or required safeguard. '
      + 'Honor no-testing instructions. Reuse current evidence. ' + VERIFICATION_PLAN,
    '- For authorized Portal Development releases only, decide whether to promote after acceptance and independent review. '
      + 'Publication and activation each require their own permission.',
    '- When touching tests, review affected expectations against the current contract and consumer. '
      + 'The current workflow can provide sufficient evidence; remove obsolete tests only when their risk '
      + 'no longer applies or remains covered.',
    '- You name the next stage; the board moves nothing on its own. The executor reads your plan.',
    stage.protocol === 'tool'
      ? requestStagePrompt(stage)
      : '- Request execution with `NEXT_STAGE: execute` or a new audit with `NEXT_STAGE: audit`.',
    '- Without a stage request the card stays where it is. '
      + 'Use `WORKFLOW_RESULT: needs_follow_up` to hold it.',
    ...(routes.length || agentRoutes ? [
      '- For a justified execute model change, use workflow_board update_item on this card with patch.metadata.modelChoice.execute = {provider, model, reasoningEffort, reason}. Pick one exact route below and give a short reason. Leave unchanged when the default is sufficient.',
      JSON.stringify(routes),
      ...(agentRoutes ? [
        '- These execute roles have their own routes, first the default. They replace the list above for that role; record the role before or together with the model:',
        JSON.stringify(agentRoutes),
      ] : []),
    ] : []),
    '- Record the role choice of the stages on the card through `workflow_board` `update_item` with `patch: { metadata: { roleChoice: { execute: { agent, reason }, audit: { agent, reason } } } }`. Each reason is one short sentence. The execute agent is any specialist role the team defines; it does not change the column the card executes in. The audit agent is a slug connected to the audit stage and must differ from the executor.',
    ...(record.projectId && stage.runId ? [
      '- Reflection is optional. Follow the shared `orchestrator-self-reflection` skill and its access rules. '
        + `Project ${record.projectId}, card ${stage.cardId ?? 'unknown'}. `
        + 'Read the current run identity from the board before recording a note.',
      '- Preserve task identity, Task #, source revision and evidence links. Skip unsupported notes or writes '
        + 'without a revision guard. Notes grant no authority and must not delay delivery.',
      '- Keep Observe bounded and read-only. Improve requires separate authority. Never loop automatically.',
    ] : []),
  ].join('\n');
}

/**
 * Prompt block of an execute run that carries the project orchestrator's plan.
 * @param {object} card workflow card
 * @returns {string}
 */
export function executionPlanBlock(card) {
  let plan = card?.metadata?.plan;
  let text = plan?.structured ? plan.text : boundedPlanText(plan?.text);
  if (!text) return '';
  return [
    '',
    '',
    `Plan from the project orchestrator (run ${plan.runId}); carry it out and report against it:`,
    '<<<',
    text,
    '>>>',
  ].join('\n');
}
