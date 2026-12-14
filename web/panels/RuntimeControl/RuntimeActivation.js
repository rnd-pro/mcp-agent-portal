import { Symbiote, html } from '@symbiotejs/symbiote';
import { sharedUiStyles as cssShared } from 'symbiote-ui/ui/helpers';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/layout';
import 'symbiote-ui/ui/surface';
import './runtime-activation-locales.js';
import { tPortal } from '../../common/localization.js';
import { fetchRuntimeContinuity } from '../../services/runtime-continuity.js';
import { runtimeActivationView } from './runtime-activation-view.js';
import css from './RuntimeControl.css.js';
import './RuntimeCandidate.js';

// While an activation runs the backend restarts: the section keeps asking until the new version answers.
const FOLLOW_MS = 2000;

// The runtime version section of Runtime Control: the running build and its health, the staged releases the
// owner can activate, and the recent activations with their outcome.
export class RuntimeActivation extends Symbiote {
  init$ = {
    runningText: '-',
    healthText: '-',
    errorText: '',
    candidates: [],
    activations: [],
    noCandidates: true,
    noActivations: true,
  };

  renderCallback() {
    this.addEventListener('runtime-activation-changed', () => this.load());
    this.load();
  }

  async load() {
    clearTimeout(this._follow);
    let view = null;
    try {
      view = runtimeActivationView(await fetchRuntimeContinuity());
      this.set$({
        errorText: '',
        runningText: view.runningText,
        healthText: view.healthText,
        candidates: view.candidates,
        activations: view.activations,
        noCandidates: view.candidates.length === 0,
        noActivations: view.activations.length === 0,
      });
    } catch (error) {
      this.$.errorText = tPortal('runtimeActivation.loadFailed', {
        error: error.message,
      });
    }
    if (!view || view.inProgress) this._follow = setTimeout(() => this.load(), FOLLOW_MS);
  }

  destroyCallback() {
    clearTimeout(this._follow);
  }
}

RuntimeActivation.template = html`
<sn-section-header class="rtc-section-head" heading="${tPortal('runtimeActivation.title')}" process-inner-html="false"></sn-section-header>
<sn-banner variant="error" ${{ textContent: 'errorText', '@hidden': '!errorText' }}></sn-banner>
<div class="rtc-metrics">
  <sn-metric process-inner-html="false" variant="stacked"><span slot="label">${tPortal('runtimeActivation.running')}</span><span slot="value" ${{ textContent: 'runningText' }}></span></sn-metric>
  <sn-metric process-inner-html="false" variant="stacked"><span slot="label">${tPortal('runtimeActivation.health')}</span><span slot="value" ${{ textContent: 'healthText' }}></span></sn-metric>
</div>
<div class="rtc-section-title">${tPortal('runtimeActivation.candidates')}</div>
<div class="rtc-summary-note" ${{ '@hidden': '!noCandidates' }}>${tPortal('runtimeActivation.noCandidates')}</div>
<div class="rtc-instance-list" ${{ itemize: 'candidates', 'item-tag': 'rc-runtime-candidate' }}></div>
<div class="rtc-section-title">${tPortal('runtimeActivation.activations')}</div>
<div class="rtc-summary-note" ${{ '@hidden': '!noActivations' }}>${tPortal('runtimeActivation.noActivations')}</div>
<div class="rtc-instance-list" ${{ itemize: 'activations' }}>
  <template>
    <div class="rtc-instance-head">
      <span class="rtc-instance-name">{{phase}}</span>
      <span class="rtc-updated">{{commit}}</span>
      <span class="rtc-updated">{{note}}</span>
    </div>
  </template>
</div>
`;

RuntimeActivation.rootStyles = cssShared + css;
RuntimeActivation.reg('rc-runtime-activation');

export default RuntimeActivation;
