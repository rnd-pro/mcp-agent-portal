import { Symbiote, html } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/surface';

/**
 * @param {string} label
 * @param {string} value
 * @param {string} [note]
 * @param {{variant?: string}} [options]
 * @returns {{label: string, value: string, note: string, variant: string, hideNote: boolean}}
 */
export function summaryCardData(label, value, note = '', options = {}) {
  return {
    label,
    value,
    note,
    variant: options.variant || '',
    hideNote: !note,
  };
}

/**
 * @param {string} title
 * @param {string} status
 * @param {Array<{label: string, value: string}>} fields
 * @param {{variant?: string, note?: string}} [options]
 * @returns {{title: string, status: string, fields: Array<{label: string, value: string}>, variant: string, note: string, hideNote: boolean}}
 */
export function detailCardData(title, status, fields, options = {}) {
  let note = options.note || '';
  return {
    title,
    status,
    fields,
    variant: options.variant || '',
    note,
    hideNote: !note,
  };
}

export class SummaryCard extends Symbiote {
  init$ = {
    label: '',
    value: '',
    note: '',
    variant: '',
    hideNote: true,
  };
}

SummaryCard.template = html`
<sn-card process-inner-html="false" class="rtc-summary-card" ${{ '@data-variant': 'variant' }}>
  <sn-metric process-inner-html="false" variant="stacked">
    <span slot="label" ${{ textContent: 'label' }}></span>
    <span slot="value" class="rtc-value" ${{ textContent: 'value', title: 'value' }}></span>
  </sn-metric>
  <div class="rtc-summary-note" ${{ textContent: 'note', '@hidden': 'hideNote' }}></div>
</sn-card>
`;

SummaryCard.reg('rc-summary-card');

export class MetricField extends Symbiote {
  init$ = {
    label: '',
    value: '',
  };
}

MetricField.template = html`
<sn-metric process-inner-html="false" variant="stacked">
  <span slot="label" ${{ textContent: 'label' }}></span>
  <span slot="value" class="rtc-value" ${{ textContent: 'value', title: 'value' }}></span>
</sn-metric>
`;

MetricField.reg('rc-metric-field');

export class DetailCard extends Symbiote {
  init$ = {
    title: '',
    status: '',
    variant: '',
    fields: [],
    note: '',
    hideNote: true,
  };
}

DetailCard.template = html`
<sn-card process-inner-html="false" class="rtc-instance">
  <div class="rtc-instance-head">
    <div class="rtc-instance-name" ${{ textContent: 'title', title: 'title' }}></div>
    <div class="rtc-status" ${{ '@data-variant': 'variant' }}>
      <span class="rtc-status-dot"></span>
      <span ${{ textContent: 'status' }}></span>
    </div>
  </div>
  <div class="rtc-metrics" ${{ itemize: 'fields', 'item-tag': 'rc-metric-field' }}></div>
  <div class="rtc-summary-note" ${{ textContent: 'note', '@hidden': 'hideNote' }}></div>
</sn-card>
`;

DetailCard.reg('rc-detail-card');

export class WorkspaceCard extends Symbiote {
  init$ = {
    title: '',
    status: '',
    variant: '',
    fields: [],
    note: '',
    hideNote: true,
    pinLabel: '',
    pinDisabled: false,
    pinPath: '/api/workspaces/pin',
    pinBody: null,
    actionLabel: '',
    actionDisabled: false,
    actionPath: '',
    actionBody: null,
    onPin: () => {
      if (this.$.pinDisabled || !this.$.pinBody) return;
      this.dispatchEvent(new CustomEvent('workspace-action', {
        bubbles: true,
        detail: { path: this.$.pinPath, body: this.$.pinBody },
      }));
    },
    onAction: () => {
      if (this.$.actionDisabled || !this.$.actionPath || !this.$.actionBody) return;
      this.dispatchEvent(new CustomEvent('workspace-action', {
        bubbles: true,
        detail: { path: this.$.actionPath, body: this.$.actionBody },
      }));
    },
  };
}

WorkspaceCard.template = html`
<sn-card process-inner-html="false" class="rtc-instance">
  <div class="rtc-instance-head">
    <div class="rtc-instance-name" ${{ textContent: 'title', title: 'title' }}></div>
    <div class="rtc-status" ${{ '@data-variant': 'variant' }}>
      <span class="rtc-status-dot"></span>
      <span ${{ textContent: 'status' }}></span>
    </div>
  </div>
  <div class="rtc-metrics" ${{ itemize: 'fields', 'item-tag': 'rc-metric-field' }}></div>
  <div class="rtc-summary-note" ${{ textContent: 'note', '@hidden': 'hideNote' }}></div>
  <div class="rtc-actions">
    <sn-button process-inner-html="false" ${{ textContent: 'pinLabel', '@disabled': 'pinDisabled', onclick: 'onPin' }}></sn-button>
    <sn-button process-inner-html="false" ${{ textContent: 'actionLabel', '@disabled': 'actionDisabled', onclick: 'onAction' }}></sn-button>
  </div>
</sn-card>
`;

WorkspaceCard.reg('rc-workspace-card');
