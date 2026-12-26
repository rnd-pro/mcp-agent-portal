import { Symbiote } from '@symbiotejs/symbiote';
import 'symbiote-ui/display/code-block';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/layout';
import { openChat } from '../../common/open-chat.js';
import { tPortal } from '../../common/localization.js';
import { agentCatalogSnapshot } from '../../services/agent-catalog.js';
import template from './WorkflowCardInspector.tpl.js';
import css from './WorkflowCardInspector.css.js';
import factsCss from './WorkflowCardInspector.facts.css.js';
import {
  getWorkflowBoardSelection,
  requestWorkflowCardSelection,
  selectionEvents,
  selectionScope,
  workspaceIdOf,
} from './workflow-board-selection.js';
import {
  latestRun,
  agentName,
  formatDuration,
  formatTokens,
  effectiveStatus,
  isCardActive,
  formatStatusLabel,
} from './workflow-card-telemetry.js';
import { statusChipKind, workflowCardDisplayTitle } from './workflow-card-presentation.js';
import { createInspectorHistoryModel, createInspectorRunsModel } from './workflow-card-inspector-model.js';
import { renderInspectorAudit } from './workflow-card-inspector-audit.js';
import { formatColumnId, buildInspectorHistoryItems, buildInspectorRunItems } from './workflow-card-inspector-lists.js';
import { createInspectorDecisionModel } from './workflow-card-inspector-decision.js';
import {
  createInspectorExecutionModel,
  buildInspectorExecutionGroups,
} from './workflow-card-inspector-execution.js';
import { createInspectorControls } from './workflow-card-inspector-controls.js';
import { replyToCard, fetchWorkflowCardDetail } from '../../services/workflow-board.js';
import { replyPending, storeUnsentReply, takeUnsentReply } from '../../services/workflow-reply-hand-over.js';
import { hostEvents, isPanelParked } from '../../common/interface-host.js';
import { openResourcePolicy } from '../../common/open-resource-policy.js';
import { createLatest, loadInto } from '../../common/request-scope.js';
import { isDiscussionCard } from '../../../src/iso/workflow-board.js';
import './CardReview.js';
import './CardArtifacts.js';
import './ImprovementProposals.js';
import './WorkflowCardInspectorItems.js';

// A terminal card's resolution status (cancelled / rejected / discarded) → a short localized badge
// label; unknown statuses fall back to the prettified token.
const RESOLUTION_STATUSES = new Set(['rejected', 'cancelled', 'discarded']);

function resolutionLabel(status) {
  return RESOLUTION_STATUSES.has(status)
    ? tPortal(`workflow.resolution.${status}`)
    : formatColumnId(status);
}

// The card's resolution record, set when it reached a terminal via cancel / reject / debris reap.
function resolutionState(card) {
  let res = card?.metadata?.resolution ?? card?.raw?.metadata?.resolution;
  return res && typeof res === 'object' ? res : null;
}

function text(value, fallback = '') {
  let out = String(value ?? '').trim();
  return out || fallback;
}

// An idle card has no live status: its lane says where it is (Done, Backlog, Needs Decision).
function laneTitle(card, board) {
  let columnId = text(card?.displayColumnId || card?.columnId || card?.raw?.columnId);
  let column = Array.isArray(board?.columns) ? board.columns.find(item => item.id === columnId) : null;
  return text(column?.title) || formatColumnId(columnId);
}

function detailFreshness(card) {
  let run = card?.run ?? card?.runs?.[0] ?? null;
  return [
    card?.version,
    run?.id,
    run?.status,
    run?.updatedAt,
  ].join(':');
}

// The inspector shares the board's separated status taxonomy (workflow-card-presentation.js):
// 'state' execution, 'status' positive outcome, 'error' / 'warning' problems, '' quiet.
const statusKind = statusChipKind;

const HELD_FLAGS = new Set(['needs_audit', 'blocked', 'needs_resume', 'stale', 'recovering', 'lost']);

// Why a card is sitting still: surface the recovery/blocking flags (and any blocker text) so a card
// parked in e.g. quality-audit reads as "Needs audit" instead of looking frozen. Flag labels come
// from portal.workflow.flag.* (shared with the board card chips).
function heldReason(card = {}) {
  let labels = (Array.isArray(card.flags) ? card.flags : [])
    .filter((f) => HELD_FLAGS.has(f))
    .map((f) => tPortal(`workflow.flag.${f}`));
  let blocker = text(card.blocker);
  if (!labels.length && !blocker) return '';
  return [[...new Set(labels)].join(', '), blocker].filter(Boolean).join(' — ');
}

export class WorkflowCardInspector extends Symbiote {
  init$ = {
    decisionOptions: [],
    executionGroups: [],
    runsItems: [],
    historyItems: [],
  };

  _detailRequests = createLatest();
  _detailCache = new Map();
  // The last detail request of each card and the card freshness it was made for; a failure is kept until
  // the card moves on or Retry.
  _detailFreshness = new Map();
  _detailErrors = new Map();
  _detailPendingId = '';
  _replyPending = replyPending;

  initCallback() {
    this.ref.lblStatus.textContent = tPortal('inspector.status');
    this.ref.lblDuration.textContent = tPortal('inspector.duration');
    this.ref.lblTokens.textContent = tPortal('inspector.tokens');
    this.ref.lblStatus.title = tPortal('inspector.statusTitle');
    this.ref.lblTokens.title = tPortal('inspector.tokensTitle');
    this._controls = createInspectorControls(this.ref.controlsHost);
    this.ref.empty.textContent = tPortal('inspector.empty');
    this.ref.chatBtnLabel.textContent = tPortal('inspector.openChat');
    this.ref.decisionSendLabel.textContent = tPortal('inspector.decisionSend');
    this.ref.decisionText.placeholder = tPortal('inspector.decisionPlaceholder');
    this.ref.decisionText.setAttribute('data-keeps-text', '');

    this.ref.detailRegion.setAttribute('retry-text', tPortal('text.retry'));
    this.ref.detailRegion.addEventListener('async-state-retry', () => this.#retryCardDetail());
    this.ref.chatBtn.addEventListener('click', () => this.#openChat());
    this.ref.decisionSendBtn.addEventListener('click', () => this.#submitReply());
    this.addEventListener('wci-decision-select', (event) => {
      let optionId = /** @type {CustomEvent} */ (event).detail?.optionId;
      if (optionId) this.#submitReply({ optionId });
    });
    this.addEventListener('wci-open-chat', (event) => {
      let chatId = /** @type {CustomEvent} */ (event).detail?.chatId;
      if (chatId) openChat(chatId);
    });
    this.addEventListener('wci-execution-link', (event) => {
      let { type, id } = /** @type {CustomEvent} */ (event).detail || {};
      let handlers = {
        chat: openChat,
        card: cardId => requestWorkflowCardSelection(cardId, selectionScope(this)),
        policy: openResourcePolicy,
      };
      if (type && id) handlers[type]?.(id);
    });

    this._selectionHandler = (event) => {
      if (event.detail.scope === selectionScope(this)) this.renderSelection(event.detail.selection);
    };
    selectionEvents.addEventListener('workflow-board-selection-change', this._selectionHandler);
    this._hostAbort = new AbortController();
    hostEvents.addEventListener('host-leave', () => this.#parkUnsentReply(), { signal: this._hostAbort.signal });
    hostEvents.addEventListener('host-enter', () => this.#restoreUnsentReply(), { signal: this._hostAbort.signal });
    this.renderSelection(getWorkflowBoardSelection(selectionScope(this)));
  }

  // A layout move disconnects and reconnects the panel without a new initCallback, so teardown waits for destroy.
  destroyCallback() {
    if (this._selectionHandler) {
      selectionEvents.removeEventListener('workflow-board-selection-change', this._selectionHandler);
      this._selectionHandler = null;
    }
    this._hostAbort?.abort();
    this._detailRequests.dispose();
  }

  #openChat() {
    openChat(this._chatId);
  }

  // Build vs update: a NEW card id rebuilds every section; a silent refresh of the SAME card
  // patches values in place (textContent/dataset on fixed refs) and only rebuilds a list/section
  // whose derived content actually changed — so an open decision draft, focus, and scroll survive
  // realtime refreshes.
  //
  // The board list ships each card in its FACE form (latest run/event only, no body/full history), so
  // on selection we render the face immediately (no blank flash) and lazily fetch the FULL card detail
  // (full runs/events/body/metadata), cached per id for the session. When the detail resolves for the
  // still-selected card we re-render from the hydrated card, filling the runs/history/body sections.
  renderSelection(selection = null) {
    let board = selection?.board || null;
    // The board version advances on every reload / mutation; when it moves, the cached full details
    // may be stale, so drop the per-session cache and re-hydrate against the fresh board.
    let boardVersion = board?.version ?? null;
    if (boardVersion !== null && boardVersion !== this._detailBoardVersion) {
      this._detailBoardVersion = boardVersion;
      this.clearDetailCache();
    }
    this._faceCard = selection?.card || null;
    // The permanent discussion card has its own view: it never runs, moves or waits for a reply.
    let discussion = isDiscussionCard(this._faceCard);
    this.ref.proposals.hidden = !discussion;
    if (discussion) {
      this._renderedCardId = '';
      this.ref.header.setAttribute('heading', workflowCardDisplayTitle(this._faceCard));
      for (let ref of ['spinner', 'statusBadge', 'resolutionBadge', 'empty', 'content']) this.ref[ref].hidden = true;
      this.ref.proposals.setCard(this._faceCard);
      return;
    }
    let card = this.#hydrate(this._faceCard);
    if (!card) {
      this._chatId = null;
      this._decisionCard = null;
      this._decisionBoard = null;
      this._renderedCardId = '';
      this._selectedBoard = null;
      this._sig = null;
      this.ref.header.setAttribute('heading', tPortal('text.cardInspector'));
      this.ref.statusBadge.hidden = true;
      this.ref.resolutionBadge.hidden = true;
      this.ref.decisionSection.hidden = true;
      this.ref.empty.hidden = false;
      this.ref.content.hidden = true;
      return;
    }
    this._decisionCard = card;
    this._decisionBoard = board;
    this._selectedBoard = board;
    let sameCard = this._renderedCardId === card.id;
    this._renderedCardId = card.id;
    if (!sameCard || !this._sig) this._sig = {};
    // Kick off (or reuse) the lazy full-detail fetch for this card; when it lands it re-renders.
    this.#ensureCardDetail(card, board, sameCard);

    this.ref.empty.hidden = true;
    this.ref.content.hidden = false;

    let run = latestRun(card);
    this.ref.header.setAttribute(
      'heading', workflowCardDisplayTitle(card, tPortal('text.cardInspector')),
    );

    let status = effectiveStatus(card);
    let active = isCardActive(card);
    this.ref.spinner.hidden = !active;
    if (status) {
      this.ref.statusBadge.textContent = formatStatusLabel(status);
      this.ref.statusBadge.dataset.kind = statusKind(status);
      this.ref.statusBadge.hidden = false;
    } else {
      this.ref.statusBadge.hidden = true;
    }

    let held = heldReason(card);
    if (held && !active) {
      this.ref.heldNotice.textContent = held;
      this.ref.heldNotice.hidden = false;
    } else {
      this.ref.heldNotice.hidden = true;
    }

    let agent = agentName(card, run);
    this.ref.agentName.textContent = agent || tPortal('inspector.unassigned');
    // The diamond carries the agent's declared identity color (team-memory frontmatter via
    // /api/agents); undeclared agents keep the theme accent through the stylesheet fallback.
    let agentMeta = agent ? agentCatalogSnapshot().get(agent) : null;
    this.ref.agentSection.style.setProperty('--wci-agent-accent', agentMeta?.color || '');
    this.ref.agentSection.title = agentMeta?.description || '';
    this._chatId = text(card.entityRefs?.chatId) || null;
    this.ref.chatBtn.hidden = !this._chatId;

    this.ref.mStatus.textContent = formatStatusLabel(status) || laneTitle(card, board) || '—';
    this.ref.mStatus.dataset.kind = statusKind(status);
    this.ref.mDuration.textContent = formatDuration(run) || '—';
    this.ref.mTokens.textContent = formatTokens(run?.tokens) || '—';

    this.#renderResolution(card);
    this.#renderExecution(card, board, sameCard);
    this.ref.reviewSection.hidden = !this.ref.review.setCard(card);
    this.ref.artifacts.setCard(card);
    this._controls.show(card);
    renderInspectorAudit(this.ref, card, board);
    this.#renderDecision(card, sameCard);
    this.#renderRuns(card, sameCard);
    this.#renderHistory(card, sameCard);

    let body = text(card.body || card.raw?.body || card.summary, tPortal('inspector.empty'));
    if (!sameCard || this._sig.body !== body) {
      this._sig.body = body;
      this.ref.viewer?.setContent?.(body, 'markdown');
    }
  }

  // Merge the cached full detail (full events/runs/body/context/metadata/checks) onto the face card
  // so every downstream helper reads the complete card. The face card's live fields (columnId, flags,
  // lifecycle, lease, latest run/event) win — the face list refresh is fresher than a cached detail —
  // while the detail supplies the heavy history the face omitted.
  #hydrate(card) {
    if (!card) return null;
    let detail = this._detailCache?.get(card.id);
    if (!detail) return card;
    return {
      ...detail,
      ...card,
      // Prefer the fuller arrays/body from the detail; the face card only carries length-1 arrays.
      runs: (Array.isArray(detail.runs) && detail.runs.length >= (card.runs?.length ?? 0))
        ? detail.runs : card.runs,
      events: (Array.isArray(detail.events) && detail.events.length >= (card.events?.length ?? 0))
        ? detail.events : card.events,
      workReviewFacts: detail.workReviewFacts ?? card.workReviewFacts,
      body: text(card.body) || text(detail.body),
      metadata: { ...(detail.metadata || {}), ...(card.metadata || {}) },
      raw: { ...(detail.raw || {}), ...(card.raw || {}) },
    };
  }

  // Fetch the full card detail once per card freshness (session cache) and re-render on arrival if the
  // card is still selected. The runs and history region shows the load, a failure with Retry, or the lists.
  // A detail is also refetched when the face card moved on since it was fetched: the board version
  // of the face projection does not advance for a run-only change (a run paused or suspended).
  #ensureCardDetail(card, board, sameCard = false) {
    let cardId = text(card?.id);
    if (!cardId) return;
    let freshness = detailFreshness(card);
    let scope = this.#detailScope(cardId, board);
    if (this._detailFreshness.get(cardId)?.freshness === freshness) {
      if (sameCard) return;
      // Another card's pending detail is dropped, so its answer cannot settle this card's region.
      if (this._detailPendingId && this._detailPendingId !== cardId) {
        this._detailRequests.begin(scope);
      }
      if (this._detailPendingId !== cardId) this.#showSettledDetail(cardId);
      return;
    }
    let attempt = { freshness };
    this._detailFreshness.set(cardId, attempt);
    this._detailErrors.delete(cardId);
    this._detailPendingId = cardId;
    let region = this.ref.detailRegion;
    region.setAttribute('failed-text', tPortal(this._detailCache.has(cardId) ? 'inspector.detailRefreshFailed' : 'inspector.detailFailed'));
    loadInto(region, this._detailRequests, scope, ({ signal }) => fetchWorkflowCardDetail({
      cardId,
      boardId: board?.boardId || board?.id,
      projectId: board?.projectId,
    }, { signal }), {
      apply: (detail) => {
        this._detailPendingId = '';
        if (detail) this._detailCache.set(cardId, detail);
        // Only the card on screen re-renders; a stale fetch never clobbers a newer selection.
        if (this._renderedCardId === cardId) {
          this.renderSelection({ card, board: this._selectedBoard || board });
        }
      },
    }).then((result) => {
      if (result.status === 'failed') {
        this._detailErrors.set(cardId, result.error instanceof Error ? result.error.message : String(result.error));
      }
      if (result.status === 'stale' && this._detailFreshness.get(cardId) === attempt) {
        this._detailFreshness.delete(cardId);
      }
      if (result.status !== 'stale' && this._detailPendingId === cardId) this._detailPendingId = '';
    });
  }

  #detailScope(cardId, board) {
    return {
      project: text(board?.projectId, 'global'),
      tab: workspaceIdOf(this) || 'standalone',
      panel: 'card-inspector',
      operation: `detail:${cardId}`,
    };
  }

  // A card shown again gets the region state of its last detail load: the lists, or its failure.
  #showSettledDetail(cardId) {
    let region = this.ref.detailRegion;
    let error = this._detailErrors.get(cardId);
    region.removeAttribute('status-text');
    if (error) {
      region.setAttribute('failed-text', tPortal('inspector.detailFailed'));
      region.setAttribute('error-text', error);
    } else {
      region.removeAttribute('error-text');
    }
    region.setAttribute('state', error ? 'failed' : 'ready');
  }

  #retryCardDetail() {
    let cardId = text(this._faceCard?.id);
    if (!cardId) return;
    this._detailFreshness.delete(cardId);
    this.#ensureCardDetail(this._faceCard, this._selectedBoard);
  }

  // Drop the per-session detail cache — the board reloaded, so cached full cards may be stale.
  clearDetailCache() {
    this._detailCache.clear();
    this._detailFreshness.clear();
    this._detailErrors.clear();
  }

  // The terminal resolution badge (Rejected / Cancelled / Discarded) for a card that reached a terminal
  // via a reject decision, cancellation, or a reaped runtime-debris orphan. The reason rides on the title.
  #renderResolution(card) {
    let res = resolutionState(card);
    let badge = this.ref.resolutionBadge;
    if (!res || !res.status) {
      badge.hidden = true;
      return;
    }
    let key = text(res.status).toLowerCase();
    badge.textContent = resolutionLabel(key);
    badge.dataset.kind = key === 'discarded' ? 'warning' : 'error';
    let reason = text(res.reason);
    if (reason) badge.title = reason;
    badge.hidden = false;
  }

  // The human-decision panel: shown for a card parked in the decision lane (or carrying a needs_human
  // escalation). The human only ANSWERS the orchestrator's question — picks one of the orchestrator's
  // options or types a free-text reply. The answer is minted as a routed return into the orchestrator's
  // inbox; the orchestrator decides how to route the card. The human never routes or rejects directly.
  #renderDecision(card, sameCard = false) {
    let model = createInspectorDecisionModel(card);
    if (!model.visible) {
      this.ref.decisionSection.hidden = true;
      if (this._sig) this._sig.decision = '';
      return;
    }
    // A silent refresh of the same unchanged question must not wipe the human's draft answer,
    // the option buttons' disabled state, or an in-flight "submitting" status.
    if (sameCard && this._sig?.decision === model.signature && !this.ref.decisionSection.hidden) return;
    if (this._sig) this._sig.decision = model.signature;
    this.ref.decisionSection.hidden = false;
    this.#restoreUnsentReply();
    this.ref.decisionQuestion.textContent = text(
      model.question,
      tPortal('inspector.decisionQuestion'),
    );

    // A reply still on its way keeps this card's answer controls busy, also after another card was shown.
    let pending = this._replyPending.has(card.id);
    this.$.decisionOptions = model.options.map((opt) => ({
      optionId: opt.id,
      label: text(opt.label, opt.id),
      disabled: pending,
    }));
    this.#setDecisionStatus(pending ? tPortal('inspector.decisionSubmitting') : '', pending ? 'warning' : '');
    this.#decisionDisabled(pending);
  }

  // A switch that takes this panel out of the host keeps the unsent answer for its card only.
  #parkUnsentReply() {
    if (!isPanelParked(this)) return;
    let boardId = text(this._decisionBoard?.boardId || this._decisionBoard?.id);
    let cardId = text(this._decisionCard?.id || this._decisionCard?.raw?.id);
    let body = text(this.ref.decisionText?.value);
    if (!boardId || !cardId || !body || this._replyPending.has(cardId)) return;
    storeUnsentReply(boardId, cardId, body);
    this.ref.decisionText.value = '';
  }

  // Gives back the answer kept for the card shown, when the field is empty and this panel is in the host again.
  #restoreUnsentReply() {
    if (isPanelParked(this) || !this.ref.decisionText || this.ref.decisionText.value) return;
    let boardId = text(this._decisionBoard?.boardId || this._decisionBoard?.id);
    let cardId = text(this._decisionCard?.id || this._decisionCard?.raw?.id);
    if (!boardId || !cardId) return;
    let body = takeUnsentReply(boardId, cardId);
    if (body) this.ref.decisionText.value = body;
  }

  #decisionDisabled(disabled) {
    for (let ref of [this.ref.decisionSendBtn, this.ref.decisionText]) {
      if (ref) ref.disabled = disabled;
    }
    this.$.decisionOptions = (this.$.decisionOptions || []).map((opt) => ({
      ...opt,
      disabled,
    }));
  }

  #setDecisionStatus(message, kind) {
    this.ref.decisionStatus.textContent = message;
    this.ref.decisionStatus.dataset.kind = kind || '';
    this.ref.decisionStatus.hidden = !message;
  }

  // Submit the human's answer to the orchestrator: a chosen optionId and/or free-text reply. The reply
  // becomes a routed return in the orchestrator's inbox; the orchestrator owns the routing decision.
  /**
   * @param {{ optionId?: string }} [reply]
   */
  async #submitReply({ optionId } = {}) {
    let card = this._decisionCard;
    let board = this._decisionBoard;
    let boardId = text(board?.boardId || board?.id);
    let cardId = text(card?.id || card?.raw?.id);
    if (!boardId || !cardId) return;
    let body = text(this.ref.decisionText?.value);
    if (!optionId && !body) return; // nothing to send
    if (this._replyPending.has(cardId)) return;
    this._replyPending.add(cardId);
    this.#decisionDisabled(true);
    this.#setDecisionStatus(tPortal('inspector.decisionSubmitting'), 'warning');
    try {
      await replyToCard({ boardId, cardId, optionId, body, actor: 'human' });
      this._replyPending.delete(cardId);
      // The answer of a card no longer on screen never writes into the card shown now.
      if (this._renderedCardId !== cardId) return;
      this.#setDecisionStatus(tPortal('inspector.decisionDone'), 'status');
      if (this.ref.decisionText) this.ref.decisionText.value = '';
    } catch (error) {
      this._replyPending.delete(cardId);
      if (isPanelParked(this)) storeUnsentReply(boardId, cardId, body);
      if (this._renderedCardId !== cardId) return;
      this.#setDecisionStatus(error?.message || String(error), 'error');
      this.#decisionDisabled(false);
    }
  }

  #renderExecution(card, board, sameCard = false) {
    let rows = createInspectorExecutionModel(card, board);
    let signature = JSON.stringify(rows);
    if (sameCard && this._sig?.execution === signature) return;
    if (this._sig) this._sig.execution = signature;
    this.ref.executionSection.hidden = rows.length === 0;
    this.$.executionGroups = buildInspectorExecutionGroups(rows);
  }

  #renderRuns(card, sameCard = false) {
    let model = createInspectorRunsModel(card);
    if (sameCard && this._sig?.runs === model.signature) return;
    if (this._sig) this._sig.runs = model.signature;
    // Only worth a list when the card went through more than one pass; a single run is already
    // summarized by the metrics row above.
    let listed = model.totalCount >= 2 && model.runs.length >= 2;
    this.ref.runsSection.hidden = !listed;
    this.$.runsItems = listed ? buildInspectorRunItems(card, model.runs) : [];
  }

  #renderHistory(card, sameCard = false) {
    let model = createInspectorHistoryModel(card);
    if (sameCard && this._sig?.history === model.signature) return;
    if (this._sig) this._sig.history = model.signature;
    this.ref.historySection.hidden = !model.events.length;
    this.$.historyItems = buildInspectorHistoryItems(model.events);
  }
}

WorkflowCardInspector.template = template;
WorkflowCardInspector.rootStyles = css + factsCss;
WorkflowCardInspector.reg('pg-workflow-card-inspector');

export default WorkflowCardInspector;
