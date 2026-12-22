import { html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';
import './monitoring-locales.js';

export default html`
<div class="md-toolbar">
  <sn-field process-inner-html="false" variant="compact">
    <span slot="label">${tPortal('monitor.widget')}</span>
    <select ref="picker" aria-label="${tPortal('monitor.widget')}"></select>
  </sn-field>
  <sn-button ref="add">${tPortal('monitor.add')}</sn-button>
  <sn-button ref="remove">${tPortal('text.remove')}</sn-button>
  <sn-button ref="before" title="${tPortal('monitor.before')}" aria-label="${tPortal('monitor.before')}">
    <span class="material-symbols-outlined" aria-hidden="true">arrow_back</span>
  </sn-button>
  <sn-button ref="after" title="${tPortal('monitor.after')}" aria-label="${tPortal('monitor.after')}">
    <span class="material-symbols-outlined" aria-hidden="true">arrow_forward</span>
  </sn-button>
  <sn-button ref="reset">${tPortal('monitor.reset')}</sn-button>
  <sn-checkbox ref="landing" ${{ '@checked': 'landing' }}>${tPortal('monitor.landing')}</sn-checkbox>
</div>
<sn-banner ref="offline" variant="warning" hidden>${tPortal('monitor.offline')}</sn-banner>
<div class="md-scroll" ref="viewport">
  <pg-observe-panel></pg-observe-panel>
  <panel-layout ref="widgets" auto-collapse="never" min-panel-inline-size="260" min-panel-block-size="124"></panel-layout>
</div>
`;
