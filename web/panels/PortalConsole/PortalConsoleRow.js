import { Symbiote, html } from '@symbiotejs/symbiote';

export class PortalConsoleRow extends Symbiote {
  init$ = {
    level: 'info',
    timeText: '',
    sourceText: '',
    text: '',
  };
}

PortalConsoleRow.template = html`
  <div class="pc-row" ${{ '@data-level': 'level' }}>
    <span class="pc-time" ${{ textContent: 'timeText' }}></span>
    <span class="pc-source" ${{ textContent: 'sourceText' }}></span>
    <span ${{ textContent: 'text' }}></span>
  </div>
`;
PortalConsoleRow.reg('pg-console-row');
