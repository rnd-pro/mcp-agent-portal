import { Symbiote, html } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/control';
import { tPortal } from '../../common/localization.js';

export class WciDecisionOption extends Symbiote {
  init$ = {
    optionId: '',
    label: '',
    disabled: false,
    onSelect: () => {
      this.dispatchEvent(new CustomEvent('wci-decision-select', {
        bubbles: true,
        detail: { optionId: this.$.optionId },
      }));
    },
  };
}

WciDecisionOption.template = html`
  <sn-button
    class="wci-decision-option"
    size="sm"
    process-inner-html="false"
    ${{ '@disabled': 'disabled', onclick: 'onSelect' }}>
    <span ${{ textContent: 'label' }}></span>
  </sn-button>
`;
WciDecisionOption.reg('pg-wci-decision-option');

export class WciRunItem extends Symbiote {
  init$ = {
    kind: '',
    title: '',
    agent: '',
    meta: '',
    chatId: '',
    '+noChat': () => !this.$.chatId,
    chatTitle: tPortal('inspector.openChat'),
    onOpenChat: () => {
      if (!this.$.chatId) return;
      this.dispatchEvent(new CustomEvent('wci-open-chat', {
        bubbles: true,
        detail: { chatId: this.$.chatId },
      }));
    },
  };

  renderCallback() {
    this.sub('kind', (value) => {
      if (value) this.dataset.kind = value;
      else delete this.dataset.kind;
    });
    this.sub('title', (value) => {
      this.title = value || '';
    });
  }
}

WciRunItem.template = html`
  <span class="wci-run-dot" aria-hidden="true"></span>
  <span class="wci-run-agent" ${{ textContent: 'agent' }}></span>
  <span class="wci-run-meta" ${{ textContent: 'meta' }}></span>
  <sn-button
    class="wci-run-chat"
    variant="icon"
    size="sm"
    process-inner-html="false"
    ${{
    '@hidden': '+noChat',
    '@title': 'chatTitle',
    '@aria-label': 'chatTitle',
    onclick: 'onOpenChat',
  }}>
    <span>↗</span>
  </sn-button>
`;
WciRunItem.reg('pg-wci-run-item');

export class WciHistoryItem extends Symbiote {
  init$ = {
    kind: '',
    label: '',
    title: '',
    actor: '',
    time: '',
  };

  renderCallback() {
    this.sub('kind', (value) => {
      if (value) this.dataset.kind = value;
      else delete this.dataset.kind;
    });
  }
}

WciHistoryItem.template = html`
  <span class="wci-history-dot" aria-hidden="true"></span>
  <span class="wci-history-label" ${{ textContent: 'label', '@title': 'title' }}></span>
  <span class="wci-history-actor" ${{ textContent: 'actor' }}></span>
  <span class="wci-history-time" ${{ textContent: 'time' }}></span>
`;
WciHistoryItem.reg('pg-wci-history-item');

export class WciExecutionLink extends Symbiote {
  init$ = {
    linkType: '',
    linkId: '',
    label: '',
    hint: '',
    title: '',
    '+noHint': () => !this.$.hint,
    onOpen: () => {
      this.dispatchEvent(new CustomEvent('wci-execution-link', {
        bubbles: true,
        detail: { type: this.$.linkType, id: this.$.linkId },
      }));
    },
  };
}

WciExecutionLink.template = html`
  <sn-button
    class="wci-chat-btn"
    size="sm"
    process-inner-html="false"
    ${{ '@title': 'title', onclick: 'onOpen' }}>
    <span ${{ textContent: 'label' }}></span>
  </sn-button>
  <span class="wci-link-hint" ${{ textContent: 'hint', '@hidden': '+noHint' }}></span>
`;
WciExecutionLink.reg('pg-wci-execution-link');

export class WciExecutionRow extends Symbiote {
  init$ = {
    label: '',
    value: '',
    kind: '',
    title: '',
    links: [],
    '+noValue': () => !this.$.value,
  };
}

WciExecutionRow.template = html`
  <dt ${{ textContent: 'label' }}></dt>
  <dd ${{ '@data-kind': 'kind', '@title': 'title' }}>
    <span ${{ textContent: 'value', '@hidden': '+noValue' }}></span>
    <span class="wci-execution-links" ${{ itemize: 'links', 'item-tag': 'pg-wci-execution-link' }}></span>
  </dd>
`;
WciExecutionRow.reg('pg-wci-execution-row');

export class WciExecutionGroup extends Symbiote {
  init$ = {
    label: '',
    rows: [],
  };
}

WciExecutionGroup.template = html`
  <div class="wci-group-label" ${{ textContent: 'label' }}></div>
  <dl class="wci-facts" ${{ itemize: 'rows', 'item-tag': 'pg-wci-execution-row' }}></dl>
`;
WciExecutionGroup.reg('pg-wci-execution-group');
