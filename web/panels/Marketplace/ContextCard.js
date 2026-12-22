import { Symbiote, html } from '@symbiotejs/symbiote';
import { sharedUiStyles as cssShared } from 'symbiote-ui/ui/helpers';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/surface';
import { tPortal } from '../../common/localization.js';

const css = `
mp-context-card {
  display: block;
}

.mp-card-header {
  display: flex;
  align-items: center;
  gap: 10px;
}

.mp-card-title {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.mp-card-title-text {
  word-break: break-all;
}

.mp-card-type {
  margin-left: auto;
}

.mp-card-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
}

.mp-card-desc {
  font-family: var(--sn-font-mono);
  font-size: 11px;
  margin-bottom: 12px;
  opacity: 0.6;
}

.mp-card-actions {
  display: flex;
  gap: 8px;
}

.mp-context-btn {
  flex: 1;
}

.mp-form-status {
  color: var(--sn-sys-on-surface-dim);
  margin-top: 8px;
  font-size: 11px;
  min-height: 14px;
}

mp-context-card[status-error] .mp-form-status {
  color: var(--sn-sys-danger);
}

.material-symbols-outlined {
  font-size: 16px;
}

mp-context-card .material-symbols-outlined[hidden],
mp-context-card .mp-spinner[hidden] {
  display: none;
}
`;

export class ContextCard extends Symbiote {
  init$ = {
    title: '',
    description: '',
    type: '',
    icon: 'lightbulb',
    status: '',
    isError: false,
    installingProject: false,
    installingTeam: false,
  };

  renderCallback() {
    this.sub('isError', (isError) => {
      this.toggleAttribute('status-error', Boolean(isError));
    });
  }
}

ContextCard.template = html`
<sn-card process-inner-html="false">
  <div class="mp-card-header">
    <div class="mp-card-title">
      <span class="mp-card-icon">
        <span class="material-symbols-outlined" ${{ textContent: 'icon' }}></span>
      </span>
      <span class="mp-card-title-text" ${{ textContent: 'title' }}></span>
    </div>
    <sn-badge variant="info" class="mp-card-type" ${{ textContent: 'type' }}></sn-badge>
  </div>
  <div class="mp-card-desc" ${{ textContent: 'description' }}></div>
  <div class="mp-card-actions">
    <sn-button
      process-inner-html="false"
      class="mp-context-btn"
      data-dest="project"
      ${{ '@disabled': 'installingProject', onclick: '^onContextInstall' }}
    >
      <span class="mp-spinner" ${{ '@hidden': '!installingProject' }}></span>
      <span class="material-symbols-outlined" aria-hidden="true" ${{ '@hidden': 'installingProject' }}>download</span>
      <span ${{ '@hidden': 'installingProject' }}>${tPortal('text.project')}</span>
    </sn-button>
    <sn-button
      process-inner-html="false"
      variant="primary"
      class="mp-context-btn"
      data-dest="team"
      ${{ '@disabled': 'installingTeam', onclick: '^onContextInstall' }}
    >
      <span class="mp-spinner" ${{ '@hidden': '!installingTeam' }}></span>
      <span class="material-symbols-outlined" aria-hidden="true" ${{ '@hidden': 'installingTeam' }}>group</span>
      <span ${{ '@hidden': 'installingTeam' }}>${tPortal('marketplace.team')}</span>
    </sn-button>
  </div>
  <div class="mp-form-status" ref="status" ${{ textContent: 'status' }}></div>
</sn-card>
`;

ContextCard.rootStyles = cssShared + css;
ContextCard.reg('mp-context-card');

export default ContextCard;
