import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { readConfig } from '../config-store.js';
import { removalRequested } from '../../iso/design-preview.js';
import { makeScratchFolder, removeScratchFolder } from '../scratch-folder.js';
import { cardAlias } from '../workflow-commit-gate.js';
import { baseHead } from '../workflow-worktree.js';
import { previewRequest, snapshotPreview } from './preview-content.js';
import { PreviewRefusal } from './preview-refusal.js';
import { createSiteRepository, createTurns, settingsRefusal } from './site-repository.js';

// The publication of a card's audited design preview (`commit_card` with `preview`). The host copies the audited
// folder, publishes it through the site repository and keeps link, source revision, time and the project rule the
// request relies on under `metadata.publication.preview`.

const PROJECT_CONTEXT_REASON = {
  unknown: 'no Team Memory workspace matches the registered name of this card\'s project, so its context was not found and the permission was not checked',
  ambiguous: 'more than one Team Memory document matches this card\'s project, so no context was used and the permission was not checked',
  key: 'the Team Memory workspace set for this card\'s project has no context, so the permission was not checked',
};
const WAIT_MS = 45_000;
// In any other state an earlier request may have changed the site without a confirmation.
const SETTLED = new Set([
  'published',
  'removed',
  'failed',
]);
const COPY_PREFIX = 'portal-preview-';
const UNVERIFIED = {
  pending: 'the live site does not show it completely yet',
  failed: 'the live check found a problem that waiting does not solve',
};

/**
 * @typedef {object} CardPreviewDeps
 * @property {(cardId: string) => any} getCard
 * @property {(card: any) => any} cardWorktree
 * @property {(card: any) => Promise<import('../shared-copy/preview-source.js').PreviewSource|null>} sharedSourceOf the files of a card in a shared copy
 * @property {(card: any, revision: string) => Promise<any>} auditRefusalOf the refusal of a card without a passed audit of this content revision
 * @property {(card: any, quote: unknown, repository: string) => Promise<import('../team-memory/project-rule.js').ProjectRule|import('../team-memory/project-rule.js').ProjectContextMissing|null>} projectRuleOf the quoted rule of the card's project, if it allows the repository; the missing cause when no workspace resolves
 * @property {(card: any, mutate: (metadata: any) => void) => any} persistCardMetadata
 * @property {() => number} now
 */

/**
 * @param {CardPreviewDeps} deps
 * @param {{ settings?: () => any, site?: ReturnType<typeof createSiteRepository>, waitMs?: number }} [options]
 */
export function createCardPreview(deps, {
  settings = () => readConfig().agentPortal?.previewPublication,
  site = createSiteRepository(),
  waitMs = WAIT_MS,
} = {}) {
  let { getCard, cardWorktree, sharedSourceOf, auditRefusalOf, projectRuleOf, persistCardMetadata, now } = deps;
  // A finished job stays until a request took its answer, so a failure between two requests is not lost.
  /** @type {Map<string, { key: string, finished: boolean, done: Promise<any> }>} */
  let jobs = new Map();
  // One site build at a time on this host.
  let inTurn = createTurns();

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

  // What the card records of a request that failed. An unconfirmed preview keeps its slug until a request settles it.
  function afterFailure(previous, mayBeOnSite, error) {
    if (mayBeOnSite) return { state: 'not_confirmed' };
    if (previous.state === 'removed') return previous;
    if (!previous.state || SETTLED.has(previous.state)) return { state: 'failed' };
    if (error.isNotOnSite) {
      return {
        state: 'failed',
        link: null,
      };
    }
    return {
      state: 'not_confirmed',
      verification: previous.verification ?? null,
    };
  }

  // Runs outside the turn: the site may need many minutes to show a change, and others may publish meanwhile.
  async function verified(card, configured, request, commit) {
    let verification = await site.verify(configured, request, commit).catch(error => {
      let cause = error instanceof PreviewRefusal ? error.message : 'the check stopped on an internal error';
      throw new PreviewRefusal('not_confirmed', `the change is on the site branch, but it could not be verified: ${cause}; ask again to repeat only the check`);
    });
    record(card, {
      verification,
    });
    return verification;
  }

  async function perform(card, configured, request, previous) {
    let removal = request.kind === 'remove';
    let mayBeOnSite = false;
    let verification = null;
    try {
      let { commit, link, repeated } = await inTurn(() => site.deliver(configured, request, async () => {
        await assertStillAllowed(card.id, configured, request);
        mayBeOnSite = true;
        // Unknown until the push is answered.
        if (!removal) {
          record(card, {
            pushedContent: null,
          });
        }
      }));
      mayBeOnSite = true;
      record(card, {
        state: removal ? 'removing' : 'pushed',
        commit,
        link,
        ...(removal ? {} : { pushedContent: request.contentHash }),
      });
      // Without a commit the site never had this preview, so there is nothing to verify.
      if (commit) verification = await verified(card, configured, request, commit);
      if (verification && verification.state !== 'verified') {
        let problems = verification.problems.map(({ check, reason }) => `${check}: ${reason}`).join('; ');
        throw new PreviewRefusal(`verification_${verification.state}`, `the change is on the site branch, but ${UNVERIFIED[verification.state]}${problems ? ` (${problems})` : ''}; ask again to repeat only the check`);
      }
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
      let answer = {
        ...refused(card, error),
        ...(verification ? { verification } : {}),
      };
      record(card, {
        ...afterFailure(previous, mayBeOnSite, error),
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
      let pushedContent = previous.slug === request.slug ? previous.pushedContent ?? null : null;
      record(card, {
        state: request.kind === 'remove' ? 'removing' : 'publishing',
        slug: request.slug,
        rule: request.rule,
        reason: null,
        verification: null,
        pushedContent,
        // Stays until a later publication is confirmed, however the removal ends. A record of an earlier version gets
        // it here, because the reason that shows its removal is cleared.
        ...(request.kind === 'remove' || removalRequested(previous)
          ? { removalRequestedAt: previous.removalRequestedAt ?? now() } : {}),
      });
      let started = {
        key,
        finished: false,
        done: perform(card, configured, {
          ...request,
          pushedContent,
        }, previous).finally(cleanup).catch(error => refused(card, error)).finally(() => {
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
      next: 'The site is being built, or its live version is being verified. Repeat the same call to wait for the result.',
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
    if (!await fs.stat(worktree.path).catch(() => null)) {
      throw new PreviewRefusal('worktree_missing', `the working copy of this card is missing at ${worktree.path}, so its preview cannot be read; its commits stay in Git. Restore the folder, then ask again`);
    }
    let shared = worktree.shared ? await sharedSourceOf(card) : null;
    if (worktree.shared && !shared) throw new PreviewRefusal('worktree_unreadable', 'the record of the shared copy is missing');
    let holder = await makeScratchFolder(COPY_PREFIX);
    let cleanup = () => removeScratchFolder(holder);
    try {
      let { contentHash, revision, folder } = await snapshotPreview({
        worktreePath: worktree.path,
        ...(shared ? { shared } : {
          baseSha: worktree.baseSha,
          baseHead: await baseHead(worktree.repoRoot, worktree.baseRef),
        }),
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
