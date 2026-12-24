import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { readConfig } from '../config-store.js';
import { removalRequested } from '../../iso/design-preview.js';
import { cardAlias } from '../workflow-commit-gate.js';
import { baseHead } from '../workflow-worktree.js';
import { previewRequest, snapshotPreview } from './preview-content.js';
import { PreviewRefusal } from './preview-refusal.js';
import { createSiteRepository, settingsRefusal } from './site-repository.js';

// The publication of a card's audited design preview (`commit_card` with `preview`). The host copies the audited
// folder, publishes it through the site repository and keeps link, source revision, time and the project rule the
// request relies on under `metadata.publication.preview`.

const PROJECT_CONTEXT_REASON = {
  unknown: 'no Team Memory workspace matches the registered name of this card\'s project, so its context was not found and the permission was not checked',
  ambiguous: 'more than one Team Memory document matches this card\'s project, so no context was used and the permission was not checked',
  key: 'the Team Memory workspace set for this card\'s project has no context, so the permission was not checked',
};
const WAIT_MS = 45_000;
const LIVE_TIMEOUT_MS = 15 * 60_000;
const LIVE_PAUSE_MS = 15_000;
const LIVE_REQUEST_MS = 30_000;
// The change may be on the site: the card keeps its slug until a repeated request settles it.
const UNCONFIRMED = new Set([
  'not_confirmed',
  'push_failed',
]);

/**
 * @typedef {object} CardPreviewDeps
 * @property {(cardId: string) => any} getCard
 * @property {(card: any) => any} cardWorktree
 * @property {(card: any, revision: string) => Promise<any>} auditRefusalOf the refusal of a card without a passed audit of this content revision
 * @property {(card: any, quote: unknown, repository: string) => Promise<import('../team-memory/project-rule.js').ProjectRule|import('../team-memory/project-rule.js').ProjectContextMissing|null>} projectRuleOf the quoted rule of the card's project, if it allows the repository; the missing cause when no workspace resolves
 * @property {(card: any, mutate: (metadata: any) => void) => any} persistCardMetadata
 * @property {() => number} now
 */

/**
 * Asks the link as a client without a login, until the site has built the change or the time is over.
 * @param {{ link: string, revision: string|null, fetchImpl: typeof fetch, timeoutMs: number, pauseMs: number }} input `revision` null: the link has to be gone
 * @returns {Promise<string|null>} the remaining problem, or null
 */
async function liveProblem({ link, revision, fetchImpl, timeoutMs, pauseMs }) {
  let check = async () => {
    let page = await fetchImpl(link, {
      credentials: 'omit',
      redirect: 'manual',
      signal: AbortSignal.timeout(LIVE_REQUEST_MS),
    });
    if (revision === null) return [404, 410].includes(page.status) ? null : `the removed link still answers HTTP ${page.status}`;
    if (page.status !== 200) return `the link answers HTTP ${page.status}`;
    return (await page.text()).includes(revision) ? null : 'the link does not show this revision yet';
  };
  let deadline = Date.now() + timeoutMs;
  for (;;) {
    let problem = await check().catch(() => 'the site could not be reached');
    if (!problem || Date.now() + pauseMs > deadline) return problem;
    await delay(pauseMs);
  }
}

/**
 * @param {CardPreviewDeps} deps
 * @param {{ settings?: () => any, site?: ReturnType<typeof createSiteRepository>, fetchImpl?: typeof fetch, waitMs?: number, liveTimeoutMs?: number, livePauseMs?: number }} [options]
 */
export function createCardPreview(deps, {
  settings = () => readConfig().agentPortal?.previewPublication,
  site = createSiteRepository(),
  fetchImpl = fetch,
  waitMs = WAIT_MS,
  liveTimeoutMs = LIVE_TIMEOUT_MS,
  livePauseMs = LIVE_PAUSE_MS,
} = {}) {
  let { getCard, cardWorktree, auditRefusalOf, projectRuleOf, persistCardMetadata, now } = deps;
  // A finished job stays until a request took its answer, so a failure between two requests is not lost.
  /** @type {Map<string, { key: string, finished: boolean, done: Promise<any> }>} */
  let jobs = new Map();
  // One site build at a time on this host.
  let siteTurn = Promise.resolve();

  function recorded(card) {
    return card.metadata?.publication?.preview ?? null;
  }

  function record(card, patch) {
    persistCardMetadata(card, metadata => {
      metadata.publication = {
        ...metadata.publication,
        preview: {
          ...metadata.publication?.preview,
          ...patch,
        },
      };
    });
  }

  function refused(card, error) {
    let known = error instanceof PreviewRefusal;
    return {
      ok: false,
      error: known ? error.code : 'preview_failed',
      cardId: card.id,
      reason: known ? error.message : 'the preview publication stopped on an internal error; ask for it again',
      ...(error.code === 'owner_decision_required'
        ? { next: 'End the turn with WORKFLOW_RESULT: needs_human and put the request to the owner.' } : {}),
    };
  }

  function inTurn(work) {
    let turn = siteTurn.then(work);
    siteTurn = turn.then(() => {}, () => {});
    return turn;
  }

  async function assertAudited(card, revision) {
    let refusal = await auditRefusalOf(card, revision);
    if (refusal) throw new PreviewRefusal(refusal.error, refusal.reason ?? 'no passed audit covers the current task and files of this card');
  }

  // The site command may run for a long time: what allowed the request has to hold at the push too.
  async function assertStillAllowed(cardId, configured, request) {
    let current = settings();
    let refusal = settingsRefusal(current);
    if (refusal) throw refusal;
    if (!isDeepStrictEqual(current, configured)) throw new PreviewRefusal('settings_changed', 'the publication settings changed while the site was built; ask again');
    let card = getCard(cardId);
    await permittingRule(card, configured, request.rule.quote);
    if (request.kind === 'publish') await assertAudited(card, request.sourceRevision);
  }

  async function perform(card, configured, request) {
    let removal = request.kind === 'remove';
    try {
      let { commit, link, repeated } = await inTurn(() => site.deliver(configured, request, () => assertStillAllowed(card.id, configured, request)));
      record(card, {
        state: removal ? 'removing' : 'pushed',
        commit,
        link,
      });
      let problem = link && await liveProblem({
        link,
        revision: removal ? null : request.contentHash,
        fetchImpl,
        timeoutMs: liveTimeoutMs,
        pauseMs: livePauseMs,
      });
      if (problem) throw new PreviewRefusal('not_confirmed', `the change is on the site branch, but the live check failed: ${problem}; ask again to repeat the check`);
      record(card, removal ? {
        state: 'removed',
        link: null,
        removedAt: now(),
      } : {
        state: 'published',
        title: request.title,
        contentHash: request.contentHash,
        sourceRevision: request.sourceRevision,
        publishedAt: now(),
        removalRequestedAt: null,
      });
      return {
        ok: true,
        cardId: card.id,
        repeated,
        preview: recorded(getCard(card.id)),
      };
    } catch (error) {
      let answer = refused(card, error);
      record(card, {
        state: UNCONFIRMED.has(answer.error) ? 'not_confirmed' : 'failed',
        reason: answer.reason,
      });
      return answer;
    }
  }

  // Starts the work, or joins the same request already running, and waits a bounded time for it.
  async function start(card, configured, request, cleanup) {
    let key = `${request.kind}:${request.contentHash ?? request.slug}`;
    let job = jobs.get(card.id);
    if (job?.finished && job.key !== key) job = undefined;
    if (job) await cleanup();
    if (job && job.key !== key) {
      return refused(card, new PreviewRefusal('publication_in_progress', 'another publication of this card is running; wait for it and ask again'));
    }
    if (!job) {
      let previous = recorded(card) ?? {};
      record(card, {
        state: request.kind === 'remove' ? 'removing' : 'publishing',
        slug: request.slug,
        rule: request.rule,
        reason: null,
        // Stays until a later publication is confirmed, however the removal ends. A record of an earlier version gets
        // it here, because the reason that shows its removal is cleared.
        ...(request.kind === 'remove' || removalRequested(previous)
          ? { removalRequestedAt: previous.removalRequestedAt ?? now() } : {}),
      });
      let started = {
        key,
        finished: false,
        done: perform(card, configured, request).finally(cleanup).catch(error => refused(card, error)).finally(() => {
          started.finished = true;
        }),
      };
      job = started;
      jobs.set(card.id, job);
    }
    let waited = new AbortController();
    let pending = delay(waitMs, null, {
      signal: waited.signal,
    }).catch(() => null);
    let answer = await Promise.race([job.done, pending]);
    waited.abort();
    if (answer && jobs.get(card.id) === job) jobs.delete(card.id);
    return answer ?? {
      ok: true,
      cardId: card.id,
      inProgress: true,
      preview: recorded(getCard(card.id)),
      next: 'The site is being checked and built. Repeat the same call to wait for the result.',
    };
  }

  async function publish(card, configured, input, common) {
    let request = previewRequest(input);
    let previous = recorded(card);
    let settled = !previous || previous.state === 'removed' || (previous.state === 'failed' && !previous.link);
    if (!settled && previous.slug !== request.slug) {
      throw new PreviewRefusal('slug_changed', `this card already has the preview ${previous.slug}; keep its slug, or remove it first`);
    }
    let worktree = cardWorktree(card);
    if (!worktree) throw new PreviewRefusal('no_worktree', 'the card has no worktree to take the preview from');
    let holder = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-preview-'));
    let cleanup = () => fs.rm(holder, {
      recursive: true,
      force: true,
    });
    try {
      let { contentHash, revision, folder } = await snapshotPreview({
        worktreePath: worktree.path,
        baseSha: worktree.baseSha,
        baseHead: await baseHead(worktree.repoRoot, worktree.baseRef),
        request,
        target: holder,
      });
      await assertAudited(card, revision);
      return await start(card, configured, {
        ...common,
        ...request,
        kind: 'publish',
        source: path.join(holder, folder),
        contentHash,
        sourceRevision: revision,
      }, cleanup);
    } catch (error) {
      await cleanup();
      throw error;
    }
  }

  // The standing permission of the project: an entry of its context document that allows the site repository.
  async function permittingRule(card, configured, quote) {
    let repository = await site.repositoryName(configured);
    let rule = await projectRuleOf(card, quote, repository).catch(() => {
      throw new PreviewRefusal('permission_unreadable', 'the project context in Team Memory cannot be read now, so the permission cannot be checked');
    });
    if (rule?.missing) throw new PreviewRefusal('project_context_not_found', PROJECT_CONTEXT_REASON[rule.missing]);
    if (rule) return rule;
    throw new PreviewRefusal('owner_decision_required', `permission must quote, word for word, the whole Agent Permissions entry "Design previews" of this project's context.md with "Mode: allowed within stated scope" that names ${repository} in its scope; without such an entry ask the owner`);
  }

  /**
   * @param {any} card
   * @param {any} input the `preview` argument: `{ slug, title, path, permission }`, or `{ remove: true, permission }`
   * @param {{ person?: boolean }} [options] a person asks, not an agent
   */
  async function request(card, input, { person = false } = {}) {
    try {
      let configured = settings();
      let refusal = settingsRefusal(configured);
      if (refusal) throw refusal;
      let previous = recorded(card);
      let common = {
        rule: await permittingRule(card, configured, input?.permission),
        card: cardAlias(card.id),
        link: previous?.link ?? null,
        person,
      };
      if (input?.remove !== true) return await publish(card, configured, input, common);
      if (!previous) throw new PreviewRefusal('not_published', 'this card has no published preview');
      return await start(card, configured, {
        ...common,
        kind: 'remove',
        slug: previous.slug,
      }, async () => {});
    } catch (error) {
      return refused(card, error);
    }
  }

  return {
    request,
  };
}
