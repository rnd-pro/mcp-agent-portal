import { html } from '@symbiotejs/symbiote';

// The section reuses the resource editor's grid, choice, check and note styles (ResourcePolicy.css.js).
const choiceList = (rows, labelKey) => html`
  <div class="rp-choices">
    <span class="rp-choices-label" ${{ textContent: labelKey }}></span>
    <div class="rp-providers" ${{ itemize: rows }}>
      <template>
        <label class="rp-check">
          <input type="checkbox" ${{ checked: 'checked', value: 'id', '@data-field': 'field', onchange: '^onRoleToggle' }}>
          <span>{{id}}</span>
        </label>
      </template>
    </div>
  </div>
`;

export default html`
  <sn-section-header ${{ '@heading': 'rolesText' }}></sn-section-header>
  <div class="rp-note" ${{ textContent: 'rolesNoteText' }}></div>
  <div class="rp-grid">
    <sn-field process-inner-html="false" variant="compact">
      <span slot="label" ${{ textContent: 'roleText' }}></span>
      <select ${{ ref: 'role', onchange: 'onRoleChange' }}></select>
    </sn-field>
    <sn-field process-inner-html="false" variant="compact">
      <span slot="label" ${{ textContent: 'addRoleText' }}></span>
      <input type="text" spellcheck="false" ${{ ref: 'roleName', '@placeholder': 'addRolePlaceholderText' }}>
    </sn-field>
    <sn-button process-inner-html="false" ${{ onclick: 'onAddRole' }}><span class="material-symbols-outlined" aria-hidden="true">add</span><span ${{ textContent: 'addRoleActionText' }}></span></sn-button>
    <sn-button process-inner-html="false" ${{ onclick: 'onRemoveRole', '@hidden': '!hasRole' }}><span class="material-symbols-outlined" aria-hidden="true">delete</span><span ${{ textContent: 'removeRoleText' }}></span></sn-button>
  </div>
  <div ${{ '@hidden': '!hasRole' }}>
    ${choiceList('grantRows', 'grantListText')}
    ${choiceList('decideRows', 'decideListText')}
  </div>
  <sn-section-header ${{ '@heading': 'previewText' }}></sn-section-header>
  <div class="rp-note" ${{ textContent: 'previewNoteText' }}></div>
  <sn-data-table ${{ ref: 'grantTable' }}></sn-data-table>
  <sn-section-header ${{ '@heading': 'requestsText' }}></sn-section-header>
  <div class="rp-note" ${{ textContent: 'requestsNoteText' }}></div>
  <sn-data-table ${{ ref: 'requestTable' }}></sn-data-table>
  <div class="rp-grid" ${{ '@hidden': '!hasPending' }}>
    <sn-field process-inner-html="false" variant="compact">
      <span slot="label" ${{ textContent: 'pendingText' }}></span>
      <select ${{ ref: 'pending' }}></select>
    </sn-field>
    <sn-field process-inner-html="false" variant="compact">
      <span slot="label" ${{ textContent: 'decidedByText' }}></span>
      <input type="text" ${{ ref: 'decidedBy' }}>
    </sn-field>
    <sn-field process-inner-html="false" variant="compact">
      <span slot="label" ${{ textContent: 'noteText' }}></span>
      <input type="text" ${{ ref: 'note' }}>
    </sn-field>
    <sn-button process-inner-html="false" variant="primary" data-decision="approve" ${{ onclick: 'onDecide', '@loading': 'deciding' }}><span class="material-symbols-outlined" aria-hidden="true">check</span><span ${{ textContent: 'approveText' }}></span></sn-button>
    <sn-button process-inner-html="false" data-decision="reject" ${{ onclick: 'onDecide', '@loading': 'deciding' }}><span class="material-symbols-outlined" aria-hidden="true">close</span><span ${{ textContent: 'rejectText' }}></span></sn-button>
  </div>
  <sn-section-header ${{ '@heading': 'traceText' }}></sn-section-header>
  <sn-data-table ${{ ref: 'traceTable' }}></sn-data-table>
  <div class="cp-actions">
    <span class="rp-status" role="status" ${{ '@data-status': 'statusKind', textContent: 'statusText' }}></span>
    <sn-button process-inner-html="false" ${{ onclick: 'onRefresh' }}><span class="material-symbols-outlined" aria-hidden="true">refresh</span><span ${{ textContent: 'refreshText' }}></span></sn-button>
  </div>
`;
