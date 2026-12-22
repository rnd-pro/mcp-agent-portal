import { Symbiote, html } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/navigation';
import 'symbiote-ui/ui/surface';
import { tPortal } from '../../common/localization.js';

export class SettingsNavItem extends Symbiote {
  init$ = {
    category: '',
    icon: '',
    label: '',
    active: false,
    badge: '',
    disabled: false,
  };
}

SettingsNavItem.template = html`
  <sn-nav-item process-inner-html="false" ${{ '@data-category': 'category', '@icon': 'icon', '@active': 'active', '@badge': 'badge', '@disabled': 'disabled' }}>
    <span ${{ textContent: 'label' }}></span>
  </sn-nav-item>
`;
SettingsNavItem.reg('pg-settings-nav-item');

export class SettingsMetricItem extends Symbiote {
  init$ = {
    label: '',
    value: '—',
    status: '',
  };
}

SettingsMetricItem.template = html`
  <sn-metric process-inner-html="false" ${{ '@status': 'status' }}>
    <span slot="label" ${{ textContent: 'label' }}></span>
    <span slot="value" ${{ textContent: 'value' }}></span>
  </sn-metric>
`;
SettingsMetricItem.reg('pg-settings-metric');

export class SettingsInstanceCard extends Symbiote {
  init$ = {
    name: '',
    path: '—',
    pid: '—',
    port: '—',
    uptime: '—',
  };
}

SettingsInstanceCard.template = html`
  <sn-card process-inner-html="false">
    <sn-metric process-inner-html="false">
      <span slot="label">${tPortal('text.name')}</span>
      <span slot="value" ${{ textContent: 'name' }}></span>
    </sn-metric>
    <sn-metric process-inner-html="false">
      <span slot="label">${tPortal('text.path')}</span>
      <span slot="value" ${{ textContent: 'path' }}></span>
    </sn-metric>
    <sn-metric process-inner-html="false">
      <span slot="label">PID</span>
      <span slot="value" ${{ textContent: 'pid' }}></span>
    </sn-metric>
    <sn-metric process-inner-html="false">
      <span slot="label">${tPortal('text.port')}</span>
      <span slot="value" ${{ textContent: 'port' }}></span>
    </sn-metric>
    <sn-metric process-inner-html="false">
      <span slot="label">${tPortal('text.uptime')}</span>
      <span slot="value" ${{ textContent: 'uptime' }}></span>
    </sn-metric>
  </sn-card>
`;
SettingsInstanceCard.reg('pg-settings-instance-card');

export class NetworkApprovalItem extends Symbiote {
  init$ = {
    requestId: '',
    title: '',
    address: '',
    userAgent: '',
  };

  onApprove() {
    this.dispatchEvent(new CustomEvent('network-approval-action', {
      bubbles: true,
      detail: {
        id: this.$.requestId,
        approve: true,
      },
    }));
  }

  onReject() {
    this.dispatchEvent(new CustomEvent('network-approval-action', {
      bubbles: true,
      detail: {
        id: this.$.requestId,
        approve: false,
      },
    }));
  }
}

NetworkApprovalItem.template = html`
  <div class="pg-network-request">
    <div class="pg-network-request-main">
      <div class="pg-network-request-title" ${{ textContent: 'title' }}></div>
      <div class="pg-network-request-meta" ${{ textContent: 'address' }}></div>
      <div class="pg-network-request-meta" ${{ textContent: 'userAgent' }}></div>
    </div>
    <div class="pg-network-request-actions">
      <sn-button variant="primary" ${{ onclick: 'onApprove' }}>${tPortal('text.approve')}</sn-button>
      <sn-button variant="danger" ${{ onclick: 'onReject' }}>${tPortal('text.reject')}</sn-button>
    </div>
  </div>
`;
NetworkApprovalItem.reg('pg-network-approval-item');

export class ProviderAuthBannerItem extends Symbiote {
  init$ = {
    actionKey: '',
    status: 'warning',
    icon: 'warning',
    title: '',
    detail: '',
    actionLabel: '',
    actionIcon: 'login',
    actionIconClass: 'material-symbols-outlined',
    hasAction: false,
    actionDisabled: false,
  };

  onAction() {
    this.dispatchEvent(new CustomEvent('provider-auth-action', {
      bubbles: true,
      detail: {
        actionKey: this.$.actionKey,
      },
    }));
  }
}

ProviderAuthBannerItem.template = html`
  <div class="pm-auth-banner" ${{ '@data-status': 'status' }}>
    <span class="material-symbols-outlined" ${{ textContent: 'icon' }}></span>
    <div class="pm-auth-copy">
      <strong ${{ textContent: 'title' }}></strong>
      <span ${{ textContent: 'detail' }}></span>
    </div>
    <sn-button process-inner-html="false" class="pm-auth-action" variant="primary" ${{ '@hidden': '!hasAction', '@disabled': 'actionDisabled', onclick: 'onAction' }}>
      <span ${{ className: 'actionIconClass', textContent: 'actionIcon' }}></span>
      <span ${{ textContent: 'actionLabel' }}></span>
    </sn-button>
  </div>
`;
ProviderAuthBannerItem.reg('pg-provider-auth-banner');

export class ProviderTabItem extends Symbiote {
  init$ = {
    provider: '',
    tabClass: 'pm-provider-tab',
    variant: '',
  };

  onSelect() {
    this.dispatchEvent(new CustomEvent('provider-tab-select', {
      bubbles: true,
      detail: {
        provider: this.$.provider,
      },
    }));
  }
}

ProviderTabItem.template = html`
  <sn-button process-inner-html="false" ${{ className: 'tabClass', '@variant': 'variant', '@data-p': 'provider', onclick: 'onSelect' }}>
    <span ${{ textContent: 'provider' }}></span>
  </sn-button>
`;
ProviderTabItem.reg('pg-provider-tab-item');

export class ModelSuggestionItem extends Symbiote {
  init$ = {
    modelId: '',
    label: '',
    tooltip: '',
  };

  onSuggest() {
    this.dispatchEvent(new CustomEvent('model-suggest-add', {
      bubbles: true,
      detail: {
        modelId: this.$.modelId,
      },
    }));
  }
}

ModelSuggestionItem.template = html`
  <sn-button process-inner-html="false" class="pm-suggest-model" ${{ '@data-m': 'modelId', '@title': 'tooltip', onclick: 'onSuggest' }}>
    <span ${{ textContent: 'label' }}></span>
  </sn-button>
`;
ModelSuggestionItem.reg('pg-model-suggestion-item');

export class ModelChipItem extends Symbiote {
  init$ = {
    modelId: '',
  };

  onRemove() {
    this.dispatchEvent(new CustomEvent('model-chip-remove', {
      bubbles: true,
      detail: {
        modelId: this.$.modelId,
      },
    }));
  }
}

ModelChipItem.template = html`
  <sn-badge process-inner-html="false" class="pm-model-chip">
    <span ${{ textContent: 'modelId' }}></span>
    <span class="remove" ${{ '@data-m': 'modelId', onclick: 'onRemove' }}>×</span>
  </sn-badge>
`;
ModelChipItem.reg('pg-model-chip-item');

export class ModelDirectoryRow extends Symbiote {
  init$ = {
    modelId: '',
    name: '',
    starClass: 'pm-col-star',
    starGlyph: '☆',
    hasTags: false,
    hasVision: false,
    hasTools: false,
    hasMaxOutput: false,
    maxOutputLabel: '',
    ctx: '—',
    dateStr: '—',
    isFree: false,
    pricePrompt: '—',
    priceCompletion: '',
  };

  onToggleStar() {
    this.dispatchEvent(new CustomEvent('model-star-toggle', {
      bubbles: true,
      detail: {
        modelId: this.$.modelId,
      },
    }));
  }
}

ModelDirectoryRow.template = html`
  <div class="pm-grid-row">
    <div ${{ className: 'starClass', '@data-id': 'modelId', textContent: 'starGlyph', onclick: 'onToggleStar' }}></div>
    <div class="pm-col-name" ${{ '@title': 'name' }}>
      <div class="pm-model-name" ${{ textContent: 'name' }}></div>
      <div class="pm-model-id" ${{ textContent: 'modelId' }}></div>
      <div class="pm-tags" ${{ '@hidden': '!hasTags' }}>
        <sn-badge process-inner-html="false" class="pm-tag" ${{ '@hidden': '!hasVision' }}>
          <span class="material-symbols-outlined">visibility</span>
          <span>${tPortal('text.vision')}</span>
        </sn-badge>
        <sn-badge process-inner-html="false" class="pm-tag" ${{ '@hidden': '!hasTools' }}>
          <span class="material-symbols-outlined">build</span>
          <span>${tPortal('text.tools')}</span>
        </sn-badge>
        <sn-badge process-inner-html="false" class="pm-tag" ${{ '@hidden': '!hasMaxOutput' }}>
          <span class="material-symbols-outlined">timer</span>
          <span ${{ textContent: 'maxOutputLabel' }}></span>
        </sn-badge>
      </div>
    </div>
    <div class="pm-col-ctx" ${{ textContent: 'ctx' }}></div>
    <div class="pm-col-ctx" ${{ textContent: 'dateStr' }}></div>
    <div class="pm-col-price">
      <span class="pm-price-free" ${{ '@hidden': '!isFree' }}>${tPortal('text.free')}</span>
      <span ${{ '@hidden': 'isFree', textContent: 'pricePrompt' }}></span>
    </div>
    <div class="pm-col-price" ${{ textContent: 'priceCompletion' }}></div>
  </div>
`;
ModelDirectoryRow.reg('pg-model-directory-row');
