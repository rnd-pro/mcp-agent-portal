import { Symbiote, html } from '@symbiotejs/symbiote';
import { sharedUiStyles as cssShared } from 'symbiote-ui/ui/helpers';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/layout';
import 'symbiote-ui/ui/surface';
import './runtime-activation-locales.js';
import { tPortal } from '../../common/localization.js';
import { fetchRuntimeContinuity } from '../../services/runtime-continuity.js';
import { portalCycle } from '../../services/portal-client.js';
import { stateSync } from '../../state-sync.js';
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
    if (!portalCycle) return this.load();
    // A health read can contact the pool. Do it once on show or restart, never as a host sampler.
    let pending = true;
    let refresh = () => {
      if (!pending || !this.offsetWidth || !this.offsetHeight) return;
      pending = false;
      this.load();
    };
    this._visibility = new ResizeObserver(refresh);
    this._visibility.observe(this);
    this._offStatus = stateSync.onStatus(status => {
      if (status === 'closed') pending = true;
      if (status === 'open') refresh();
    });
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
    if (!portalCycle && (!view || view.inProgress)) this._follow = setTimeout(() => this.load(), FOLLOW_MS);
  }

  destroyCallback() {
    this._visibility?.disconnect();
    this._offStatus?.();
    clearTimeout(this._follow);
  }
}

RuntimeActivation.template = html`
<sn-section-header heading="${tPortal('runtimeActivation.title')}" process-inner-html="false"></sn-section-header>
<sn-banner variant="error" ${{ textContent: 'errorText', '@hidden': '!errorText' }}></sn-banner>
<sn-card process-inner-html="false" class="rtc-instance">
  <div class="rtc-metrics">
    <sn-metric process-inner-html="false" variant="stacked"><span slot="label">${tPortal('runtimeActivation.running')}</span><span slot="value" class="rtc-value" ${{ textContent: 'runningText' }}></span></sn-metric>
    <sn-metric process-inner-html="false" variant="stacked"><span slot="label">${tPortal('runtimeActivation.health')}</span><span slot="value" class="rtc-value" ${{ textContent: 'healthText' }}></span></sn-metric>
  </div>
</sn-card>
<sn-section-header heading="${tPortal('runtimeActivation.candidates')}"></sn-section-header>
<sn-empty-state class="rtc-empty" ${{ '@hidden': '!noCandidates' }}>${tPortal('runtimeActivation.noCandidates')}</sn-empty-state>
<div class="rtc-instance-list" ${{ itemize: 'candidates', 'item-tag': 'rc-runtime-candidate' }}></div>
<sn-section-header heading="${tPortal('runtimeActivation.activations')}"></sn-section-header>
<sn-empty-state class="rtc-empty" ${{ '@hidden': '!noActivations' }}>${tPortal('runtimeActivation.noActivations')}</sn-empty-state>
<div class="rtc-instance-list" ${{ itemize: 'activations' }}>
  <template>
    <sn-card process-inner-html="false" class="rtc-instance">
      <div class="rtc-instance-head">
        <span class="rtc-instance-name">{{phase}}</span>
        <span class="rtc-updated">{{commit}}</span>
        <span class="rtc-updated">{{note}}</span>
      </div>
    </sn-card>
  </template>
</div>
`;

RuntimeActivation.rootStyles = cssShared + css;
RuntimeActivation.reg('rc-runtime-activation');

export default RuntimeActivation;
