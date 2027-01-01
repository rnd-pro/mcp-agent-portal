// The push of finished work: each commit the board records goes to a development branch of its own, when an entry of the
// project context allows it. It runs beside the board. Its state is kept apart from the card, so that nothing which
// commits, audits, closes or pauses a card reads it or sees the card change.
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import { plainGit } from '../git-command.js';
import { createTurns } from '../preview-publication/site-repository.js';
import { SHARED_BRANCH } from '../shared-copy/copy-limit.js';
import { cappedLines, quotedName } from './capped-lines.js';
import { createRemoteBranch, PushRefusal } from './remote-branch.js';

const PUSHES = 'workflowBranchPushes';
const MACHINE = 'workflowBranchPushMachine/shared';
const RETRY_MS = [
  60_000,
  5 * 60_000,
  30 * 60_000,
];
// A later moment can answer these otherwise.
const RETRIED = ['no_answer', 'push_failed'];
const CLOSED_KEPT_MS = 7 * 24 * 60 * 60_000;
const CARD_BRANCH = /^agent-portal\/[\w.-]+$/;
// The owner decided these, or there is nowhere to push to: the orchestrator is not woken.
const QUIET = new Set(['no_remote', 'not_permitted', 'permission_malformed', 'excluded_path', 'content_refused', 'too_large']);

/**
 * @typedef {object} BranchPush
 * @property {string} cardId
 * @property {string|null} projectId
 * @property {string} sha
 * @property {string} branch the local branch
 * @property {string|null} baseRef
 * @property {string} path
 * @property {string} repoRoot
 * @property {boolean} isShared
 * @property {{ path: string, sha: string, branch: string }[]} submodules
 * @property {'due'|'pushed'|'stopped'} state
 * @property {number} attempts
 * @property {number} nextAt
 * @property {number} at when the commit was recorded
 * @property {string} [code]
 * @property {string} [reason]
 * @property {string} [repository]
 * @property {boolean} [isUntold]
 */

/**
 * @param {object} deps
 * @param {any} deps.stateGraph
 * @param {() => number} deps.now
 * @param {string} deps.source
 * @param {(projectId: string|null, repository: string) => Promise<any>} deps.ruleOf see milestoneSavesRule
 * @param {(cardId: string) => 'open'|'kept'|'closed'|'gone'} deps.placeOf `kept`: closed, and its task still needs the record
 * @param {(cardId: string) => boolean} deps.isBusy a run or a commit decision is open
 * @param {(cardId: string, kind: string, detail: string, eventId: string) => void} deps.notify adds a return to the card
 * @param {{ repositoryOf?: (url: string) => string|null, pushMs?: number }} [options] test seams
 */
export function createBranchPush({ stateGraph, now, source, ruleOf, placeOf, isBusy, notify }, options = {}) {
  /** @type {Map<string, ReturnType<typeof createTurns>>} */
  let turns = new Map();
  /** @type {Map<string, Promise<void>>} */
  let jobs = new Map();
  /** @returns {BranchPush[]} */
  let records = () => Object.values(stateGraph.get(PUSHES) ?? {});
  let write = (place, value) => stateGraph.commit([{ op: 'set', path: place, value }], source);

  // A later commit of the card replaces the record, so an answer for an earlier one is dropped.
  function settle({ cardId, sha }, patch) {
    let latest = stateGraph.get(`${PUSHES}/${cardId}`);
    if (latest?.sha === sha) write(`${PUSHES}/${cardId}`, { ...latest, ...patch });
  }

  // Every machine has its own branch for its shared copy.
  function remoteName(branch) {
    if (CARD_BRANCH.test(branch)) return branch;
    if (branch !== SHARED_BRANCH) throw new PushRefusal('branch_refused', `${branch} is not a branch the board made`);
    if (!stateGraph.get(MACHINE)) write(MACHINE, { id: crypto.randomBytes(4).toString('hex') });
    return `${SHARED_BRANCH}-${stateGraph.get(MACHINE).id}`;
  }

  function recordedCommits() {
    let commits = Object.values(stateGraph.get('workflowCards') ?? {}).flatMap(card => card.metadata?.publication?.commits ?? []);
    return new Set(commits.flatMap(commit => [commit.sha, ...(commit.submodules ?? []).map(sub => sub.sha)]));
  }

  async function deliver(record) {
    let recorded = recordedCommits();
    let push = createRemoteBranch({
      ruleOf: repository => ruleOf(record.projectId, repository), isRecorded: sha => recorded.has(sha), ...options,
    });
    let hasCopy = await fs.access(record.path).then(() => true, () => false);
    if (!hasCopy && record.submodules.length) throw new PushRefusal('submodule_missing', 'the copy with its submodule commits is gone');
    for (let sub of record.submodules) {
      await push({
        dir: path.join(record.path, sub.path), sha: sub.sha, branch: remoteName(sub.branch), baseRef: null, isShared: record.isShared,
      }).catch(error => {
        if (!(error instanceof PushRefusal) || error.code === 'not_permitted') throw error;
        throw new PushRefusal(error.code === 'no_remote' ? 'submodule_missing' : error.code, `submodule ${quotedName(sub.path)}: ${error.message}`, error);
      });
    }
    await push({
      dir: hasCopy ? record.path : record.repoRoot, sha: record.sha, branch: remoteName(record.branch), baseRef: record.baseRef,
      isShared: record.isShared || !hasCopy,
    });
  }

  // A push carries the earlier commits of its branch, whatever became of their own push.
  async function settleEarlier(record) {
    for (let other of records()) {
      if (other.state === 'pushed' || other.repoRoot !== record.repoRoot || other.branch !== record.branch) continue;
      let isCarried = await plainGit(['merge-base', '--is-ancestor', other.sha, record.sha], record.repoRoot, { keepShallow: true });
      if (isCarried.ok) settle(other, { state: 'pushed', isUntold: false });
    }
  }

  async function attempt(cardId) {
    /** @type {BranchPush|undefined} */
    let record = stateGraph.get(`${PUSHES}/${cardId}`);
    if (record?.state !== 'due') return;
    try {
      await deliver(record);
    } catch (error) {
      let known = error instanceof PushRefusal ? error : new PushRefusal('push_failed', error.message, { isFinal: false });
      let wait = known.isFinal ? undefined : RETRY_MS[record.attempts];
      settle(record, {
        code: known.code, reason: known.message, attempts: record.attempts + 1, ...(error.repository ? { repository: error.repository } : {}),
        ...(wait ? { nextAt: now() + wait } : { state: 'stopped', isUntold: !QUIET.has(known.code) }),
      });
      return;
    }
    settle(record, { state: 'pushed', isUntold: false });
    await settleEarlier(record);
  }

  function start({ cardId, repoRoot }) {
    if (jobs.has(cardId)) return;
    if (!turns.has(repoRoot)) turns.set(repoRoot, createTurns());
    let job = turns.get(repoRoot)(() => attempt(cardId))
      .catch(error => console.error(`[branch-push] the push of card ${cardId} was not recorded: ${error.message}`))
      .finally(() => jobs.delete(cardId));
    jobs.set(cardId, job);
  }

  // The ID of the return keeps a second one from appearing when the record could not be written after it.
  function tell(record, place) {
    if (place === 'open') {
      if (isBusy(record.cardId)) return;
      notify(record.cardId, 'discovered', `The commit of this card stays valid, but it was not pushed to its development branch: ${record.reason}`, `branch-push:${record.sha}`);
    }
    settle(record, { isUntold: false });
  }

  function isOver({ state, at }, place) {
    return place === 'gone' || place === 'closed' && (state === 'pushed' || state === 'stopped' && now() - at > CLOSED_KEPT_MS);
  }

  function step(record) {
    if (jobs.has(record.cardId)) return;
    let place = placeOf(record.cardId);
    if (isOver(record, place)) stateGraph.commit([{ op: 'delete', path: `${PUSHES}/${record.cardId}` }], source);
    else if (record.state === 'due' && record.nextAt <= now()) start(record);
    else if (record.isUntold) tell(record, place);
  }

  return {
    /**
     * Remembers a commit that is being recorded on the card. The push starts after the caller has finished its step.
     * @param {any} card
     * @param {any} worktree
     * @param {{ sha: string, submodules?: { path: string, sha: string, branch: string }[] }} commit
     */
    queue(card, worktree, commit) {
      let submodules = commit.submodules ?? [];
      let earlier = stateGraph.get(`${PUSHES}/${card.id}`)?.submodules ?? [];
      write(`${PUSHES}/${card.id}`, {
        cardId: card.id,
        projectId: card.projectId ?? null,
        sha: commit.sha,
        branch: worktree.branch,
        baseRef: worktree.baseRef ?? null,
        path: worktree.path,
        repoRoot: worktree.repoRoot ?? worktree.path,
        isShared: Boolean(worktree.shared),
        submodules: [...earlier.filter(sub => !submodules.some(({ path: place }) => place === sub.path)), ...submodules],
        state: 'due',
        attempts: 0,
        nextAt: 0,
        at: now(),
      });
      queueMicrotask(() => start(stateGraph.get(`${PUSHES}/${card.id}`)));
    },

    /**
     * One more try for a push that was given up without a final answer.
     * @param {string} cardId
     * @returns {boolean} whether it started
     */
    retry(cardId) {
      let record = stateGraph.get(`${PUSHES}/${cardId}`);
      if (record?.state !== 'stopped' || !RETRIED.includes(record.code)) return false;
      settle(record, { state: 'due', nextAt: now(), attempts: RETRY_MS.length, isUntold: false });
      start(record);
      return true;
    },

    /** Starts what is due, hands over what stopped and forgets what is over. Returns at once and never throws. */
    tick() {
      for (let record of records()) {
        try {
          step(record);
        } catch (error) {
          console.error(`[branch-push] the push of card ${record.cardId} waits for the next round: ${error.message}`);
        }
      }
    },

    /** @returns {Promise<void>} when no push runs any more */
    async idle() {
      while (jobs.size) await Promise.all(jobs.values());
    },

    /**
     * The commits of a project that did not reach a development branch, for the prompt of its orchestrator.
     * @param {string|null|undefined} projectId
     * @returns {string}
     */
    promptBlock(projectId) {
      let open = records().filter(record => projectId && record.projectId === projectId && record.state !== 'pushed' && record.code && record.code !== 'no_remote')
        .sort((left, right) => right.at - left.at);
      let unpermitted = open.filter(record => record.state === 'stopped' && record.code === 'not_permitted');
      let lines = [
        ...[...new Set(unpermitted.map(record => record.reason))].map(reason => `- ${unpermitted.filter(record => record.reason === reason).length} cards: ${reason}`),
        ...open.filter(record => !unpermitted.includes(record)).map(record => `- ${record.cardId}, commit ${record.sha.slice(0, 12)} of ${new Date(record.at).toISOString()}`
          + `${record.state === 'due' ? ', tried again soon' : ''}: ${record.reason}`),
      ];
      return lines.length ? [
        '\n\nCommits that are on this machine only. The results of these cards stay valid; do not ask the owner about each card:',
        ...cappedLines(lines),
      ].join('\n') : '';
    },
  };
}
