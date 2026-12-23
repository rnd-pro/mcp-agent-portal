import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { readConfig } from '../config-store.js';
import { cardAlias } from '../workflow-commit-gate.js';
import { previewLink, waitForLive } from './live-check.js';
import { previewRequest, snapshotPreview } from './preview-content.js';
import { PreviewRefusal } from './preview-refusal.js';
import { createSiteRepository, settingsRefusal } from './site-repository.js';

// The restricted publication of a card's audited design preview (`commit_card` with `preview`). The host copies the
// audited folder, publishes it through the site repository and records link, type, source revision and time on the
// card under `metadata.publication.preview`. What may be published at all is decided by the owner's rules (the
// demo-publication skill and the project's Agent Permissions), not here.

const WAIT_MS = 45_000;
const LIVE_TIMEOUT_MS = 15 * 60_000;
const LIVE_PAUSE_MS = 15_000;
// The change may be on the site: the card keeps its slug until a repeated request settles it.
const UNCONFIRMED = new Set([
  'not_confirmed',
  'push_unconfirmed',
]);

/**
 * @typedef {object} CardPreviewDeps
 * @property {(cardId: string) => any} getCard
 * @property {(card: any) => any} cardWorktree
 * @property {(card: any) => Promise<string|null>} cardArtifactRevision
 * @property {(card: any) => Promise<any>} auditRefusalOf the refusal of a card without a passed audit of its current content
 * @property {(card: any, mutate: (metadata: any) => void) => any} persistCardMetadata
 * @property {() => number} now
 */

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
  let { getCard, cardWorktree, cardArtifactRevision, auditRefusalOf, persistCardMetadata, now } = deps;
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

  async function perform(card, configured, request) {
    let removal = request.kind === 'remove';
    try {
      let result = await inTurn(() => site.deliver(configured, request));
      let link = previewLink(configured.siteUrl, result.share.token, request.slug);
      record(card, removal ? {
        state: 'removing',
        commit: result.commit,
      } : {
        state: 'pushed',
        link,
        commit: result.commit,
      });
      let problem = await waitForLive({
        siteUrl: configured.siteUrl,
        slug: request.slug,
        result,
        files: removal ? [] : await site.previewFiles(configured, result.commit, request.slug),
        removal,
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
        slug: request.slug,
        title: request.title,
        type: request.type,
        contentHash: request.contentHash,
        sourceRevision: request.sourceRevision,
        publishedAt: now(),
      });
      return {
        ok: true,
        cardId: card.id,
        repeated: result.repeated,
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
      record(card, {
        state: request.kind === 'remove' ? 'removing' : 'publishing',
        slug: request.slug,
        reason: null,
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

  async function publish(card, configured, input, person) {
    let request = previewRequest(input);
    let previous = recorded(card);
    let settled = !previous || previous.state === 'removed' || (previous.state === 'failed' && !previous.link);
    if (!settled && previous.slug !== request.slug) {
      throw new PreviewRefusal('slug_changed', `this card already has the preview ${previous.slug}; keep its slug, or remove it first`);
    }
    let worktree = cardWorktree(card);
    if (!worktree) throw new PreviewRefusal('no_worktree', 'the card has no worktree to take the preview from');
    let sourceRevision = await cardArtifactRevision(card);
    let holder = await fs.mkdtemp(path.join(os.tmpdir(), 'portal-preview-'));
    let cleanup = () => fs.rm(holder, {
      recursive: true,
      force: true,
    });
    try {
      let { contentHash } = await snapshotPreview({
        worktreePath: worktree.path,
        request,
        target: holder,
      });
      // Checked after the copy: the copied files are the ones the audit passed.
      let unaudited = await auditRefusalOf(card);
      if (!unaudited && sourceRevision !== await cardArtifactRevision(card)) throw new PreviewRefusal('audit_required', 'the worktree changed while the preview was copied');
      if (unaudited) {
        await cleanup();
        return {
          ...unaudited,
          reason: unaudited.reason ?? 'no passed audit covers the current task and files of this card',
        };
      }
      return await start(card, configured, {
        ...request,
        kind: 'publish',
        source: holder,
        contentHash,
        sourceRevision,
        card: cardAlias(card.id),
        newLink: person,
      }, cleanup);
    } catch (error) {
      await cleanup();
      throw error;
    }
  }

  /**
   * @param {any} card
   * @param {any} input the `preview` argument: `{ slug, title, type, path }`, or `{ remove: true }`
   * @param {{ person?: boolean }} [options] a person asks, not an agent
   */
  async function request(card, input, { person = false } = {}) {
    try {
      let configured = settings();
      let refusal = settingsRefusal(configured);
      if (refusal) throw refusal;
      if (input?.remove !== true) return await publish(card, configured, input, person);
      let slug = recorded(card)?.slug;
      if (!slug) throw new PreviewRefusal('not_published', 'this card has no published preview');
      return await start(card, configured, {
        kind: 'remove',
        slug,
        title: '',
        type: '',
        card: cardAlias(card.id),
      }, async () => {});
    } catch (error) {
      return refused(card, error);
    }
  }

  return {
    request,
  };
}
