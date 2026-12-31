import { Symbiote, html } from '@symbiotejs/symbiote';
import { sharedUiStyles as cssShared } from 'symbiote-ui/ui/helpers';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/surface';

import { tPortal } from '../../common/localization.js';
import {
  deferDesktopHandover,
  DevelopmentRequestError,
  discoverDevelopment,
  displayVersion,
  fetchDesktopUpdateStatus,
  formatHandoverContext,
  planDesktopHandover,
  readDesktopCommand,
  displayCommit,
  errorKey,
  outcomeKey,
  stageDesktopCandidate,
  stageDevelopment,
  startDesktopHandover,
  startedOutcome,
} from '../../services/runtime-continuity.js';
import { notifyDesktopUpdateChanged, onDesktopUpdateChanged } from '../../services/desktop-update-events.js';
import { stateSync } from '../../state-sync.js';
import './desktop-release-locales.js';
import css from './RuntimeControl.css.js';

function displayRelease(candidate) {
  let unknown = tPortal('desktopRelease.unknownValue');
  return {
    version: displayVersion(candidate.version, unknown),
    commit: displayCommit(candidate.commit, unknown),
  };
}

const STARTED_POLL_MS = 3000;

/** @param {string|null|undefined} reason */
function unmanagedKey(reason) {
  return reason === 'unsupported_platform' ? 'desktopRelease.unsupportedPlatform' : 'desktopRelease.unmanagedHint';
}

export class DesktopRelease extends Symbiote {
  init$ = {
    busy: false,
    runtimeInfo: '',
    runtimeWarning: '',
    stagedText: '',
    notes: '',
    previewText: '',
    status: '',
    error: '',
    canStage: true,
    canPrepare: false,
    canPreview: false,
    canInstall: false,
    canDefer: false,
    hasRetry: false,
    retryText: '',
    onDiscover: () => this.discover(),
    onPrepare: () => this._offer && this.prepare(this._offer),
    onStage: () => this.stage(),
    onPreview: () => this.preview(),
    onInstall: () => this.install(),
    onDefer: () => this.defer(),
    onRetry: () => this.retry(),
  };

  /** @type {import('../../services/runtime-continuity.js').DesktopCandidate|null} */
  _offer = null;
  _candidate = null;
  _preview = null;
  _commandId = '';
  _retry = null;
  _statusError = '';
  /** @type {(() => Promise<void>)|null} */
  _statusRetry = null;
  /** `null` while the status is unknown: such an app is neither managed nor unmanaged. */
  _managed = null;
  _unavailable = '';
  _pending = false;
  /** Handover id of the command this panel started; empty when none is open. */
  _startedId = '';
  _deferring = false;
  _offChanged = null;
  _offStatus = null;
  /** @type {ReturnType<typeof setInterval>|null} */
  _watch = null;
  _statusSeq = 0;

  renderCallback() {
    this._offChanged = onDesktopUpdateChanged(() => this.loadStatus());
    let initial = true;
    this._offStatus = stateSync.onStatus(status => {
      if (status === 'open' && !initial) this.loadStatus();
    });
    initial = false;
    this.loadStatus();
  }

  destroyCallback() {
    this._offChanged?.();
    this._offChanged = null;
    this._offStatus?.();
    this._offStatus = null;
    this.stopWatch();
  }

  startWatch() {
    this.stopWatch();
    this._watch = setInterval(() => this.loadStatus(), STARTED_POLL_MS);
  }

  stopWatch() {
    if (this._watch) clearInterval(this._watch);
    this._watch = null;
  }

  /** @param {{throwOnError?: boolean}} [options] */
  async loadStatus({ throwOnError = false } = {}) {
    let seq = ++this._statusSeq;
    try {
      let info = await fetchDesktopUpdateStatus();
      if (seq !== this._statusSeq) return;
      this._managed = Boolean(info.managed);
      this._unavailable = info.managed ? '' : tPortal(unmanagedKey(info.unmanagedReason));
      let parts = [];
      let unknown = tPortal('desktopRelease.unknownValue');
      if (info.identity) {
        parts.push(tPortal('desktopRelease.currentBuild', {
          version: displayVersion(info.identity.version, unknown),
          commit: displayCommit(info.identity.commit, unknown),
        }));
        let agentPool = info.identity.agentPool;
        parts.push(agentPool?.source === 'configured'
          ? tPortal('desktopRelease.currentAgentPoolConfigured')
          : tPortal('desktopRelease.currentAgentPool', {
            version: displayVersion(agentPool?.version, unknown),
            commit: displayCommit(agentPool?.commit, unknown),
          }));
      }
      let handoverNote = formatHandoverContext(info.handover, info.identity, tPortal);
      if (handoverNote) parts.push(handoverNote);
      parts.push(tPortal(info.managed ? 'desktopRelease.managedMode' : 'desktopRelease.unmanagedMode'));
      parts.push(info.checkedAt
        ? tPortal('desktopRelease.lastChecked', { time: new Date(info.checkedAt).toLocaleTimeString() })
        : tPortal('desktopRelease.neverChecked'));

      let warnings = [];
      if (!info.managed) warnings.push(this._unavailable);
      if (!info.trusted) warnings.push(tPortal('desktopRelease.trustMissing'));
      if (info.error === 'rate_limited') warnings.push(tPortal('desktopRelease.rateLimited'));
      else if (info.error === 'check_failed') warnings.push(tPortal('desktopRelease.checkError'));

      /** @type {Record<string, string>} */
      let updates = {
        runtimeInfo: parts.join(' · '),
        runtimeWarning: warnings.join(' '),
      };
      let outcome = startedOutcome(info.handover, this._startedId);
      if (outcome) {
        this.stopWatch();
        this._startedId = '';
        this._candidate = null;
        this.clearPreview();
      }
      if (!this.$.busy && !this._candidate && !this._preview && !this._pending && !this._startedId) {
        this._offer = info.offer ?? null;
        if (this._offer) {
          updates.notes = this._offer.notes || '';
          updates.status = tPortal('desktopRelease.available', displayRelease(this._offer));
        }
      }
      if (outcome) {
        updates.status = tPortal(outcomeKey(outcome), {
          version: displayVersion(info.identity?.version, tPortal('desktopRelease.unknownValue')),
        });
      }
      if (this._statusError) {
        if (this.$.error === this._statusError) updates.error = '';
        this._statusError = '';
        if (this._retry && this._retry === this._statusRetry) this._retry = null;
        this._statusRetry = null;
      }
      this.set$(updates);
      this.updateControls();
    } catch (error) {
      if (seq !== this._statusSeq) return;
      this._managed = this._startedId ? this._managed : null;
      if (!this._startedId) this._unavailable = '';
      let message = tPortal('desktopRelease.statusFailed', { message: error.message });
      if (throwOnError) throw new Error(message);
      if (this._startedId) {
        this.updateControls();
        return;
      }
      this._statusError = message;
      if (!this._retry) {
        this._statusRetry = () => this.loadStatus();
        this._retry = this._statusRetry;
      }
      this.set$({ error: message });
      this.updateControls();
    }
  }

  /**
   * Reads the status for this decision alone, so a superseded display read cannot leave `_managed` stale.
   * A failed read throws and is shown with Retry; an unmanaged app returns false with its reason.
   * @returns {Promise<boolean>}
   */
  async requireManaged() {
    let info;
    try {
      info = await fetchDesktopUpdateStatus();
    } catch (error) {
      throw new Error(tPortal('desktopRelease.statusFailed', { message: error.message }));
    }
    this._managed = Boolean(info.managed);
    this._unavailable = info.managed ? '' : tPortal(unmanagedKey(info.unmanagedReason));
    this.updateControls();
    if (this._managed) return true;
    this.set$({ error: this._unavailable });
    return false;
  }

  updateControls() {
    let available = !this.$.busy && !this._pending && !this._startedId && !this._deferring;
    this.set$({
      canStage: available,
      canPrepare: available && this._managed === true && !!this._offer && !this._preview
        && this._candidate?.digest !== this._offer.digest,
      canPreview: available && !!this._candidate && !this._preview && this._managed === true,
      canInstall: available && !!this._preview,
      canDefer: available && !!this._preview,
      hasRetry: !!this._retry && !this.$.busy,
      retryText: tPortal(this._pending ? 'desktopRelease.check' : 'desktopRelease.retry'),
    });
  }

  async perform(operation, retry = operation) {
    if (this.$.busy) return;
    this.set$({ busy: true, error: '', status: '' });
    this._retry = null;
    this.updateControls();
    try {
      await operation();
    } catch (error) {
      this.$.status = '';
      let coded = errorKey(error?.code);
      this.$.error = coded
        ? tPortal(coded)
        : error instanceof DevelopmentRequestError
          ? tPortal(error.message === 'discover' ? 'desktopRelease.checkFailed' : 'desktopRelease.downloadFailed')
          : error.message;
      if (coded) {
        this._pending = false;
        this._deferring = false;
        this.clearPreview();
      } else {
        this._retry = retry;
      }
    } finally {
      this.$.busy = false;
      this.updateControls();
    }
  }

  clearPreview() {
    this._preview = null;
    this._commandId = '';
    this.$.previewText = '';
  }

  resetSelection() {
    this._candidate = null;
    this._offer = null;
    this.clearPreview();
    this.set$({ stagedText: '', notes: '' });
  }

  discover() {
    if (!this.$.canStage) return;
    return this.perform(async () => {
      this.resetSelection();
      this.$.status = tPortal('desktopRelease.checking');
      let { candidate } = await discoverDevelopment();
      this._offer = candidate;
      this.set$({
        notes: candidate?.notes || '',
        status: candidate ? tPortal('desktopRelease.available', displayRelease(candidate)) : tPortal('desktopRelease.none'),
      });
      notifyDesktopUpdateChanged();
    });
  }

  /**
   * Download, verify signature/bundle, and automatically prepare the installation preview for explicit confirmation.
   * @param {import('../../services/runtime-continuity.js').DesktopCandidate} offer
   */
  prepare(offer) {
    if (!this.$.canPrepare || !offer) return;
    return this.runPrepare(offer);
  }

  /**
   * Download and verify the offer, then plan the installation. A retry after a failed plan reuses the verified candidate.
   * @param {import('../../services/runtime-continuity.js').DesktopCandidate} offer
   */
  runPrepare(offer) {
    let operation = async () => {
      if (!await this.requireManaged()) return;
      this.clearPreview();
      this._candidate = null;
      this.$.status = tPortal('desktopRelease.preparing');
      let { candidate } = await stageDevelopment(offer);
      this.setCandidate(candidate);
      await this.planCandidate();
    };
    return this.perform(operation, () => this._candidate ? this.planCandidate() : operation());
  }

  /** @param {import('../../services/runtime-continuity.js').DesktopCandidate|null} [offer] */
  stage(offer = null) {
    if (!this.$.canStage) return;
    let source = this.ref.source.value.trim();
    let operation = async () => {
      if (!await this.requireManaged()) return;
      this.resetSelection();
      if (offer) this.$.status = tPortal('desktopRelease.downloading');
      let { candidate } = offer ? await stageDevelopment(offer) : await stageDesktopCandidate({ source });
      this.setCandidate(candidate);
      await this.planCandidate();
    };
    return this.perform(operation, () => this._candidate ? this.planCandidate() : operation());
  }

  preview() {
    if (!this.$.canPreview) return;
    return this.perform(() => this.planCandidate(), () => this.planCandidate());
  }

  /** @param {import('../../services/runtime-continuity.js').DesktopCandidate} candidate */
  setCandidate(candidate) {
    this._candidate = candidate;
    this.set$({
      stagedText: tPortal('desktopRelease.staged', displayRelease(candidate)),
      notes: candidate.notes || '',
    });
  }

  async planCandidate() {
    this.clearPreview();
    let result = await planDesktopHandover({ digest: this._candidate.digest });
    this._candidate = result.candidate;
    this._preview = result;
    this._commandId = globalThis.crypto.randomUUID();
    this.set$({
      previewText: tPortal(result.plan.snapshotId ? 'desktopRelease.readySnapshot' : 'desktopRelease.ready', {
        generation: result.plan.generation,
        snapshot: result.plan.snapshotId || '-',
      }),
      status: tPortal('desktopRelease.readyToInstall'),
    });
  }

  install() {
    if (!this.$.canInstall || !this._preview) return;
    return this.perform(async () => {
      let { digest, commit, version } = this._candidate;
      this._pending = true;
      let result = await startDesktopHandover({
        digest, commit, version,
        previewId: this._preview.previewId,
        snapshotId: this._preview.plan.snapshotId,
        commandId: this._commandId,
      });
      this.confirmStarted(result);
    }, () => this.checkCommand());
  }

  confirmStarted(result) {
    if (!result.ok || !result.id) throw new Error(tPortal('desktopRelease.unconfirmed'));
    this._pending = false;
    this._startedId = result.id;
    this.clearPreview();
    this.$.status = tPortal('desktopRelease.started', { id: result.id });
    this.startWatch();
    notifyDesktopUpdateChanged();
  }

  async checkCommand() {
    let result = await readDesktopCommand({
      previewId: this._preview.previewId,
      commandId: this._commandId,
    });
    if (result.state) {
      this._pending = false;
      this.clearPreview();
      let messages = {
        not_started: 'desktopRelease.notStarted',
        failed: 'desktopRelease.failed',
        unknown: 'desktopRelease.unknown',
      };
      this.$.status = tPortal(messages[result.state] || 'desktopRelease.unknown');
      let coded = errorKey(result.code);
      if (coded) this.$.error = tPortal(coded);
      else if (result.reason) this.$.error = result.reason;
      return;
    }
    this.confirmStarted(result);
  }

  defer() {
    if (!this.$.canDefer || !this._preview) return;
    let operation = async () => {
      await deferDesktopHandover({ previewId: this._preview.previewId });
      this._deferring = false;
      this.clearPreview();
      this.$.status = tPortal('desktopRelease.deferred');
      notifyDesktopUpdateChanged();
    };
    this._deferring = true;
    return this.perform(operation);
  }

  retry() {
    if (this._retry) return this.perform(this._retry);
  }
}

DesktopRelease.template = html`
<sn-section-header heading="${tPortal('desktopRelease.title')}"></sn-section-header>
<sn-card process-inner-html="false" class="rtc-instance">
  <div class="rtc-summary-note" ${{ textContent: 'runtimeInfo', '@hidden': '!runtimeInfo' }}></div>
  <sn-banner variant="warning" process-inner-html="false"
    ${{ textContent: 'runtimeWarning', '@hidden': '!runtimeWarning' }}></sn-banner>
  <div class="rtc-actions">
    <sn-button ${{ onclick: 'onDiscover', '@disabled': '!canStage' }}>
      ${tPortal('desktopRelease.discover')}
    </sn-button>
    <sn-button variant="primary" ${{ onclick: 'onPrepare', '@hidden': '!canPrepare' }}>
      ${tPortal('desktopRelease.prepare')}
    </sn-button>
  </div>
  <label>${tPortal('desktopRelease.source')}
    <input ref="source" type="text" autocomplete="off" ${{ '@disabled': '!canStage' }}>
  </label>
  <div class="rtc-actions">
    <sn-button ${{ onclick: 'onStage', '@disabled': '!canStage' }}>${tPortal('desktopRelease.stage')}</sn-button>
  </div>
  <div class="rtc-instance-name" ${{ textContent: 'stagedText', '@hidden': '!stagedText' }}></div>
  <pre class="rtc-summary-note" ${{ textContent: 'notes', '@hidden': '!notes' }}></pre>
  <div class="rtc-summary-note" ${{ textContent: 'previewText', '@hidden': '!previewText' }}></div>
  <div class="rtc-summary-note" ${{ textContent: 'status', '@hidden': '!status' }}></div>
  <sn-banner variant="error" process-inner-html="false"
    ${{ textContent: 'error', '@hidden': '!error' }}></sn-banner>
  <div class="rtc-actions">
    <sn-button ${{ onclick: 'onPreview', '@disabled': '!canPreview' }}>
      ${tPortal('desktopRelease.preview')}
    </sn-button>
    <sn-button variant="primary" ${{ onclick: 'onInstall', '@disabled': '!canInstall' }}>
      ${tPortal('desktopRelease.install')}
    </sn-button>
    <sn-button ${{ onclick: 'onDefer', '@disabled': '!canDefer' }}>${tPortal('desktopRelease.defer')}</sn-button>
    <sn-button ${{ onclick: 'onRetry', textContent: 'retryText', '@hidden': '!hasRetry' }}></sn-button>
  </div>
</sn-card>
`;

DesktopRelease.rootStyles = cssShared + css;
DesktopRelease.reg('rc-desktop-release');
