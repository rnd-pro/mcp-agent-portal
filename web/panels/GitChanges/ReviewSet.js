import { Symbiote } from '@symbiotejs/symbiote';
import { buildHash } from 'symbiote-ui/layout';
import { parseGitDiffPatch } from 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/list';
import { tPortal } from '../../common/localization.js';
import { loadSourceEngine } from '../../common/source-engine.js';
import { reviewClient } from '../../services/review-sets.js';
import {
  commentAnchorText,
  commentRows,
  entryViews,
  latestPublication,
  navigationKeys,
  progressOf,
  publicationText,
  reviewFileKey,
  shortSha,
  stepChange,
  stepKey,
} from './review-view-model.js';
import template from './ReviewSet.tpl.js';
import css from './ReviewSet.css.js';
import './ReviewEntry.js';
import './ReviewComments.js';
import './ReviewSubmit.js';

const CHANGES_SECTION = 'changes';

/**
 * @typedef {object} ReviewTarget
 * @property {string} setId
 * @property {string} cardId
 * @property {string|null} projectId the project tab, kept by Back
 */

// A task's review set in the Changes view (plan P2): its repository ranges with commits to include or exclude, the
// files with Viewed by content, the changes since the last round, anchored comments on the diff, and the round
// submit with its publication state. All diff display goes through sn-source-diff and the engine contract.
export class ReviewSet extends Symbiote {
  init$ = {
    title: tPortal('review.title'),
    loaded: false,
    busy: false,
    busyAttr: 'false',
    statusText: '',
    roundText: '',
    progressText: '',
    publicationText: '',
    publicationState: '',
    publicationLink: '',
    canRetry: false,
    headUpdateText: '',
    canFilterSince: false,
    sinceOnly: false,
    entries: [],
    hasSelection: false,
    detailTitle: '',
    detailDescription: '',
    detailBusyAttr: 'false',
    currentViewed: false,
    views: [],
    hasViews: false,
    commitView: false,
    diffNotice: '',
    diffEmptyText: '',
    hasDiff: false,
    onBack: () => this.#goBack(),
    onRefresh: () => this.refresh(),
    onRetry: () => this.#act(() => reviewClient.retry(this.#setId, latestPublication(this.#listing?.rounds)?.number)),
    onUseHead: () => this.#act(() => reviewClient.setHead(this.#setId, {
      head: this.#listing.headUpdate.head,
    })),
    onApplyHead: () => this.#applyHead(),
    onHeadKeydown: (event) => {
      if (event.key === 'Enter') this.#applyHead();
    },
    onSubmit: () => this.#openSubmit(),
    onPrevFile: () => this.#stepFile(-1),
    onNextFile: () => this.#stepFile(1),
    onPrevChange: () => this.#stepChange(-1),
    onNextChange: () => this.#stepChange(1),
    onViewChoice: (event) => {
      this.#commit = /** @type {HTMLElement} */ (event.currentTarget).getAttribute('data-commit') || '';
      this.#loadDiff();
    },
  };

  /** @type {ReviewTarget|null} */
  #target = null;
  #setId = '';
  /** @type {any} */
  #listing = null;
  /** @type {Map<string, { entry: any, file: any }>} */
  #files = new Map();
  #selectedKey = '';
  #commit = '';
  #chunk = -1;
  #openHidden = new Set();
  #loadId = 0;
  #diffId = 0;

  initCallback() {
    this.ref.diff.setSourceEngine(loadSourceEngine);
    this.ref.diff.setAttribute('engine-comment-label', tPortal('review.comment.add'));
    this.addEventListener('review-file-select', (event) => this.selectFile(/** @type {CustomEvent} */ (event).detail.key));
    this.addEventListener('review-commit-change', (event) => {
      let detail = /** @type {CustomEvent} */ (event).detail;
      this.#act(() => reviewClient.setCommit(this.#setId, {
        entry: detail.entryId,
        sha: detail.sha,
        included: detail.included,
        reason: detail.reason ?? '',
      }));
    });
    this.addEventListener('review-hidden-toggle', (event) => {
      let detail = /** @type {CustomEvent} */ (event).detail;
      if (detail.open) this.#openHidden.add(detail.entryId);
      else this.#openHidden.delete(detail.entryId);
    });
    this.addEventListener('sn-diff-comment-add', (event) => this.#requestComment(/** @type {CustomEvent} */ (event).detail));
    this.addEventListener('review-comment-submit', (event) => this.#addComment(/** @type {CustomEvent} */ (event).detail));
    this.addEventListener('review-comment-resolve', (event) => this.#act(() => reviewClient.resolveComment(this.#setId, /** @type {CustomEvent} */ (event).detail.id)));
    this.addEventListener('review-comment-remove', (event) => this.#act(() => reviewClient.removeComment(this.#setId, /** @type {CustomEvent} */ (event).detail.id)));
    this.ref.sinceToggle.addEventListener('sn-control-change', (event) => {
      this.$.sinceOnly = Boolean(/** @type {CustomEvent} */ (event).detail?.checked);
      this.#render();
    });
    this.ref.viewedToggle.addEventListener('sn-control-change', (event) => {
      this.#setViewed(Boolean(/** @type {CustomEvent} */ (event).detail?.checked));
    });
  }

  /**
   * Opens the review set of the address: by its id, or the card's own set (created on first use).
   * @param {ReviewTarget} target
   */
  async open(target) {
    let same = this.#target && this.#target.setId === target.setId && this.#target.cardId === target.cardId;
    this.#target = target;
    if (same && this.#setId) return this.refresh();
    this.#setId = '';
    this.#listing = null;
    this.#selectedKey = '';
    this.$.loaded = false;
    this.$.hasSelection = false;
    this.#setBusy(true, tPortal('review.loading'));
    try {
      this.#setId = target.setId || (await reviewClient.openForCard(target.cardId)).id;
      await this.refresh();
    } catch (error) {
      this.#setBusy(false, tPortal('review.openFailed', {
        message: error.message,
      }));
    }
  }

  async refresh() {
    if (!this.#setId) return;
    let loadId = ++this.#loadId;
    this.#setBusy(true, this.$.loaded ? '' : tPortal('review.loading'));
    try {
      let listing = await reviewClient.describe(this.#setId);
      if (loadId !== this.#loadId) return;
      this.#listing = listing;
      this.#setBusy(false, '');
      this.#render();
      if (this.#files.has(this.#selectedKey)) {
        this.#showFileState();
      } else {
        this.#selectedKey = '';
        this.$.hasSelection = false;
      }
    } catch (error) {
      if (loadId !== this.#loadId) return;
      this.#setBusy(false, tPortal('review.openFailed', {
        message: error.message,
      }));
    }
  }

  #setBusy(busy, text) {
    this.$.busy = busy;
    this.$.busyAttr = busy ? 'true' : 'false';
    this.$.statusText = text;
  }

  // Runs one change on the server, then reloads the set (a submit or a head move changes most of it).
  async #act(change) {
    try {
      await change();
    } catch (error) {
      this.$.statusText = tPortal('review.actionFailed', {
        message: error.message,
      });
      return false;
    }
    await this.refresh();
    return true;
  }

  #render() {
    let listing = this.#listing;
    let views = entryViews(listing, {
      sinceOnly: this.$.sinceOnly,
      selectedKey: this.#selectedKey,
      t: tPortal,
    });
    this.#files = new Map();
    for (let entry of listing.entries) {
      for (let file of entry.files) {
        this.#files.set(reviewFileKey(entry.id, file.path), {
          entry,
          file,
        });
      }
    }
    let selected = this.#files.get(this.#selectedKey);
    if (selected?.file.hidden) this.#openHidden.add(selected.entry.id);
    this.$.entries = views.map((view) => ({
      ...view,
      hiddenOpen: this.#openHidden.has(view.entryId),
    }));
    let progress = progressOf(listing, this.$.sinceOnly);
    let publication = latestPublication(listing.rounds);
    let root = listing.entries[0];
    this.$.title = listing.title || tPortal('review.title');
    this.$.roundText = tPortal('review.round', {
      number: listing.round,
    });
    this.$.progressText = tPortal('review.progress', progress);
    this.$.publicationText = publicationText(publication, tPortal);
    this.$.publicationState = publication?.state || '';
    this.$.publicationLink = publication?.link || '';
    this.$.canRetry = Boolean(publication && publication.state !== 'published');
    this.$.headUpdateText = listing.headUpdate ? tPortal('review.headUpdate', {
      head: shortSha(listing.headUpdate.head),
    }) : '';
    this.$.canFilterSince = listing.rounds.some((round) => round.status === 'submitted');
    if (root && document.activeElement !== this.ref.headInput) this.ref.headInput.value = shortSha(root.head);
    this.$.loaded = true;
  }

  /**
   * @param {string} key
   */
  async selectFile(key) {
    if (!this.#files.has(key)) return;
    if (key !== this.#selectedKey) {
      this.#selectedKey = key;
      this.#commit = '';
      this.ref.comments.closeComposer();
      this.#render();
    }
    this.#showFileState();
    await this.#loadDiff();
  }

  // The parts of the detail that come from the set itself: title, Viewed, the per-commit choice and the comments.
  #showFileState() {
    let { entry, file } = this.#files.get(this.#selectedKey);
    this.$.hasSelection = true;
    this.$.detailTitle = file.path;
    this.$.detailDescription = [
      entry.label,
      tPortal(`text.changesStatus.${file.status}`),
    ].join(': ');
    this.$.currentViewed = file.viewed;
    this.$.views = file.excludedBy.length ? [
      {
        commit: '',
        label: tPortal('review.viewRange'),
      },
      ...file.excludedBy,
      ...file.touchedBy,
    ].map((choice) => ({
      commit: choice.sha ?? '',
      label: choice.sha ? tPortal('review.viewCommit', {
        commit: choice.short,
      }) : choice.label,
      pressed: (choice.sha ?? '') === this.#commit ? 'true' : 'false',
    })) : [];
    this.$.hasViews = this.$.views.length > 0;
    this.$.commitView = Boolean(this.#commit);
    this.ref.diff.toggleAttribute('commentable', !this.#commit);
    let comments = this.#listing.comments.filter((comment) => comment.entryId === entry.id && comment.path === file.path);
    this.ref.comments.setComments(commentRows(comments, this.#listing.round, tPortal));
  }

  async #loadDiff() {
    let selected = this.#files.get(this.#selectedKey);
    if (!selected) return;
    let diffId = ++this.#diffId;
    this.$.detailBusyAttr = 'true';
    this.#showFileState();
    try {
      let diff = await reviewClient.diff(this.#setId, {
        entry: selected.entry.id,
        path: selected.file.path,
        commit: this.#commit,
      });
      if (diffId !== this.#diffId) return;
      this.#showDiff(diff);
    } catch (error) {
      if (diffId !== this.#diffId) return;
      this.#showDiffMessage(tPortal('text.errorWithMessage', {
        message: error.message,
      }));
    }
    this.$.detailBusyAttr = 'false';
  }

  #showDiffMessage(text) {
    this.$.hasDiff = false;
    this.$.diffNotice = '';
    this.$.diffEmptyText = text;
  }

  #showDiff(diff) {
    if (diff.binary) {
      this.#showDiffMessage(tPortal('text.changesBinary'));
      return;
    }
    let parsed = parseGitDiffPatch(diff.patch);
    if (!parsed?.hunks?.length) {
      this.#showDiffMessage(tPortal(diff.oldPath ? 'text.changesPathOnly' : 'text.changesNoText'));
      return;
    }
    let complete = !diff.truncated && typeof diff.originalText === 'string' && typeof diff.modifiedText === 'string';
    this.ref.diff.setDiffData({
      ...parsed,
      path: diff.path,
      originalPath: diff.oldPath || diff.path,
      modifiedPath: diff.path,
      repository: diff.repository,
      revision: diff.revision,
      originalRevision: diff.originalRevision,
      ...(complete ? {
        originalText: diff.originalText,
        modifiedText: diff.modifiedText,
      } : {}),
    });
    this.#chunk = -1;
    this.$.diffEmptyText = '';
    this.$.diffNotice = diff.truncated
      ? tPortal('text.changesDiffTruncated', {
        shown: diff.shownLines,
        total: diff.totalLines,
      })
      : '';
    this.$.hasDiff = true;
  }

  #stepFile(step) {
    let keys = navigationKeys(this.$.entries, this.#openHidden);
    let next = stepKey(keys, this.#selectedKey, step);
    if (next) this.selectFile(next);
  }

  #stepChange(step) {
    let count = this.ref.diff.getDiffData()?.hunks?.length || 0;
    let next = stepChange(count, this.#chunk, step);
    if (next === null) return;
    this.#chunk = next;
    this.ref.diff.revealChunk(next);
  }

  #setViewed(viewed) {
    let selected = this.#files.get(this.#selectedKey);
    if (!selected) return;
    this.#act(() => reviewClient.setViewed(this.#setId, {
      entry: selected.entry.id,
      path: selected.file.path,
      viewed,
    }));
  }

  #applyHead() {
    let head = this.ref.headInput.value.trim();
    if (!head || head === shortSha(this.#listing?.entries[0]?.head)) return;
    this.#act(() => reviewClient.setHead(this.#setId, {
      head,
    }));
  }

  /**
   * @param {{ side: string, startLine: number, endLine: number, hunkHeader: string }} request from sn-diff-comment-add
   */
  #requestComment(request) {
    let selected = this.#files.get(this.#selectedKey);
    if (!selected || this.#commit) return;
    let anchor = {
      entry: selected.entry.id,
      path: selected.file.path,
      side: request.side,
      startLine: request.startLine,
      endLine: request.endLine ?? request.startLine,
      hunkHeader: request.hunkHeader || '',
    };
    this.ref.comments.openComposer(anchor, commentAnchorText(anchor, tPortal));
  }

  async #addComment({ anchor, body }) {
    try {
      await reviewClient.addComment(this.#setId, {
        ...anchor,
        body,
      });
    } catch (error) {
      this.ref.comments.showComposerStatus(tPortal('review.actionFailed', {
        message: error.message,
      }));
      return;
    }
    this.ref.comments.closeComposer();
    await this.refresh();
  }

  #openSubmit() {
    if (!this.#listing) return;
    this.ref.submit.open(this.#listing.round, {
      preview: (decision) => reviewClient.preview(this.#setId, decision),
      submit: async (decision) => {
        await reviewClient.submit(this.#setId, decision);
        await this.refresh();
      },
    });
  }

  #goBack() {
    let projectId = this.#target?.projectId;
    location.hash = `#${buildHash(CHANGES_SECTION, '', projectId ? {
      project: projectId,
    } : {})}`;
  }
}

ReviewSet.template = template;
ReviewSet.rootStyles = css;
ReviewSet.reg('pg-review-set');

export default ReviewSet;
