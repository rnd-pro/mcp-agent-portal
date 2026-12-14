import { resolveProjectDir } from '../server/project-containment.js';
import {
  readRangeChanges,
  readRangeFileDiff,
  resolveCommit,
} from './git-review-range.js';
import {
  createCommentOperations,
  followsWorkingTree,
  reanchorComments,
  reanchorWorktreeComments,
} from './review-comments.js';
import {
  buildEntries,
  commitFileChange,
  commitParent,
  contentId,
  entryDir,
  listEntryFiles,
  readWorktreeEntry,
} from './review-entries.js';
import { createRoundOperations } from './review-rounds.js';
import {
  REVIEW_SET_SCHEMA,
  createReviewStore,
  makeReviewId,
  previousRound,
  reviewError,
  reviewSetSummary,
  viewedKey,
} from './review-store.js';

// Review sets of agent tasks (plan P2): creation from a card's publication data or by hand, commit inclusion, head
// moves with re-anchoring, Viewed by content, anchored comments (review-comments.js) and rounds (review-rounds.js).

/**
 * @param {object} options
 * @param {any} options.stateGraph
 * @param {string} options.projectRoot
 * @param {{ replyToCard: (args: object, context: object) => any }} options.board
 * @param {{ documentFor: (card: object|null) => string|null, publish: (input: object) => Promise<object> }} options.publisher
 * @param {() => number} [options.now]
 * @param {Record<string, string[]>} [options.patterns] per-project hidden path patterns
 */
export function createReviewService({ stateGraph, projectRoot, board, publisher, now = Date.now, patterns }) {
  let store = createReviewStore(stateGraph);

  let cardOf = (cardId) => (cardId ? stateGraph.get(`workflowCards/${cardId}`) ?? null : null);
  let projectDirOf = (set) => resolveProjectDir(set.projectId, {
    stateGraph,
    projectRoot,
  });

  function load(id) {
    let set = store.get(id);
    if (!set) throw reviewError(`Unknown review set: ${id}`, 'not_found');
    return set;
  }

  async function entriesOf(set) {
    let projectDir = projectDirOf(set);
    let worktree = await readWorktreeEntry(projectDir, set.entries[0]?.label ?? '');
    return {
      projectDir,
      entries: worktree ? [
        ...set.entries,
        worktree,
      ] : set.entries,
    };
  }

  async function entryOf(set, entryId) {
    let { projectDir, entries } = await entriesOf(set);
    let entry = entries.find((item) => item.id === entryId);
    if (!entry) throw reviewError(`Unknown review entry: ${entryId}`, 'not_found');
    return {
      projectDir,
      entry,
      dir: entryDir(projectDir, entry),
    };
  }

  async function changeOf(dir, entry, filePath) {
    let { changes } = await readRangeChanges(dir, entry.base, entry.head);
    let change = changes.find((item) => item.path === filePath);
    if (!change) throw reviewError(`The file is not in this range: ${filePath}`, 'not_found');
    return change;
  }

  function newSet({ cardId, projectId, title, entries }) {
    let at = now();
    return {
      schema: REVIEW_SET_SCHEMA,
      id: makeReviewId('review'),
      cardId,
      projectId,
      title,
      createdAt: at,
      updatedAt: at,
      entries,
      viewed: {},
      comments: [],
      rounds: [
        {
          number: 1,
          status: 'open',
          openedAt: at,
          startHeads: null,
        },
      ],
    };
  }

  /**
   * The review set of a card, created from its publication data (base and commit) on first use.
   * @param {{ cardId: string }} input
   */
  async function openForCard({ cardId }) {
    let existing = store.listByCard(cardId).at(-1);
    if (existing) return reviewSetSummary(existing);
    let card = cardOf(cardId);
    if (!card) throw reviewError(`Unknown card: ${cardId}`, 'not_found');
    let publication = card.metadata?.publication ?? {};
    if (!publication.baseRef || !publication.commit) throw reviewError('The card has no publication base and commit to review.');
    let set = newSet({
      cardId,
      projectId: card.projectId ?? null,
      title: card.title ?? cardId,
      entries: [],
    });
    set.entries = await buildEntries(projectDirOf(set), {
      base: publication.baseRef,
      head: publication.commit,
    });
    return reviewSetSummary(store.save(set));
  }

  /**
   * A review set picked by hand: a project and two revisions.
   * @param {{ projectId: string|null, base: string, head: string, title?: string }} input
   */
  async function createManual({ projectId, base, head, title }) {
    let set = newSet({
      cardId: null,
      projectId: projectId ?? null,
      title: title || `${base}..${head}`,
      entries: [],
    });
    set.entries = await buildEntries(projectDirOf(set), {
      base,
      head,
    });
    return reviewSetSummary(store.save(set));
  }

  /**
   * @param {{ cardId?: string|null }} [filter]
   */
  function listSets({ cardId } = {}) {
    let sets = cardId ? store.listByCard(cardId) : store.list();
    return sets.map(reviewSetSummary);
  }

  async function cardHeadUpdate(set) {
    let commit = cardOf(set.cardId)?.metadata?.publication?.commit;
    if (!commit) return null;
    try {
      let sha = await resolveCommit(projectDirOf(set), commit);
      return sha === set.entries[0]?.head ? null : { head: sha };
    } catch {
      return null;
    }
  }

  /**
   * Comments on uncommitted files follow those files as they are now. The working tree changes without any request,
   * so this runs before every read that shows or sends comments; a set without such comments reads nothing.
   * @param {string} id
   */
  function followWorkingTree(id) {
    if (!load(id).comments.some(followsWorkingTree)) return Promise.resolve();
    return store.exclusive(id, async () => {
      let set = load(id);
      let projectDir = projectDirOf(set);
      let result = await reanchorWorktreeComments({
        comments: set.comments,
        entry: await readWorktreeEntry(projectDir, ''),
        projectDir,
      });
      if (!result.changed) return;
      set.comments = result.comments;
      store.save(set);
    });
  }

  /**
   * The full review state of a set: entries with their files, progress, comments and rounds.
   * @param {string} id
   */
  async function describeSet(id) {
    let set = load(id);
    let { projectDir, entries } = await entriesOf(set);
    let since = previousRound(set)?.heads ?? {};
    let listed = [];
    for (let entry of entries) {
      listed.push({
        ...entry,
        ...await listEntryFiles(projectDir, entry, {
          viewed: set.viewed,
          comments: set.comments,
          since: since[entry.id] ?? null,
          patterns,
        }),
      });
    }
    let files = listed.flatMap((entry) => entry.files);
    return {
      ...reviewSetSummary(set),
      entries: listed,
      comments: set.comments,
      progress: {
        viewed: files.filter((file) => file.viewed).length,
        total: files.length,
      },
      headUpdate: await cardHeadUpdate(set),
    };
  }

  /**
   * One file's diff over its entry's range, or as one commit changed it.
   * @param {string} id
   * @param {{ entry: string, path: string, commit?: string|null }} input
   */
  async function readDiff(id, { entry: entryId, path: filePath, commit }) {
    await followWorkingTree(id);
    let set = load(id);
    let { entry, dir } = await entryOf(set, entryId);
    let base = entry.base;
    let head = entry.head;
    let change;
    if (commit) {
      let known = entry.commits.find((item) => item.sha === commit || item.short === commit);
      if (!known) throw reviewError(`The commit is not in this range: ${commit}`, 'not_found');
      change = await commitFileChange(dir, known.sha, filePath);
      if (!change) throw reviewError(`The commit does not change ${filePath}`, 'not_found');
      base = await commitParent(dir, known.sha);
      head = known.sha;
    } else {
      change = await changeOf(dir, entry, filePath);
    }
    let diff = await readRangeFileDiff(dir, {
      base,
      head,
      path: change.path,
      oldPath: change.oldPath,
      oldBlob: change.oldBlob,
      newBlob: change.newBlob,
    });
    return {
      ...diff,
      entryId: entry.id,
      repository: entry.label,
      commit: commit ?? null,
      originalRevision: base,
      revision: head,
      oldBlob: change.oldBlob,
      newBlob: change.newBlob,
      submodule: change.submodule,
      comments: set.comments.filter((comment) => comment.entryId === entry.id && comment.path === change.path),
    };
  }

  /**
   * @param {string} id
   * @param {{ entry: string, sha: string, included: boolean, reason?: string }} input
   */
  function setCommitIncluded(id, { entry: entryId, sha, included, reason = '' }) {
    return store.exclusive(id, async () => {
      let set = load(id);
      let entry = set.entries.find((item) => item.id === entryId);
      let commit = entry?.commits.find((item) => item.sha === sha);
      if (!commit) throw reviewError(`The commit is not in this review set: ${sha}`, 'not_found');
      commit.included = Boolean(included);
      commit.reason = commit.included ? '' : String(reason ?? '').trim().slice(0, 500);
      return reviewSetSummary(store.save(set));
    });
  }

  /**
   * Moves the head of the project range (the revision picker, or adopting the card's new commit): submodule ranges
   * are read again and open comments are re-anchored. Viewed marks stay keyed by content, so a changed file shows as
   * changed since it was viewed.
   * @param {string} id
   * @param {{ head: string, base?: string }} input
   */
  function setHead(id, { head, base }) {
    return store.exclusive(id, async () => {
      let set = load(id);
      let projectDir = projectDirOf(set);
      let entries = await buildEntries(projectDir, {
        base: base || set.entries[0].base,
        head,
        previous: set.entries,
      });
      set.comments = await reanchorComments({
        comments: set.comments,
        previous: set.entries,
        next: entries,
        projectDir,
      });
      set.entries = entries;
      return reviewSetSummary(store.save(set));
    });
  }

  /**
   * @param {string} id
   * @param {{ entry: string, path: string, viewed: boolean }} input
   */
  function setViewed(id, { entry: entryId, path: filePath, viewed }) {
    return store.exclusive(id, async () => {
      let set = load(id);
      let { entry, dir } = await entryOf(set, entryId);
      let key = viewedKey(entry.id, filePath);
      if (viewed) {
        let change = await changeOf(dir, entry, filePath);
        set.viewed[key] = {
          entryId: entry.id,
          path: filePath,
          blob: contentId(change),
          head: entry.head,
          at: now(),
        };
      } else {
        delete set.viewed[key];
      }
      store.save(set);
      return {
        entry: entry.id,
        path: filePath,
        viewed: Boolean(viewed),
      };
    });
  }

  let rounds = createRoundOperations({
    stateGraph,
    store,
    load,
    describe: describeSet,
    cardOf,
    board,
    publisher,
    now,
  });

  return {
    openForCard,
    createManual,
    listSets,
    describe: async (id) => {
      await followWorkingTree(id);
      return describeSet(id);
    },
    readDiff,
    setCommitIncluded,
    setHead,
    setViewed,
    ...createCommentOperations({
      store,
      load,
      entryOf,
      changeOf,
      now,
    }),
    ...rounds,
    previewRound: async (id, input) => {
      await followWorkingTree(id);
      return rounds.previewRound(id, input);
    },
    submitRound: async (id, input, context) => {
      await followWorkingTree(id);
      return rounds.submitRound(id, input, context);
    },
  };
}

