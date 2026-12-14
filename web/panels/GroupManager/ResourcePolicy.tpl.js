import { html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';

// data-section names the Resource Groups sections that show an element (GroupManager.css.js hides the others).
export default html`
  <div class="rp-toolbar" data-section="models routing roles operations">
    <sn-field process-inner-html="false" variant="compact">
      <span slot="label">${tPortal('policyView.layer')}</span>
      <select ${{ ref: 'layer', onchange: 'onLayerChange' }}></select>
    </sn-field>
    <sn-field process-inner-html="false" variant="compact" data-section="routing">
      <span slot="label">${tPortal('policyView.previewRole')}</span>
      <input type="text" spellcheck="false" placeholder="${tPortal('policyView.anyRole')}" ${{ ref: 'role', onchange: 'schedulePreview' }}>
    </sn-field>
    <sn-field process-inner-html="false" variant="compact" data-section="routing">
      <span slot="label">${tPortal('policyView.previewComplexity')}</span>
      <select ${{ ref: 'complexity', onchange: 'schedulePreview' }}></select>
    </sn-field>
    <span class="rp-status" role="status" ${{ '@data-status': 'statusKind', textContent: 'statusText' }}></span>
    <sn-button ${{ onclick: 'onReload' }}><span class="material-symbols-outlined">refresh</span>${tPortal('policyView.reload')}</sn-button>
    <sn-button variant="primary" ${{ onclick: 'onSave', '@disabled': '!dirty', '@loading': 'saving' }}><span class="material-symbols-outlined">save</span>${tPortal('policyView.save')}</sn-button>
  </div>
  <sn-async-state process-inner-html="false" state="loading" ${{ ref: 'region' }}>
    <div class="rp-body">
      <div class="rp-note" data-section="models routing roles operations" ${{ textContent: 'layerNote' }}></div>
      <sn-card process-inner-html="false" data-section="routing">
        <span slot="title">${tPortal('policyView.routesTitle')}</span>
        <sn-data-table ${{ ref: 'table' }}></sn-data-table>
        <div class="rp-note">${tPortal('policyView.routesNote')}</div>
        <div class="rp-note" ${{ textContent: 'subagentText' }}></div>
      </sn-card>
      <sn-card process-inner-html="false" data-section="routing">
        <span slot="title">${tPortal('policyView.limitsTitle')}</span>
        <div class="rp-grid">
          <sn-field process-inner-html="false" variant="compact" ${{ '@hidden': 'isGlobal' }}>
            <span slot="label">${tPortal('policyView.projectProvider')}</span>
            <select data-field="provider" ${{ ref: 'projectProvider', onchange: 'onLayerField' }}></select>
          </sn-field>
          <sn-field process-inner-html="false" variant="compact">
            <span slot="label" title="${tPortal('policyView.maxTierHint')}">${tPortal('policyView.maxTier')}</span>
            <select data-field="maxTier" ${{ ref: 'maxTier', onchange: 'onLayerField' }}></select>
          </sn-field>
          <sn-field process-inner-html="false" variant="compact">
            <span slot="label" title="${tPortal('policyView.toolCeilingHint')}">${tPortal('policyView.toolCeiling')}</span>
            <select data-field="approvalMode" ${{ ref: 'approvalMode', onchange: 'onLayerField' }}></select>
          </sn-field>
          <sn-field process-inner-html="false" variant="compact">
            <span slot="label" title="${tPortal('policyView.softSecondsHint')}">${tPortal('policyView.softSeconds')}</span>
            <input type="number" min="60" step="60" data-field="softSeconds" ${{ ref: 'softSeconds', onchange: 'onLayerField' }}>
          </sn-field>
          <sn-field process-inner-html="false" variant="compact">
            <span slot="label" title="${tPortal('policyView.hardSecondsHint')}">${tPortal('policyView.hardSeconds')}</span>
            <input type="number" min="60" step="60" data-field="hardSeconds" ${{ ref: 'hardSeconds', onchange: 'onLayerField' }}>
          </sn-field>
          <sn-field process-inner-html="false" variant="compact">
            <span slot="label" title="${tPortal('policyView.contextBudgetHint')}">${tPortal('policyView.contextBudget')}</span>
            <input type="number" min="1000" step="1000" data-field="contextBudget" ${{ ref: 'contextBudget', onchange: 'onLayerField' }}>
          </sn-field>
        </div>
        <div class="rp-grid" ${{ '@hidden': '!isGlobal' }}>
          <sn-field process-inner-html="false" variant="compact">
            <span slot="label">${tPortal('policyView.maxSteps')}</span>
            <input type="number" min="0" step="1" data-field="maxSteps" ${{ ref: 'maxSteps', onchange: 'onLayerField' }}>
          </sn-field>
          <sn-field process-inner-html="false" variant="compact">
            <span slot="label">${tPortal('policyView.onMismatch')}</span>
            <select data-field="onMismatch" ${{ ref: 'onMismatch', onchange: 'onLayerField' }}></select>
          </sn-field>
          <label class="rp-check">
            <input type="checkbox" data-field="allowPremium" ${{ ref: 'allowPremium', onchange: 'onLayerField' }}>
            ${tPortal('policyView.allowPremium')}
          </label>
        </div>
        <div class="rp-note" ${{ textContent: 'authText', '@hidden': '!isGlobal' }}></div>
      </sn-card>
      <sn-card process-inner-html="false" data-section="routing">
        <span slot="title">${tPortal('policyView.runLimitsTitle')}</span>
        <sn-data-table ${{ ref: 'limitTable' }}></sn-data-table>
        <div class="rp-note">${tPortal('policyView.runLimitsNote')}</div>
      </sn-card>
      <sn-card process-inner-html="false" data-section="routing">
        <span slot="title">${tPortal('policyView.delegationTitle')}</span>
        <div class="rp-grid">
          <sn-field process-inner-html="false" variant="compact">
            <span slot="label" title="${tPortal('policyView.maxDepthHint')}">${tPortal('policyView.maxDepth')}</span>
            <input type="number" min="1" step="1" data-field="delegation.maxDepth" ${{ ref: 'maxDepth', onchange: 'onLayerField' }}>
          </sn-field>
          <sn-field process-inner-html="false" variant="compact">
            <span slot="label" title="${tPortal('policyView.maxChildrenHint')}">${tPortal('policyView.maxChildren')}</span>
            <input type="number" min="1" step="1" data-field="delegation.maxChildren" ${{ ref: 'maxChildren', onchange: 'onLayerField' }}>
          </sn-field>
          <sn-field process-inner-html="false" variant="compact">
            <span slot="label" title="${tPortal('policyView.maxRunsHint')}">${tPortal('policyView.maxRuns')}</span>
            <input type="number" min="1" step="1" data-field="delegation.maxRuns" ${{ ref: 'maxRuns', onchange: 'onLayerField' }}>
          </sn-field>
          <sn-field process-inner-html="false" variant="compact">
            <span slot="label">${tPortal('policyView.maxRetries')}</span>
            <input type="number" min="0" step="1" data-field="delegation.maxRetries" ${{ ref: 'maxRetries', onchange: 'onLayerField' }}>
          </sn-field>
          <sn-field process-inner-html="false" variant="compact">
            <span slot="label">${tPortal('policyView.maxConsultations')}</span>
            <input type="number" min="1" step="1" data-field="delegation.maxConsultations" ${{ ref: 'maxConsultations', onchange: 'onLayerField' }}>
          </sn-field>
          <sn-field process-inner-html="false" variant="compact">
            <span slot="label" title="${tPortal('policyView.maxSpendHint')}">${tPortal('policyView.maxSpend')}</span>
            <input type="number" min="0.01" step="0.5" data-field="delegation.maxSpendUsd" ${{ ref: 'maxSpendUsd', onchange: 'onLayerField' }}>
          </sn-field>
        </div>
        <sn-data-table ${{ ref: 'delegationTable' }}></sn-data-table>
      </sn-card>
      <pg-policy-consultations data-section="routing" ${{ ref: 'consultations' }}></pg-policy-consultations>
      <pg-host-profiles data-section="operations" ${{ '@hidden': '!isGlobal' }}></pg-host-profiles>
      <pg-capability-policy data-section="capabilities" ${{ ref: 'capabilities' }}></pg-capability-policy>
      <sn-card process-inner-html="false" data-section="models" ${{ '@hidden': '!isGlobal' }}>
        <span slot="title">${tPortal('policyView.providersTitle')}</span>
        <div class="rp-providers" ${{ itemize: 'providerRows' }}>
          <template>
            <label class="rp-check">
              <input type="checkbox" ${{ checked: 'enabled', '@data-provider': 'id', onchange: '^onProviderToggle' }}>
              <span>{{id}}</span>
            </label>
          </template>
        </div>
        <sn-field process-inner-html="false" variant="compact">
          <span slot="label">${tPortal('policyView.defaultProvider')}</span>
          <select ${{ ref: 'defaultProvider', onchange: 'onDefaultProvider' }}></select>
        </sn-field>
      </sn-card>
      <sn-card process-inner-html="false" data-section="routing">
        <span slot="title">${tPortal('policyView.stagesTitle')}</span>
        <div class="rp-head rp-stage-head">
          <span>${tPortal('policyView.column.stage')}</span>
          <span>${tPortal('policyView.column.tier')}</span>
          <span>${tPortal('policyView.column.modelPin')}</span>
          <span ${{ '@hidden': '!isGlobal' }}>${tPortal('policyView.toolCeiling')}</span>
          <span>${tPortal('policyView.column.soft')}</span>
          <span>${tPortal('policyView.column.hard')}</span>
        </div>
        <div class="rp-rows" ${{ itemize: 'stageRows', 'item-tag': 'pg-policy-row' }}></div>
      </sn-card>
      <sn-card process-inner-html="false" data-section="roles">
        <span slot="title">${tPortal('policyView.rolesTitle')}</span>
        <div class="rp-head rp-role-head">
          <span>${tPortal('policyView.column.role')}</span>
          <span>${tPortal('policyView.column.tier')}</span>
          <span>${tPortal('policyView.column.modelPin')}</span>
        </div>
        <div class="rp-rows" ${{ itemize: 'roleRows', 'item-tag': 'pg-policy-row' }}></div>
      </sn-card>
      <sn-card process-inner-html="false" data-section="models" ${{ '@hidden': '!isGlobal' }}>
        <span slot="title">${tPortal('policyView.modelsTitle')}</span>
        <div class="rp-head rp-model-head">
          <span>${tPortal('policyView.column.provider')}</span>
          <div class="pr-models" ${{ itemize: 'tierNames' }}>
            <template><span>{{name}}</span></template>
          </div>
        </div>
        <div class="rp-rows" ${{ itemize: 'modelRows', 'item-tag': 'pg-policy-models' }}></div>
      </sn-card>
    </div>
  </sn-async-state>
`;
