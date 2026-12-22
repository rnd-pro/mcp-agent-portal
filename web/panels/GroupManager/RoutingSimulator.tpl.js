import { html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';

const FIELDS = [
  'resource',
  'cost',
  'isolation',
  'permission',
  'queue',
];

const field = (key) => html`
  <sn-description-item process-inner-html="false" label="${tPortal(`simulator.${key}`)}">
    <span class="rs-value">
      <sn-status-light ${{ '@variant': `${key}Variant` }}></sn-status-light>
      <span ${{ textContent: `${key}Text` }}></span>
    </span>
  </sn-description-item>
`;

const control = (kind, label, ref) => html`
  <sn-field process-inner-html="false" variant="compact" data-kind="${kind}">
    <span slot="label">${tPortal(label)}</span>
    <select ${{ ref, onchange: 'onInput' }}></select>
  </sn-field>
`;

export default html`
  <div class="rs-body">
    <sn-section-header process-inner-html="false" heading="${tPortal('simulator.title')}" description="${tPortal('simulator.note')}"></sn-section-header>
    <sn-banner variant="warning" ${{ '@hidden': '!draft' }}>${tPortal('simulator.draftNote')}</sn-banner>
    <div class="rs-controls">
      <sn-field process-inner-html="false" variant="compact">
        <span slot="label">${tPortal('simulator.request')}</span>
        <select ${{ ref: 'kind', onchange: 'onKind' }}>
          <option value="stage">${tPortal('simulator.request.stage')}</option>
          <option value="capability">${tPortal('simulator.request.capability')}</option>
        </select>
      </sn-field>
      ${control('stage', 'simulator.stage', 'stage')}
      ${control('stage', 'simulator.complexity', 'complexity')}
      ${control('capability', 'simulator.capability', 'capability')}
      ${control('capability', 'simulator.step', 'step')}
      ${control('any', 'simulator.role', 'role')}
    </div>
    <sn-async-state process-inner-html="false" state="loading" ${{ ref: 'region' }}>
      <div class="rs-result">
        <div class="rs-verdict">
          <span class="rs-verdict-label">${tPortal('simulator.verdict')}</span>
          <sn-badge ${{ '@variant': 'verdictVariant', textContent: 'verdictText' }}></sn-badge>
        </div>
        <sn-description-list process-inner-html="false">
          ${FIELDS.map(field).join('')}
        </sn-description-list>
        <sn-section-header heading="${tPortal('simulator.why')}"></sn-section-header>
        <ul class="rs-why" ${{ itemize: 'explanations' }}>
          <template><li>{{text}}</li></template>
        </ul>
      </div>
    </sn-async-state>
  </div>
`;
