import { html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';

export const CONSOLE_LEVELS = ['debug', 'info', 'warn', 'error'];

const levelOptions = CONSOLE_LEVELS
  .map((level) => `<option value="${level}">${level}</option>`)
  .join('');

export default html`
<div class="pc-bar">
  <select ref="level" aria-label="${tPortal('console.level')}">${levelOptions}</select>
  <select ref="source" aria-label="${tPortal('console.source')}">
    <option value="">${tPortal('console.allSources')}</option>
  </select>
  <input ref="filter" type="search" placeholder="${tPortal('console.filterPlaceholder')}" aria-label="${tPortal('console.filter')}">
  <sn-button ref="copyBtn" size="sm" variant="ghost">${tPortal('console.copy')}</sn-button>
  <sn-button ref="clearBtn" size="sm" variant="ghost">${tPortal('console.clear')}</sn-button>
  <span class="pc-issues" ref="issues" ${{ '@data-state': 'issuesState', textContent: 'issuesText' }}></span>
  <span class="pc-count" ref="count" ${{ textContent: 'countText' }}></span>
</div>
<div class="pc-rows" ref="rows" role="log" aria-live="off" ${{ itemize: 'logRows', 'item-tag': 'pg-console-row' }}></div>
`;
