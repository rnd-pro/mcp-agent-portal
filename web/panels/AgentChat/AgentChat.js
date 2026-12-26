import { panelProjectId, panelShowsProject } from '../../common/workspace-scope.js';
import { Symbiote } from '@symbiotejs/symbiote';
import { state as dashState, events as dashEvents, emit as dashEmit } from '../../dashboard-state.js';
import { orchestratorViewControl, orchestratorViewPredicate } from './orchestrator-views.js';
import { blobToBase64, VoiceRuntime } from 'symbiote-ui/chat/voice-runtime.js';
import { buildChatMessageItems, buildSessionMetaHtml } from 'symbiote-ui/chat/message-model.js';
import {
  defaultSendCommandPhrases,
  defaultVoiceActionCommandPhrases,
  defaultWakeCommandPhrases,
  matchVoiceCommandAtEnd,
  matchVoiceCommandInText,
  wakeCommandCandidates,
} from 'symbiote-ui/chat/voice-input-defaults.js';
import { extractChatTitleFromAgentText } from 'symbiote-ui/chat/chat-title.js';
import {
  getRoute,
  navigate,
  parseQuery,
  updateParams,
} from 'symbiote-ui/layout';
import {
  isTerminalWakeError,
  VoiceController,
  voiceStartErrorMessage,
  voiceWakeStartErrorMessage,
} from 'symbiote-ui/chat/voice-controller.js';
import { layoutOverlayStack } from 'symbiote-ui/ui/helpers';
import {
  loadVoiceSettings,
  mergeServerVoiceSettings,
  normalizeVoiceCommandSettings,
  normalizeVoiceLanguageMode,
  saveVoiceSettings,
} from 'symbiote-ui/chat/voice-settings.js';
import { getDefaultVoiceArbitrationChannel } from 'symbiote-ui/chat/voice-arbitration.js';
import 'symbiote-ui/ui/chat';
import template from './AgentChat.tpl.js';
import css from './AgentChat.css.js';
import './TaskStageItem.js';
import { ICONS } from '../../common/icons.js';
import { selectDefaultChat } from '../../components/ChatSidebar/chat-tree.js';
import { ChatWsClient } from '../../services/chat-ws-client.js';
import {
  chooseDraft,
  draftStore,
  handOver,
  composerAcceptsSend,
  mergeDrafts,
  ownsCreatedChat,
  parkedComposerDraft,
  queuedDispatch,
  runningAtPark,
  showsSendFailure,
  takeNewChatDraft,
} from '../../services/chat-hand-over.js';
import { hostEvents, isPanelParked } from '../../common/interface-host.js';
import { ChatAutocomplete } from '../../services/chat-autocomplete.js';
import {
  extractAttachedFilePaths,
  formatAttachedContextBlock,
  mergeAttachedContext,
  removeAttachedContext,
} from '../../services/chat-context.js';
import {
  formatChatGoalIntentPromptBlock,
  formatChatGoalPromptBlock,
  formatChatGoalQueuePromptBlock,
  toChatGoalContextItem,
} from '../../../src/iso/chat-goals.js';
import {
  applyProjectTransactions,
  applyProjectTransactionsFromMessages,
} from '../../services/project-transaction-messages.js';
import { getAgentChatInputState } from './input-state.js';
import { tPortal } from '../../common/localization.js';
import '../../common/async-feedback-locales.js';
import { isAbortError, postJson } from '../../common/http.js';
import { createDelegationPoller } from './delegation-poller.js';
import { runFailureNotice } from './run-feedback.js';
import { labelChatControls } from './chat-control-labels.js';
import { getLocalization } from 'symbiote-ui/locale';
import {
  MESSAGE_STREAMING_PHASE,
  createLiveStatusMeta,
  advanceStreamingPhase,
} from 'symbiote-ui/chat/live-status.js';
import {
  createMessageWindow,
  extendMessageWindow,
  messageWindowFromPage,
  intersectPages,
  validateBoundaries,
} from 'symbiote-ui/chat/message-window.js';
import { sanitizeVoiceResponseText } from './voice-response-text.js';
import { portalCycle, followChat, chatCommand, runDirect } from '../../services/portal-client.js';
import {
  createChatRequests,
  editHistory,
  followWindow,
  mergeWindowPage,
  fetchChatMeta,
  fetchFullChat,
  fetchMessagePage,
} from './chat-requests.js';
import {
  CHAT_EVENT_FILTERS,
  chatEventFilter,
  chatEventFilterControl,
  chatEventFilterStore,
  chatEventGroupTitle,
  describeChatEvents,
} from './chat-event-view.js';
import { persistUiValue, readUiValue } from '../../common/ui-state.js';
import {
  buildChatTitleRequestNote,
} from './chat-title.js';
import {
  buildGoalWorkflowBoardHash,
  fetchGoalWorkflowSummary,
  formatGoalWorkflowSummary,
} from './workflow-summary.js';
import '../../components/ChatSidebar/ChatSidebar.js';

const DEFAULT_POOL_AGENT = 'orchestrator';
const CHAT_MESSAGE_PAGE_LIMIT = 40;

/** A page key includes the chat and history selection. A restored journal must match too. */
function sameChatWindow(page, prior) {
  return Boolean(page?.key && page.key === prior?.key && page.control?.sessionId === prior.control?.sessionId);
}

function sameChatMessages(next = [], current = []) {
  if (next === current) return true;
  if (!Array.isArray(next) || !Array.isArray(current)) return false;
  if (next.length !== current.length) return false;
  return next.every((message, index) => JSON.stringify(message) === JSON.stringify(current[index]));
}

/**
 * AgentChat — portal adapter for chat state, transport, and routing.
 */
export class AgentChat extends Symbiote {
  /** @type {Map<string, string> | null} */
  _chatEventFilters = null;
  _audioRecorder = new VoiceRuntime();
  _voiceController = new VoiceController({
    // Share the process-wide speaking channel so chat mic capture (listening) and
    // chat voice replies (speech) preempt notification narration, and narration
    // never overlaps the chat. Chat holds the higher arbitration priority.
    arbitration: getDefaultVoiceArbitrationChannel(),
    getLanguage: () => this._voiceRecognitionLanguage(),
    getWakeCandidates: () => this._getWakeCommandCandidates(),
    onWakeTriggered: () => this._triggerVoiceInputFromWake(),
    onSpeechStart: () => {
      this._speakingVoiceResponse = true;
      this._syncVoiceResponseButton();
    },
    onSpeechEnd: () => {
      this._speakingVoiceResponse = false;
      this._resumeWakeListeningAfterRecording();
      this._syncVoiceResponseButton();
    },
    onWakeError: (err) => {
      let error = err?.error || '';
      if (isTerminalWakeError(error)) {
        this._showVoiceError(voiceWakeStartErrorMessage(error));
        this._stopWakeListening({ disableMode: true });
        return;
      }
      if (this._wakeModeEnabled && !this._wakePausedForRecording) {
        this._syncWakeButton();
      }
    }
  });
  _voiceCommandMode = false;
  _voiceCommandTriggered = false;
  _voiceCommandHandling = false;
  _voiceCommandTextOverride = '';
  _voiceCommandPhrases = null;
  _voiceActionCommandPhrases = null;
  _wakeCommandPhrases = null;
  _wakeModeEnabled = false;
  _wakePausedForRecording = false;
  _wakeTriggering = false;
  _voiceResponseEnabled = false;
  _voiceResponseLastAgentKey = '';
  _speakingVoiceResponse = false;
  _voiceLanguageMode = 'auto';
  _overlayLayoutBound = false;
  _overlayLayoutFrame = 0;
  _overlayLayoutResizeObserver = null;
  _overlayLayoutSyncHandler = null;
  _workflowGoalSummaryKey = '';
  _workflowGoalSummaryText = '';
  _chatRequests = createChatRequests();
  /** @type {Map<string | null, { inputVal: string, attachedContext: object[] }>} */
  _drafts = new Map();
  // Set while the panel sits outside the host that shows it (a theme took over): nothing loads, sends or dispatches.
  _parked = false;
  /** @type {Set<{ parked: boolean, registered: boolean, accepted: boolean }>} */
  _sendStates = new Set();
  /** @type {{ inputVal: string, attachedContext: object[], projectKey: string, parked: boolean } | null} */
  _sendCapture = null;
  /** @type {Map<string, { input: any, result: any }>} */
  _loadedTools = new Map();
  _teardown = new AbortController();
  // Status of the open chat's delegation board; stopped on chat switch and destroy.
  _delegation = createDelegationPoller({
    onTasks: (tasks) => this._updateDelegationCards(tasks),
    onFinished: () => this._finishDelegationBoard(),
    onBusy: (busy) => this._delegationBoard?.boardEl?.toggleAttribute('aria-busy', busy),
    onFailure: (error) => this._showChatNotice('chat.taskStatusFailed', error),
    onRecovered: () => this._setChatLoadState('ready'),
  });
  init$ = {
    messages: [],
    messageItems: [],
    messageWindow: null,
    stageHistoryHidden: true,
    stageHistoryHeading: '',
    stageHistoryItems: [],
    inputVal: '',
    chatName: tPortal('text.selectChat'),
    chatAdapter: '',
    adapterMeta: {},
    adapterOptionsHtml: '',
    composerFooterControls: [],
    chatParams: {},
    attachedContext: [],
    isComposerActionMenuOpen: false,
    planningModeActive: false,
    goalModeActive: false,
    actionMenuOpenTitle: tPortal('chat.actions.open'),
    actionMenuPlanningTitle: tPortal('chat.actions.planningMode'),
    actionMenuGoalTitle: tPortal('chat.actions.goalMode'),
    activeGoal: null,
    goalCancelTitle: tPortal('chat.goal.cancelIntent'),
    goalPauseTitle: tPortal('chat.goal.pause'),
    goalResumeTitle: tPortal('chat.goal.resume'),
    goalStopTitle: tPortal('chat.goal.stop'),
    goalDeleteTitle: tPortal('chat.goal.delete'),
    goalQueueModeTitle: tPortal('chat.goal.queueMode'),
    goalQueueNowTitle: tPortal('chat.goal.queueNow'),
    goalQueueAfterTitle: tPortal('chat.goal.queueAfter'),
    goalQueueClearTitle: tPortal('chat.goal.queueClear'),
    goalWorkflowTitle: tPortal('chat.goal.openWorkflowBoard'),
    isInputDisabled: true,
    isSubagentChat: false,
    inputPlaceholder: tPortal('chat.placeholder.ready'),
    sessionMetaHtml: '',
  };

  renderCallback() {
    let hostSignal = this._teardown.signal;
    hostEvents.addEventListener('host-leave', () => this._onHostLeave(), { signal: hostSignal });
    hostEvents.addEventListener('host-enter', () => this._onHostEnter(), { signal: hostSignal });
    handOver.onSettled((event) => this._onHandOverSettled(event.detail), { signal: hostSignal });
    if (isPanelParked(this)) this._park();

    // Initial empty state
    queueMicrotask(() => this._updateEmptyState());

    // Fetch adapter metadata
    this._fetchAdapterMeta();

    this._bindComposer();
    this._loadVoiceInputSettings();

    let composer = this._getComposer();
    composer?.getInputElement?.()?.setAttribute('data-keeps-text', '');
    this._ac = new ChatAutocomplete({
      popupEl: composer?.getAutocompleteElement?.(),
      textareaEl: composer?.getInputElement?.(),
      onAttachFile: (newVal, path) => {
        this.$.inputVal = newVal;
        this._getComposer()?.setValue?.(newVal);
        this._attachContext({ type: 'file', path, source: 'autocomplete' });
      },
      onInsertWorkflow: (newVal) => {
        this.$.inputVal = newVal;
        this._getComposer()?.setValue?.(newVal);
      }
    });

    this._getTranscript()?.addEventListener('status-card-open', (event) => {
      let chatId = event.detail?.linkId;
      if (!chatId) return;
      dashState.activeChatId = chatId;
      updateParams({ chat: chatId });
      dashEmit('active-chat-changed', { id: chatId });
    });
    this._getTranscript()?.addEventListener('chat-event-link-open', (event) => this._openChatEventLink(event.detail || {}));

    this._wsClient = new ChatWsClient({
      isOpenChat: (chatId) => this._chatRequests.isOpen(chatId),
      getMessages: () => this.$.messages,
      setMessages: (msgs) => {
        if (sameChatMessages(msgs, this.$.messages)) return;
        this.$.messages = msgs;
      },
      onSessionId: (id) => this._adoptSessionId(id),
      onBackgroundToggle: (isActive) => this._setBackgroundActive(isActive),
      onMetaHtml: (html) => { this.$.sessionMetaHtml = html; },
      onMeta: (meta) => this._renderLiveStatus(meta),
      onProjectTransaction: (detail) => this._applyProjectTransactionEvent(detail),
      pullMessages: (chatId, detail) => this._pullVisibleMessageWindow(chatId, detail),
      onPulledChat: (chat, detail) => this._handlePulledChat(chat, detail),
      onTaskStarted: (detail = {}) => {
        this._activeTaskId = detail.taskId || this._activeTaskId || '';
        this._setSending(true);
      },
      onDone: (detail = {}) => {
        if (this._isStaleTaskEvent(detail)) return;
        this._activeTaskId = '';
        if (!portalCycle) this._pendingAgentTitleChatId = '';
        this._setSending(false);
        this._renderLiveStatus(null);
        this._updateEmptyState();
        this._dispatchNextQueuedGoalMessage();
      },
      // A failed run or a lost connection ends the stop mode at once and shows why above the transcript.
      onError: (errText, detail = {}) => {
        if (this._isStaleTaskEvent(detail)) return;
        this._activeTaskId = '';
        this._setSending(false, { speak: false });
        this._renderLiveStatus(null);
        this._updateEmptyState();
        let notice = runFailureNotice(detail.reason, errText);
        this._showChatNotice(notice.failedKey, new Error(notice.detail), { retry: notice.retry });
      },
      onStatus: (status) => {
        if (status === 'connecting' && this._isSending) this._renderLiveStatus({ phase: 'thinking', thinkingStatus: tPortal('chat.connecting') });
      },
      buildSessionMetaHtml
    });
    let { signal } = this._teardown;
    this.addEventListener('toggle', event => {
      let card = event.target;
      if (card instanceof HTMLDetailsElement && card.open && card.matches('details.tool-card')) this._openTool(card);
    }, { signal, capture: true });
    dashEvents.addEventListener('active-chat-changed', /** @param {CustomEvent} e */ (e) => {
      if (!panelShowsProject(this, parseQuery(getRoute().query || '').project)) return;
      if (e.detail?.fromRoute && this._loadedChatId === e.detail.id) return;
      this._loadChat(e.detail?.id);
    }, { signal });
    dashEvents.addEventListener('chat-updated', /** @param {CustomEvent} e */ (e) => {
      this._handleExternalChatUpdate(e.detail);
    }, { signal });
    dashEvents.addEventListener('chat-deleted', /** @param {CustomEvent} e */ (e) => {
      let id = e.detail.id;
      this._drafts.delete(id);
      draftStore.dropChat(id);
      if (id === this._loadedChatId) this._setDraft();
    }, { signal });
    dashEvents.addEventListener('graph-task-selected', /** @param {CustomEvent} e */ (e) => {
      let { chatId, cardId } = e.detail;
      if (chatId !== this._loadedChatId || !this._isOrchestratorChat()) return;
      if (this._orchestratorTasks().some(task => task.id === cardId)) this._setOrchestratorView('task:' + cardId);
    }, { signal });
    dashEvents.addEventListener('chats-updated', () => {
      if (portalCycle && this._loadedChatId && (this._historySelection !== this._windowSelection()
        || dashState.chats?.some(chat => chat.previousChatIds?.includes(this._loadedChatId)))) {
        this._loadChat(this._loadedChatId, { filterChanged: true });
      }
      this._updateInputState();
      if (!this._isOrchestratorChat()) return;
      this._syncGoalStatusDom();
      this._renderStageHistory();
    }, { signal });
    dashEvents.addEventListener('graph-context-selected', /** @param {CustomEvent} e */ (e) => {
      this._attachContext(e.detail);
    }, { signal });

    // Self-register with router: react to ?chat= URL param changes
    this.sub('ROUTER/query', () => {
      this._syncChatFromRouter();
    });

    // Re-render messages when they change
    this.sub('messages', (_msgs) => {
      if (this._suppressMessageRender) return;
      this._renderMessages();
      this._applyProjectTransactions(_msgs);
      this._updateEmptyState();
      this._syncVoiceControls();
      // Re-evaluate adapter options to lock provider when messages appear.
      queueMicrotask(() => this._updateComposerFooter());
    });

    // Update available options when adapter or metadata changes
    this.sub('chatAdapter', () => {
      this._updateComposerFooter();
      this._updateInputState();
    });
    this.sub('adapterMeta', () => {
      this._updateComposerFooter();
      this._updateInputState();
    });
    this.sub('chatParams', () => {
      if (!this._updatingOptions) this._updateComposerFooter({ persistDefaults: true });
      this._syncActionMenuFlags();
      this._updateInputState();
    });
    this.sub('isSubagentChat', () => this._updateInputState());
    this.sub('inputVal', () => this._syncComposerComponent());
    this.sub('attachedContext', () => this._syncComposerComponent());
    this.sub('activeGoal', () => {
      this._syncActiveGoalContext();
      this._syncActionMenuFlags();
      this._updateComposerFooter();
    });
    this.sub('goalModeActive', () => {
      this._syncActionMenuDom();
      this._syncGoalStatusDom();
    });
    this.sub('isComposerActionMenuOpen', () => {
      if (this.ref.composerActionMenu) {
        this.ref.composerActionMenu.hidden = !this.$.isComposerActionMenuOpen;
      }
      this._queueOverlayStackSync();
      this._syncComposerComponent();
    });
    this.sub('isInputDisabled', () => this._syncComposerComponent());
    this.sub('inputPlaceholder', () => this._syncComposerComponent());
    this.sub('composerFooterControls', () => this._syncComposerComponent());

    // Sync state from router after all listeners are attached (fixes cold load bug)
    this._syncChatFromRouter();
    this._syncActionMenuDom();
    this._syncGoalStatusDom();
  }

  // A layout move reconnects the panel without a new renderCallback, so the overlay sync it dropped is bound again.
  connectedCallback() {
    super.connectedCallback();
    this._wsClient?.keepInUse();
    if (this._composerBound) this._bindOverlayStackLayout();
  }

  disconnectedCallback() {
    this._disposeOverlayStackLayout();
    super.disconnectedCallback();
  }

  // A layout move disconnects and reconnects the panel without a new renderCallback, so teardown waits for destroy.
  destroyCallback() {
    this._teardown.abort();
    this._stopWakeListening({ disableMode: true });
    this._stopVoiceUiTimer();
    this._audioRecorder.cancel();
    this._voiceController.destroy();
    this._removeVoicePreview();
    this._wsClient?.disposeWhenIdle();
    this._delegation.stop();
    // A destroyed panel can be connected again: it gets a fresh guard and loads its chat anew.
    this._chatRequests.dispose();
    this._chatRequests = createChatRequests();
    this._drafts.clear();
    this._loadedTools.clear();
    this._setDraft();
    this._loadedChatId = null;
    this._shownChatId = null;
  }

  suspendLayout() {
    this._resumeWakeAfterLayoutSuspend = this._wakeModeEnabled;
    this._wakeTriggering = false;
    this._wakePausedForRecording = false;
    this._stopVoiceUiTimer();
    this._audioRecorder.cancel();
    this._voiceController.stopWake();
    this._voiceController.cancelSpeech();
    this._speakingVoiceResponse = false;
    this._removeVoicePreview();
    this._syncVoiceControls();
  }

  resumeLayout() {
    this._syncVoiceControls();
    if (this._resumeWakeAfterLayoutSuspend && this._wakeModeEnabled) {
      this._startWakeListening();
    }
    this._resumeWakeAfterLayoutSuspend = false;
  }

  _onHostLeave() {
    if (!this._parked && isPanelParked(this)) this._park();
  }

  _onHostEnter() {
    if (this._parked && !isPanelParked(this)) this._resume();
  }

  // Parking keeps unsent text in memory and stops everything that would load or send for the chat. A send in
  // progress keeps its captured text: it is completed by _sendMessage and the panel's view is left alone.
  _park() {
    let projectKey = this._chatProjectScope();
    let chatId = this._loadedChatId ?? null;
    this._parked = true;
    if (this._isSending || this._sendStates.size || handOver.isActive(projectKey, chatId)) runningAtPark.mark(chatId);
    for (let send of this._sendStates) {
      send.parked = true;
      if (!send.registered && !send.accepted) this._holdSend(send);
    }
    let kept = parkedComposerDraft({ inputVal: this.$.inputVal, attachedContext: this.$.attachedContext }, this._sendCapture);
    if (kept) draftStore.put(projectKey, chatId, kept);
    for (let [draftChatId, draft] of this._drafts) draftStore.put(projectKey, draftChatId, draft);
    this._drafts.clear();
    this._setDraft();
    if (this._isSending) this._setSending(false, { speak: false });
    this.suspendLayout();
    this._delegation.stop();
    this._delegationBoard = null;
    clearTimeout(this._externalChatUpdateTimer);
    this._chatRequests.dispose();
    this._chatRequests = createChatRequests();
    this._pageCache = null;
    this._loadedTools.clear();
    this._shownChatId = null;
    this._loadedChatId = null;
    this.$.messageWindow = null;
    this.$.messages = [];
    this._sendRunId = (this._sendRunId || 0) + 1;
  }

  // The route decides which chat comes back; a draft stored for it is taken by _switchDraft, and the new-chat
  // composer draft is taken here because _loadChat(null) is not called when the route shows a chat.
  _resume() {
    this._parked = false;
    this._wsClient?.keepInUse();
    this.resumeLayout();
    this._syncChatFromRouter();
    if (!this._loadedChatId) {
      this._restoreNewChatDraft();
      this._applyHandOverOutcomes(null, null, outcome => outcome.type === 'failed' && !outcome.saved);
    }
  }

  _restoreNewChatDraft() {
    let composerEmpty = !this.$.inputVal && !this.$.attachedContext?.length;
    let draft = takeNewChatDraft(draftStore, this._chatProjectScope(), composerEmpty);
    if (draft) this._setDraft(draft);
  }

  // A parked send is registered with the page-wide hand-over register and holds the socket until it is settled.
  _holdSend(state) {
    state.registered = true;
    state.handOver = { ticket: handOver.begin(state.projectKey, state.chatId), release: this._wsClient.holdForHandOver() };
  }

  _settleHandOver(state, outcome) {
    let hand = state.handOver;
    if (!hand) return;
    state.handOver = null;
    handOver.settle(hand.ticket, outcome);
    hand.release();
  }

  _failSend(state, failedKey, error, retry, reason = '') {
    let notice = { key: failedKey, error, retry, reason };
    state.failure = state.saved
      ? { type: 'failed', saved: true, notice }
      : { type: 'failed', saved: false, inputVal: state.sentText.inputVal, attachedContext: state.sentText.attachedContext, notice };
  }

  _onHandOverSettled({ projectId, chatId, reload }) {
    if (this._parked || projectId !== this._chatProjectScope() || chatId !== this._loadedChatId) return;
    if (reload) {
      this._loadChat(chatId);
      return;
    }
    this._applyHandOverOutcomes(chatId, null, outcome => outcome.type === 'failed' && !outcome.saved);
  }

  /**
   * Shows what handed-over sends settled for this chat: a failed send returns its text when nothing was saved, and
   * a failure of a saved send shows its notice only when the server neither runs nor answered it. The context is
   * read from the loaded chat; null means nothing is known, which shows the notice.
   * @param {string|null} chatId
   * @param {{ running: boolean, answered: boolean }|null} context
   * @param {(outcome: object) => boolean} [select]
   */
  _applyHandOverOutcomes(chatId, context, select) {
    let projectKey = this._chatProjectScope();
    let outcomes = handOver.takeOutcomes(projectKey, chatId, select);
    let failed = outcomes.filter(outcome => outcome.type === 'failed');
    let shown = failed.filter(outcome => !outcome.saved || showsSendFailure({
      reason: outcome.notice.reason,
      running: Boolean(context?.running),
      answered: Boolean(context?.answered),
    }));
    for (let outcome of shown) {
      if (outcome.saved === false) this._restoreSendText(chatId, outcome);
      this._showChatNotice(outcome.notice.key, outcome.notice.error, { retry: outcome.notice.retry });
    }
    if (shown.length && !handOver.isActive(projectKey, chatId)) this._setSending(false, { speak: false });
  }

  _restoreSendText(chatId, { inputVal, attachedContext }) {
    let projectKey = this._chatProjectScope();
    let draft = { inputVal, attachedContext };
    let composerEmpty = !this.$.inputVal && !this.$.attachedContext?.length;
    if (composerEmpty && this._loadedChatId === chatId) {
      this._setDraft(draft);
      this._getComposer()?.setValue?.(inputVal);
      return;
    }
    draftStore.put(projectKey, chatId, mergeDrafts(draft, draftStore.take(projectKey, chatId)));
  }

  // A chat that was running when it was parked is dispatched once, when it loads again and has no running run.
  _dispatchQueuedAfterPark(chatId, running) {
    if (handOver.isActive(this._chatProjectScope(), chatId) || !runningAtPark.take(chatId)) return;
    if (!running) this._dispatchNextQueuedGoalMessage();
  }

  _getWorkspace() {
    return this.ref.workspace || this.querySelector('chat-workspace');
  }

  _getComposer() {
    return this._getWorkspace()?.getComposer?.() || null;
  }

  _getTranscript() {
    return this._getWorkspace()?.getTranscript?.() || null;
  }

  _setBackgroundActive(active) {
    this._getWorkspace()?.setBackgroundState?.({
      state: active ? 'streaming' : 'idle',
      active: Boolean(active),
    });
  }

  _bindComposer() {
    let workspace = this._getWorkspace();
    let composer = this._getComposer();
    if (!workspace || !composer || this._composerBound) return;
    this._composerBound = true;

    workspace.addEventListener('chat-workspace-input', (event) => {
      let value = event.detail?.value || '';
      this.$.inputVal = value;
      this._ac?.check(value, event.detail?.selectionStart);
    });

    workspace.addEventListener('chat-workspace-key', (event) => {
      let key = event.detail?.key;
      let originalEvent = event.detail?.event;
      if (key === 'Escape') this._ac?.hide();
      if (key === 'ArrowDown' || key === 'ArrowUp') {
        if (this._ac?.isVisible) {
          originalEvent?.preventDefault?.();
          this._ac?.navigate(key === 'ArrowDown' ? 1 : -1);
        }
      }
      if (key === 'Tab' && this._ac?.isVisible) {
        originalEvent?.preventDefault?.();
        this._ac?.select();
      }
    });

    workspace.addEventListener('chat-workspace-submit', () => this._sendMessage());
    workspace.addEventListener('chat-workspace-send', () => this._handleComposerSend());
    workspace.addEventListener('chat-workspace-stop', () => this._handleComposerSend());
    workspace.addEventListener('chat-workspace-voice-intent', (event) => this._handleWorkspaceVoiceIntent(event.detail || {}));
    workspace.addEventListener('chat-workspace-leading-intent', (event) => this._handleWorkspaceLeadingIntent(event.detail || {}));
    workspace.addEventListener('chat-workspace-footer-intent', (event) => this._handleWorkspaceFooterIntent(event.detail || {}));
    workspace.addEventListener('chat-workspace-context-intent', (event) => this._handleWorkspaceContextIntent(event.detail || {}));
    workspace.addEventListener('chat-workspace-load-older', () => this._loadOlderMessageWindow());
    workspace.addEventListener('chat-workspace-load-retry', () => this._retryChatLoad());

    composer.setSendLabels?.({
      send: tPortal('chat.send'),
      stop: tPortal('chat.stop'),
    });
    labelChatControls({
      composer,
      transcript: workspace.getTranscript?.(),
    });
    this._syncComposerComponent();
    this._setupVoiceControls();
    this._bindOverlayStackLayout();
  }

  _bindOverlayStackLayout() {
    if (this._overlayLayoutBound) return;
    this._overlayLayoutBound = true;
    this._overlayLayoutSyncHandler = () => this._queueOverlayStackSync();
    globalThis.addEventListener?.('resize', this._overlayLayoutSyncHandler);
    globalThis.addEventListener?.('scroll', this._overlayLayoutSyncHandler, { capture: true });
    if (typeof ResizeObserver === 'function') {
      this._overlayLayoutResizeObserver = new ResizeObserver(this._overlayLayoutSyncHandler);
      for (let element of [
        this._getWorkspace(),
        this._getComposer(),
        this.ref.goalStatus,
        this.ref.composerActionMenu,
      ]) {
        if (element) this._overlayLayoutResizeObserver.observe(element);
      }
    }
    this._queueOverlayStackSync();
  }

  _disposeOverlayStackLayout() {
    if (this._overlayLayoutFrame) {
      cancelAnimationFrame(this._overlayLayoutFrame);
      this._overlayLayoutFrame = 0;
    }
    if (this._overlayLayoutSyncHandler) {
      globalThis.removeEventListener?.('resize', this._overlayLayoutSyncHandler);
      globalThis.removeEventListener?.('scroll', this._overlayLayoutSyncHandler, { capture: true });
      this._overlayLayoutSyncHandler = null;
    }
    this._overlayLayoutResizeObserver?.disconnect?.();
    this._overlayLayoutResizeObserver = null;
    this._overlayLayoutBound = false;
  }

  _queueOverlayStackSync() {
    if (this._overlayLayoutFrame) return;
    this._overlayLayoutFrame = requestAnimationFrame(() => {
      this._overlayLayoutFrame = 0;
      this._syncOverlayStackLayout();
    });
  }

  _syncOverlayStackLayout() {
    let workspace = this._getWorkspace();
    let composer = this._getComposer();
    let statusEl = this.ref.goalStatus;
    if (!workspace || !composer) return;
    let container = workspace.querySelector?.('.chat-workspace-main') || workspace;
    let menu = this.ref.composerActionMenu;
    let menuAnchor = composer.querySelector?.('.composer-leading-btn')
      || composer.shadowRoot?.querySelector?.('.composer-leading-btn')
      || composer;
    let overlays = [];
    if (menu) {
      overlays.push({
        element: menu,
        anchor: menuAnchor,
        align: 'start',
        inlineOffset: -4,
        caretTarget: menuAnchor,
        caretProperty: '--composer-action-menu-caret-left',
      });
    }
    if (statusEl) overlays.push(statusEl);
    let result = layoutOverlayStack({
      anchor: composer,
      overlays,
      container,
      placement: 'block-start',
      align: 'center',
      reserveTarget: workspace,
    });
    workspace.setOverlayStackReserve?.(result.reserveBlockSize || 0);
  }

  _syncComposerComponent() {
    this._getWorkspace()?.setComposerState?.({
      value: this.$.inputVal || '',
      attachedContext: this._composerAttachedContext(),
      disabled: this.$.isInputDisabled,
      placeholder: this.$.inputPlaceholder || '',
      leadingControls: this._buildComposerLeadingControls(),
      footerControls: this.$.composerFooterControls || [],
      sending: this._isSending,
      voiceControls: this._buildVoiceControlsConfig(),
    });
  }

  _handleWorkspaceVoiceIntent(detail = {}) {
    switch (detail.sourceEvent) {
      case 'chat-composer-voice-input':
        this._toggleRecording();
        break;
      case 'chat-composer-wake-listen':
        this._toggleWakeMode();
        break;
      case 'chat-composer-voice-response-toggle':
        this._toggleVoiceResponseMode();
        break;
      case 'chat-composer-voice-command-toggle':
        this._toggleVoiceCommandMode();
        break;
      case 'chat-composer-voice-language-change':
        this._setVoiceLanguageMode(detail.mode);
        break;
      case 'chat-composer-voice-approve':
        this._stopRecording({ autoSend: true });
        break;
      case 'chat-composer-voice-cancel':
        this._cancelVoiceResult();
        break;
      case 'chat-composer-voice-send':
        this._confirmVoiceResult();
        break;
    }
  }

  _handleWorkspaceFooterIntent(detail = {}) {
    if (detail.sourceEvent === 'chat-composer-footer-control-change') return;
    if (detail.id === 'eventFilter') {
      this._setChatEventFilter(detail.value);
      return;
    }
    if (detail.id === 'orchestratorView') {
      this._setOrchestratorView(detail.value);
      return;
    }
    if (detail.id === 'settings') {
      globalThis.location.href = '/#resource-groups';
      return;
    }
    if (detail.id) this._handleComposerParamChange(detail);
  }

  _handleWorkspaceLeadingIntent(detail = {}) {
    if (detail.id === 'actions') this._toggleComposerActionMenu(detail.anchorRect || null);
  }

  _handleWorkspaceContextIntent(detail = {}) {
    if (detail.sourceEvent === 'chat-composer-context-remove') {
      if (String(detail.key || '').startsWith('goal:')) {
        this._clearActiveGoal();
        return;
      }
      this.$.attachedContext = removeAttachedContext(this.$.attachedContext, detail.key);
      return;
    }
    if (detail.sourceEvent === 'chat-composer-context-drop' && detail.path) {
      this._attachContext({ type: 'file', path: detail.path, source: 'drop' });
    }
  }

  _handleComposerSend() {
    let targetChatId = this._loadedChatId || dashState.activeChatId;
    if (this._isSending && targetChatId) {
      if (this.$.activeGoal?.id && String(this.$.inputVal || '').trim()) {
        this._handleInFlightGoalMessage();
        return;
      }
      let chat = dashState.chats?.find(c => c.id === targetChatId);
      let taskId = chat?.pendingTaskId || this.$.chatParams?.pendingTaskId || this._activeTaskId;
      // One cancel per run: repeated presses wait for the run to end instead of sending again.
      let stopKey = `${targetChatId}:${taskId || ''}`;
      if (this._stopRequested === stopKey) return;
      this._stopRequested = stopKey;
      this._wsClient?.stop(targetChatId, taskId);
      return;
    }
    this._sendMessage();
  }

  _handleComposerParamChange(detail = {}) {
    let id = detail.id;
    if (!id) return;
    let val = detail.value;

    let currentParams = this.$.chatParams || {};
    let updatedParams = { ...currentParams, [id]: val };

    if (id === 'provider') {
      delete updatedParams.model;
      delete updatedParams.reasoningEffort;
      delete updatedParams.serviceTier;
    }
    let clearedModelSettings = [];
    if (id === 'model') {
      let adapter = this.$.chatAdapter || 'pool';
      let provider = adapter === 'pool' ? updatedParams.provider : adapter;
      let parameters = this.$.adapterMeta?.[provider]?.parameters || [];
      for (let settingId of ['reasoningEffort', 'serviceTier']) {
        let parameter = parameters.find(item => item.id === settingId);
        let modelOptions = parameter?.optionsByModel?.[val];
        let currentValue = updatedParams[settingId];
        if (currentValue && Array.isArray(modelOptions) && !modelOptions.includes(currentValue)) {
          delete updatedParams[settingId];
          clearedModelSettings.push(settingId);
        }
      }
    }
    if (id === 'agent') {
      // Auto-select resource group from agent binding
      let agentGroup = this._getAgentResourceGroup(val);
      if (agentGroup) {
        updatedParams.resource_group = agentGroup;
      }
      updatedParams.approval_mode = this._getResourceGroupDefaultApprovalMode(updatedParams.resource_group)
        || this._getAgentDefaultApprovalMode(val);
    }
    if (id === 'resource_group') {
      // When switching groups, clear manual provider/model overrides
      if (val !== 'none') {
        delete updatedParams.provider;
        delete updatedParams.model;
        delete updatedParams.reasoningEffort;
        delete updatedParams.serviceTier;
      }
      updatedParams.approval_mode = this._getResourceGroupDefaultApprovalMode(val) || updatedParams.approval_mode;
    }

    this.$.chatParams = updatedParams;

    let chatId = this._loadedChatId || dashState.activeChatId;
    if (chatId) {
      let saveData = { id: chatId, [id]: val };
      if (id === 'provider') {
        saveData.model = null;
        saveData.reasoningEffort = null;
        saveData.serviceTier = null;
      }
      if (id === 'agent') {
        saveData.approval_mode = updatedParams.approval_mode;
        if (updatedParams.resource_group) saveData.resource_group = updatedParams.resource_group;
      }
      if (id === 'resource_group') {
        saveData.provider = null;
        saveData.model = null;
        saveData.reasoningEffort = null;
        saveData.serviceTier = null;
      }
      for (let settingId of clearedModelSettings) saveData[settingId] = null;
      fetch('/api/chats/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(saveData)
      });
    }
  }

  _updateInputState() {
    let resourceGroupRole = this.$.isSubagentChat
      ? 'subagent'
      : (this._isMainChat() ? 'main' : 'orchestrate');
    let state = getAgentChatInputState({
      adapter: this.$.chatAdapter || 'pool',
      chatParams: this.$.chatParams || {},
      isSubagentChat: this.$.isSubagentChat,
      resourceGroupRole,
      adapterMeta: this.$.adapterMeta || null,
    });
    this.$.isInputDisabled = state.disabled;
    this.$.inputPlaceholder = state.placeholder;
  }

  _attachContext(item) {
    if (this._parked) return;
    this.$.attachedContext = mergeAttachedContext(this.$.attachedContext || [], item);
  }

  _composerAttachedContext() {
    let attachedContext = this.$.attachedContext || [];
    let goal = this.$.activeGoal || null;
    let goalItem = toChatGoalContextItem(goal);
    return goalItem ? mergeAttachedContext(attachedContext, goalItem) : attachedContext;
  }

  _isGoalIntentActive() {
    return this.$.chatParams?.goalIntentActive === true || this.$.chatParams?.goalIntentActive === 'true';
  }

  _goalQueueMode() {
    return this.$.chatParams?.goalQueueMode === 'goal' ? 'goal' : 'after';
  }

  _setGoalQueueMode(mode, { persist = true } = {}) {
    let goalQueueMode = mode === 'goal' ? 'goal' : 'after';
    let currentParams = this.$.chatParams || {};
    this.$.chatParams = { ...currentParams, goalQueueMode };
    this._syncGoalStatusDom();
    if (!persist) return;
    let chatId = this._loadedChatId || dashState.activeChatId;
    if (!chatId || this._loadingChatState) return;
    fetch('/api/chats/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: chatId, goalQueueMode }),
    }).catch((err) => {
      console.warn('[AgentChat] goal queue mode update failed:', err.message);
    });
  }

  _setGoalIntentActive(active, { persist = true } = {}) {
    let goalIntentActive = Boolean(active);
    let currentParams = this.$.chatParams || {};
    this.$.chatParams = { ...currentParams, goalIntentActive };
    this.$.goalModeActive = goalIntentActive;
    this._syncGoalStatusDom();
    if (!persist) return;
    let chatId = this._loadedChatId || dashState.activeChatId;
    if (!chatId || this._loadingChatState) return;
    fetch('/api/chats/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: chatId, goalIntentActive }),
    }).catch((err) => {
      console.warn('[AgentChat] goal intent update failed:', err.message);
    });
  }

  _handleGoalControl() {
    this.closeComposerActionMenu();
    this._setGoalIntentActive(!this._isGoalIntentActive());
  }

  _toggleComposerActionMenu(anchorRect = null) {
    if (this.$.isComposerActionMenuOpen) {
      this.closeComposerActionMenu();
      return;
    }
    this.openComposerActionMenu(anchorRect);
  }

  openComposerActionMenu(_anchorRect = null) {
    this.$.isComposerActionMenuOpen = true;
    if (this.ref.composerActionMenu) {
      this.ref.composerActionMenu.hidden = false;
    }
    this._positionComposerActionMenu();
    requestAnimationFrame(() => this._positionComposerActionMenu());
    this._queueOverlayStackSync();
    this._syncActionMenuFlags();
  }

  closeComposerActionMenu() {
    this.$.isComposerActionMenuOpen = false;
    if (this.ref.composerActionMenu) {
      this.ref.composerActionMenu.hidden = true;
    }
    this._syncOverlayStackLayout();
    this._queueOverlayStackSync();
  }

  onComposerActionClick(event) {
    let action = event.currentTarget?.dataset?.action || '';
    if (action === 'planning') {
      this._togglePlanningMode();
      this.closeComposerActionMenu();
      return;
    }
    if (action === 'goal') {
      this._handleGoalControl();
    }
  }

  _togglePlanningMode() {
    let currentParams = this.$.chatParams || {};
    let currentIsPlan = currentParams.approval_mode === 'plan';
    let fallback = this._getAgentDefaultApprovalMode(currentParams.agent);
    let nextMode = currentIsPlan ? (fallback === 'plan' ? 'yolo' : fallback) : 'plan';
    this._handleComposerParamChange({ id: 'approval_mode', value: nextMode });
    this._syncActionMenuFlags();
  }

  _syncActionMenuFlags() {
    this.$.planningModeActive = this.$.chatParams?.approval_mode === 'plan';
    this.$.goalModeActive = this._isGoalIntentActive();
    this._syncActionMenuDom();
    this._syncGoalStatusDom();
  }

  _syncActionMenuDom() {
    let menu = this.ref.composerActionMenu;
    if (!menu) return;
    let states = {
      planning: Boolean(this.$.planningModeActive),
      goal: Boolean(this.$.goalModeActive),
    };
    for (let [action, active] of Object.entries(states)) {
      let item = menu.querySelector(`.composer-action-item[data-action="${action}"]`);
      if (!item) continue;
      item.setAttribute('aria-pressed', active ? 'true' : 'false');
      let switchEl = item.querySelector('.composer-action-switch');
      if (switchEl) switchEl.dataset.active = active ? 'true' : 'false';
    }
  }

  _positionComposerActionMenu() {
    let menu = this.ref.composerActionMenu;
    if (!menu) return;
    menu.dataset.placement = 'above';
    this._syncOverlayStackLayout();
    this._queueOverlayStackSync();
  }

  _goalStatusLabel(status = '') {
    let key = `chat.goal.status.${status || 'active'}`;
    let label = tPortal(key);
    return label === `portal.${key}` ? (status || 'active') : label;
  }

  _syncGoalStatusDom() {
    let statusEl = this.ref.goalStatus;
    if (!statusEl) return;
    let goal = this.$.activeGoal || null;
    let intentActive = this._isGoalIntentActive();
    let tasks = this._isOrchestratorChat() ? this._orchestratorTasks() : [];
    let task = tasks.find(item => goal?.id && item.goalId === goal.id);
    let view = this._orchestratorView();
    let mismatch = tasks.length && view.startsWith('task:') && task?.id !== view.slice(5);
    let shouldShow = !mismatch && (Boolean(goal?.id) || intentActive);
    statusEl.hidden = !shouldShow;
    if (!shouldShow) return;

    let status = task?.paused ? 'paused' : goal?.status || 'intent';
    statusEl.dataset.status = status;
    if (this.ref.goalStatusIcon) {
      this.ref.goalStatusIcon.textContent = goal?.id ? 'flag' : 'track_changes';
    }
    if (this.ref.goalStatusTitle) {
      let title = task?.title || goal?.title || tPortal('chat.goal.awaitingTitle');
      this.ref.goalStatusTitle.textContent = title;
      // The title is cut with an ellipsis in a narrow chat; the full text stays reachable.
      this.ref.goalStatusTitle.title = title;
    }
    if (this.ref.goalStatusMeta) {
      this.ref.goalStatusMeta.textContent = goal?.id
        ? this._goalStatusLabel(status)
        : tPortal('chat.goal.awaitingMeta');
    }

    let isActive = status === 'active';
    let isPaused = status === 'paused';
    let queue = Array.isArray(goal?.queue) ? goal.queue.filter(item => item?.status === 'queued') : [];
    let queueMode = this._goalQueueMode();
    if (this.ref.goalCancelButton) this.ref.goalCancelButton.hidden = Boolean(goal?.id);
    if (this.ref.goalPauseButton) this.ref.goalPauseButton.hidden = !goal?.id || !isActive;
    if (this.ref.goalResumeButton) this.ref.goalResumeButton.hidden = !goal?.id || !isPaused || Boolean(task?.paused);
    if (this.ref.goalStopButton) this.ref.goalStopButton.hidden = !goal?.id;
    if (this.ref.goalDeleteButton) this.ref.goalDeleteButton.hidden = !goal?.id;
    if (this.ref.goalQueuePanel) this.ref.goalQueuePanel.hidden = !goal?.id;
    if (this.ref.goalQueueLabel) {
      this.ref.goalQueueLabel.textContent = tPortal('chat.goal.queueCount', { count: queue.length });
    }
    if (this.ref.goalQueueNowButton) {
      this.ref.goalQueueNowButton.dataset.active = queueMode === 'goal' ? 'true' : 'false';
      this.ref.goalQueueNowButton.setAttribute('aria-pressed', queueMode === 'goal' ? 'true' : 'false');
    }
    if (this.ref.goalQueueAfterButton) {
      this.ref.goalQueueAfterButton.dataset.active = queueMode === 'after' ? 'true' : 'false';
      this.ref.goalQueueAfterButton.setAttribute('aria-pressed', queueMode === 'after' ? 'true' : 'false');
    }
    if (this.ref.goalQueueClearButton) this.ref.goalQueueClearButton.hidden = queue.length === 0;
    if (task?.paused && this.ref.goalWorkflowMeta) this.ref.goalWorkflowMeta.hidden = true;
    else this._syncGoalWorkflowDom(goal);
    this._queueOverlayStackSync();
  }

  _syncGoalWorkflowDom(goal = null) {
    let meta = this.ref.goalWorkflowMeta;
    let button = this.ref.goalWorkflowButton;
    let hasGoal = Boolean(goal?.id);
    if (button) button.hidden = !hasGoal;
    if (!meta) return;
    if (!hasGoal) {
      meta.hidden = true;
      meta.textContent = '';
      this._workflowGoalSummaryKey = '';
      this._workflowGoalSummaryText = '';
      return;
    }
    let filters = this._goalWorkflowFilters(goal);
    let summaryKey = JSON.stringify(filters);
    if (this._workflowGoalSummaryKey === summaryKey) {
      let summary = this._workflowGoalSummaryText;
      meta.hidden = !summary;
      meta.textContent = summary ? tPortal('chat.goal.workflowSummary', { summary }) : '';
      return;
    }
    meta.hidden = true;
    this._loadGoalWorkflowSummary(goal);
  }

  _goalWorkflowFilters(goal = null) {
    return {
      projectId: goal?.projectId || this.$.chatParams?.projectId || dashState.activeProjectId || '',
      goalId: goal?.id || '',
      chatId: this._loadedChatId || dashState.activeChatId || '',
    };
  }

  _goalWorkflowSummaryLabels() {
    return {
      cardSingular: tPortal('chat.goal.workflowCard'),
      cardPlural: tPortal('chat.goal.workflowCards'),
      active: tPortal('chat.goal.workflowActive'),
      blocked: tPortal('chat.goal.workflowBlocked'),
      recovery: tPortal('chat.goal.workflowRecovery'),
      done: tPortal('chat.goal.workflowDone'),
    };
  }

  async _loadGoalWorkflowSummary(goal = null) {
    let filters = this._goalWorkflowFilters(goal);
    let summaryKey = JSON.stringify(filters);
    if (!filters.goalId || this._workflowGoalSummaryKey === summaryKey) return;
    this._workflowGoalSummaryKey = summaryKey;
    this._workflowGoalSummaryText = '';
    try {
      let summary = await fetchGoalWorkflowSummary(filters);
      if (this._workflowGoalSummaryKey !== summaryKey) return;
      this._workflowGoalSummaryText = formatGoalWorkflowSummary(
        summary,
        this._goalWorkflowSummaryLabels(),
      );
      if (this.$.activeGoal?.id === filters.goalId) this._syncGoalStatusDom();
    } catch (err) {
      console.warn('[AgentChat] workflow summary lookup failed:', err.message);
    }
  }

  async onGoalLifecycleClick(event) {
    let action = event.currentTarget?.dataset?.goalAction || '';
    if (action === 'cancel-intent') {
      this._setGoalIntentActive(false);
      return;
    }
    if (action === 'queue-goal') {
      this._setGoalQueueMode('goal');
      return;
    }
    if (action === 'queue-after') {
      this._setGoalQueueMode('after');
      return;
    }
    if (action === 'clear-queue') {
      await this._clearGoalQueue();
      return;
    }
    if (action === 'open-workflow-board') {
      this._openWorkflowBoard();
      return;
    }
    await this._updateGoalLifecycle(action);
  }

  _openWorkflowBoard() {
    window.location.hash = buildGoalWorkflowBoardHash(
      this._goalWorkflowFilters(this.$.activeGoal || {}),
    );
  }

  /**
   * @param {{ text?: string, delivery?: string, status?: string }} [message]
   */
  async _recordGoalQueueMessage({ text, delivery = 'after', status = 'queued' } = {}) {
    let goalId = this.$.activeGoal?.id || '';
    if (!goalId || !String(text || '').trim()) return null;
    try {
      let res = await fetch('/api/goals/queue', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ goalId, text, delivery, status }),
      });
      let data = await res.json();
      if (!res.ok) return null;
      this.$.activeGoal = data.goal || this.$.activeGoal;
      return data.message || null;
    } catch (err) {
      console.warn('[AgentChat] goal queue update failed:', err.message);
      return null;
    }
  }

  async _clearGoalQueue() {
    let goalId = this.$.activeGoal?.id || '';
    if (!goalId) return;
    try {
      let res = await fetch('/api/goals/queue/clear', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ goalId }),
      });
      let data = await res.json();
      if (res.ok) this.$.activeGoal = data.goal || this.$.activeGoal;
    } catch (err) {
      console.warn('[AgentChat] goal queue clear failed:', err.message);
    }
  }

  async _handleInFlightGoalMessage({ voiceTranscribed = false } = {}) {
    if (!this.$.activeGoal?.id) return;
    if (this._goalQueueMode() === 'goal') {
      let taskId = this._activeTaskId || this.$.chatParams?.pendingTaskId || '';
      if (!taskId) {
        await this._queueComposerInputAfterGoal();
        return;
      }
      let queuedMessage = await this._recordGoalQueueMessage({
        text: this.$.inputVal,
        delivery: 'goal',
        status: 'applied',
      });
      await this._sendMessage({ voiceTranscribed, restartTaskId: taskId, queuedGoalMessages: queuedMessage ? [queuedMessage] : [] });
      return;
    }
    await this._queueComposerInputAfterGoal();
  }

  async _queueComposerInputAfterGoal() {
    let prompt = String(this.$.inputVal || '').trim();
    if (!prompt) return;
    let contextText = formatAttachedContextBlock(this.$.attachedContext || []);
    let text = contextText ? contextText + prompt : prompt;
    let message = await this._recordGoalQueueMessage({ text, delivery: 'after', status: 'queued' });
    if (!message) return;
    this.$.inputVal = '';
    this.$.attachedContext = [];
    this._getComposer()?.setValue?.('');
    this._getComposer()?.resetInputHeight?.();
  }

  async _dispatchNextQueuedGoalMessage() {
    if (this._parked || this._dispatchingQueuedGoalMessage || !this.$.activeGoal?.id || !this._isGoalIntentActive()) return;
    let queue = Array.isArray(this.$.activeGoal.queue) ? this.$.activeGoal.queue : [];
    let item = queue.find(message => message?.status === 'queued' && message?.delivery === 'after' && message?.text);
    if (!item || !queuedDispatch.begin(item.id)) return;
    this._dispatchingQueuedGoalMessage = true;
    try {
      let res = await fetch('/api/goals/queue/apply', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ goalId: this.$.activeGoal.id, messageId: item.id }),
      });
      let data = await res.json();
      if (!res.ok) return;
      this.$.activeGoal = data.goal || this.$.activeGoal;
      await this._sendMessage({
        promptOverride: item.text,
        queuedGoalMessages: [data.message || item],
      });
    } catch (err) {
      console.warn('[AgentChat] queued goal dispatch failed:', err.message);
    } finally {
      this._dispatchingQueuedGoalMessage = false;
      queuedDispatch.end(item.id);
    }
  }

  async _updateGoalLifecycle(action) {
    let goalId = this.$.activeGoal?.id || '';
    if (!goalId) return;
    let endpoints = {
      pause: '/api/goals/pause',
      resume: '/api/goals/resume',
      stop: '/api/goals/stop',
      delete: '/api/goals/delete',
    };
    let endpoint = endpoints[action];
    if (!endpoint) return;
    try {
      let res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ goalId }),
      });
      let data = await res.json();
      if (!res.ok) return;
      if (action === 'pause') {
        this.$.activeGoal = data.goal || this.$.activeGoal;
        this._setGoalIntentActive(false);
        return;
      }
      if (action === 'resume') {
        this.$.activeGoal = data.goal || this.$.activeGoal;
        this._setGoalIntentActive(true);
        return;
      }
      this.$.activeGoal = null;
      this._setGoalIntentActive(false);
    } catch (err) {
      console.warn('[AgentChat] goal lifecycle update failed:', err.message);
    }
  }

  _clearActiveGoal() {
    let chatId = this._loadedChatId || dashState.activeChatId || null;
    this.$.activeGoal = null;
    this._setGoalIntentActive(false, { persist: false });
    if (!chatId) return;
    fetch('/api/chats/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: chatId, activeGoalId: null, goalIntentActive: false }),
    }).catch((err) => {
      console.warn('[AgentChat] goal clear failed:', err.message);
    });
  }

  _syncActiveGoalContext() {
    this._syncComposerComponent();
    this._syncGoalStatusDom();
  }

  _updateEmptyState() {
    let hasMessages = this.$.messages && this.$.messages.length > 0;
    // A chat that is loading or failed to load keeps the transcript area for its load state.
    this._getWorkspace()?.setEmpty?.(!hasMessages && !this._chatLoadPending);
  }

  /**
   * Load state of the open chat in the workspace region above the transcript.
   * @param {'idle' | 'loading' | 'refreshing' | 'ready' | 'failed'} state
   * @param {unknown} [error]
   */
  _setChatLoadState(state, error = null, { failedKey = 'chat.loadFailed', retry = true } = {}) {
    this._chatLoadPending = state === 'loading' || state === 'failed';
    // A failure without messages is the `failed` state; with the chat's messages kept it is a notice above them.
    this._chatNoticeShown = Boolean(error);
    let failedText = error ? tPortal(failedKey) : '';
    let errorText = error ? /** @type {any} */ (error).message || String(error) : '';
    this._getWorkspace()?.setLoadState?.({
      state,
      failedText,
      errorText,
      retryText: error && retry ? tPortal('text.retry') : '',
      statusText: [failedText, errorText].filter(Boolean).join(' '),
    });
    this._updateEmptyState();
  }

  /**
   * A notice above the kept transcript: a failed run, a lost connection, a failed chat creation or task status.
   * Retry reloads the chat. The next send or chat load clears it.
   * @param {string} failedKey
   * @param {unknown} error Its message is the notice's detail
   * @param {{ retry?: boolean }} [options]
   */
  _showChatNotice(failedKey, error, { retry = true } = {}) {
    this._setChatLoadState('ready', error, {
      failedKey,
      retry: retry && Boolean(this._loadedChatId),
    });
  }

  /**
   * The session id becomes the chat's session only once the server has stored it; a refusal or a lost
   * request keeps the previous session and shows the server's reason above the transcript.
   * @param {string} sessionId
   */
  async _adoptSessionId(sessionId) {
    if (portalCycle) return;
    let targetChatId = this._loadedChatId || dashState.activeChatId;
    if (targetChatId) {
      let isShownChat = () => (this._loadedChatId || dashState.activeChatId) === targetChatId;
      try {
        await postJson('/api/chats/session', { chatId: targetChatId, sessionId });
      } catch (error) {
        if (isShownChat()) this._showChatNotice('chat.sessionSaveFailed', error, { retry: false });
        return;
      }
      if (!isShownChat()) return;
    }
    this._sessionId = sessionId;
  }

  _retryChatLoad() {
    let chatId = this._loadedChatId;
    if (!chatId) return;
    this._loadChat(chatId);
  }

  _setupVoiceControls() {
    if (this._voiceControlsBound) return;
    this._voiceControlsBound = true;
    this._audioRecorder.onInterim = (text, elapsed) => {
      this._updateVoicePreview(text, elapsed);
    };
    this._audioRecorder.onStateChange = () => {
      this._syncVoiceControls();
    };
    this._syncVoiceControls();
  }

  _toggleVoiceCommandMode() {
    this._voiceCommandMode = !this._voiceCommandMode;
    this._saveVoiceInputModeSettings();
    this._syncVoiceCommandButton();
    this._updateVoicePreview(null, this._audioRecorder.elapsed);
  }

  async _saveVoiceInputModeSettings() {
    try {
      saveVoiceSettings({
        commandMode: this._voiceCommandMode,
        responseEnabled: this._voiceResponseEnabled,
        languageMode: this._voiceLanguageMode,
      });
    } catch {
      // Continue with server persistence when local storage is unavailable.
    }
    try {
      let settings = await fetch('/api/settings').then((res) => res.json());
      let voiceInput = {
        ...(settings?.voiceInput || {}),
        sendByCommandEnabled: this._voiceCommandMode,
        voiceResponseEnabled: this._voiceResponseEnabled,
        languageMode: this._voiceLanguageMode,
      };
      await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ voiceInput }),
      });
    } catch {
      // Mode persistence is best-effort; the local toggle still applies immediately.
    }
  }

  _defaultVoiceCommandPhrases() {
    return defaultSendCommandPhrases();
  }

  _defaultVoiceActionPhrases() {
    return {
      send: {
        en: [this._defaultVoiceCommandPhrases().en],
        ru: [this._defaultVoiceCommandPhrases().ru],
        es: [this._defaultVoiceCommandPhrases().es],
      },
      ...defaultVoiceActionCommandPhrases(),
    };
  }

  _defaultWakeCommandPhrases() {
    return defaultWakeCommandPhrases();
  }

  _getVoiceCommandPhrase() {
    let locale = this._voiceCommandLocale();
    let phrases = this._voiceCommandPhrases || this._defaultVoiceCommandPhrases();
    return phrases[locale] || this._defaultVoiceCommandPhrases()[locale] || this._defaultVoiceCommandPhrases().en;
  }

  _getVoiceActionPhrases(action) {
    let locale = this._voiceCommandLocale();
    if (action === 'send') return [this._getVoiceCommandPhrase()];
    let defaults = this._defaultVoiceActionPhrases();
    let phrases = this._voiceActionCommandPhrases || defaults;
    return phrases[action]?.[locale] || phrases[action]?.en || defaults[action]?.[locale] || defaults[action]?.en || [];
  }

  _voiceCommandHints() {
    let commandList = (action) => this._getVoiceActionPhrases(action).join(', ');
    return [
      tPortal('settings.voice.commandHintSend', { command: commandList('send') }),
      tPortal('settings.voice.commandHintCancel', { command: commandList('cancel') }),
      tPortal('settings.voice.commandHintDelete', { command: commandList('delete') }),
      tPortal('settings.voice.commandHintOff', { command: commandList('off') }),
    ];
  }

  _getWakeCommandPhrase() {
    return this._getWakeCommandCandidates()[0] || this._defaultWakeCommandPhrases().en;
  }

  _getWakeCommandCandidates() {
    return wakeCommandCandidates(this._wakeCommandPhrases || this._defaultWakeCommandPhrases(), this._voiceCommandLocale());
  }

  async _loadVoiceInputSettings() {
    let fallbackLocale = this._autoVoiceLocale();
    this._voiceCommandPhrases = this._defaultVoiceCommandPhrases();
    this._voiceActionCommandPhrases = this._defaultVoiceActionPhrases();
    this._wakeCommandPhrases = this._defaultWakeCommandPhrases();

    let localSettings = loadVoiceSettings(undefined, fallbackLocale);
    this._voiceCommandMode = localSettings.commandMode;
    this._voiceResponseEnabled = localSettings.responseEnabled;
    this._voiceLanguageMode = localSettings.languageMode;

    try {
      let settings = await fetch('/api/settings').then((res) => res.json());

      let merged = mergeServerVoiceSettings(
        {
          commandMode: this._voiceCommandMode,
          responseEnabled: this._voiceResponseEnabled,
          languageMode: this._voiceLanguageMode,
        },
        settings?.voiceInput,
        fallbackLocale
      );
      this._voiceCommandMode = merged.commandMode;
      this._voiceResponseEnabled = merged.responseEnabled;
      this._voiceLanguageMode = merged.languageMode;

      let commandSettings = normalizeVoiceCommandSettings(settings?.voiceInput);
      this._voiceCommandPhrases = commandSettings.sendCommands;
      this._wakeCommandPhrases = commandSettings.wakeCommands;
      this._voiceActionCommandPhrases = commandSettings.actionCommands;
    } catch {
      // Network fetch error - keep what we have (either localStorage values or local defaults)
    } finally {
      this._syncVoiceCommandButton();
      this._syncVoiceLanguageButton();
    }
  }

  _normalizeVoiceLanguageMode(mode = 'auto') {
    return normalizeVoiceLanguageMode(mode, this._autoVoiceLocale());
  }

  _voiceLanguageOptions() {
    return [
      { mode: 'ru', short: 'RU', label: tPortal('settings.voice.languageRu'), lang: 'ru-RU' },
      { mode: 'es', short: 'ES', label: tPortal('settings.voice.languageEs'), lang: 'es-ES' },
      { mode: 'en', short: 'EN', label: tPortal('settings.voice.languageEn'), lang: 'en-US' },
    ];
  }

  _voiceLanguageOption() {
    return this._voiceLanguageOptions().find((item) => item.mode === this._voiceLanguageMode) || this._voiceLanguageOptions()[0];
  }

  _voiceRecognitionLanguage() {
    return this._voiceLanguageTags()[this._voiceCommandLocale()] || 'en-US';
  }

  _voiceCommandLocale() {
    return this._normalizeVoiceLanguageMode(this._voiceLanguageMode);
  }

  _voiceLanguageTags() {
    return {
      ru: 'ru-RU',
      es: 'es-ES',
      en: 'en-US',
    };
  }

  _autoVoiceLocale() {
    let browserLocale = String(navigator.language || '').slice(0, 2).toLowerCase();
    if (['ru', 'es', 'en'].includes(browserLocale)) return browserLocale;
    let interfaceLocale = getLocalization().locale;
    return ['ru', 'es', 'en'].includes(interfaceLocale) ? interfaceLocale : 'en';
  }

  _extractVoiceCommandText(text = '') {
    let command = this._extractVoiceCommandAction(text);
    return {
      matched: command.matched && command.action === 'send' && Boolean(command.text),
      text: command.text,
    };
  }

  _extractVoiceCommandAction(text = '') {
    let value = String(text || '').trim();
    if (!value) return { matched: false, action: '', text: '' };
    let actions = ['send', 'cancel', 'delete', 'off'];
    let candidates = actions.flatMap((action) => this._getVoiceActionPhrases(action).map((phrase) => ({ action, phrase })));
    let command = matchVoiceCommandAtEnd(value, candidates);
    if (!command.matched) return { matched: false, action: '', text: value };
    if (command.action === 'send' && !command.text) return { matched: false, action: '', text: value };
    return command;
  }

  _matchesWakeCommand(text = '') {
    return matchVoiceCommandInText(text, this._getWakeCommandCandidates()).matched;
  }

  async _toggleWakeMode() {
    if (this._wakeModeEnabled) {
      this._stopWakeListening({ disableMode: true });
      return;
    }
    await this._loadVoiceInputSettings();
    this._wakeModeEnabled = true;
    this._wakePausedForRecording = false;
    this._syncWakeButton();
    this._startWakeListening();
  }

  _syncWakeButton() {
    this._syncVoiceControls();
  }

  _buildVoiceControlsConfig() {
    let command = this._getWakeCommandPhrase();
    let speechAvailable = VoiceController.hasSpeechSynthesis;
    let recognitionAvailable = Boolean(this._audioRecorder.hasSpeechRecognition);
    let active = this._voiceControlActive();
    let languageOption = this._voiceLanguageOption();
    let voiceState = this._audioRecorder.state === 'recording'
      ? 'listening'
      : this._audioRecorder.state === 'starting'
        ? 'transcribing'
        : this._audioRecorder.state === 'processing'
          ? 'transcribing'
          : this._audioRecorder.isAvailable
            ? 'idle'
            : 'disabled';

    return {
      input: {
        visible: Boolean(this._audioRecorder.isAvailable) && !this._wakeModeEnabled,
        enabled: Boolean(this._audioRecorder.isAvailable),
        state: voiceState,
      },
      wakeListen: {
        visible: Boolean(this._audioRecorder.isAvailable),
        enabled: recognitionAvailable,
        active: this._wakeModeEnabled,
        commandText: this._wakeModeEnabled ? tPortal('settings.voice.sayCommand', { command }) : '',
        title: this._wakeModeEnabled
          ? tPortal('settings.voice.listeningFor', { command })
          : recognitionAvailable
            ? tPortal('settings.voice.listenButton')
            : tPortal('settings.voice.listenUnavailable'),
      },
      response: {
        visible: this._wakeModeEnabled,
        enabled: this._wakeModeEnabled && speechAvailable,
        active: this._voiceResponseEnabled,
        speaking: this._speakingVoiceResponse,
        title: speechAvailable ? tPortal('settings.voice.speakResponse') : tPortal('settings.voice.speakUnavailable'),
      },
      command: {
        visible: active,
        enabled: active,
        active: this._voiceCommandMode,
        text: tPortal('settings.voice.commandsButton'),
        title: this._voiceCommandMode
          ? tPortal('settings.voice.commandsEnabled')
          : tPortal('settings.voice.commandsDisabled'),
      },
      language: {
        visible: recognitionAvailable && active,
        enabled: recognitionAvailable && active,
        mode: languageOption.mode,
        title: tPortal('settings.voice.languageButton', { language: languageOption.label }),
        options: this._voiceLanguageOptions().map((item) => ({
          mode: item.mode,
          label: item.short,
          title: item.label,
        })),
      },
    };
  }

  _syncVoiceResponseButton() {
    this._syncVoiceControls();
  }

  _toggleVoiceResponseMode() {
    if (!this._wakeModeEnabled || !VoiceController.hasSpeechSynthesis) return;
    this._voiceResponseEnabled = !this._voiceResponseEnabled;
    if (this._voiceResponseEnabled) {
      let current = this._getLatestAgentSpeechMessage();
      this._voiceResponseLastAgentKey = current?.key || '';
    } else {
      this._cancelVoiceResponseSpeech();
    }
    this._saveVoiceInputModeSettings();
    this._syncVoiceResponseButton();
  }

  _voiceControlActive() {
    return this._wakeModeEnabled || ['starting', 'recording'].includes(this._audioRecorder.state);
  }

  _syncVoiceCommandButton() {
    this._syncVoiceControls();
  }

  _syncVoiceLanguageButton() {
    this._syncVoiceControls();
  }

  _syncVoiceControls() {
    this._getWorkspace()?.setVoiceControls?.(this._buildVoiceControlsConfig());
  }

  async _setVoiceLanguageMode(mode) {
    this._voiceLanguageMode = this._normalizeVoiceLanguageMode(mode);
    this._saveVoiceInputModeSettings();
    this._syncWakeButton();
    let language = this._voiceRecognitionLanguage();
    this._audioRecorder.setLanguage(language);
    if (this._audioRecorder.state === 'recording') {
      try {
        await this._audioRecorder.restartSpeechRecognition(language);
      } catch (err) {
        console.warn('[AgentChat] Voice language restart failed:', err.message);
      }
    }
    if (this._wakeModeEnabled && !this._wakePausedForRecording) {
      this._restartWakeListening();
    }
  }

  _getLatestAgentSpeechMessage() {
    let messages = this.$.messages || [];
    for (let i = messages.length - 1; i >= 0; i--) {
      let msg = messages[i];
      if (msg?.role !== 'agent' || !msg.text) continue;
      let text = this._cleanSpeechText(msg.text);
      if (!text) continue;
      return { key: `${i}:${text}`, text };
    }
    return null;
  }

  _cleanSpeechText(text) {
    return sanitizeVoiceResponseText(text);
  }

  _getLatestAgentSpeechText() {
    return this._getLatestAgentSpeechMessage()?.text || '';
  }

  _snapshotVoiceResponseBaseline() {
    this._voiceResponseLastAgentKey = this._getLatestAgentSpeechMessage()?.key || '';
  }

  _speechLocaleFromInterface() {
    let locale = getLocalization().locale;
    if (locale === 'ru') return 'ru-RU';
    if (locale === 'es') return 'es-ES';
    return 'en-US';
  }

  _speechLocale() {
    return this._voiceRecognitionLanguage() || this._speechLocaleFromInterface();
  }

  _speakPendingAgentResponse() {
    if (!this._wakeModeEnabled || !this._voiceResponseEnabled || this._isSending) return;
    let message = this._getLatestAgentSpeechMessage();
    if (!message || message.key === this._voiceResponseLastAgentKey) return;
    this._voiceResponseLastAgentKey = message.key;
    this._speakAgentResponseText(message.text);
  }

  _cancelVoiceResponseSpeech() {
    this._voiceController.cancelSpeech();
    this._speakingVoiceResponse = false;
    this._resumeWakeListeningAfterRecording();
  }

  _speakAgentResponseText(text) {
    if (!text || !VoiceController.hasSpeechSynthesis) return;
    this._pauseWakeListeningForRecording();
    this._voiceController.speak(text);
  }

  _startWakeListening() {
    if (!this._wakeModeEnabled || this._audioRecorder.state !== 'idle') return;
    this._voiceController.startWake();
  }

  _stopWakeListening({ disableMode = false } = {}) {
    if (disableMode) {
      this._wakeModeEnabled = false;
      this._voiceResponseLastAgentKey = '';
    }
    this._wakePausedForRecording = false;
    this._voiceController.stopWake({ disableMode });
    this._syncWakeButton();
  }

  _restartWakeListening() {
    this._voiceController.stopWake();
    this._startWakeListening();
  }

  _pauseWakeListeningForRecording() {
    if (!this._wakeModeEnabled) return;
    this._wakePausedForRecording = true;
    this._voiceController.pauseWake();
    this._syncWakeButton();
  }

  _resumeWakeListeningAfterRecording() {
    if (!this._wakeModeEnabled) return;
    this._wakePausedForRecording = false;
    this._syncWakeButton();
    this._voiceController.resumeWake();
  }

  _triggerVoiceInputFromWake() {
    if (this._wakeTriggering || this._audioRecorder.state !== 'idle') return;
    this._wakeTriggering = true;
    this._pauseWakeListeningForRecording();
    setTimeout(async () => {
      try {
        await this._toggleRecording({ reloadSettings: false });
      } finally {
        this._wakeTriggering = false;
      }
    }, 200);
  }

  /** Show/update the live preview banner above the composer */
  _updateVoicePreview(text, elapsed) {
    if (this._audioRecorder.state === 'recording') {
      this._ensureVoicePreview('recording');
    }
    if (!this._voicePreview) return;
    if (text) {
      let command = this._voiceCommandMode ? this._extractVoiceCommandAction(text) : { matched: false, text };
      this._voiceInterimText = command.text;
      if (command.matched && !this._voiceCommandHandling && !this._voiceCommandTriggered) {
        this._voiceCommandHandling = true;
        this._handleVoiceCommandAction(command).finally(() => {
          this._voiceCommandHandling = false;
        });
        return;
      }
    }
    let seconds = typeof elapsed === 'number' ? elapsed : this._audioRecorder.elapsed;
    this._getComposer()?.setVoicePreview?.({
      mode: 'recording',
      status: this._formatVoiceElapsed(seconds),
      text: this._voiceInterimText || '',
      elapsed: true,
      commandHints: this._voiceCommandMode ? this._voiceCommandHints() : [],
    });
    this._voicePreview = this._getComposer()?.getVoicePreviewElement?.() || this._voicePreview;
  }

  async _handleVoiceCommandAction(command) {
    if (!command?.matched) return;
    if (command.action === 'send') {
      this._voiceCommandTriggered = true;
      this._voiceCommandTextOverride = command.text;
      await this._stopRecording({ autoSend: true, textOverride: command.text });
      return;
    }
    if (command.action === 'cancel') {
      this._cancelVoiceResult();
      return;
    }
    if (command.action === 'delete') {
      this._voiceInterimText = '';
      this._voiceCommandTextOverride = '';
      this._voiceCommandTriggered = false;
      if (this._audioRecorder.state === 'recording') {
        try {
          await this._audioRecorder.restartSpeechRecognition(this._voiceRecognitionLanguage(), { initialText: '' });
        } catch (err) {
          console.warn('[AgentChat] Voice delete restart failed:', err.message);
        }
      }
      this._updateVoicePreview('', this._audioRecorder.elapsed);
      return;
    }
    if (command.action === 'off') {
      this._stopVoiceUiTimer();
      this._stopWakeListening({ disableMode: true });
      this._audioRecorder.cancel();
      this._removeVoicePreview();
      this._syncVoiceControls();
    }
  }

  _formatVoiceElapsed(elapsed = 0) {
    let m = String(Math.floor(elapsed / 60)).padStart(2, '0');
    let s = String(elapsed % 60).padStart(2, '0');
    return `● Recording ${m}:${s}`;
  }

  _ensureVoicePreview(mode = 'recording') {
    let composer = this._getComposer();
    if (!composer?.isConnected) return;

    let needsPreview = !this._voicePreview?.isConnected || this._voicePreview?.hidden;
    if (!needsPreview) {
      let composerRect = composer.getBoundingClientRect();
      let previewRect = this._voicePreview.getBoundingClientRect();
      let composerVisible = composerRect.width > 0 && composerRect.height > 0;
      needsPreview = composerVisible && (previewRect.width === 0 || previewRect.height === 0);
    }

    if (needsPreview) {
      this._showVoicePreview(mode);
    }
  }

  /** Show the composer-owned voice preview. */
  _showVoicePreview(mode = 'recording') {
    let composer = this._getComposer();
    if (!composer) return;
    let recording = mode === 'recording';
    composer.setVoicePreview?.({
      mode,
      status: recording ? this._formatVoiceElapsed(this._audioRecorder.elapsed) : '',
      text: recording ? this._voiceInterimText || '' : '',
      elapsed: recording,
      commandHints: recording && this._voiceCommandMode ? this._voiceCommandHints() : [],
    });
    this._voicePreview = composer.getVoicePreviewElement?.() || null;
    this._queueOverlayStackSync();
  }

  _startVoiceUiTimer() {
    this._stopVoiceUiTimer();
    this._voiceUiTimer = setInterval(() => {
      if (this._audioRecorder.state === 'recording' || this._audioRecorder.state === 'starting') {
        this._updateVoicePreview(null, this._audioRecorder.elapsed);
      }
    }, 500);
  }

  _stopVoiceUiTimer() {
    if (this._voiceUiTimer) {
      clearInterval(this._voiceUiTimer);
      this._voiceUiTimer = null;
    }
  }

  _showVoiceError(message) {
    this._stopVoiceUiTimer();
    this._getComposer()?.setVoicePreview?.({ mode: 'error', text: message });
    this._voicePreview = this._getComposer()?.getVoicePreviewElement?.() || null;
    this._queueOverlayStackSync();
    this._voiceInterimText = '';
    this._voiceResultText = '';
    this._voiceAudioUrl = null;
    this._voiceCommandTriggered = false;
    this._voiceCommandHandling = false;
    this._voiceCommandTextOverride = '';
    this._syncVoiceControls();
  }

  async _isMicrophonePermissionPrompt() {
    try {
      let status = await navigator.permissions?.query?.({ name: 'microphone' });
      return status?.state === 'prompt';
    } catch {
      return false;
    }
  }

  _voicePermissionRefreshMessage() {
    return tPortal('settings.voice.refreshAfterPermission');
  }

  _removeVoicePreview() {
    this._getComposer()?.clearVoicePreview?.();
    this._voicePreview = null;
    this._voiceCommandTriggered = false;
    this._voiceCommandHandling = false;
    this._voiceCommandTextOverride = '';
    this._queueOverlayStackSync();
  }

  async _toggleRecording({ reloadSettings = true } = {}) {
    if (this._audioRecorder.state === 'recording') {
      this._stopRecording();
    } else if (this._audioRecorder.state === 'idle') {
      let wasMicrophonePrompt = false;
      try {
        if (reloadSettings) {
          await this._loadVoiceInputSettings();
        } else {
          this._syncVoiceLanguageButton();
        }
        wasMicrophonePrompt = await this._isMicrophonePermissionPrompt();
        this._voicePermissionPromptBeforeStart = wasMicrophonePrompt;
        this._pauseWakeListeningForRecording();
        this._voiceInterimText = '';
        this._voiceCommandTriggered = false;
        this._voiceCommandTextOverride = '';
        this._showVoicePreview('recording');
        this._startVoiceUiTimer();
        this._audioRecorder.setLanguage(this._voiceRecognitionLanguage());
        await this._audioRecorder.start();
        this._syncVoiceControls();
      } catch (err) {
        console.warn('[AgentChat] Primary mic start failed, trying fallback:', err.message);
        this._stopVoiceUiTimer();
        // If Speech Recognition failed, try MediaRecorder fallback
        if (this._audioRecorder.hasSpeechRecognition && this._audioRecorder.state === 'idle') {
          try {
            this._voiceInterimText = '';
            this._voiceCommandTriggered = false;
            this._voiceCommandTextOverride = '';
            this._pauseWakeListeningForRecording();
            await this._audioRecorder.startMediaRecorder();
            this._showVoicePreview('recording');
            this._startVoiceUiTimer();
            this._syncVoiceControls();
          } catch (err2) {
            console.error('[AgentChat] Mic fallback also failed:', err2);
            let message = voiceStartErrorMessage({
              wasMicrophonePrompt,
              permissionRefreshMessage: this._voicePermissionRefreshMessage(),
            });
            this._showVoiceError(message);
            this._resumeWakeListeningAfterRecording();
          }
        } else {
          let message = voiceStartErrorMessage({
            wasMicrophonePrompt,
            permissionRefreshMessage: this._voicePermissionRefreshMessage(),
          });
          this._showVoiceError(message);
          this._resumeWakeListeningAfterRecording();
        }
      }
    }
  }

  async _stopRecording({ autoSend = false, textOverride = '' } = {}) {
    this._stopVoiceUiTimer();
    this._getWorkspace()?.setVoiceControls?.({
      input: {
        visible: Boolean(this._audioRecorder.isAvailable) && !this._wakeModeEnabled,
        enabled: Boolean(this._audioRecorder.isAvailable),
        state: 'transcribing',
      },
    });

    try {
      let result = await this._audioRecorder.stop();
      let text = textOverride || this._voiceCommandTextOverride || result.text || '';

      let audioBase64 = result.audioBase64 || '';
      if (!audioBase64 && result.blob) {
        audioBase64 = await blobToBase64(result.blob);
      }

      // If no text from Speech API, try server transcription
      if (!text && audioBase64) {
        this._getComposer()?.setVoicePreview?.({ mode: 'processing', status: 'Transcribing...', text: '', elapsed: true });
        this._voicePreview = this._getComposer()?.getVoicePreviewElement?.() || null;

        let res = await fetch('/api/audio/transcribe', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ audio: audioBase64, mimeType: result.mimeType }),
        });
        let data = await res.json();
        text = data.text || '';

        // Store audio for potential playback
        if (audioBase64 && result.mimeType) {
          this._voiceAudioUrl = `data:${result.mimeType};base64,${audioBase64}`;
        }
      }

      if (this._voiceCommandMode && autoSend) {
        let command = this._extractVoiceCommandText(text);
        if (command.matched) text = command.text;
      }

      if (text) {
        this._voiceInterimText = '';
        this._voiceResultText = text;
        this._voiceCommandTextOverride = '';
        if (autoSend) {
          this._removeVoicePreview();
          this._getComposer()?.setValue?.(text);
          this.$.inputVal = text;
          this._sendMessage({ voiceTranscribed: true });
        } else {
          this._getComposer()?.setVoicePreview?.({ mode: 'result', text, editable: true });
          this._voicePreview = this._getComposer()?.getVoicePreviewElement?.() || null;
        }
      } else {
        let message = this._voicePermissionPromptBeforeStart
          ? this._voicePermissionRefreshMessage()
          : 'No speech detected. Try again.';
        this._showVoiceError(message);
      }
    } catch (err) {
      console.error('[AgentChat] Transcription error:', err);
      this._showVoiceError('Transcription failed. Try again.');
    } finally {
      this._voicePermissionPromptBeforeStart = false;
      this._syncVoiceControls();
      this._resumeWakeListeningAfterRecording();
    }
  }

  _confirmVoiceResult() {
    let body = this._getComposer()?.getVoicePreviewBody?.();
    let text = body?.textContent?.trim() || this._voiceResultText || '';
    this._removeVoicePreview();
    this._voiceInterimText = '';
    this._voiceResultText = '';
    this._voiceAudioUrl = null;
    this._voiceCommandTriggered = false;
    this._voiceCommandHandling = false;
    this._voiceCommandTextOverride = '';
    if (!text) return;
    this._getComposer()?.setValue?.(text);
    this.$.inputVal = text;
    this._sendMessage({ voiceTranscribed: true });
  }

  _cancelVoiceResult() {
    this._stopVoiceUiTimer();
    this._removeVoicePreview();
    this._voiceInterimText = '';
    this._voiceResultText = '';
    this._voiceAudioUrl = null;
    this._voiceCommandTriggered = false;
    this._voiceCommandHandling = false;
    this._voiceCommandTextOverride = '';
    this._audioRecorder.cancel();
    this._syncVoiceControls();
    this._resumeWakeListeningAfterRecording();
  }


  _setSending(active, { speak = true } = {}) {
    this._isSending = active;
    if (!active) this._stopRequested = '';
    this._getComposer()?.setSending?.(active);
    this._renderMessages();
    if (!active && speak) this._speakPendingAgentResponse();
  }

  _focusInput() {
    requestAnimationFrame(() => {
      let input = this._getComposer()?.getInputElement?.();
      if (input && !input.disabled) input.focus();
    });
  }
  async _fetchAdapterMeta() {
    try {
      let res = await fetch('/api/adapter/types');
      let data = await res.json();
      this.$.adapterMeta = data.metadata || {};
    } catch (err) {
      console.error('[AgentChat] fetch adapter meta error:', err);
    }
  }

  /**
   * Rebuild the composer footer and fill missing parameters with their defaults.
   * @param {object} [options]
   * @param {boolean} [options.persistDefaults] Save the filled defaults to the chat. Only a change of the
   *   chat's parameters asks for it: metadata, messages or a loaded chat arriving is no user change, and
   *   saving there would record a model settings event nobody made.
   */
  _updateComposerFooter({ persistDefaults = false } = {}) {
    let adapter = this.$.chatAdapter || 'pool';
    let meta = this.$.adapterMeta || {};
    let currentParams = this.$.chatParams || {};
    let paramsToMap = [];
    let defaultParamsChanged = false;

    if (adapter === 'pool') {
      let normalizedParams = this._normalizePoolChatParams(currentParams);
      defaultParamsChanged = JSON.stringify(normalizedParams) !== JSON.stringify(currentParams);
      currentParams = normalizedParams;
      // Agent is selected by the orchestrator layer by default; users configure execution resources.
      if (meta.pool?.parameters) {
        paramsToMap.push(...meta.pool.parameters.filter(p => p.id !== 'agent'));
      }

      let providers = Object.keys(meta).filter(k => k !== 'pool' && !k.startsWith('_'));
      let currentProvider = currentParams.provider ?? providers[0];

      paramsToMap.push({
        id: 'provider', label: tPortal('text.provider'), type: 'select', options: providers
      });

      if (currentProvider && meta[currentProvider]?.parameters) {
        paramsToMap.push(...meta[currentProvider].parameters);
      }
    } else if (adapter && meta[adapter]?.parameters) {
      paramsToMap = [...meta[adapter].parameters];
    }

    this._updatingOptions = true;
    if (paramsToMap.length > 0) {
      let paramsChanged = defaultParamsChanged;
      for (let p of paramsToMap) {
        let modelOptions = p.optionsByModel?.[currentParams.model];
        let options = Array.isArray(modelOptions) ? modelOptions : p.options;
        if (p.type === 'select' && Array.isArray(options)) {
          let paramValue = currentParams[p.id];
          if (!paramValue && options.length > 0) {
            if (p.id === 'resource_group') {
              // Auto-select group from current agent's binding
              let agentGroup = this._getAgentResourceGroup(currentParams.agent);
              if (agentGroup) {
                let found = options.find(o => (typeof o === 'string' ? o : o.val) === agentGroup);
                paramValue = found ? (typeof found === 'string' ? found : found.val) : (typeof options[0] === 'string' ? options[0] : options[0].val);
              } else {
                paramValue = typeof options[0] === 'string' ? options[0] : options[0].val;
              }
            } else if (p.id === 'approval_mode') {
              paramValue = this._getResourceGroupDefaultApprovalMode(currentParams.resource_group)
                || this._getAgentDefaultApprovalMode(currentParams.agent);
            } else if (p.id === 'model') {
              // Use preferred models from resource groups instead of hardcoded defaults
              let currentCtx = adapter === 'pool' ? currentParams.provider : adapter;
              let rgDefaults = meta._resourceGroupDefaults || {};
              let preferred = (rgDefaults.byProvider?.[currentCtx] || p.preferred || []);

              // Default to first preferred model, or first option
              if (preferred.length > 0) {
                let found = options.find(o => preferred.includes(typeof o === 'string' ? o : o.val));
                paramValue = found ? (typeof found === 'string' ? found : found.val) : null;
              }
              if (!paramValue) {
                let firstOpt = options[0];
                paramValue = typeof firstOpt === 'string' ? firstOpt : firstOpt.val;
              }
            } else {
              let firstOpt = options[0];
              paramValue = typeof firstOpt === 'string' ? firstOpt : firstOpt.val;
            }
            // Track default for batched update after loop
            if (paramValue) {
              currentParams[p.id] = paramValue;
              paramsChanged = true;
            }
          }
        } else if (p.type === 'boolean') {
          let paramValue = currentParams[p.id];
          if (paramValue === undefined) {
            paramValue = true; // Default to true as requested
            currentParams[p.id] = paramValue;
            paramsChanged = true;
          }
        }
      }
      // Adapter/resource defaults belong to the chat payload; the composer only keeps compact entry points.
      this.$.composerFooterControls = this._buildComposerFooterControls({ settings: true });
      if (paramsChanged) {
        this.$.chatParams = { ...currentParams };
        let chatId = this._loadedChatId || dashState.activeChatId;
        if (chatId && persistDefaults && !this._loadingChatState) {
          fetch('/api/chats/update', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ id: chatId, ...this._getPersistedChatParams(currentParams) }),
          });
        }
      }
    } else {
      this.$.composerFooterControls = this._buildComposerFooterControls({ settings: false });
    }
    this._updatingOptions = false;
  }

  _buildComposerFooterControls({ settings = true } = {}) {
    let controls = [];
    if (settings) {
      controls.push({
        id: 'settings',
        kind: 'button',
        icon: 'settings',
        label: ' ',
        title: tPortal('chat.configureResourceGroups'),
        priority: 1,
        compact: true,
        className: 'composer-settings-btn',
      });
    }
    controls.push(chatEventFilterControl(this._chatEventFilterValue()));
    if (this._isOrchestratorChat() || this._isMainChat()) controls.push(this._viewControl(this._orchestratorView()));
    return controls;
  }

  _isMainChat() {
    let id = this._loadedChatId || dashState.activeChatId;
    return Boolean(dashState.chats?.find(chat => chat.id === id)?.isMain);
  }

  _viewControl(value) {
    let control = orchestratorViewControl(value, this._orchestratorTasks());
    control.title = tPortal(this._isMainChat() ? 'workflow.enum.main' : 'inspector.orchestrator');
    if (this._isMainChat()) control.options = [{ value: 'main', label: 'Decisions and handoffs' }, { value: 'chronology', label: 'Full history' }];
    return control;
  }

  _isOrchestratorChat() {
    let id = this._loadedChatId || dashState.activeChatId;
    let chat = (dashState.chats || []).find(item => item.id === id || item.previousChatIds?.includes(id));
    return Boolean(chat && !chat.parentChatId && chat.agent === 'orchestrator' && chat.projectId);
  }

  // The tasks of this orchestrator: one per card its participants work on.
  _orchestratorTasks() {
    let chatId = this._loadedChatId || dashState.activeChatId;
    let indexed = (dashState.chats || []).find(item => item.id === chatId || item.previousChatIds?.includes(chatId))?.workflowTasks;
    if (indexed?.length) return indexed;
    let tasks = new Map();
    for (let chat of dashState.chats || []) {
      if (chat.parentChatId !== chatId || !chat.workItemKey || chat.archivedAt) continue;
      if (!tasks.has(chat.workItemKey)) tasks.set(chat.workItemKey, { id: chat.workItemKey, title: String(chat.name || chat.workItemKey).replace(/^Workflow:\s*/, '') });
    }
    return [...tasks.values()];
  }

  _orchestratorView() {
    let chatId = this._loadedChatId || dashState.activeChatId;
    return dashState.orchestratorViews.get(chatId) ?? (this._isMainChat() ? 'main' : 'active');
  }

  _setOrchestratorView(value) {
    let chatId = this._loadedChatId || dashState.activeChatId;
    if (!chatId) return;
    dashState.orchestratorViews.set(chatId, value);
    dashEmit('orchestrator-view-changed', { chatId, value });
    this._syncGoalStatusDom();
    this.$.composerFooterControls = (this.$.composerFooterControls || [])
      .map(control => (control.id === 'orchestratorView' ? this._viewControl(value) : control));
    this._renderStageHistory();
    if (portalCycle) {
      if (this._historySelection !== this._windowSelection()) this._loadChat(chatId, { filterChanged: true });
      return;
    }
    this._chatRequests.windowReplaced();
    this._pullVisibleMessageWindow(chatId).catch(error => console.error('[AgentChat] view load failed', error));
  }

  _renderStageHistory() {
    let container = this.ref.stageHistory;
    if (!container) return;
    let view = this._orchestratorView();
    let task = view.startsWith('task:') && this._orchestratorTasks().find((item) => item.id === view.slice(5));
    let stages = task?.stages ?? [];
    let selected = new Set([...container.querySelectorAll('details[open]')].map((item) => item.dataset.run));
    this.$.stageHistoryHidden = !stages.length;
    this.$.stageHistoryHeading = task ? task.title + (task.paused ? ' · ' + this._goalStatusLabel('paused') : '') : '';
    this.$.stageHistoryItems = stages.map((run, index) => ({
      runId: run.runId,
      isOpen: selected.has(run.runId) || index === stages.length - 1,
      summary: [index + 1, run.stage, run.status].filter(Boolean).join(' · '),
      label: run.role || run.chatId,
      href: '#agent-chat?' + new URLSearchParams({ chat: run.chatId, project: dashState.activeProjectId || '' }),
    }));
  }

  _orchestratorViewFilter() {
    if (!this._isOrchestratorChat()) return () => true;
    let value = this._orchestratorView();
    let taskId = value.startsWith('task:') ? value.slice(5) : null;
    return orchestratorViewPredicate({
      view: taskId ? 'task' : value,
      taskId,
      activeTaskIds: this._orchestratorTasks().filter(task => !task.archived).map(task => task.id),
    });
  }

  _chatEventFilterValue() {
    let chatId = this._loadedChatId || dashState.activeChatId;
    if (!chatId) return CHAT_EVENT_FILTERS[0];
    let { path, cacheKey } = chatEventFilterStore(chatId);
    // A choice of this session wins over the synced value until the server echoes the commit.
    let value = this._chatEventFilters?.get(chatId) ?? readUiValue(path, cacheKey, CHAT_EVENT_FILTERS[0]);
    return CHAT_EVENT_FILTERS.includes(value) ? value : CHAT_EVENT_FILTERS[0];
  }

  _setChatEventFilter(value) {
    let chatId = this._loadedChatId || dashState.activeChatId;
    if (!chatId || !CHAT_EVENT_FILTERS.includes(value)) return;
    let { path, cacheKey } = chatEventFilterStore(chatId);
    (this._chatEventFilters ??= new Map()).set(chatId, value);
    persistUiValue(path, value, cacheKey);
    this.$.composerFooterControls = (this.$.composerFooterControls || [])
      .map(control => (control.id === 'eventFilter' ? chatEventFilterControl(value) : control));
    this._renderMessages();
  }

  /**
   * @param {{ kind?: string, id?: string }} [link]
   */
  _openChatEventLink({ kind, id } = {}) {
    if (!id) return;
    if (kind === 'card') {
      navigate('workflow-board', '', {
        project: dashState.activeProjectId || null,
        card: id,
      });
      return;
    }
    dashState.activeChatId = id;
    updateParams({ chat: id });
    dashEmit('active-chat-changed', { id });
  }

  _buildComposerLeadingControls() {
    return [{
      id: 'actions',
      kind: 'button',
      icon: 'add',
      label: ' ',
      title: this.$.actionMenuOpenTitle,
      priority: 0,
      compact: true,
      active: Boolean(this.$.isComposerActionMenuOpen),
      className: 'composer-action-menu-btn',
    }];
  }

  _getAgentDefaultApprovalMode(agentSlug) {
    return this._getResourceGroupDefaultApprovalMode(this._getAgentResourceGroup(agentSlug)) || 'yolo';
  }

  _getResourceGroupDefaultApprovalMode(groupName) {
    if (!groupName || groupName === 'none') return null;
    let groups = this.$.adapterMeta?._resourceGroupDefaults?.groups || [];
    let group = groups.find(item => item?.name === groupName);
    return group?.approval_mode || group?.approvalMode || null;
  }

  _getAgentResourceGroup(agentSlug) {
    if (!agentSlug || agentSlug === 'none') return null;
    let agentParam = this.$.adapterMeta?.pool?.parameters?.find(p => p.id === 'agent');
    let option = agentParam?.options?.find(opt => (typeof opt === 'string' ? opt : opt.val) === agentSlug);
    return typeof option === 'object' && option.resourceGroup ? option.resourceGroup : null;
  }

  _getDefaultPoolAgentSlug() {
    let agentParam = this.$.adapterMeta?.pool?.parameters?.find(p => p.id === 'agent');
    let options = agentParam?.options || [];
    let orchestrator = options.find(opt => (typeof opt === 'string' ? opt : opt.val) === DEFAULT_POOL_AGENT);
    if (orchestrator) return DEFAULT_POOL_AGENT;
    let first = options[0];
    return first ? (typeof first === 'string' ? first : first.val) : DEFAULT_POOL_AGENT;
  }

  /**
   * @param {Record<string, any>} [params]
   */
  _normalizePoolChatParams(params = {}) {
    let next = { ...params };
    if (!this.$.isSubagentChat) {
      next.agent = DEFAULT_POOL_AGENT;
    } else if (!next.agent || next.agent === 'none') {
      next.agent = this._getDefaultPoolAgentSlug();
    }
    let meta = this.$.adapterMeta || {};
    let active = meta._resourceGroupDefaults?.activeGroup;
    if (!next.provider && !next.model && !next.resource_group && !this.$.isSubagentChat && active) {
      next.resource_group = active;
    }
    let group = meta._resourceGroupDefaults?.groups?.find(item => item.name === next.resource_group);
    if (group) {
      next.provider = group.provider;
      next.model = group.model;
    } else if (!next.provider && meta._providers?.default) {
      next.provider = meta._providers.default;
    }
    if (next.agent && next.agent !== 'none') {
      let agentGroup = this._getAgentResourceGroup(next.agent);
      if (agentGroup && (!next.resource_group || next.resource_group === 'none')) {
        next.resource_group = agentGroup;
      }
      if (!next.approval_mode) {
        next.approval_mode = this._getResourceGroupDefaultApprovalMode(next.resource_group)
          || this._getAgentDefaultApprovalMode(next.agent);
      }
    }
    return next;
  }

  _syncChatFromRouter() {
    if (this._parked) return;
    let route = getRoute();
    let globals = parseQuery(route.query || '');
    // Router state is shared. A hidden panel retains its transcript and draft
    // until a route in its own workspace selects a different chat.
    if (!panelShowsProject(this, globals.project)) return;
    let chatId = globals.chat || null;
    if (!chatId) {
      let projectId = globals.project || dashState.activeProjectId || null;
      let activeChat = dashState.activeChatId
        ? (dashState.chats || []).find(item => item.id === dashState.activeChatId)
        : null;
      let activeMatchesScope = Boolean(
        activeChat && !activeChat.archivedAt
        && (!projectId ? !activeChat.projectId : activeChat.projectId === projectId)
      );
      if (activeMatchesScope) {
        if (this._loadedChatId !== activeChat.id) this._loadChat(activeChat.id);
        return;
      }
      let defaultChat = selectDefaultChat(dashState.chats || [], projectId);
      if (defaultChat?.id) {
        dashState.activeChatId = defaultChat.id;
        dashEmit('active-chat-changed', { id: defaultChat.id, fromRouteDefault: true });
        return;
      }
      if (dashState.activeChatId) {
        dashState.activeChatId = null;
        dashEmit('active-chat-changed', { id: null, fromRoute: true });
        return;
      }
      if (this._loadedChatId) this._loadChat(null);
      else this._restoreNewChatDraft();
      return;
    }
    if (chatId && chatId !== dashState.activeChatId) {
      dashState.activeChatId = chatId;
      dashEmit('active-chat-changed', { id: chatId, fromRoute: true });
    } else if (chatId !== this._loadedChatId) {
      this._loadChat(chatId);
    }
  }


  _renderMessages() {
    let transcript = this._getTranscript();
    if (!transcript) return;
    let isAtBottom = transcript.isAtBottom?.(10) ?? true;

    let { items, streamingBoards } = this._buildTranscriptItems(this.$.messages || [], this.$.messageWindow?.startIndex);
    let startIndex = this.$.messageWindow?.startIndex ?? 0;

    let previous = new Map((this.$.messageItems || []).map((item) => [item.messageIndex, item]));
    items = items.map((item) => {
      let prior = previous.get(item.messageIndex);
      if (item.role === 'tool') {
        let digest = this.$.messages?.[item.messageIndex - startIndex]?.toolRef?.[2];
        let loaded = digest ? this._loadedTools.get(digest) : null;
        if (loaded) {
          item = { ...item, ...loaded, isLatestTool: true };
        } else {
          item.isLatestTool = false;
        }
      }
      return prior && JSON.stringify(prior) === JSON.stringify(item) ? prior : item;
    });
    this.$.messageItems = items;
    let workspace = this._getWorkspace();
    let messageWindow = this.$.messageWindow || null;
    if (messageWindow && workspace?.replaceMessageWindow) {
      workspace.replaceMessageWindow(items, messageWindow);
    } else if (messageWindow && transcript.replaceMessageWindow) {
      transcript.replaceMessageWindow(items, messageWindow);
    } else {
      transcript.setMessageItems?.(items);
    }

    requestAnimationFrame(() => {
      for (let taskIds of streamingBoards) {
        let board = transcript.findStatusBoard?.(taskIds);
        if (board) this._startDelegationPolling(taskIds, board);
      }
      if (isAtBottom) {
        transcript.scrollToBottom?.();
      }
      transcript.updateScrollBottomButton?.();
    });
  }

  _buildTranscriptItems(messages = [], startIndex = 0) {
    let viewFilter = this._orchestratorViewFilter();
    let transcriptMessages = this._toTranscriptMessages(messages);
    let hasActiveStream = this._hasActiveChatTask();
    return buildChatMessageItems(transcriptMessages, {
      hasActiveStream,
      startIndex: Number.isFinite(startIndex) ? startIndex : 0,
      eventFilter: (eventFilter => message => eventFilter(message) && viewFilter(message))(chatEventFilter(this._chatEventFilterValue())),
      eventGroupTitle: chatEventGroupTitle(),
    });
  }

  _setMessagesWithoutRender(messages = []) {
    this._suppressMessageRender = true;
    try {
      this.$.messages = messages;
    } finally {
      this._suppressMessageRender = false;
    }
  }

  _extendMessageWindow(count = 0) {
    let windowState = this.$.messageWindow || null;
    if (!windowState || count <= 0) return;
    this.$.messageWindow = extendMessageWindow(windowState, count);
  }

  _appendVisibleMessages(messages = [], { persisted = false } = {}) {
    let nextMessages = Array.isArray(messages) ? messages.filter(Boolean) : [];
    if (!nextMessages.length) return;
    if (persisted) this._extendMessageWindow(nextMessages.length);
    this.$.messages = [...(this.$.messages || []), ...nextMessages];
  }

  _messageWindowFromPage(page = {}) {
    return messageWindowFromPage(page);
  }

  /**
   * Read-only consistency check for a newly built window before it is committed
   * to the reactive store. Verifies the window's boundaries are internally
   * sound and that a freshly fetched older page does not overlap the currently
   * loaded window. Never mutates state or alters return values — it only warns.
   * @param {object} nextWindow - Window built from the incoming page.
   * @param {object} page - The fetched page slice the window was built from.
   */
  _assertWindowBoundaries(nextWindow, page) {
    let current = this.$.messageWindow || createMessageWindow();
    let { valid, errors } = validateBoundaries(nextWindow);
    if (!valid) {
      console.warn('[AgentChat] message window boundary check:', errors.join('; '));
    }
    let overlap = intersectPages(page, current);
    if (overlap.overlaps) {
      console.warn('[AgentChat] message window overlap:', overlap.count, 'item(s)');
    }
  }

  _windowSelection() {
    return this._isOrchestratorChat() || this._isMainChat() ? this._orchestratorView() : undefined;
  }

  _followMessageWindow(chatId, view) {
    this._historySelection = this._windowSelection();
    let initial = true;
    return followWindow(chatId, view, {
      options: { selection: this._historySelection, limit: CHAT_MESSAGE_PAGE_LIMIT },
      follow: followChat,
      refresh: () => this._fetchMessagePage(chatId, {}, { signal: view.signal }),
      show: page => {
        if (page.meta && !page.unchanged) this._applyLoadedChatMeta(page.meta);
        this._replaceVisibleMessageWindow(page);
        if (!initial && this._pendingAgentTitleChatId === chatId && !page.control.activeRunId
          && page.messages?.at(-1)?.role !== 'user') {
          this._applyAgentGeneratedChatTitle(chatId, page.messages, page.control);
        }
        initial = false;
      },
      failed: (error, invalidated) => {
        if (invalidated || [401, 403, 404].includes(error.status)) this._discardChatWindow(error);
        else this._showChatNotice('chat.loadFailed', error);
      },
    });
  }

  /**
   * @param {string} chatId
   * @param {Record<string, any>} [opts]
   * @param {{ signal?: AbortSignal }} [request]
   */
  async _fetchMessagePage(chatId, opts = {}, { signal } = {}) {
    let selection = this._windowSelection();
    let key = JSON.stringify([chatId, selection]);
    let prior = this._pageCache?.key === key && opts.before == null ? this._pageCache : null;
    let page = await fetchMessagePage(chatId, {
      window: true, selection, limit: CHAT_MESSAGE_PAGE_LIMIT, ...opts,
      revision: prior?.revision, known: prior?.keys,
    }, { signal });
    let merged = mergeWindowPage(page, key, prior);
    if (!merged) throw new Error('Incomplete chat page.');
    return merged;
  }

  async _openTool(card) {
    let item = card.closest('chat-message-item');
    let relativeIndex = () => item?.$?.messageIndex - (this.$.messageWindow?.startIndex ?? 0);
    let reference = () => this.$.messages?.[relativeIndex()]?.toolRef;
    let tool = reference();
    if (!tool || !item || card.dataset.loading || this._loadedTools.has(tool[2])) return;
    let windowPage = this._pageCache;
    // The digest covers the source chat, absolute index and tool contents even after a prepend.
    let current = () => item.isConnected && sameChatWindow(this._pageCache, windowPage) && reference()?.[2] === tool[2];
    card.dataset.loading = 'true';
    try {
      let page = await this._fetchMessagePage(this._loadedChatId, { tool });
      if (!current() || !page.tool) return;
      let rawResult = page.tool.result ?? page.tool.text;
      let formattedResult = rawResult == null
        ? ''
        : (typeof rawResult === 'string' ? rawResult : JSON.stringify(rawResult, null, 2));
      let payload;
      if (formattedResult.length > 500) {
        let combined = [page.tool.input, rawResult]
          .filter((value) => value != null)
          .map((value) => (typeof value === 'string' ? value : JSON.stringify(value, null, 2)))
          .join('\n\n');
        payload = { input: combined, result: '' };
      } else {
        payload = { input: page.tool.input ?? '', result: rawResult ?? '' };
      }
      this._loadedTools.set(tool[2], payload);
      this._renderMessages();
    } catch (error) {
      if (current()) this._showChatNotice('chat.loadFailed', error);
    } finally {
      delete card.dataset.loading;
    }
  }

  _chatProjectScope() {
    return panelProjectId(this, dashState.activeProjectId || parseQuery(getRoute().query || '').project) || 'global';
  }

  _applyLoadedChatMeta(chat = {}) {
    this.$.chatName = chat.name || this.$.chatName || 'Chat';
    this.$.chatAdapter = chat.adapter || this.$.chatAdapter || 'pool';
    this.$.isSubagentChat = Boolean(chat.parentChatId);
    this.$.activeGoal = chat.activeGoal || null;
    this._applyProjectTransactionEvent({
      projectId: chat.projectId || null,
      transactions: chat.projectTransactions || [],
    });
    this._sessionId = chat.sessionId || null;
    this._activeTaskId = chat.pendingTaskId || '';
    this._setLoadedChatParams(chat);
    this._updateInputState();
  }

  _replaceVisibleMessageWindow(page = {}) {
    let prior = this._pageCache;
    this._pageCache = page;
    if (page.unchanged) return;
    let same = sameChatWindow(page, prior);
    if (same && page.start === prior.start && sameChatMessages(page.messages, prior.messages)) return;
    let transcript = this._getTranscript();
    let container = transcript?.getScrollContainer?.();
    let keep = container && same && !transcript.isAtBottom?.(10);
    let scrollTop = keep ? container.scrollTop : null;
    let open = same && container
      ? Array.from(container.querySelectorAll('details.tool-card[open]'), node => node.closest('chat-message-item')?.$?.messageIndex)
      : [];
    let windowState = this.$.messageWindow;
    // A sliding tail keeps the reader's first row and the boundary of an in-flight older page.
    // The cache above remains the exact server tail for the next delta.
    if (same && windowState?.startIndex <= prior.start && page.start >= prior.start
      && page.start <= prior.end && page.end >= prior.end
      && (keep || this._olderPageTicket?.isCurrent() || windowState.startIndex < prior.start)) {
      let prefix = this.$.messages.slice(0, page.start - windowState.startIndex);
      page = { ...page, start: windowState.startIndex, hasBefore: windowState.hasOlder, messages: [...prefix, ...page.messages] };
    } else {
      this._chatRequests.windowReplaced();
    }
    let messages = this._cleanLoadedMessages(page.messages || []);
    this.$.messageWindow = this._messageWindowFromPage({ ...page, messages });
    this.$.messages = messages;
    if (open.length || keep) requestAnimationFrame(() => {
      if (this.$.messages !== messages) return;
      for (let index of open) {
        let item = transcript.findMessageItem?.(index);
        let tool = item?.querySelector('details.tool-card');
        if (tool && item.$.messageIndex === index) tool.open = true;
      }
      if (keep) container.scrollTop = scrollTop;
    });
  }

  _prependVisibleMessageWindow(page = {}) {
    let current = this.$.messageWindow;
    if (!sameChatWindow(page, this._pageCache) || page.end !== current?.startIndex) return;
    let messages = this._cleanLoadedMessages(page.messages || []);
    if (!messages.length) return;
    let nextWindow = this._messageWindowFromPage({
      ...page, end: current.end, total: current.totalItems, hasAfter: current.hasNewer,
    });
    this._assertWindowBoundaries(nextWindow, { ...page, messages });
    let nextMessages = [...messages, ...(this.$.messages || [])];
    this.$.messageWindow = nextWindow;
    this._setMessagesWithoutRender(nextMessages);
    this._applyProjectTransactions(messages);
    this._updateEmptyState();

    let { items, streamingBoards } = this._buildTranscriptItems(messages, nextWindow.startIndex);
    this.$.messageItems = [...items, ...(this.$.messageItems || [])];
    let workspace = this._getWorkspace();
    if (workspace?.prependMessages) {
      workspace.prependMessages(items, nextWindow);
    } else {
      this._renderMessages();
    }

    requestAnimationFrame(() => {
      let transcript = this._getTranscript();
      if (!transcript) return;
      for (let taskIds of streamingBoards) {
        let board = transcript.findStatusBoard?.(taskIds);
        if (board) this._startDelegationPolling(taskIds, board);
      }
      transcript.updateScrollBottomButton?.();
    });
  }

  async _pullVisibleMessageWindow(chatId, detail = {}) {
    let ticket = this._chatRequests.pull(chatId);
    if (!ticket) return false;
    try {
      let page = await this._fetchMessagePage(chatId, {}, { signal: ticket.signal });
      if (!ticket.isCurrent()) return false;
      let wantsTitle = Boolean(detail.final && this._pendingAgentTitleChatId === chatId);
      if (page.unchanged && !wantsTitle) return false;
      if (page.meta) this._applyLoadedChatMeta(page.meta);
      if (wantsTitle) {
        let full = page.keys || page.unchanged ? await fetchFullChat(chatId, { signal: ticket.signal }) : page;
        if (!ticket.isCurrent()) return false;
        let sourceMessages = full.messages || [];
        let updated = this._applyAgentGeneratedChatTitle(chatId, sourceMessages, page.control);
        if (updated !== sourceMessages) {
          let stripVisibleTitle = (rows = []) => {
            let idx = rows.findLastIndex(row => row?.role === 'agent' && row.text);
            if (idx < 0) return rows;
            let parsed = extractChatTitleFromAgentText(rows[idx].text);
            if (!parsed.title || !parsed.changed) return rows;
            let next = [...rows];
            next[idx] = { ...next[idx], text: parsed.text };
            return next;
          };
          if (page.unchanged) {
            this.$.messages = stripVisibleTitle(this.$.messages || []);
            if (this._pageCache?.messages) {
              this._pageCache = { ...this._pageCache, messages: stripVisibleTitle(this._pageCache.messages) };
            }
            return true;
          }
          page = { ...page, messages: stripVisibleTitle(page.messages || []) };
        } else if (page.unchanged) {
          return false;
        }
      }
      this._replaceVisibleMessageWindow(page);
      return true;
    } catch (err) {
      if (isAbortError(err) || !ticket.isCurrent()) return false;
      throw err;
    }
  }

  async _loadOlderMessageWindow() {
    let chatId = this._loadedChatId || dashState.activeChatId;
    let windowState = this.$.messageWindow || null;
    if (!chatId || !windowState?.hasOlder || this._olderPageTicket?.isCurrent()) return;
    let ticket = this._chatRequests.older(chatId);
    if (!ticket) return;
    this._olderPageTicket = ticket;
    try {
      let before = Number.isFinite(windowState.startIndex) ? windowState.startIndex : windowState.start;
      let page = await this._fetchMessagePage(chatId, { before }, { signal: ticket.signal });
      if (ticket.isCurrent()) this._prependVisibleMessageWindow(page);
    } catch (err) {
      if (!isAbortError(err) && ticket.isCurrent()) {
        console.warn('[AgentChat] older message load failed:', err.message);
      }
    } finally {
      if (this._olderPageTicket === ticket) this._olderPageTicket = null;
    }
  }

  _toTranscriptMessages(messages) {
    let chatId = this._loadedChatId || dashState.activeChatId;
    return describeChatEvents(messages, { chatId }).map((msg) => {
      if (msg?.role !== 'board' || !Array.isArray(msg.taskIds)) return msg;
      return {
        ...msg,
        cardItems: msg.taskIds.map((taskId) => ({
          id: taskId,
          title: `${String(taskId).substring(0, 8)}...`,
          status: msg.streaming ? 'running' : 'idle',
          statusText: msg.streaming ? tPortal('text.runningTask') : tPortal('text.queued'),
        })),
      };
    });
  }

  _applyProjectTransactions(messages) {
    let route = getRoute();
    let globals = parseQuery(route.query);
    let projectId = globals.project || dashState.activeProjectId || null;
    applyProjectTransactionsFromMessages({
      messages,
      projectId,
    });
  }

  _applyProjectTransactionEvent(detail = {}) {
    let route = getRoute();
    let globals = parseQuery(route.query);
    let projectId = detail.projectId || globals.project || dashState.activeProjectId || null;
    applyProjectTransactions({
      transactions: detail.transaction ? [detail.transaction] : detail.transactions,
      projectId,
    });
  }

  _hasActiveChatTask() {
    let chatId = this._loadedChatId || dashState.activeChatId;
    let chat = dashState.chats?.find(c => c.id === chatId);
    return !!(this._isSending || chat?.pendingTaskId || this.$.chatParams?.pendingTaskId);
  }

  _voiceTranscriptionPromptNote() {
    return tPortal('settings.voice.transcriptionNote');
  }

  /**
   * @param {string} prompt
   * @param {{
   *   voiceTranscribed?: boolean,
   *   requestChatTitle?: boolean,
   *   queuedGoalMessages?: any[],
   *   goal?: { activeGoal: any, goalIntent: boolean, projectId: string, chatId: string|null },
   * }} [options]
   */
  _buildAgentPrompt(prompt, { voiceTranscribed = false, requestChatTitle = false, queuedGoalMessages = [], goal } = {}) {
    let parts = [];
    if (voiceTranscribed) parts.push(this._voiceTranscriptionPromptNote());
    let body = String(prompt || '');
    if (goal.goalIntent) {
      let goalBlock = formatChatGoalPromptBlock(goal.activeGoal);
      if (goalBlock && !body.includes('[Active Goal]')) {
        parts.push(goalBlock);
        let queueBlock = formatChatGoalQueuePromptBlock(goal.activeGoal, queuedGoalMessages);
        if (queueBlock && !body.includes('[Goal Queue]')) parts.push(queueBlock);
      } else if (!goalBlock && !body.includes('[Goal Intent]')) {
        parts.push(formatChatGoalIntentPromptBlock({ chatId: goal.chatId || '', projectId: goal.projectId }));
      }
    }
    parts.push(prompt);
    if (requestChatTitle) {
      parts.push(buildChatTitleRequestNote(getLocalization().locale));
    }
    return parts.join('\n\n');
  }

  async _sendMessage(options = {}) {
    let state = {
      parked: false,
      registered: false,
      saved: false,
      failure: null,
      handOver: null,
      accepted: false,
      projectKey: this._chatProjectScope(),
      chatId: null,
      sentText: { inputVal: '', attachedContext: [] },
    };
    this._sendStates.add(state);
    try {
      await this._sendTurn(options, state);
    } finally {
      this._sendStates.delete(state);
      this._releaseSendCapture(state);
      this._settleHandOver(state, this._sendOutcome(state));
    }
  }

  _sendOutcome(state) {
    if (state.failure) return state.failure;
    if (state.saved) return { type: 'accepted' };
    let notice = runFailureNotice(undefined);
    this._failSend(state, notice.failedKey, new Error(notice.detail), notice.retry);
    return state.failure;
  }

  async _sendTurn({ voiceTranscribed = false, restartTaskId = '', queuedGoalMessages = [], promptOverride = '' } = {}, state) {
    if (this._parked) return;
    this._syncComposerParamsFromDom();
    if (this.$.isInputDisabled) return;
    if (this._isSending && !restartTaskId) {
      if (this.$.activeGoal?.id && String(this.$.inputVal || '').trim()) {
        await this._handleInFlightGoalMessage({ voiceTranscribed });
      }
      return;
    }
    if (!restartTaskId && handOver.isActive(this._chatProjectScope(), this._loadedChatId || dashState.activeChatId || null)) return;
    let chatId = this._loadedChatId || dashState.activeChatId;
    if (!chatId) {
      let routeProject = parseQuery(getRoute().query || '').project || null;
      let scopeProjectId = dashState.activeProjectId || routeProject;
      let defaultChat = selectDefaultChat(dashState.chats || [], scopeProjectId);
      if (defaultChat && (!scopeProjectId ? defaultChat.isMain : defaultChat.agent === 'orchestrator' && !defaultChat.parentChatId)) {
        chatId = defaultChat.id;
        this._shownChatId = chatId;
        this._loadedChatId = chatId;
        dashState.activeChatId = chatId;
        dashEmit('active-chat-changed', { id: chatId, fromRouteDefault: true });
      }
    }
    state.chatId = chatId || null;
    let overridePrompt = String(promptOverride || '').trim();
    let prompt = overridePrompt || this.$.inputVal.trim();
    if (!prompt) return;
    // Captured before the first await: a parked send builds its prompt from the goal it was sent with.
    let goal = {
      activeGoal: this.$.activeGoal,
      goalIntent: this._isGoalIntentActive(),
      projectId: dashState.activeProjectId || parseQuery(getRoute().query || '').project || '',
    };
    // A second Enter while the new chat is being created would create a second chat.
    if (this._creatingChat) return;
    // What the owner typed: not a queued message, which agents can write too, and not what is added to the prompt below.
    let ownerText = overridePrompt ? '' : prompt;
    let adapter = this.$.chatAdapter || 'pool';
    let sendParams = this._getChatSendParams();
    let persistedParams = this._getPersistedChatParams(sendParams);
    let requestChatTitle = !chatId;
    if (!requestChatTitle && !this.$.isSubagentChat && !(this.$.messages || []).some(m => m?.role === 'user')) {
      requestChatTitle = true;
      this._pendingAgentTitleChatId = chatId;
    }
    let checkpoint = this._pageCache?.control;
    let draftText = this.$.inputVal;
    let draftContext = this.$.attachedContext;
    let draftProjectId = dashState.activeProjectId;
    state.sentText = overridePrompt
      ? { inputVal: overridePrompt, attachedContext: [] }
      : { inputVal: draftText, attachedContext: draftContext };
    // The captured text belongs to this send from now on: a park during the send keeps it here, not in the store.
    let sendCapture = overridePrompt ? null : state;
    if (sendCapture) Object.assign(sendCapture, { inputVal: draftText, attachedContext: draftContext, projectKey: this._chatProjectScope() });
    this._sendCapture = sendCapture;
    let sessionId = this._sessionId;
    // A late create or settings response must not consume another composer's draft. A send whose panel was
    // parked keeps going: it touches no view of the parked panel.
    let ownsDraft = () => Boolean(state.parked) || (!this._teardown.signal.aborted && draftProjectId === dashState.activeProjectId
      && chatId === (this._loadedChatId || dashState.activeChatId)
      && (Boolean(overridePrompt) || (draftText === this.$.inputVal && draftContext === this.$.attachedContext)));

    // Auto-create chat on first message (quick-start flow)
    if (!chatId) {
      this._creatingChat = true;
      try {
        let routeParams = parseQuery(getRoute().query || '');
        let projectId = dashState.activeProjectId || routeParams.project || null;
        let project = projectId ? (dashState.projectHistory || []).find(p => p.id === projectId) : null;
        let name = project?.name ? `${project.name} — Chat` : tPortal('text.newChat');
        // Include current chatParams (provider, model, etc.) in the new chat
        let createPayload = { ...persistedParams, adapter, projectId, name };
        let data = await postJson('/api/chats', createPayload);
        let createdOwned = data.ok && ownsCreatedChat({
          parked: state.parked,
          torn: this._teardown.signal.aborted,
          projectSame: draftProjectId === dashState.activeProjectId,
          openedChatId: this._loadedChatId || dashState.activeChatId,
          createdChatId: data.id,
        });
        if (!createdOwned && !ownsDraft()) {
          this._releaseSendCapture(sendCapture);
          return;
        }
        if (createdOwned && !state.parked) this._claimCreatedSend(draftText, draftContext);
        if (data.ok) {
          chatId = data.id;
          state.chatId = chatId;
          if (state.handOver) handOver.rekey(state.handOver.ticket, chatId);
          checkpoint = data.control;
          this._pendingAgentTitleChatId = chatId;
          if (!state.parked) {
            // The new chat is the one on screen: its first load refreshes it and keeps the message being sent.
            this._shownChatId = chatId;
            dashState.activeChatId = chatId;
            updateParams({ chat: chatId });
            dashEmit('active-chat-changed', { id: chatId });
          } else if (draftProjectId === dashState.activeProjectId && !dashState.activeChatId) {
            dashState.activeChatId = chatId;
            updateParams({ chat: chatId });
            dashEmit('active-chat-changed', { id: chatId });
          }
        } else {
          let error = new Error(data.error || tPortal('chat.runFailedDetail'));
          this._failSend(state, 'chat.createFailed', error, false);
          if (!state.parked) this._showChatNotice('chat.createFailed', error, { retry: false });
          this._releaseSendCapture(sendCapture);
          return;
        }
      } catch (err) {
        this._failSend(state, 'chat.createFailed', err, false);
        if (!state.parked && ownsDraft()) this._showChatNotice('chat.createFailed', err, { retry: false });
        this._releaseSendCapture(sendCapture);
        return;
      } finally {
        this._creatingChat = false;
      }
    }

    // Sync any default/unsaved params from the UI dropdowns
    let changedParams = state.parked ? false : this._syncComposerParamsFromDom();
    if (changedParams) {
      sendParams = this._getChatSendParams();
      persistedParams = this._getPersistedChatParams(sendParams);
    }
    if (changedParams && chatId) {
      let update = fetch('/api/chats/update', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: chatId, ...persistedParams })
      });
      if (portalCycle) {
        try {
          let response = await update;
          if (!response.ok) throw new Error('Cannot save chat settings.');
          checkpoint = (await response.json()).control;
          if (!ownsDraft()) {
            this._releaseSendCapture(sendCapture);
            return;
          }
        } catch (error) {
          this._failSend(state, 'chat.loadFailed', error, true);
          if (!state.parked && ownsDraft()) this._showChatNotice('chat.loadFailed', error);
          this._releaseSendCapture(sendCapture);
          return;
        }
      }
    }

    let attachedContext = overridePrompt ? [] : (draftContext || []);
    let attachedFiles = extractAttachedFilePaths(attachedContext);
    if (attachedFiles.length) {
      let existingFiles = Array.isArray(sendParams.files) ? sendParams.files : [];
      sendParams = { ...sendParams, files: [...new Set([...existingFiles, ...attachedFiles])] };
    }

    if (ownerText && adapter === 'pool') sendParams = { ...sendParams, ownerText };
    let contextText = formatAttachedContextBlock(attachedContext);
    if (contextText) {
      prompt = contextText + prompt;
    }
    let agentPrompt = this._buildAgentPrompt(prompt, { voiceTranscribed, requestChatTitle, queuedGoalMessages, goal: { ...goal, chatId } });
    // A parked send does not take the run id of the panel: the send that the resumed panel started owns it.
    let sendRunId = 0;
    if (!state.parked) {
      sendRunId = (this._sendRunId || 0) + 1;
      this._sendRunId = sendRunId;
    }

    this._snapshotVoiceResponseBaseline();
    let clientRequestId = portalCycle ? crypto.randomUUID() : null;
    if (!state.parked) {
      this._appendVisibleMessages([{
        role: 'user', text: prompt, ...(clientRequestId ? { requestId: clientRequestId } : {}),
      }], { persisted: !portalCycle });
    }
    if (!overridePrompt && !state.parked && this.$.inputVal === draftText && this.$.attachedContext === draftContext) {
      this.$.inputVal = '';
      this.$.attachedContext = []; // Clear context after send
      this._getComposer()?.setValue?.('');
      this._getComposer()?.resetInputHeight?.();
    }
    // A notice of the previous run goes with the new message.
    if (!state.parked && this._chatNoticeShown && this._chatRequests.isOpen(chatId)) this._setChatLoadState('ready');
    if (!state.parked) this._setSending(true);

    try {
      // Persist: a failure here ends the stop mode below instead of leaving it on.
      if (portalCycle) {
        sendParams.clientRequestId = clientRequestId;
        await editHistory(chatCommand, checkpoint, {
          chatId, requestId: clientRequestId, kind: 'user/message', text: prompt,
          ...(restartTaskId ? { restartTaskId } : {}),
        });
        state.saved = true;
      } else {
        await postJson('/api/chats/message', { chatId, role: 'user', text: prompt });
        state.saved = true;
      }
      let reply = '';
      let structuredEvents = null;

      if (adapter === 'pool') {
        if (!state.parked) this._setBackgroundActive(true);

        let onAccepted = () => {
          state.accepted = true;
          this._settleHandOver(state, { type: 'accepted' });
        };
        reply = restartTaskId
          ? await this._wsClient.restart(chatId, agentPrompt, sendParams, sessionId, restartTaskId, onAccepted)
          : await this._wsClient.send(chatId, agentPrompt, sendParams, sessionId, { onAccepted });
        if (reply) {
          let notice = runFailureNotice('run', reply);
          this._failSend(state, notice.failedKey, new Error(notice.detail), notice.retry, 'run');
        }

        // _sendViaWs handles thinking block, final messages, and persistence
      } else {
        if (!portalCycle && !state.parked) this._appendVisibleMessages([{ role: 'system', text: tPortal('text.processing') }]);
        if (!state.parked) this._setBackgroundActive(true);

        let payload = {
          ...sendParams,
          type: adapter,
          prompt: agentPrompt,
          chatId,
        };
        if (!payload.timeout) payload.timeout = 300;
        let data;
        if (portalCycle) {
          data = await runDirect(payload);
          if (data.error || data.status === 'error') throw new Error(data.error || tPortal('chat.runFailed'));
        } else {
          let res = await fetch('/api/adapter/run', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload),
          });
          data = await res.json();
        }
        if (!state.parked && this._chatRequests.isOpen(chatId)) {
          this.$.messages = this.$.messages.filter(m => m.text !== tPortal('text.processing'));
        }

        if (data.error) {
          reply = tPortal('text.errorWithMessage', { message: data.error });
        } else {
          reply = data.response;
          structuredEvents = data.events;
        }
        if (data.errors?.length) reply += `\n\n${tPortal('text.warningsLabel')}:\n${data.errors.join('\n')}`;
      }

      // If we got structured events from HTTP adapter, render them
      if (!portalCycle && adapter !== 'pool') {
        let messagesToPersist = this.$.messages;
        let generatedMessages = [];
        if (structuredEvents?.length) {
          for (let block of structuredEvents) {
            if (block.type === 'tool_use') {
              generatedMessages.push({ role: 'tool', name: block.name, input: block.input, result: block.result });
            }
          }
          let textBlocks = structuredEvents.filter(b => b.type === 'text').map(b => b.text).join('\n');
          let finalText = textBlocks || reply;
          if (finalText) {
            generatedMessages.push({ role: 'agent', text: finalText });
          }
        } else {
          generatedMessages.push({ role: 'agent', text: reply });
        }
        // A late answer for a chat that is no longer open is saved to that chat without touching the open one.
        let isOpen = !state.parked && this._chatRequests.isOpen(chatId);
        if (isOpen) this._appendVisibleMessages(generatedMessages, { persisted: true });
        if (!isOpen || this._pageCache?.keys || this.$.messageWindow?.hasOlder) {
          let fullChat = await fetchFullChat(chatId);
          let fullMessages = this._cleanLoadedMessages(fullChat.messages || []);
          messagesToPersist = this._applyAgentGeneratedChatTitle(chatId, [...fullMessages, ...generatedMessages]);
        } else {
          messagesToPersist = this._applyAgentGeneratedChatTitle(chatId, this.$.messages);
          this.$.messages = messagesToPersist;
        }
        await fetch('/api/chats/messages', {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chatId, messages: messagesToPersist }),
        });
        dashEmit('chats-updated');
        // The run's events were stored by the server with the run; the saved list keeps them.
        if (!state.parked) await this._pullVisibleMessageWindow(chatId);
      }
    } catch (err) {
      let notice = runFailureNotice(err?.reason, err?.message);
      this._failSend(state, notice.failedKey, new Error(notice.detail), notice.retry, err?.reason);
      if (!state.parked && this._chatRequests.isOpen(chatId)) {
        if (portalCycle && !state.saved) {
          this.$.messages = this.$.messages.filter(row => row.requestId !== clientRequestId);
          if (!overridePrompt && !this.$.inputVal && !this.$.attachedContext?.length) {
            this.$.inputVal = draftText;
            this.$.attachedContext = attachedContext;
            this._getComposer()?.setValue?.(draftText);
          }
        }
        this._showChatNotice(notice.failedKey, new Error(notice.detail), { retry: notice.retry });
      }
    }
    if (!state.parked && this._sendRunId === sendRunId) {
      this._setSending(false);
      this._setBackgroundActive(false);
    }
  }

  _releaseSendCapture(capture) {
    if (capture && this._sendCapture === capture) this._sendCapture = null;
  }

  _handlePulledChat(chat, detail = {}) {
    let messages = Array.isArray(chat?.messages) ? chat.messages : [];
    if ('activeGoal' in (chat || {}) || 'activeGoalId' in (chat || {})) {
      this.$.activeGoal = chat.activeGoal || null;
    }
    if (detail.final) this._setLoadedChatParams(chat || {});
    if (!detail.final) return messages;
    return this._applyAgentGeneratedChatTitle(chat?.id, messages);
  }

  _applyAgentGeneratedChatTitle(chatId, messages = [], checkpoint = this._pageCache?.control) {
    if (!chatId || this._pendingAgentTitleChatId !== chatId) return messages;
    let index = messages.findLastIndex(message => message?.role === 'agent' && message.text);
    if (index < 0) return messages;

    let parsed = extractChatTitleFromAgentText(messages[index].text);
    if (!parsed.title) return messages;

    this._pendingAgentTitleChatId = '';
    if (portalCycle) {
      editHistory(chatCommand, checkpoint, {
        chatId, kind: 'chat/title', requestId: crypto.randomUUID(),
      }).catch(error => {
        if (this._chatRequests.isOpen(chatId)) this._showChatNotice('chat.loadFailed', error);
      });
      return messages;
    }
    let nextMessages = [...messages];
    nextMessages[index] = { ...nextMessages[index], text: parsed.text };
    this._saveAgentGeneratedChatTitle(chatId, parsed.title, nextMessages);
    return nextMessages;
  }

  _saveAgentGeneratedChatTitle(chatId, title, messages) {
    if (this._chatRequests.isOpen(chatId)) this.$.chatName = title;
    let chat = dashState.chats?.find(item => item.id === chatId);
    if (chat) chat.name = title;
    dashEmit('chats-updated', { id: chatId, path: 'chats.updated' });

    fetch('/api/chats/update', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: chatId, name: title }),
    }).catch(() => {});

    fetch('/api/chats/messages', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chatId, messages }),
    }).catch(() => {});
  }

  _syncComposerParamsFromDom() {
    if (!this._getComposer()) return false;
    let selects = this._getComposer().getParamControls?.() || [];
    let paramsObj = { ...this.$.chatParams };
    let hasChanges = false;
    for (let select of selects) {
      let id = select.dataset.param;
      if (select.value && select.value !== '' && paramsObj[id] !== select.value) {
        paramsObj[id] = select.value;
        hasChanges = true;
      }
    }
    if (hasChanges) {
      this.$.chatParams = paramsObj;
    }
    return hasChanges;
  }

  _getChatSendParams() {
    let params = { ...(this.$.chatParams || {}) };
    if ((this.$.chatAdapter || 'pool') === 'pool') {
      params = this._normalizePoolChatParams(params);
    }
    delete params.chatId;
    delete params.sessionId;
    delete params.activeGoal;
    delete params.activeGoalId;
    delete params.goalIntentActive;
    delete params.goalQueueMode;
    delete params.prompt;
    delete params.type;
    if (params.resource_group && params.resource_group !== 'none') {
      delete params.provider;
      delete params.model;
      delete params.reasoningEffort;
      delete params.serviceTier;
    }
    return params;
  }

  _getPersistedChatParams(params = this.$.chatParams || {}) {
    let allowed = ['agent', 'provider', 'model', 'reasoningEffort', 'serviceTier', 'approval_mode', 'resource_group', 'chatType', 'goalIntentActive', 'goalQueueMode'];
    let result = {};
    let hasResourceGroup = params.resource_group && params.resource_group !== 'none';
    for (let key of allowed) {
      if (hasResourceGroup && ['provider', 'model', 'reasoningEffort', 'serviceTier'].includes(key)) continue;
      let value = params[key];
      if (value == null || value === '') continue;
      result[key] = value;
    }
    if (hasResourceGroup) {
      result.provider = null;
      result.model = null;
      result.reasoningEffort = null;
      result.serviceTier = null;
    }
    return result;
  }

  _handleExternalChatUpdate(detail = {}) {
    if (portalCycle || this._parked) return;
    let chatId = detail?.id || null;
    let activeChatId = this._loadedChatId || dashState.activeChatId || null;
    if (!chatId || chatId !== activeChatId) return;
    clearTimeout(this._externalChatUpdateTimer);
    this._externalChatUpdateTimer = setTimeout(() => {
      this._refreshExternalChat(chatId);
    }, 150);
  }

  async _refreshExternalChat(chatId) {
    if (this._parked) return;
    try {
      await this._pullVisibleMessageWindow(chatId);
    } catch (err) {
      console.error('[AgentChat] external chat refresh error:', err);
    }
  }

  _cleanLoadedMessages(messages = []) {
    return messages.filter(m => {
      if (m.role !== 'system') return true;
      let t = m.text || '';
      return !t.startsWith(ICONS.WAIT)
        && !t.startsWith(ICONS.OK)
        && !t.startsWith(ICONS.WARN)
        && t !== tPortal('text.processing');
    });
  }

  _chatParamsFromLoadedChat(chat = {}) {
    let params = {};
    let baseProps = [
      'id',
      'projectId',
      'parentChatId',
      'name',
      'adapter',
      'origin',
      'messages',
      'messageCount',
      'projectTransactions',
      'sessionId',
      'pendingTaskId',
      'activeGoal',
      'activeGoalId',
      'createdAt',
      'updatedAt',
    ];
    for (let key in chat) {
      if (!baseProps.includes(key) && chat[key] != null) {
        params[key] = chat[key];
      }
    }
    return params;
  }

  _setLoadedChatParams(chat) {
    this._loadingChatState = true;
    try {
      this.$.chatParams = this._chatParamsFromLoadedChat(chat);
      this._updateComposerFooter();
    } finally {
      this._loadingChatState = false;
    }
  }

  /** Restore the composer only in the panel where the draft was written. */
  _setDraft({ inputVal = '', attachedContext = [] } = {}) {
    this._ac?.hide();
    this.$.inputVal = inputVal;
    this.$.attachedContext = attachedContext;
  }

  // A send that created the chat it now shows: its text is no draft of the new chat, and an empty composer gets it back.
  _claimCreatedSend(inputVal, attachedContext) {
    let stored = this._drafts.get(null);
    if (stored?.inputVal === inputVal && stored.attachedContext === attachedContext) this._drafts.delete(null);
    if (composerAcceptsSend({ inputVal: this.$.inputVal, attachedContext: this.$.attachedContext })) {
      this.$.inputVal = inputVal;
      this.$.attachedContext = attachedContext;
    }
  }

  /** @param {string | null} chatId The new-chat composer has no id until its first send. */
  _switchDraft(chatId) {
    let previous = this._loadedChatId ?? null;
    if (chatId === previous || (this._creatingChat && !previous && chatId === this._shownChatId)) return;
    let { inputVal, attachedContext } = this.$;
    if (inputVal || attachedContext?.length) this._drafts.set(previous, { inputVal, attachedContext });
    let stored = draftStore.take(this._chatProjectScope(), chatId);
    this._setDraft(chooseDraft(this._drafts.get(chatId), stored) ?? undefined);
    this._drafts.delete(chatId);
  }

  async _loadChat(chatId, { filterChanged = false } = {}) {
    if (this._parked) return;
    let canonical = dashState.chats?.find(item => item.previousChatIds?.includes(chatId));
    if (canonical) {
      dashState.activeChatId = canonical.id;
      updateParams({ chat: canonical.id });
      chatId = canonical.id;
    }
    this._switchDraft(chatId ?? null);
    this._pageCache = null;
    this._loadedChatId = chatId;
    this._renderStageHistory();
    let view = this._chatRequests.open(chatId, this._chatProjectScope());
    // Only a reload of the chat on screen keeps its messages; another chat's messages go before its own load.
    let refresh = Boolean(chatId) && chatId === this._shownChatId;
    if (chatId) this._setChatLoadState(refresh ? 'refreshing' : 'loading');
    if (!refresh) {
      if (portalCycle && this._pendingAgentTitleChatId !== chatId) this._pendingAgentTitleChatId = '';
      this._loadedTools.clear();
      this._shownChatId = null;
      this.$.messageWindow = null;
      this.$.messages = [];
    }
    this._delegation.stop();
    this._delegationBoard = null;
    if (!filterChanged) {
      this._removeVoicePreview();
      this._audioRecorder.cancel();
      this._syncVoiceControls();
      this._setSending(false, { speak: false });
    }
    if (handOver.isActive(this._chatProjectScope(), chatId)) this._setSending(true);
    if (!chatId) {
      this._setChatLoadState('idle');
      this._applyHandOverOutcomes(chatId, null);
      this.$.chatName = tPortal('text.newChat');
      this.$.chatAdapter = 'pool';
      this.$.chatParams = {};
      this.$.activeGoal = null;
      this._activeTaskId = '';
      this.$.isSubagentChat = false;
      this._sessionId = null;
      this.$.sessionMetaHtml = '';
      this._updateComposerFooter();
      this._updateInputState();
      this._focusInput();
      return;
    }

    try {
      let page = portalCycle
        ? await this._followMessageWindow(chatId, view)
        : await this._fetchMessagePage(chatId, {}, { signal: view.signal });
      if (!view.isCurrent()) return;
      let chat = page.meta ?? await fetchChatMeta(chatId, { signal: view.signal });
      if (!view.isCurrent()) return;
      this._chatLoadPending = false;
      if (!portalCycle) {
        this._applyLoadedChatMeta(chat);
        this._replaceVisibleMessageWindow(page);
      }
      this._shownChatId = chatId;
      this._setChatLoadState('ready');
      let running = Boolean(chat.pendingTaskId) && (!portalCycle || ['running', 'queued'].includes(page.control?.status));
      let dialogue = (page.messages || []).filter(message => message?.role === 'user' || message?.role === 'agent');
      let answered = dialogue.length > 0 && dialogue.at(-1).role !== 'user';
      this._applyHandOverOutcomes(chatId, { running, answered });

      // Resume pending task if exists (e.g. browser was reloaded mid-chat)
      if (running) {
        this._setSending(true);
        this._wsClient.resume(chatId, chat.pendingTaskId);
      } else if (!filterChanged) {
        this._focusInput();
      }
      this._dispatchQueuedAfterPark(chatId, running);
      
    } catch (err) {
      if (isAbortError(err) || !view.isCurrent()) return;
      if (portalCycle && [401, 403, 404].includes(err.status)) {
        this._discardChatWindow(err);
        return;
      }
      console.error('[AgentChat] Catch error:', err);
      // A failed reload keeps the messages on screen; a chat that never loaded shows the failure with Retry.
      this._setChatLoadState(refresh ? 'ready' : 'failed', err);
    }
  }

  _discardChatWindow(error) {
    this._chatRequests.dispose();
    this._chatRequests = createChatRequests();
    this._pageCache = null;
    this._loadedTools.clear();
    this._shownChatId = null;
    this._activeTaskId = '';
    this.$.messageWindow = null;
    this.$.messages = [];
    this.$.activeGoal = null;
    this._setSending(false, { speak: false });
    this._setChatLoadState('failed', error);
  }

  /**
   * Render a live status indicator below messages during streaming.
   * Shows lightweight phase info (thinking/tool/responding) without message content.
   * @param {object|null} meta - { phase, messageCount, lastToolName, thinkingStatus } or null to clear
   */
  _renderLiveStatus(meta) {
    this._getTranscript()?.renderLiveStatus(this._normalizeLiveStatus(meta));
  }

  /**
   * Resolve a raw transport meta-delta into the live-status meta the transcript
   * renders. Phase/meta tracking is owned by the live-status state machine; a
   * `null` delta clears back to the idle, contentless state.
   * @param {object|null} meta - Raw `{ phase, messageCount, lastToolName, thinkingStatus }` or null.
   * @returns {(import('symbiote-ui/chat/live-status.js').LiveStatusMeta|null)}
   */
  _normalizeLiveStatus(meta) {
    if (meta == null) return null;
    let phase = meta.phase ?? MESSAGE_STREAMING_PHASE.THINKING;
    let next = advanceStreamingPhase(createLiveStatusMeta(), { ...meta, phase, type: 'meta' });
    return next.active ? next : createLiveStatusMeta({ ...meta, phase });
  }

  _isStaleTaskEvent(detail = {}) {
    let taskId = detail?.taskId || '';
    return Boolean(taskId && this._activeTaskId && taskId !== this._activeTaskId);
  }

  /**
   * Poll StateGraph for delegation task statuses and update cards.
   * Only fetches meta (status, eventCount) — no raw event data.
   * @param {string[]} taskIds
   * @param {HTMLElement} boardEl
   */
  _startDelegationPolling(taskIds, boardEl) {
    let key = taskIds.join(',');
    this._delegationBoard = { key, taskIds, boardEl };
    // A render during the run hands over the new board element; the running poll goes on.
    if (this._delegation.running && this._delegationKey === key) return;
    this._delegationKey = key;
    this._delegation.start(taskIds);
  }

  /** @param {Record<string, object>} tasks */
  _updateDelegationCards(tasks) {
    let board = this._delegationBoard;
    if (!board) return;
    for (let [taskId, task] of Object.entries(tasks)) {
      let item = /** @type {any} */ (task);
      this._getTranscript()?.updateStatusCard?.(taskId, {
        status: item.status || 'running',
        startedAt: item.startedAt,
        updatedAt: item.updatedAt,
        linkId: item.chatId || '',
        title: item.chatName || '',
      }, { board: board.boardEl });
    }
  }

  // The board's cards show the final states; the stored message stops claiming a stream.
  _finishDelegationBoard() {
    let boardKey = this._delegationBoard?.key;
    if (!boardKey) return;
    this._setMessagesWithoutRender((this.$.messages || []).map((msg) => {
      if (msg?.role !== 'board' || !msg.streaming || msg.taskIds?.join(',') !== boardKey) return msg;
      return {
        ...msg,
        streaming: false,
      };
    }));
  }
}

AgentChat.template = template;
AgentChat.rootStyles = css;
AgentChat.reg('pg-agent-chat');
