import { Symbiote, html } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/layout';
import { tPortal } from '../../common/localization.js';
import { summaryCardData } from './RuntimeCards.js';

const KEPT_VARIANT = 'waiting';

/**
 * @param {number|null} bytes
 * @returns {string}
 */
export function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '-';
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${Math.round(bytes / 1024)} KB`;
}

async function post(path, body) {
  let res = await fetch(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
  });
  return { ok: res.ok, body: await res.json().catch(() => ({})) };
}

/**
 * Renders the Workspaces section of Runtime Control: usage, then one card per registered workspace with
 * its protection verdict and the pin, quarantine and restore actions. The server decides; the view only
 * shows the verdict and sends the action.
 */
export class WorkspacesView extends Symbiote {
  init$ = {
    summaryCards: [],
    items: [],
    dryRunResult: '',
    hideDryRunResult: true,
    emptyText: '',
    hideEmpty: true,
    onDryRun: () => this._dryRun(),
  };

  _onWorkspaceAction = (event) => {
    let detail = event.detail;
    if (!detail?.path || !detail?.body) return;
    this._act(detail.path, detail.body);
  };

  initCallback() {
    this.addEventListener('workspace-action', this._onWorkspaceAction);
  }

  destroyCallback() {
    this.removeEventListener('workspace-action', this._onWorkspaceAction);
  }

  /**
   * @param {any} inventory
   * @param {string} [error]
   */
  renderInventory(inventory, error = '') {
    if (!inventory) {
      this.$.summaryCards = [];
      this.$.items = [];
      this.$.emptyText = tPortal('workspaces.unavailable', { error });
      this.$.hideEmpty = false;
      return;
    }
    let { usage, items } = inventory;
    this.$.summaryCards = [
      summaryCardData(tPortal('workspaces.used'), formatBytes(usage.usedBytes), tPortal('workspaces.count', { count: items.length })),
      summaryCardData(tPortal('workspaces.reclaimable'), formatBytes(usage.reclaimableBytes)),
      summaryCardData(
        tPortal('workspaces.limit'),
        usage.diskLimitBytes ? formatBytes(usage.diskLimitBytes) : tPortal('workspaces.noLimit'),
        usage.overLimit ? tPortal('workspaces.overLimit') : '',
        { variant: usage.overLimit ? 'warning' : '' },
      ),
      ...(usage.conversations?.count ? [summaryCardData(
        tPortal('workspaces.conversations'),
        `${formatBytes(usage.conversations.bytes)} / ${formatBytes(usage.conversations.packedBytes)}`,
        tPortal('workspaces.conversationsCount', { count: usage.conversations.count }),
      )] : []),
    ];
    if (!items.length) {
      this.$.items = [];
      this.$.emptyText = tPortal('workspaces.empty');
      this.$.hideEmpty = false;
      return;
    }
    this.$.emptyText = '';
    this.$.hideEmpty = true;
    this.$.items = items.map(item => this._cardData(item));
  }

  _statusOf(item) {
    if (item.quarantine) return tPortal('workspaces.quarantinedUntil', { time: new Date(item.quarantine.retainUntil).toLocaleDateString() });
    if (item.decision === 'quarantine') return tPortal('workspaces.eligible');
    return tPortal('workspaces.keptBecause', { reason: tPortal(`workspaces.reason.${item.reason}`) });
  }

  _changesOf(item) {
    if (item.dirtyEntries === null) return tPortal('workspaces.changesUnknown');
    return tPortal('workspaces.changesValue', {
      dirty: item.dirtyEntries,
      untracked: item.untrackedEntries,
      commits: item.uniqueCommits ?? '-',
    });
  }

  _cardData(item) {
    let fields = [
      { label: tPortal('workspaces.owner'), value: item.owner || '-' },
      { label: tPortal('workspaces.task'), value: item.taskId || '-' },
      { label: tPortal('workspaces.status'), value: item.status || '-' },
      { label: tPortal('workspaces.size'), value: formatBytes(item.bytes) },
      { label: tPortal('workspaces.changes'), value: this._changesOf(item) },
      { label: tPortal('workspaces.dependents'), value: String(item.dependents) },
    ];
    if (item.uncertainty.length) {
      fields.push({
        label: tPortal('workspaces.uncertainty'),
        value: item.uncertainty.map(code => tPortal(`workspaces.uncertainty.${code}`)).join(', '),
      });
    }
    let note = item.path || '';
    let isQuarantined = Boolean(item.quarantine);
    return {
      title: item.id,
      status: this._statusOf(item),
      variant: item.decision === 'keep' ? KEPT_VARIANT : '',
      fields,
      note,
      hideNote: !note,
      pinLabel: tPortal(item.pinned ? 'workspaces.unpin' : 'workspaces.pin'),
      pinDisabled: isQuarantined,
      pinPath: '/api/workspaces/pin',
      pinBody: { id: item.id, pinned: !item.pinned },
      actionLabel: tPortal(isQuarantined ? 'workspaces.restore' : 'workspaces.quarantine'),
      actionDisabled: isQuarantined ? false : item.decision !== 'quarantine',
      actionPath: isQuarantined ? '/api/workspaces/restore' : '/api/workspaces/quarantine',
      actionBody: { id: item.id },
    };
  }

  async _act(path, body) {
    let result = await post(path, body);
    let message = result.ok ? '' : tPortal('workspaces.actionFailed', { error: result.body.error ?? '' });
    this.$.dryRunResult = message;
    this.$.hideDryRunResult = !message;
    this.dispatchEvent(new CustomEvent('workspaces-changed', { bubbles: true }));
  }

  async _dryRun() {
    let res = await fetch('/api/workspaces/dry-run');
    let plan = await res.json();
    let message = res.ok
      ? tPortal('workspaces.dryRunResult', {
        quarantine: plan.wouldQuarantine.length,
        keep: plan.wouldKeep.length,
        purge: plan.wouldPurge.length,
      })
      : tPortal('workspaces.actionFailed', { error: plan.error ?? '' });
    this.$.dryRunResult = message;
    this.$.hideDryRunResult = !message;
  }
}

WorkspacesView.template = html`
<section class="rtc-host">
  <sn-section-header heading="${tPortal('workspaces.title')}" process-inner-html="false">
    <sn-button slot="actions" process-inner-html="false" ${{ onclick: 'onDryRun' }}>${tPortal('workspaces.dryRun')}</sn-button>
  </sn-section-header>
  <div class="rtc-summary" ${{ itemize: 'summaryCards', 'item-tag': 'rc-summary-card' }}></div>
  <div class="rtc-summary-note" ${{ textContent: 'dryRunResult', '@hidden': 'hideDryRunResult' }}></div>
  <sn-empty-state class="rtc-host-empty" ${{ textContent: 'emptyText', '@hidden': 'hideEmpty' }}></sn-empty-state>
  <div class="rtc-instance-list" ${{ itemize: 'items', 'item-tag': 'rc-workspace-card' }}></div>
</section>
`;

WorkspacesView.reg('rc-workspaces-view');
