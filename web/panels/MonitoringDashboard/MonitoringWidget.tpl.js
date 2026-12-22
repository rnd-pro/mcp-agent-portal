import { html } from '@symbiotejs/symbiote';

export let monitorRowTemplate = html`
<details ref="details" ${{ '@hidden': 'hideTable', ontoggle: 'onToggle' }}>
  <summary ${{ textContent: 'label' }}></summary>
  <div ${{ textContent: 'value' }}></div>
  <sn-data-table ref="table"></sn-data-table>
</details>
<div class="md-row" ${{ '@hidden': 'hideRow' }}>
  <a ${{ textContent: 'label', '@href': 'href', '@hidden': 'hideLink' }}></a>
  <span ${{ textContent: 'label', '@hidden': 'hidePlainLabel' }}></span>
  <span ${{ textContent: 'value' }}></span>
</div>
`;

export default html`
  <a ref="details" class="md-details" ${{ '@href': 'detailsHref' }}>
    <span ref="title" ${{ textContent: 'titleText' }}></span>
    <span class="material-symbols-outlined" aria-hidden="true">open_in_new</span>
  </a>
  <div ref="message" class="md-message" role="status" ${{ textContent: 'messageText', '@data-issue': 'hasIssue' }}></div>
  <div ref="content" class="md-content">
    <div class="md-rows" ${{ itemize: 'rows', 'item-tag': 'pg-monitor-row', '@hidden': 'hideRows' }}></div>
    <div ref="customContent" ${{ '@hidden': 'hideCustom' }}></div>
  </div>
`;
