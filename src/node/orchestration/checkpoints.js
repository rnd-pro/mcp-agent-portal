// Orchestration checkpoints in the Portal state (`orchestrationCheckpoints/<scope>`): one for MAIN and one
// per project orchestrator. Consolidation validates the stored checkpoint against the journal, folds only
// the events it has not applied, and rebuilds a missing or stale checkpoint from the journal.
import { digestStep, emptyCheckpoint, eventInScope, foldEvent } from './checkpoint-fold.js';
import { journalEvents } from './orchestration-journal.js';

const COLLECTION = 'orchestrationCheckpoints';

/**
 * @typedef {object} CheckpointSources
 * @property {(cardId: string) => object|null} card
 * @property {(runId: string) => object|null} run
 * @property {(card: object) => string} projectKeyOf the project orchestrator key of a card
 * @property {(boardId: string, columnId: string|null) => 'done'|'rejected'|'decision'|null} columnKind
 * @property {(scope: string) => {projectId?: string|null, owner?: string}} identity
 * @property {() => string[]} projectScopes keys of the project orchestrators
 */

/**
 * @typedef {object} Consolidation
 * @property {object} checkpoint
 * @property {number} replayed events folded in this pass
 * @property {string|null} rebuilt why the checkpoint was rebuilt from the journal, else null
 */

/**
 * @param {object} options
 * @param {object} options.stateGraph
 * @param {CheckpointSources} options.sources
 * @param {string} [options.source]
 */
export function createOrchestrationCheckpoints({ stateGraph, sources, source = 'orchestration' }) {
  function get(scope) {
    return stateGraph.get(`${COLLECTION}/${scope}`) ?? null;
  }

  // The project key of each card, looked up once: a lookup may resolve the repository against every registered
  // project. Use it for one pass only, so that the next one sees a project registered meanwhile.
  function projectKeysOnce() {
    let keys = new Map();
    return (card) => {
      if (!keys.has(card.id)) keys.set(card.id, sources.projectKeyOf(card));
      return keys.get(card.id);
    };
  }

  function context(scope, projectKeyOf) {
    return {
      scope,
      card: sources.card,
      run: sources.run,
      columnKind: sources.columnKind,
      projectKeyOf,
    };
  }

  function scopeEvents(foldContext) {
    return journalEvents(stateGraph).filter(event => eventInScope(event, foldContext));
  }

  // Why a stored checkpoint does not describe the start of this journal, or null when it does.
  function staleReason(checkpoint, events) {
    if (!checkpoint) return 'missing';
    if (checkpoint.schema !== emptyCheckpoint(checkpoint.scope).schema) return 'schema';
    let { seq, eventId, digest } = checkpoint.applied;
    if (seq > events.length) return 'journal_shorter';
    if (seq && events[seq - 1].id !== eventId) return 'cursor_moved';
    let expected = '';
    for (let index = 0; index < seq; index++) expected = digestStep(expected, events[index].id);
    return expected === digest ? null : 'digest_mismatch';
  }

  function save(checkpoint) {
    stateGraph.commit([
      {
        op: 'set',
        path: `${COLLECTION}/${checkpoint.scope}`,
        value: checkpoint,
      },
    ], source);
  }

  function consolidateScope(scope, projectKeyOf) {
    let foldContext = context(scope, projectKeyOf);
    let events = scopeEvents(foldContext);
    let stored = get(scope);
    let rebuilt = staleReason(stored, events);
    let checkpoint = rebuilt ? emptyCheckpoint(scope, sources.identity(scope)) : structuredClone(stored);
    let unseen = events.slice(checkpoint.applied.seq);
    for (let event of unseen) foldEvent(checkpoint, event, foldContext);
    if (unseen.length || rebuilt) save(checkpoint);
    return {
      checkpoint,
      replayed: unseen.length,
      rebuilt,
    };
  }

  /**
   * Validate the scope's checkpoint against the journal and fold the unseen events once.
   * @param {string} scope
   * @returns {Consolidation}
   */
  function consolidate(scope) {
    return consolidateScope(scope, projectKeysOnce());
  }

  /**
   * After a restart or a session replacement: consolidate the scopes and report, per scope, what was
   * replayed or rebuilt and which open chains disagree with the latest task revision on their card.
   * @param {string[]} scopes
   * @returns {Array<{scope: string, replayed: number, rebuilt: string|null, revisionMismatches: object[]}>}
   */
  function restore(scopes) {
    let projectKeyOf = projectKeysOnce();
    return scopes.map((scope) => {
      let { checkpoint, replayed, rebuilt } = consolidateScope(scope, projectKeyOf);
      let revisionMismatches = Object.values(checkpoint.chains)
        .filter(chain => chain.status === 'open' && chain.revision !== null)
        .map(chain => ({
          cardId: chain.cardId,
          checkpoint: chain.revision,
          card: sources.card(chain.cardId)?.metadata?.tracker?.revision ?? null,
        }))
        .filter(item => item.card !== null && item.card !== item.checkpoint);
      return {
        scope,
        replayed,
        rebuilt,
        revisionMismatches,
      };
    });
  }

  return {
    get,
    consolidate,
    restore,
  };
}
