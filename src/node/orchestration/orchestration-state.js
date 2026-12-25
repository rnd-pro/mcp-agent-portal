// Durable orchestration state of one Portal installation: the logical MAIN session for all projects
// (`orchestrationMain`: its chat and Claude session) and the checkpoints of MAIN and every project
// orchestrator. Board and owner turns share MAIN's chat and restore its checkpoint in turn-context.js.
import { MAIN_SCOPE, endedLinkId } from './checkpoint-fold.js';
import { createOrchestrationCheckpoints } from './checkpoints.js';
import { appendJournalEvent, journalEvent, journalEventId } from './orchestration-journal.js';

export const MAIN_SCHEMA = 'orchestration-main/v1';
const MAIN_PATH = 'orchestrationMain';
const JOURNAL_PATH_PREFIX = 'workflowTransitions/';
// Journal events after which the checkpoints are consolidated: decisions, scope changes, hand-offs,
// blockers and stage results. A started run alone waits for the next of these.
const CONSOLIDATING_EVENT_TYPES = new Set(['intake', 'decision', 'dependency', 'delivery', 'runtime', 'escalation', 'transition', 'revision', 'decomposition']);

/**
 * @param {object} options
 * @param {object} options.stateGraph
 * @param {import('./checkpoints.js').CheckpointSources} options.sources
 * @param {() => number} [options.now]
 * @param {string} [options.source]
 */
export function createOrchestrationState({ stateGraph, sources, now = () => Date.now(), source = 'orchestration' }) {
  let checkpoints = createOrchestrationCheckpoints({
    stateGraph,
    sources,
    source,
  });

  function main() {
    return stateGraph.get(MAIN_PATH) ?? null;
  }

  function saveMain(record) {
    stateGraph.commit([
      {
        op: 'set',
        path: MAIN_PATH,
        value: record,
      },
    ], source);
    return record;
  }

  /**
   * The MAIN record and its chat, created on first use. A chat that was deleted is replaced; the old
   * chat id stays in `previousChatIds`.
   * @returns {object}
   */
  function ensureMain() {
    let record = main();
    if (record?.chatId && stateGraph.readChatSnapshot(record.chatId)) return record;
    let chat = stateGraph.createChat({
      name: 'Workspace Coordinator: all projects',
      adapter: 'pool',
      agent: 'orchestrator',
      projectId: null,
      goalIntentActive: true,
    }, source);
    let ts = now();
    return saveMain({
      schema: MAIN_SCHEMA,
      chatId: chat.id,
      previousChatIds: [
        ...(record?.previousChatIds ?? []),
        ...(record?.chatId ? [record.chatId] : []),
      ],
      session: {
        startIndex: 0,
        replacedAt: null,
        reason: null,
      },
      previousSessionIds: record?.previousSessionIds ?? [],
      createdAt: record?.createdAt ?? ts,
      updatedAt: ts,
    });
  }

  /**
   * Start a new Claude session for MAIN in the same chat: the chat keeps the whole history, and the new
   * session's context begins with the checkpoint instead of the earlier turns.
   * @param {object} change
   * @param {number} change.startIndex first chat message of the new session
   * @param {string|null} change.sessionId the replaced session
   * @param {string} change.reason
   * @returns {object}
   */
  function replaceMainSession({ startIndex, sessionId, reason }) {
    let record = ensureMain();
    return saveMain({
      ...record,
      session: {
        startIndex,
        replacedAt: now(),
        reason,
      },
      previousSessionIds: [...record.previousSessionIds, ...(sessionId ? [sessionId] : [])],
      updatedAt: now(),
    });
  }

  /**
   * Append a MAIN record to the journal once (see orchestration-journal.js).
   * @param {Parameters<typeof appendJournalEvent>[1]} input
   * @returns {{event: object, created: boolean}}
   */
  function record(input) {
    return appendJournalEvent(stateGraph, {
      at: now(),
      ...input,
    }, source);
  }

  // Journal commits only mark what changed; the fold runs at the consolidation points (MAIN intake, the
  // end of a reconcile pass, before an orchestrator turn), never inside a commit.
  let dirtyCards = new Set();
  let dirtyMain = false;
  function onCommit({ ops }) {
    for (let op of ops) {
      if (op.op !== 'set' || !op.path.startsWith(JOURNAL_PATH_PREFIX) || !CONSOLIDATING_EVENT_TYPES.has(op.value?.eventType)) continue;
      if (op.value.cardId) dirtyCards.add(op.value.cardId);
      else dirtyMain = true;
    }
  }
  stateGraph.on?.('commit', onCommit);

  function recordOnCard(id, cardId, reason, dependency) {
    let card = cardId ? sources.card(cardId) : null;
    if (!card) return 0;
    let { created } = record({
      id: journalEventId('dependency', id),
      eventType: 'dependency',
      boardId: card.boardId,
      cardId: card.id,
      reason,
      records: [
        {
          type: 'dependency',
          ...dependency,
        },
      ],
    });
    return created ? 1 : 0;
  }

  function counterpartOf(dependency, outcome) {
    return {
      from: dependency.to,
      to: dependency.from,
      relation: dependency.relation === 'depends_on' ? 'required_by' : 'related',
      crossProject: true,
      counterpart: true,
      ...outcome,
    };
  }

  function label(endpoint) {
    return endpoint.taskId ?? endpoint.cardId;
  }

  function isRecorded(id) {
    return journalEvent(stateGraph, id) !== null;
  }

  function isClosed(cardId) {
    let card = sources.card(cardId);
    return Boolean(card) && ['done', 'rejected'].includes(sources.columnKind(card.boardId, card.columnId));
  }

  // An earlier version took a refused move for a close and told both cards that their link had ended. Those records stay
  // in the journal, so MAIN takes them back once; the real end is then told under an id of its own.
  function reopenWronglyEndedLinks(checkpoint) {
    let appended = 0;
    for (let dependency of checkpoint.dependencies) {
      if (dependency.status === 'resolved' || dependency.counterpart || !dependency.to.cardId) continue;
      let wrong = isRecorded(endedLinkId(dependency.key, 'resolved'))
        || (dependency.status === 'open' && isRecorded(endedLinkId(dependency.key, 'rejected')));
      if (!wrong || (dependency.status === 'open' && isClosed(dependency.to.cardId))) continue;
      let reason = `${label(dependency.to)} had not ended; the link from ${label(dependency.from)} is open again.`;
      let correction = {
        resolved: false,
        reopened: true,
        ...(dependency.status === 'rejected' ? { rejected: true } : {}),
      };
      appended += recordOnCard(`${dependency.key}:reopened`, dependency.from.cardId, reason, {
        from: dependency.from,
        to: dependency.to,
        relation: dependency.relation,
        crossProject: dependency.crossProject,
        ...correction,
      });
      if (dependency.crossProject) {
        appended += recordOnCard(`${dependency.key}:counterpart:reopened`, dependency.to.cardId, reason, counterpartOf(dependency, correction));
      }
    }
    return appended;
  }

  // MAIN sees every root chain close, a project only its own cards. A link MAIN saw end is recorded on
  // the card that holds it as well, and on the other card of a cross-project link, so both projects'
  // checkpoints close it too.
  function recordEndedDependencies(checkpoint) {
    let appended = 0;
    for (let dependency of checkpoint.dependencies) {
      if (dependency.status === 'open' || dependency.counterpart) continue;
      let resolved = dependency.status === 'resolved';
      let told = isRecorded(journalEventId('dependency', `${dependency.key}:reopened`))
        ? `${dependency.status}:after-reopen` : dependency.status;
      let outcome = resolved ? { resolved } : { resolved, rejected: true };
      let ending = `${label(dependency.to)} ${resolved ? 'is done' : 'was rejected'}`;
      let change = resolved
        ? `${label(dependency.from)} no longer ${dependency.relation === 'depends_on' ? 'waits for' : 'tracks'} it`
        : `${label(dependency.from)} gets no result from it`;
      appended += recordOnCard(`${dependency.key}:${told}`, dependency.from.cardId, `${ending}; ${change}.`, {
        from: dependency.from,
        to: dependency.to,
        relation: dependency.relation,
        crossProject: dependency.crossProject,
        ...outcome,
      });
      if (dependency.crossProject) {
        appended += recordOnCard(`${dependency.key}:counterpart:${told}`, dependency.to.cardId, `${ending}; the link from ${label(dependency.from)} is closed.`, counterpartOf(dependency, outcome));
      }
    }
    return appended;
  }

  // MAIN coordinates the projects a cross-project link concerns: the other project learns the link
  // (a tracker Related reference, or work there that waits for its card) through a counterpart record
  // on its card, once that card exists.
  function recordCrossProjectLinks(checkpoint) {
    let appended = 0;
    for (let dependency of checkpoint.dependencies) {
      if (dependency.status !== 'open' || dependency.counterpart || !dependency.crossProject || !dependency.to.cardId) continue;
      let verb = dependency.relation === 'depends_on' ? 'waits for' : 'relates to';
      appended += recordOnCard(`${dependency.key}:counterpart`, dependency.to.cardId, `${label(dependency.from)} in project ${dependency.from.projectId ?? 'none'} ${verb} ${label(dependency.to)}.`, counterpartOf(dependency, { resolved: false }));
    }
    return appended;
  }

  function coordinate(checkpoint) {
    return reopenWronglyEndedLinks(checkpoint) + recordEndedDependencies(checkpoint) + recordCrossProjectLinks(checkpoint);
  }

  function consolidateMain() {
    let result = checkpoints.consolidate(MAIN_SCOPE);
    if (coordinate(result.checkpoint)) return checkpoints.consolidate(MAIN_SCOPE);
    return result;
  }

  function projectScopesOf(cardIds) {
    let projects = new Set(sources.projectScopes());
    let scopes = new Set();
    for (let cardId of cardIds) {
      let card = sources.card(cardId);
      let key = card ? sources.projectKeyOf(card) : null;
      if (key && projects.has(key)) scopes.add(key);
    }
    return scopes;
  }

  /**
   * Fold the journal events committed since the last pass into the checkpoints they concern: MAIN once
   * it exists, and the projects that have an orchestrator.
   * @returns {string[]} consolidated scopes
   */
  function consolidatePending() {
    if (!dirtyCards.size && !dirtyMain) return [];
    let consolidated = [];
    if (main()) {
      consolidateMain();
      consolidated.push(MAIN_SCOPE);
    }
    let scopes = projectScopesOf(dirtyCards);
    dirtyCards.clear();
    dirtyMain = false;
    for (let scope of scopes) checkpoints.consolidate(scope);
    return [...consolidated, ...scopes];
  }

  /**
   * Validate and replay every checkpoint (MAIN once it exists, each project orchestrator) after a
   * restart, and rebuild the missing or stale ones from the journal.
   * @returns {ReturnType<typeof checkpoints.restore>}
   */
  function restore() {
    let restored = main() ? checkpoints.restore([MAIN_SCOPE]) : [];
    if (restored.length) coordinate(checkpoints.get(MAIN_SCOPE));
    dirtyCards.clear();
    dirtyMain = false;
    return [
      ...restored,
      ...checkpoints.restore([...new Set(sources.projectScopes())]),
    ];
  }

  return {
    MAIN_SCOPE,
    // The state graph the journal and the project registry live in.
    stateGraph,
    restore,
    main,
    ensureMain,
    replaceMainSession,
    record,
    /**
     * @param {string} id
     * @returns {object|null} the journal event with this id
     */
    journalEvent: id => stateGraph.get(`${JOURNAL_PATH_PREFIX}${id}`) ?? null,
    checkpoints,
    consolidatePending,
    /** Stop tracking journal commits. */
    detach() {
      stateGraph.off?.('commit', onCommit);
    },
  };
}
