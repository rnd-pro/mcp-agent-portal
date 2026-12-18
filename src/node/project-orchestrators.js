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
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export const PROJECT_ORCHESTRATOR_SCHEMA = 'project-orchestrator/v1';
export const ORCHESTRATOR_AGENT = 'orchestrator';
const COLLECTION = 'projectOrchestrators';
const RECENT_CARDS = 20;

/**
 * The main repository root of a checkout: the checkout itself, or for a linked git worktree the repository
 * it belongs to. Null when the path is not inside a git repository.
 * @param {string} cwd
 * @returns {string|null}
 */
function repositoryRoot(cwd) {
  try {
    let common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return path.basename(common) === '.git' ? path.dirname(common) : null;
  } catch {
    return null;
  }
}

/**
 * A path in its real form, so a symlinked and a resolved spelling of one directory compare equal.
 * @param {string} target
 * @returns {string}
 */
function realPath(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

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

  // A card without a project id (a tracker row only names a repository) belongs to the registered project
  // whose root is that repository, or the repository a linked worktree was made from.
  function projectIdForPath(cwd) {
    let projects = stateGraph.get('projects');
    if (!projects || typeof projects !== 'object') return null;
    let roots = new Set([realPath(cwd)]);
    let repository = repositoryRoot(cwd);
    if (repository) roots.add(realPath(repository));
    for (let [id, project] of Object.entries(projects)) {
      if (project?.path && roots.has(realPath(project.path))) return id;
    }
    return null;
  }

  function createChat({ projectId, cwd }) {
    return stateGraph.createChat({
      name: `Project orchestrator: ${(projectId && stateGraph.get(`projects/${projectId}`)?.name) || projectId || path.basename(cwd)}`,
      adapter: 'pool',
      agent: ORCHESTRATOR_AGENT,
      projectId,
      goalIntentActive: true,
    }, source).id;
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
  function ensure({ projectId = null, cwd, provider = null }) {
    projectId ??= projectIdForPath(cwd);
    let key = projectOrchestratorKey({
      projectId,
      cwd,
    });
    let record = get(key);
    let sameProvider = !record?.provider || !provider || record.provider === provider;
    let chat = record?.chatId && stateGraph.getChat(record.chatId);
    if (chat) {
      if (!sameProvider && !chat.pendingTaskId) {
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
    ensure,
    recordTurn,
    list,
    findByChat,
    replaceSession,
  };
}

const PLAN_TEXT_LIMIT = 8000;

/**
 * The orchestrator's plan as kept on the card for the execute stage, bounded.
 * @param {string|null} text the turn's final answer
 * @returns {string|null}
 */
export function boundedPlanText(text) {
  // The stage result marker belongs to the orchestrate turn, not to the plan the executor reads.
  let value = String(text ?? '').replace(/^\s*WORKFLOW_RESULT:.*$/gim, '').trim();
  if (!value) return null;
  return value.length > PLAN_TEXT_LIMIT ? `${value.slice(0, PLAN_TEXT_LIMIT)}\n[plan truncated]` : value;
}

/**
 * Prompt block of a project orchestrator turn.
 * @param {object} record project orchestrator record
 * @returns {string}
 */
export function orchestratorTurnBlock(record) {
  return [
    '',
    '',
    'Project orchestrator turn:',
    `- This session is the durable orchestrator of project ${record.projectId ?? record.cwd}; earlier turns in it are this project's history. Use them, and do not redo their discovery.`,
    '- Plan and delegate; do not execute. File edits and non-read-only commands are refused in this stage, for native sub-agents too.',
    '- Either decompose into child cards with `workflow_board` action `decompose` (owners, acceptance criteria, file scopes), or answer with a plan that the execute stage carries out: the steps, the files, the checks, and the executor role it needs.',
    '- Keep discovery small: read what the plan needs; native sub-agents run on the routine model under a concurrency limit.',
    '- You name the next stage; the board moves nothing on its own. End the full plan with a line `NEXT_STAGE: execute` to start its execution: the executor reads that same answer. End with `NEXT_STAGE: audit` to request a new audit. Without such a line the card stays where it is, and `WORKFLOW_RESULT: needs_follow_up` holds it.',
    '- Record the role choice of the stages on the card through `workflow_board` `update_item` with `patch: { metadata: { roleChoice: { execute: { agent, reason }, audit: { agent, reason } } } }`. Each agent is a slug connected to that stage, and each reason is one short sentence. The board routes the stage to that agent; a slug outside the stage is refused with its reason, and the audit agent must differ from the executor.',
  ].join('\n');
}

/**
 * Prompt block of an execute run that carries the project orchestrator's plan.
 * @param {object} card workflow card
 * @returns {string}
 */
export function executionPlanBlock(card) {
  let plan = card?.metadata?.plan;
  if (!plan?.text) return '';
  return [
    '',
    '',
    `Plan from the project orchestrator (run ${plan.runId}); carry it out and report against it:`,
    '<<<',
    plan.text,
    '>>>',
  ].join('\n');
}
