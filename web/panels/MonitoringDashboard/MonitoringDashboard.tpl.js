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
  <div ref="observe">
    <details class="md-observe">
      <summary data-text="title"></summary>
      <p data-text="intro"></p>
      <div class="observe-actions">
        <button type="button" data-action="refresh" data-text="load"></button>
        <button type="button" data-action="stop" data-text="stop" hidden></button>
        <button type="button" data-action="resume" data-text="resume" hidden></button>
      </div>
      <p data-status role="status"></p>
      <p data-text="sessionNote"></p>
      <p data-error role="alert" hidden></p>
      <fieldset data-setup hidden>
        <legend data-text="observe"></legend>
        <fieldset>
          <legend data-text="projects"></legend>
          <div data-projects></div>
        </fieldset>
        <fieldset data-signals>
          <legend data-text="signals"></legend>
          <label><input type="checkbox" value="runs" checked> <span data-text="runs"></span></label>
          <label><input type="checkbox" value="returns" checked> <span data-text="returns"></span></label>
          <label><input type="checkbox" value="reflections"> <span data-text="reflections"></span></label>
        </fieldset>
        <label><span data-text="duration"></span> <input data-duration type="number" min="1" max="15" value="5"></label>
        <label><input data-improve type="checkbox"> <span data-text="improve"></span></label>
        <label><span data-text="cost"></span> <input data-cost type="number" min="0" max="5" step="0.01" value="0"></label>
        <p data-intake data-text="intake" hidden></p>
        <button type="button" data-action="start" data-text="start"></button>
      </fieldset>
      <fieldset data-inspection hidden>
        <legend data-text="signals"></legend>
        <label><span data-text="project"></span> <select data-project></select></label>
        <button type="button" data-action="signals" data-text="loadSignals"></button>
        <label><span data-text="run"></span> <select data-run></select></label>
        <button type="button" data-action="inspect" data-text="inspect"></button>
      </fieldset>
      <section data-results hidden>
        <h3 data-text="observations"></h3>
        <div data-observations></div>
        <h3 data-text="outcomes"></h3>
        <div data-outcomes></div>
      </section>
    </details>
  </div>
  <panel-layout ref="widgets" auto-collapse="never" min-panel-inline-size="260" min-panel-block-size="124"></panel-layout>
</div>
`;
