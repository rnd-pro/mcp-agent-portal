import { html } from '@symbiotejs/symbiote';
import { observeText } from './observe-locales.js';

export let projectItemTemplate = html`
<label>
  <input type="checkbox" ${{ value: 'id', checked: 'checked', onchange: '^onProjectToggle' }}>
  <span ${{ textContent: 'label' }}></span>
</label>
`;

export let observationItemTemplate = html`
<article>
  <h4 ${{ textContent: 'classificationLabel' }}></h4>
  <p ${{ textContent: 'summary' }}></p>
  <div ${{ textContent: 'projectLine' }}></div>
  <div ${{ textContent: 'taskNumberLine', '@hidden': 'hideTaskNumber' }}></div>
  <div ${{ textContent: 'taskIdLine' }}></div>
  <div ${{ textContent: 'cardIdLine' }}></div>
  <div ${{ textContent: 'runIdLine' }}></div>
  <div ${{ textContent: 'revisionLine' }}></div>
  <div ${{ textContent: 'confidenceLine' }}></div>
  <strong>${observeText('evidence')}</strong>
  <ul ${{ itemize: 'evidenceItems' }}>
    <template>
      <li>
        <span ${{ textContent: 'label' }}></span>
        <p ${{ textContent: 'returnNote', '@hidden': 'hideReturnNote' }}></p>
        <p ${{ textContent: 'detail', '@hidden': 'hideDetail' }}></p>
      </li>
    </template>
  </ul>
  <div ${{ textContent: 'qualityLine' }}></div>
  <div ${{ textContent: 'durationLine' }}></div>
  <div ${{ textContent: 'costLine' }}></div>
  <div ${{ '@hidden': 'hideReflection' }}>
    <strong>${observeText('reflection')}</strong>
    <p ${{ '@hidden': 'hideReflectionUnavailable' }}>${observeText('unavailable')}</p>
    <div ${{ '@hidden': 'hideReflectionDetails' }}>
      <div ${{ textContent: 'reflectionPathLine' }}></div>
      <div ${{ textContent: 'reflectionRevisionLine' }}></div>
      <p ${{ textContent: 'reflectionText', '@hidden': 'hideReflectionText' }}></p>
    </div>
  </div>
  <sn-button size="sm" ${{ '@hidden': 'hideSubmit', '@disabled': 'submitDisabled', onclick: 'onSubmitClick' }}>${observeText('submit')}</sn-button>
</article>
`;

export let outcomeItemTemplate = html`
<article>
  <h4 ${{ textContent: 'cardId' }}></h4>
  <div ${{ textContent: 'statusLine' }}></div>
  <table>
    <thead>
      <tr>
        <th scope="col">${observeText('scope')}</th>
        <th scope="col">${observeText('runs')}</th>
        <th scope="col">${observeText('quality')}</th>
        <th scope="col">${observeText('durationResult')}</th>
        <th scope="col">${observeText('costResult')}</th>
      </tr>
    </thead>
    <tbody ${{ itemize: 'rows' }}>
      <template>
        <tr>
          <th ${{ textContent: 'scope' }}></th>
          <td ${{ textContent: 'runs' }}></td>
          <td ${{ textContent: 'quality' }}></td>
          <td ${{ textContent: 'duration' }}></td>
          <td ${{ textContent: 'cost' }}></td>
        </tr>
      </template>
    </tbody>
  </table>
  <p>${observeText('comparisonNote')}</p>
</article>
`;

export default html`
<details class="md-observe" ref="details" ${{ ontoggle: 'onDetailsToggle' }}>
  <summary>${observeText('title')}</summary>
  <p>${observeText('intro')}</p>
  <div class="observe-actions">
    <sn-button size="sm" data-action="refresh" process-inner-html="false" ${{ '@disabled': 'busy', onclick: 'onRefresh' }}>
      <span ${{ textContent: 'refreshLabel' }}></span>
    </sn-button>
    <sn-button size="sm" data-action="stop" ${{ '@hidden': 'hideStop', '@disabled': 'busy', onclick: 'onStop' }}>${observeText('stop')}</sn-button>
    <sn-button size="sm" data-action="resume" ${{ '@hidden': 'hideResume', '@disabled': 'resumeDisabled', onclick: 'onResume' }}>${observeText('resume')}</sn-button>
  </div>
  <p data-status role="status" ${{ textContent: 'statusText' }}></p>
  <p>${observeText('sessionNote')}</p>
  <p data-error role="alert" ${{ textContent: 'errorText', '@hidden': 'hideError' }}></p>
  <fieldset data-setup ref="setup" ${{ '@hidden': 'hideSetup', '@disabled': 'busy', onchange: 'onSetupChange' }}>
    <legend>${observeText('observe')}</legend>
    <fieldset>
      <legend>${observeText('projects')}</legend>
      <p ${{ '@hidden': 'hasProjects' }}>${observeText('noProjects')}</p>
      <div data-projects ${{ itemize: 'projectItems', 'item-tag': 'pg-observe-project-item' }}></div>
    </fieldset>
    <fieldset data-signals>
      <legend>${observeText('signals')}</legend>
      <label><input type="checkbox" value="runs" checked> <span>${observeText('runs')}</span></label>
      <label><input type="checkbox" value="returns" checked> <span>${observeText('returns')}</span></label>
      <label><input type="checkbox" value="reflections"> <span>${observeText('reflections')}</span></label>
    </fieldset>
    <label><span>${observeText('duration')}</span> <input data-duration ref="duration" type="number" min="1" max="15" value="5"></label>
    <label><input data-improve ref="improve" type="checkbox"> <span>${observeText('improve')}</span></label>
    <label><span>${observeText('cost')}</span> <input data-cost ref="cost" type="number" min="0" max="5" step="0.01" value="0" ${{ '@disabled': 'costDisabled' }}></label>
    <p data-intake ${{ '@hidden': 'hideIntake' }}>${observeText('intake')}</p>
    <sn-button size="sm" data-action="start" ${{ '@disabled': 'startDisabled', onclick: 'onStart' }}>${observeText('start')}</sn-button>
  </fieldset>
  <fieldset data-inspection ref="inspection" ${{ '@hidden': 'hideInspection', '@disabled': 'busy' }}>
    <legend>${observeText('signals')}</legend>
    <label><span>${observeText('project')}</span> <select data-project ref="projectSelect" ${{ onchange: 'onProjectSelectChange' }}></select></label>
    <sn-button size="sm" data-action="signals" ${{ '@disabled': 'signalsDisabled', onclick: 'onLoadSignals' }}>${observeText('loadSignals')}</sn-button>
    <label><span>${observeText('run')}</span> <select data-run ref="runSelect" ${{ onchange: 'onRunSelectChange' }}></select></label>
    <sn-button size="sm" data-action="inspect" ${{ '@disabled': 'inspectDisabled', onclick: 'onInspect' }}>${observeText('inspect')}</sn-button>
  </fieldset>
  <section data-results ${{ '@hidden': 'hideResults' }}>
    <h3>${observeText('observations')}</h3>
    <p ${{ '@hidden': 'hasObservations' }}>${observeText('empty')}</p>
    <div data-observations ${{ itemize: 'observationItems', 'item-tag': 'pg-observe-item' }}></div>
    <h3>${observeText('outcomes')}</h3>
    <p ${{ '@hidden': 'hasOutcomes' }}>${observeText('noOutcomes')}</p>
    <div data-outcomes ${{ itemize: 'outcomeItems', 'item-tag': 'pg-observe-outcome' }}></div>
  </section>
</details>
`;
