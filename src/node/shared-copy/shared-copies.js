// The cards that work in a shared copy: which files each one holds, what its runs changed, and what happens to the files
// of a card that stops. The board state is the authority. A claim is read, decided and written in one step of this process,
// so two cards never get one file.
import { isResultOnlyCard } from '../../iso/workflow-board.js';
import { sanitizeToken } from '../card-worktree-location.js';
import { writeJsonAtomic } from '../ops/file-lock.js';
import { cardAlias } from '../workflow-commit-gate.js';
import {
  cardFolder, changedIn, changedOf, changedState, heldAt, heldNow, parkFiles, refreshUnchanged, unparkFiles, withCopyLock,
} from './copy-files.js';
import { createCardRevisions } from './card-revisions.js';
import { claimPaths } from './claim-paths.js';
import {
  changesOfRun, claimConflicts, heldBy, waitCycle, withClaims, withGitNames, withoutClaims, withRun, withWait,
} from './file-claims.js';
import { baseGapText } from './follow-base.js';
import { createIgnoredRelease } from './ignored-files.js';
import { interruptedMove } from './interrupted-move.js';
import { copyIdOf, endUnusedLimit, isSharedRepository, provisionSharedCopy } from './provision-copy.js';
import { commitSharedManifest, recoverLanded, reviewSharedCommit } from './shared-commit.js';

const COPIES = 'workflowSharedCopies';
const PARK_AGAIN_MS = 10 * 60_000;

/**
 * @typedef {import('./file-claims.js').CopyRecord & import('./provision-copy.js').SharedCopy & { parked: Parked[] }} StoredCopy
 *
 * @typedef {object} Parked
 * @property {string} cardId
 * @property {string} branch
 * @property {string} commit
 * @property {string[]} paths
 * @property {number} at
 * @property {boolean} [merge] the base of these paths moved: the card has to merge them by hand
 *
 * @typedef {{ granted: true, paths: string[] } | { granted: false, kind: 'wait'|'cycle'|'refused', reason: string }} ClaimAnswer
 */

/**
 * @param {object} deps
 * @param {any} deps.stateGraph
 * @param {() => number} deps.now
 * @param {string} deps.source
 * @param {string} deps.owner
 * @param {(repoRoot: string) => string} deps.worktreeRootFor
 * @param {(repoRoot: string) => string|null} deps.projectsRootFor
 * @param {(cardId: string) => any} deps.cardOf null when the card is gone
 * @param {(cardId: string) => boolean} deps.isRunning
 * @param {(card: any) => boolean} deps.isFinished
 * @param {(card: any) => object|null} deps.pauseOver
 * @param {(cardId: string, kind: string, detail: string, eventId: string) => void} deps.notify adds a return to the card,
 *   which wakes the project orchestrator
 * @param {(cardId: string, paths: string[]) => void} deps.forgetFiles takes paths out of the files a card names for its next start
 */
export function createSharedCopies({
  stateGraph, now, source, owner, worktreeRootFor, projectsRootFor, cardOf, isRunning, isFinished, pauseOver, notify, forgetFiles,
}) {
  /** @returns {StoredCopy|null} */
  let recordOf = id => stateGraph.get(`${COPIES}/${id}`) ?? null;
  let recordOfCard = card => (card?.metadata?.worktree?.shared ? recordOf(card.metadata.worktree.shared) : null);
  let isSharedProject = projectId => Boolean(projectId) && stateGraph.get(`projects/${projectId}`)?.workingCopy === 'shared';

  /**
   * The one way to change a record: without an await between the reading and the writing.
   * @param {string} id
   * @param {(record: StoredCopy) => any} change
   * @returns {StoredCopy}
   */
  function update(id, change) {
    let record = change(/** @type {StoredCopy} */ (recordOf(id)));
    stateGraph.commit([{ op: 'set', path: `${COPIES}/${id}`, value: record }], source, { durable: true });
    writeClaims(record);
    return record;
  }

  // The guards of the runs read this list. A run keeps its claims to its end, so an old list never allows too much.
  function writeClaims(record) {
    let cards = {};
    for (let { cardId } of record.claims) cards[cardId] ??= heldBy(record, cardId);
    try {
      writeJsonAtomic(record.claimsFile, { cards });
    } catch (error) {
      console.error(`[shared-copy] the list of held files of ${record.path} was not written, so edits there are refused: ${error.message}`);
    }
  }

  /**
   * The working copy of a card that has none yet or already works in the shared one.
   * @param {any} card
   * @param {string} repoRoot
   * @returns {Promise<{ record: object, notice: { text: string, eventId: string }|null }|{ error: string }|null>} null: the
   *   card gets its own copy; `notice`: the copy cannot follow its base until someone acts
   */
  async function ensure(card, repoRoot) {
    let current = card.metadata?.worktree;
    if (current?.path && !current.shared) return null;
    if (!current?.shared && !isSharedProject(card.projectId)) {
      let named = await copyIdOf(repoRoot);
      if (named && recordOf(named.id)) await endUnusedLimit(stateGraph.get('projects'), repoRoot);
      return null;
    }
    let made = await provisionSharedCopy({
      repoRoot,
      worktreeRoot: worktreeRootFor(repoRoot),
      projectsRoot: projectsRootFor(repoRoot),
      owner,
      mayFollow: id => {
        let record = recordOf(id);
        return !record || !record.claims.length && !record.runs.length;
      },
      knownBase: id => recordOf(id)?.baseRef ?? null,
      now,
      isLimited: async () => isSharedProject(card.projectId)
        || isSharedRepository(stateGraph.get('projects'), (await copyIdOf(repoRoot))?.repository ?? ''),
    }).catch(error => ({ ok: /** @type {const} */ (false), reason: error.message }));
    if (!made.ok) return { error: made.reason };
    let { copy } = made;
    update(copy.id, record => ({
      claims: [], waits: [], runs: [], unassigned: [], parked: [], createdAt: now(), ...record, ...copy,
    }));
    return {
      record: {
        shared: copy.id, path: copy.path, branch: copy.branch, baseRef: copy.baseRef, repoRoot: copy.repoRoot,
        provisionedAt: current?.provisionedAt ?? now(),
      },
      notice: copy.baseGap && copy.baseGap.reason !== 'busy' ? {
        text: baseGapText(copy.baseGap),
        eventId: `shared-copy-base:${copy.baseGap.reason}:${copy.baseGap.base}`,
      } : null,
    };
  }

  let { commitOf, revisionOf, hasWork, previewSource } = createCardRevisions({ recordOfCard });

  /** @type {Map<string, { at: number, files: Map<string, string> }>} the files that could not be parked, by copy */
  let failedParking = new Map();

  // Saves the changed files of a card that does not run and sets them back. Its claims end when the files are back: after an
  // interruption the edits on disk are still held, and the next request parks them.
  async function park(record, cardId) {
    // The cause can end without a change of the file, so the files are tried again after some minutes.
    if (!(now() - failedParking.get(record.id)?.at < PARK_AGAIN_MS)) failedParking.set(record.id, { at: now(), files: new Map() });
    let result = await parkFiles({
      dir: record.path,
      paths: heldBy(record, cardId),
      branch: `agent-portal-parked/${sanitizeToken(cardAlias(cardId))}-${now()}`,
      message: `chore: park the files of a card\n\nCard: ${cardAlias(cardId)}\n`,
      failed: failedParking.get(record.id)?.files,
      earlier: record.parked.filter(entry => entry.cardId === cardId && !entry.merge),
      onSaved: parked => {
        if (isRunning(cardId)) throw new Error(`a run of card ${cardId} has started`);
        if (recordOf(record.id).parked.some(entry => entry.branch === parked.branch)) return;
        update(record.id, item => ({ ...item, parked: [...item.parked, { cardId, at: now(), ...parked }] }));
      },
    });
    if (!result.ok) return result.reason;
    if (result.parked || !isRunning(cardId)) update(record.id, item => withoutAllBut(item, cardId, result.left));
    return result.reason;
  }

  function withoutAllBut(record, cardId, left) {
    return withoutClaims(record, cardId, left.length ? heldBy(record, cardId).filter(file => !left.includes(file)) : null);
  }

  function tell(cardId, text, eventId) {
    try {
      notify(cardId, 'discovered', text, eventId);
    } catch (error) {
      console.error(`[shared-copy] card ${cardId} was not told: ${text} ${error.message}`);
    }
  }

  let releaseIgnored = createIgnoredRelease({
    recordOf, update, now, isRunning, tell, forgetFiles,
  });

  // The parked files of a card that holds their paths again, the newest state of each.
  async function unpark(record, cardId) {
    let mine = record.parked.filter(entry => entry.cardId === cardId && !entry.merge);
    let seen = new Set();
    for (let entry of [...mine].reverse()) {
      let own = new Set(heldBy(recordOf(record.id), cardId));
      let paths = entry.paths.filter(file => !seen.has(file));
      paths.forEach(file => seen.add(file));
      let moved = await unparkFiles({ dir: record.path, parked: { ...entry, paths: paths.filter(file => own.has(file)) } });
      moved.push(...paths.filter(file => !own.has(file)));
      update(record.id, item => ({
        ...item,
        parked: item.parked.flatMap(other => (other.branch !== entry.branch ? [other] : moved.length ? [{ ...other, paths: moved, merge: true }] : [])),
      }));
    }
  }

  // A holder that does not run gives up files it did not change, and all of them when it is paused or over.
  async function freeIdleHolders(id, conflicts) {
    for (let cardId of new Set(conflicts.map(claim => claim.cardId))) {
      if (isRunning(cardId)) continue;
      let holder = cardOf(cardId);
      if (!holder || isFinished(holder) || pauseOver(holder)) {
        let problem = await park(recordOf(id), cardId);
        if (problem) console.error(`[shared-copy] the files of card ${cardId} stay in the copy: ${problem}`);
        continue;
      }
      let held = heldBy(recordOf(id), cardId);
      let changed = await changedOf(recordOf(id).path, held);
      let clean = held.filter(file => !changed.includes(file));
      if (clean.length && !isRunning(cardId)) update(id, record => withoutClaims(record, cardId, clean));
    }
  }

  /**
   * Holds files for a card, all or none.
   * @param {any} card
   * @param {string[]} files
   * @param {{ adopt?: boolean }} [options] `adopt`: also take changed files that no card holds
   * @returns {Promise<ClaimAnswer>}
   */
  async function hold(card, files, { adopt = false } = {}) {
    let { id, path: dir } = /** @type {StoredCopy} */ (recordOfCard(card));
    let parked = recordOf(id).parked.filter(entry => entry.cardId === card.id).flatMap(entry => entry.paths);
    let released = (await releaseIgnored(id)).filter(claim => claim.cardId === card.id).map(claim => claim.path);
    let { paths, problem } = await claimPaths(dir, files.filter(file => !released.includes(file)));
    if (problem) return { granted: false, kind: 'refused', reason: `These files cannot be held: ${problem}.` };
    // A parked file whose place is taken stays on its branch and does not keep the card from its start.
    paths = [...new Set([...paths, ...(await claimPaths(dir, parked)).paths])];
    return withCopyLock(dir, async () => {
      await refreshUnchanged(dir, paths).catch(error => console.error(`[shared-copy] ${error.message}`));
      await freeIdleHolders(id, claimConflicts(recordOf(id), card.id, paths));
      let changed = new Set(await changedIn(dir));
      // An interrupted parking can leave files in place that are already saved. They are this card's.
      for (let entry of recordOf(id).parked.filter(item => item.cardId === card.id)) {
        let [saved, present] = [await heldAt(dir, entry.commit, entry.paths), await heldNow(dir, entry.paths)];
        for (let file of entry.paths) if (saved.get(file) === present.get(file)) changed.delete(file);
      }
      let answer = decide(card.id, id, paths, adopt ? new Set() : changed, (await interruptedMove(dir))?.files);
      if (answer.granted) await unpark(recordOf(id), card.id);
      return answer;
    });
  }

  function decide(cardId, id, paths, changed, unfinished = []) {
    let record = recordOf(id);
    let conflicts = claimConflicts(record, cardId, paths);
    if (!conflicts.length) {
      let own = new Set(heldBy(record, cardId));
      let unowned = paths.filter(file => changed.has(file) && !own.has(file));
      let ofMove = unowned.filter(file => unfinished.includes(file));
      if (ofMove.length) {
        return {
          granted: false, kind: 'refused',
          reason: `${ofMove.join(', ')} changed, and an interrupted move of the shared copy to its base can have left this, so no card claims it. `
            + 'A free copy sets back what it can at the next start of a card, and a person the rest.',
        };
      }
      if (unowned.length) {
        return {
          granted: false, kind: 'refused',
          reason: `${unowned.join(', ')} already changed in the shared copy, and no card holds the change. The project orchestrator decides whose it is: `
            + 'claim_files with adopt=true gives it to a card.',
        };
      }
      update(id, item => withClaims(item, cardId, paths, now()));
      return { granted: true, paths };
    }
    let names = conflicts.map(claim => `${claim.path} (card ${claim.cardId})`).join(', ');
    let cycle = waitCycle(record, cardId, conflicts.map(claim => claim.cardId));
    if (cycle) {
      return {
        granted: false, kind: 'cycle',
        reason: `Cards ${cycle.join(', ')} each need files another of them holds, so none could finish: ${names}. The request is refused. `
          + 'The project orchestrator decides which card goes first: narrow the files of one card, or pause it, which parks its files.',
      };
    }
    let wait = record.waits.find(item => item.cardId === cardId);
    if (JSON.stringify(wait?.paths) !== JSON.stringify(conflicts.map(claim => claim.path))) update(id, item => withWait(item, cardId, conflicts, now()));
    return { granted: false, kind: 'wait', reason: `Files of the card are held by another card until its commit: ${names}.` };
  }

  /**
   * Records what the copy holds when a run starts, to find changes outside the claims at its end.
   * @param {any} card
   * @param {{ runId: string, edits: boolean, files: string[] }} run `files`: what an editing run was given
   * @returns {Promise<string|null>} why the run cannot start now: another card got its files after the admission
   */
  async function startRun(card, { runId, edits, files }) {
    let record = recordOfCard(card);
    if (!record) return null;
    let { paths } = edits ? await claimPaths(record.path, files) : { paths: [] };
    let changed = await changedState(record.path);
    let held = new Set(heldBy(recordOf(record.id), card.id));
    // The start brings all parked files back, so an open entry means that a parking has begun since.
    if (edits && recordOf(record.id).parked.some(entry => entry.cardId === card.id && !entry.merge)) return 'Files of the card are being parked.';
    let lost = paths.filter(file => !held.has(file));
    let reportOnly = edits && !files.length && !held.size && isResultOnlyCard(card);
    if (edits && !reportOnly && (lost.length || !held.size)) return `Files of the card are no longer held for it: ${lost.join(', ') || 'all'}.`;
    update(record.id, item => withRun(item, {
      runId, cardId: card.id, edits, changed, at: now(), ...(reportOnly ? { reportOnly } : {}),
    }));
    return null;
  }

  /**
   * Judges the changes of the runs that ended.
   * @param {(runId: string) => boolean} isOver
   * @returns {Promise<void>}
   */
  async function settleRuns(isOver) {
    for (let { id, path: dir, runs } of Object.values(stateGraph.get(COPIES) ?? {})) {
      // The board pass that asks also ends the runs of all other projects: a problem of one copy stays with it.
      try {
        let over = runs.filter(run => isOver(run.runId));
        let changed = over.length ? await changedState(dir) : {};
        for (let run of over) settle(id, run.runId, changed);
        if (over.length) await releaseIgnored(id);
      } catch (error) {
        console.error(`[shared-copy] the changes of ended runs in ${dir} cannot be judged yet: ${error.message}`);
      }
    }
  }

  function settle(id, runId, changed) {
    let run = recordOf(id).runs.find(item => item.runId === runId);
    if (!run) return;
    let result;
    update(id, stored => {
      let record = withGitNames(stored, Object.keys(changed));
      result = changesOfRun(record, run, changed);
      let next = { ...record, runs: record.runs.filter(item => item.runId !== runId), waits: record.waits.filter(item => item.cardId !== run.cardId) };
      let known = new Set(next.unassigned.map(entry => entry.path));
      let fresh = result.unassigned.filter(file => !known.has(file));
      next.unassigned = [...next.unassigned, ...fresh.map(file => ({ path: file, cards: [run.cardId, ...run.beside], at: now() }))];
      return result.own.length ? withClaims(next, run.cardId, result.own, now()) : next;
    });
    let note = (kind, files, text) => files.length && notify(run.cardId, 'discovered', `${files.join(', ')} ${text}`, `file-claims-${kind}:${runId}`);
    note('own', result.own, 'changed during the run without being held. No other card ran, so the files now belong to this card and need its review.');
    note('unassigned', result.unassigned, `changed, and no card holds them. Cards that may have made the change: ${[run.cardId, ...run.beside].join(', ')}. `
      + 'They are neither committed nor removed until a card takes them: claim_files with adopt=true.');
    note('foreign', result.foreign.map(claim => `${claim.path} (held by ${claim.cardId})`), 'changed during this run while the card that holds them did not run. Check whose change it is.');
  }

  /**
   * @param {any} card
   * @param {object} input the review of workflow-commit-gate.js
   */
  async function review(card, input) {
    let { id } = /** @type {StoredCopy} */ (recordOfCard(card));
    await releaseIgnored(id);
    return reviewSharedCommit({ ...input, held: heldBy(recordOf(id), card.id) });
  }

  /**
   * @param {any} card
   * @param {any} approval
   */
  async function commit(card, approval) {
    let record = /** @type {StoredCopy} */ (recordOfCard(card));
    await releaseIgnored(record.id);
    let result = await commitSharedManifest({
      worktreePath: record.path, repoRoot: record.repoRoot, branch: record.branch, approval, cardId: card.id, title: card.title,
      claims: () => recordOf(record.id).claims, now,
      // Its audited files are final: the run that commits is the one of the orchestrator.
      isRunning: cardId => cardId !== card.id && isRunning(cardId),
    });
    let { changedMeanwhile = [], unsaved = [], saved } = result;
    if (unsaved.length) console.error(`[shared-copy] before the commit of card ${card.id} these paths could not be saved: ${unsaved.join(', ')}`);
    for (let cardId of new Set(changedMeanwhile.map(claim => claim.cardId))) {
      let files = changedMeanwhile.filter(claim => claim.cardId === cardId).map(claim => `${claim.path}${unsaved.includes(claim.path) ? ' (not saved before)' : ''}`);
      tell(cardId, `These files changed while card ${card.id} was committed: ${files.join(', ')}. Commit ${saved} holds their earlier content. `
        + 'Nothing was written back: compare them.', `changed-in-commit:${saved}:${cardId}`);
    }
    return result;
  }

  /**
   * The commit of a card is recorded: its files are free for others.
   * @param {any} card
   */
  function release(card) {
    let record = recordOfCard(card);
    if (!record) return;
    let committed = new Set(card.metadata?.publication?.commits?.at(-1)?.paths);
    for (let { branch, paths } of record.parked.filter(entry => entry.cardId === card.id)) {
      let left = paths.filter(file => !committed.has(file));
      if (left.length) notify(card.id, 'discovered', `Earlier edits of ${left.join(', ')} are not in the commit of the card. They stay on branch ${branch}.`, `parked-left:${branch}`);
    }
    update(record.id, item => ({ ...withoutClaims(item, card.id), parked: item.parked.filter(entry => entry.cardId !== card.id) }));
  }

  /**
   * Parks the files of cards that are over, and forgets unassigned changes that are gone.
   * @returns {Promise<void>}
   */
  async function reconcile() {
    for (let { id, path: dir, claims, unassigned } of Object.values(stateGraph.get(COPIES) ?? {})) {
      let over = [...new Set(claims.map(claim => claim.cardId))].filter(cardId => {
        let card = cardOf(cardId);
        return (!card || isFinished(card)) && !isRunning(cardId);
      });
      if (!over.length && !unassigned.length) continue;
      try {
        if (over.length) await releaseIgnored(id);
        await withCopyLock(dir, async () => {
          for (let cardId of over) {
            let problem = await park(recordOf(id), cardId);
            if (problem) console.error(`[shared-copy] the files of the closed card ${cardId} stay in ${dir}: ${problem}`);
          }
          let changed = new Set(await changedIn(dir));
          let kept = recordOf(id).unassigned.filter(entry => changed.has(entry.path));
          if (kept.length !== recordOf(id).unassigned.length) update(id, record => ({ ...record, unassigned: kept }));
        });
      } catch (error) {
        console.error(`[shared-copy] ${dir} was not reconciled: ${error.message}`);
      }
    }
  }

  /**
   * What a run of the card has to know about the copy.
   * @param {any} card
   * @returns {Promise<SharedBrief|null>}
   */
  async function brief(card) {
    let record = recordOfCard(card);
    if (!record) return null;
    let held = heldBy(record, card.id);
    let own = new Set(held);
    let foreign = (await changedIn(record.path)).filter(file => !own.has(file));
    return {
      cardId: card.id,
      path: record.path,
      branch: record.branch,
      baseRef: record.baseRef,
      baseName: record.baseName ?? record.baseRef,
      baseNote: record.baseNote ?? null,
      baseGap: record.baseGap ? baseGapText(record.baseGap) : null,
      folder: cardFolder(card.id),
      held,
      reportOnly: !held.length && isResultOnlyCard(card),
      commit: (await commitOf(card, record))?.sha ?? null,
      foreign: foreign.map(file => ({ path: file, cardId: record.claims.find(claim => claim.path === file)?.cardId ?? null })),
      merge: record.parked.filter(entry => entry.cardId === card.id && entry.merge).map(({ branch, paths }) => ({ branch, paths })),
    };
  }

  /**
   * What the run guard of the card enforces (shared-copy-guard.js of the pool).
   * @param {any} card
   */
  function guardScope(card) {
    let record = recordOfCard(card);
    return record && {
      root: record.path, cardId: card.id, claimsFile: record.claimsFile, ownFolder: cardFolder(card.id), canonical: record.repoRoot,
    };
  }

  return {
    ensure,
    hold,
    startRun,
    settleRuns,
    revisionOf,
    hasWork,
    previewSource,
    review,
    commit,
    landed: (card, approval) => {
      let record = recordOfCard(card);
      return record ? recoverLanded(record.path, approval, card.id) : null;
    },
    release,
    reconcile,
    brief,
    guardScope,
    isSharedProject,
    heldFiles: card => {
      let record = recordOfCard(card);
      return record ? heldBy(record, card.id) : [];
    },
    records: () => Object.values(stateGraph.get(COPIES) ?? {}),
  };
}

/**
 * @typedef {object} SharedBrief
 * @property {string} cardId
 * @property {string} path
 * @property {string} branch
 * @property {string|null} baseRef
 * @property {string|null} baseName
 * @property {string|null} baseNote
 * @property {string|null} baseGap why the copy lacks commits of the base
 * @property {string} folder
 * @property {string[]} held
 * @property {boolean} reportOnly the card delivers a report and holds no file
 * @property {string|null} commit
 * @property {{ path: string, cardId: string|null }[]} foreign
 * @property {{ branch: string, paths: string[] }[]} merge
 */
