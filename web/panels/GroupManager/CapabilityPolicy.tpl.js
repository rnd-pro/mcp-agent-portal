import { html } from '@symbiotejs/symbiote';

// The form reuses the resource editor's grid, choice, check and note styles (ResourcePolicy.css.js).
const choiceList = (rows, labelKey) => html`
  <div class="rp-choices">
    <span class="rp-choices-label" ${{ textContent: labelKey }}></span>
    <div class="rp-providers" ${{ itemize: rows }}>
      <template>
        <label class="rp-check">
          <input type="checkbox" ${{ checked: 'checked', value: 'id', '@data-field': 'field', onchange: '^onListToggle' }}>
          <span>{{id}}</span>
        </label>
      </template>
    </div>
  </div>
`;

export default html`
  <sn-card process-inner-html="false">
    <span slot="title" ${{ textContent: 'titleText' }}></span>
    <div class="rp-note" ${{ textContent: 'noteText' }}></div>
    <sn-section-header ${{ '@heading': 'resourcesText' }}></sn-section-header>
    <sn-data-table ${{ ref: 'resourceTable' }}></sn-data-table>
    <sn-section-header ${{ '@heading': 'routeText' }}></sn-section-header>
    <div class="rp-grid">
      <sn-field process-inner-html="false" variant="compact">
        <span slot="label" ${{ textContent: 'layerText' }}></span>
        <select ${{ ref: 'layer', onchange: 'onLayerChange' }}></select>
      </sn-field>
      <sn-field process-inner-html="false" variant="compact">
        <span slot="label" ${{ textContent: 'capabilityText' }}></span>
        <select ${{ ref: 'capability', onchange: 'onLayerChange' }}></select>
      </sn-field>
      <sn-field process-inner-html="false" variant="compact">
        <span slot="label" ${{ textContent: 'addStepText' }}></span>
        <input type="text" spellcheck="false" ${{ ref: 'stepName', '@placeholder': 'addStepPlaceholderText' }}>
      </sn-field>
      <sn-button process-inner-html="false" ${{ onclick: 'onAddStep' }}><span class="material-symbols-outlined" aria-hidden="true">add</span><span ${{ textContent: 'addStepActionText' }}></span></sn-button>
    </div>
    <div class="rp-grid">
      <sn-field process-inner-html="false" variant="compact" ${{ '@hidden': '!isGlobal' }}>
        <span slot="label" ${{ textContent: 'costCeilingText' }}></span>
        <select ${{ ref: 'costCeiling', onchange: 'onCostCeiling' }}></select>
      </sn-field>
      <sn-field process-inner-html="false" variant="compact">
        <span slot="label" ${{ textContent: 'resourceText' }}></span>
        <select data-field="resource" ${{ ref: 'resource', onchange: 'onField' }}></select>
      </sn-field>
      <sn-field process-inner-html="false" variant="compact">
        <span slot="label" ${{ textContent: 'pinText' }}></span>
        <select data-field="pin" ${{ ref: 'pin', onchange: 'onField' }}></select>
      </sn-field>
      <sn-field process-inner-html="false" variant="compact">
        <span slot="label" ${{ textContent: 'overrideByText' }}></span>
        <input type="text" data-field="approvedBy" ${{ ref: 'overrideBy', onchange: 'onOverride' }}>
      </sn-field>
      <sn-field process-inner-html="false" variant="compact">
        <span slot="label" ${{ textContent: 'overrideReasonText' }}></span>
        <input type="text" data-field="reason" ${{ ref: 'overrideReason', onchange: 'onOverride' }}>
      </sn-field>
      <sn-field process-inner-html="false" variant="compact">
        <span slot="label" ${{ textContent: 'maxCostText' }}></span>
        <select data-field="maxCost" ${{ ref: 'maxCost', onchange: 'onField' }}></select>
      </sn-field>
      <sn-field process-inner-html="false" variant="compact">
        <span slot="label" ${{ textContent: 'qualityText' }}></span>
        <select data-field="quality" ${{ ref: 'quality', onchange: 'onField' }}></select>
      </sn-field>
      <sn-field process-inner-html="false" variant="compact">
        <span slot="label" ${{ textContent: 'rolesText' }}></span>
        <input type="text" spellcheck="false" data-field="roles" ${{ ref: 'roles', '@placeholder': 'rolesPlaceholderText', onchange: 'onField' }}>
      </sn-field>
    </div>
    ${choiceList('fallbackRows', 'fallbackText')}
    <label class="rp-check">
      <input type="checkbox" data-field="fallbackOnPin" ${{ ref: 'fallbackOnPin', onchange: 'onField' }}>
      <span ${{ textContent: 'fallbackOnPinText' }}></span>
    </label>
    ${choiceList('allowRows', 'allowText')}
    ${choiceList('effectRows', 'effectsText')}
    <div class="rp-note" ${{ textContent: 'listNoteText' }}></div>
    <sn-section-header ${{ '@heading': 'previewText' }}></sn-section-header>
    <sn-data-table ${{ ref: 'routeTable' }}></sn-data-table>
    <div class="rp-note" data-status="error" ${{ textContent: 'errorsText', '@hidden': '!errorsText' }}></div>
    <pg-capability-grants ${{ ref: 'grants' }}></pg-capability-grants>
    <div slot="footer" class="cp-actions">
      <span class="rp-status" role="status" ${{ '@data-status': 'statusKind', textContent: 'statusText' }}></span>
      <sn-button process-inner-html="false" ${{ onclick: 'onReload' }}><span class="material-symbols-outlined" aria-hidden="true">refresh</span><span ${{ textContent: 'reloadText' }}></span></sn-button>
      <sn-button process-inner-html="false" variant="primary" ${{ onclick: 'onSave', '@disabled': '!dirty', '@loading': 'saving' }}><span class="material-symbols-outlined" aria-hidden="true">save</span><span ${{ textContent: 'saveText' }}></span></sn-button>
    </div>
  </sn-card>
`;
