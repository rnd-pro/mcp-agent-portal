import { Symbiote } from '@symbiotejs/symbiote';
import { mcpCall } from '../../common/mcp-call.js';
import { tPortal } from '../../common/localization.js';
import { taskDisplayStatus } from '../../../src/iso/workflow-card-facts.js';
import template from './PeerReview.tpl.js';
import { sharedUiStyles as css } from 'symbiote-ui/ui/helpers';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/layout';
import 'symbiote-ui/ui/list';
import 'symbiote-ui/ui/surface';
import localCss from './PeerReview.css.js';

const BANNER_ICONS = {
  running: 'sync',
  success: 'check_circle',
  error: 'error',
};

export class PeerReview extends Symbiote {
  init$ = {
    taskId: null,
    status: null,
    consultDisabled: false,
    consultIcon: 'psychology',
    consultIconClass: 'material-symbols-outlined',
    consultLabel: tPortal('peerReview.request'),
    bannerHidden: true,
    bannerVariant: 'info',
    bannerIcon: 'info',
    bannerMessage: '',
    bannerHasRetry: false,
    showEmptyFeedback: true,
    hasFeedback: false,
    verdictClass: 'info',
    verdictLabel: '',
    resultText: '',
  };

  _bannerRetry = null;

  initCallback() {
    this.ref.refreshBtn.onclick = () => this.pollStatus();
  }

  destroyCallback() {
    if (this._pollTimer) clearInterval(this._pollTimer);
  }

  async onConsult() {
    let context = this._textValue('#pr-context');
    let proposal = this._textValue('#pr-proposal');
    let history = this._textValue('#pr-history');

    if (!proposal) return alert(tPortal('peerReview.proposalRequired'));

    this.set$({
      consultDisabled: true,
      consultIcon: 'sync',
      consultIconClass: 'material-symbols-outlined pr-spin',
      consultLabel: tPortal('peerReview.initiating'),
    });

    try {
      let resultText = await mcpCall('agent-pool', 'consult_peer', {
        context,
        proposal,
        previous_rounds: history || undefined,
      });

      if (typeof resultText === 'object') resultText = JSON.stringify(resultText);
      let match = resultText.match(/Task ID\*\*: `([a-f0-9-]+)`/);
      if (match && match[1]) {
        this.set$({
          taskId: match[1],
          status: null,
          showEmptyFeedback: false,
          hasFeedback: false,
          verdictLabel: '',
          resultText: '',
        });
        this.startPolling();
      } else {
        alert(tPortal('peerReview.taskIdMissing'));
      }
    } catch (err) {
      alert(tPortal('peerReview.startFailed', { message: err.message }));
    } finally {
      this.set$({
        consultDisabled: false,
        consultIcon: 'psychology',
        consultIconClass: 'material-symbols-outlined',
        consultLabel: tPortal('peerReview.request'),
      });
    }
  }

  onBannerRetry() {
    this._bannerRetry?.();
  }

  startPolling() {
    if (this._pollTimer) clearInterval(this._pollTimer);
    this.pollStatus();
    // Polls until the task settles; a failed poll keeps polling, so a first failure does not stop it for good.
    this._pollTimer = setInterval(() => {
      if (this.isConnected && (this.$.status === null || this.$.status === 'running')) {
        this.pollStatus();
      }
    }, 3000);
  }

  async pollStatus() {
    if (!this.$.taskId) return;

    try {
      let tasks = await mcpCall('agent-pool', 'list_tasks', { json: true });
      if (typeof tasks === 'string') {
        try { tasks = JSON.parse(tasks); } catch { tasks = []; }
      }
      if (!Array.isArray(tasks) && Array.isArray(tasks?.tasks)) {
        tasks = tasks.tasks;
      }
      if (!Array.isArray(tasks)) tasks = [];

      let task = tasks.find(t => t.id === this.$.taskId);
      if (!task) {
        this.updateBanner('error', tPortal('text.taskNotFound'));
        return;
      }

      let status = taskDisplayStatus(task);
      this.$.status = status;

      if (status === 'running') {
        this.updateBanner('running', tPortal('text.peerReviewRunning'));
      } else if (status === 'done') {
        this.updateBanner('success', tPortal('text.reviewComplete'));
        this.renderResult(task);
      } else if (status === 'error') {
        this.updateBanner('error', tPortal('text.taskFailed', { message: task.error }));
      } else {
        this.updateBanner('error', tPortal('text.taskStatus', { status }));
      }
    } catch (err) {
      this.updateBanner('error', tPortal('peerReview.statusFailed', { message: err.message }), {
        retry: () => this.pollStatus(),
      });
    }
  }

  /**
   * @param {string} type
   * @param {string} message
   * @param {{ retry?: () => void }} [options] adds a Retry button
   */
  updateBanner(type, message, { retry } = {}) {
    // The same state again (a poll that fails or runs on) is not announced again.
    if (!this.$.bannerHidden && this.$.bannerVariant === type && this._bannerMessage === message) return;
    this._bannerMessage = message;
    this._bannerRetry = retry || null;
    this.set$({
      bannerHidden: false,
      bannerVariant: type,
      bannerIcon: BANNER_ICONS[type] || 'info',
      bannerMessage: message,
      bannerHasRetry: Boolean(retry),
    });
  }

  async renderResult(task) {
    if (this._pollTimer) clearInterval(this._pollTimer);

    let resultText;
    try {
      resultText = await mcpCall('agent-pool', 'get_task_result', { task_id: this.$.taskId });
    } catch (err) {
      this.updateBanner('error', tPortal('peerReview.resultFailed', { message: err.message }), {
        retry: () => this.renderResult(task),
      });
      return;
    }
    let text = typeof resultText === 'string' ? resultText : JSON.stringify(resultText, null, 2);

    let verdictClass = 'info';
    if (text.includes('AGREE')) verdictClass = 'success';
    else if (text.includes('DISAGREE')) verdictClass = 'error';
    else if (text.includes('SUGGEST_CHANGES')) verdictClass = 'warning';

    let verdictText = text.match(/Verdict:\s*([A-Z_]+)/i)?.[1] || 'UNKNOWN';

    this.set$({
      showEmptyFeedback: false,
      hasFeedback: true,
      verdictClass,
      verdictLabel: tPortal('peerReview.verdict', { verdict: verdictText }),
      resultText: text,
    });
  }

  /**
   * @param {string} selector
   */
  _textValue(selector) {
    return /** @type {HTMLTextAreaElement} */ (this.querySelector(selector)).value;
  }
}

PeerReview.template = template;
PeerReview.rootStyles = css + localCss;
PeerReview.reg('pg-peer-review');

export default PeerReview;
