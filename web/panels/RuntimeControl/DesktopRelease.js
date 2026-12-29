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
  stageDesktopCandidate,
  stageDevelopment,
  startDesktopHandover,
} from '../../services/runtime-continuity.js';
import { notifyDesktopUpdateChanged, onDesktopUpdateChanged } from '../../services/desktop-update-events.js';
import './desktop-release-locales.js';
import css from './RuntimeControl.css.js';

function displayRelease(candidate) {
  let unknown = tPortal('desktopRelease.unknownValue');
  return {
    version: displayVersion(candidate.version, unknown),
    commit: displayCommit(candidate.commit, unknown),
  };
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
  _managed = false;
  _pending = false;
  _started = false;
  _deferring = false;
  _offChanged = null;

  renderCallback() {
    this._offChanged = onDesktopUpdateChanged(() => this.loadStatus());
    this.loadStatus();
  }

  destroyCallback() {
    this._offChanged?.();
    this._offChanged = null;
  }

  async loadStatus() {
    try {
      let info = await fetchDesktopUpdateStatus();
      this._managed = Boolean(info.managed);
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
      if (!info.managed) {
        warnings.push(tPortal(info.unmanagedReason === 'unsupported_platform'
          ? 'desktopRelease.unsupportedPlatform'
          : 'desktopRelease.unmanagedHint'));
      }
      if (!info.trusted) warnings.push(tPortal('desktopRelease.trustMissing'));
      if (info.error === 'rate_limited') warnings.push(tPortal('desktopRelease.rateLimited'));
      else if (info.error === 'check_failed') warnings.push(tPortal('desktopRelease.checkError'));

      /** @type {Record<string, string>} */
      let updates = {
        runtimeInfo: parts.join(' · '),
        runtimeWarning: warnings.join(' '),
      };
      if (!this.$.busy && !this._candidate && !this._preview && !this._pending && !this._started) {
        this._offer = info.offer ?? null;
        if (this._offer) {
          updates.notes = this._offer.notes || '';
          updates.status = tPortal('desktopRelease.available', displayRelease(this._offer));
        }
      }
      this.set$(updates);
      this.updateControls();
    } catch {
      // Status read is best-effort; manual actions still report concrete errors.
    }
  }

  updateControls() {
    let available = !this.$.busy && !this._pending && !this._started && !this._deferring;
    this.set$({
      canStage: available,
      canPrepare: available && !!this._offer && !this._preview && this._candidate?.digest !== this._offer.digest,
      canPreview: available && !!this._candidate && !this._preview && this._managed,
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
      this.$.error = error instanceof DevelopmentRequestError
        ? tPortal(error.message === 'discover' ? 'desktopRelease.checkFailed' : 'desktopRelease.downloadFailed')
        : error.message;
      this._retry = retry;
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
    return this.perform(async () => {
      this.clearPreview();
      this._candidate = null;
      this.$.status = tPortal(this._managed ? 'desktopRelease.preparing' : 'desktopRelease.downloading');
      let { candidate } = await stageDevelopment(offer);
      this._candidate = candidate;
      this.set$({
        stagedText: tPortal('desktopRelease.staged', displayRelease(candidate)),
        notes: candidate.notes,
      });
      if (!this._managed) {
        this.$.status = tPortal('desktopRelease.stagedOnly');
        return;
      }
      let result = await planDesktopHandover({ digest: candidate.digest });
      this._candidate = result.candidate;
      this._preview = result;
      this._commandId = globalThis.crypto.randomUUID();
      this.set$({
        previewText: tPortal(result.plan.snapshotId ? 'desktopRelease.readySnapshot' : 'desktopRelease.ready', {
          generation: result.plan.generation,
          snapshot: result.plan.snapshotId || '-',
        }),
        status: tPortal('desktopRelease.stagedOnly'),
      });
    });
  }

  /** @param {import('../../services/runtime-continuity.js').DesktopCandidate|null} [offer] */
  stage(offer = null) {
    if (!this.$.canStage) return;
    let source = this.ref.source.value.trim();
    return this.perform(async () => {
      this.resetSelection();
      if (offer) this.$.status = tPortal('desktopRelease.downloading');
      let { candidate } = offer ? await stageDevelopment(offer) : await stageDesktopCandidate({ source });
      this._candidate = candidate;
      this.set$({
        stagedText: tPortal('desktopRelease.staged', displayRelease(candidate)),
        notes: candidate.notes,
        status: tPortal('desktopRelease.stagedOnly'),
      });
    });
  }

  preview() {
    if (!this.$.canPreview) return;
    return this.perform(async () => {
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
      });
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
    this._started = true;
    this.clearPreview();
    this.$.status = tPortal('desktopRelease.started', { id: result.id });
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
      if (result.reason) this.$.error = result.reason;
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
