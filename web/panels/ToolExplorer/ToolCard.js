import { Symbiote, html } from '@symbiotejs/symbiote';
import { sharedUiStyles as cssShared } from 'symbiote-ui/ui/helpers';
import 'symbiote-ui/ui/surface';
import 'symbiote-ui/ui/layout';
import { tPortal } from '../../common/localization.js';

export class ToolCard extends Symbiote {
  init$ = {
    name: '',
    description: '',
    schemaJson: '{}',
  };
}

ToolCard.template = html`
<sn-card process-inner-html="false">
  <div class="te-tool-name" ${{ textContent: 'name' }}></div>
  <div class="te-tool-desc" ${{ textContent: 'description' }}></div>
  <div>
    <sn-section-header heading="${tPortal('toolExplorer.inputSchema')}"></sn-section-header>
    <div class="te-schema-block" ${{ textContent: 'schemaJson' }}></div>
  </div>
</sn-card>
`;

let css = `
:host,
te-tool-card {
  display: block;
}
.te-tool-name {
  font-weight: 600;
  font-size: var(--sn-text-lg);
  color: var(--sn-sys-accent);
  font-family: var(--sn-font-mono);
}
.te-tool-desc {
  font-size: var(--sn-text-sm);
  color: var(--sn-sys-on-surface-dim);
  line-height: 1.5;
  margin-top: var(--sn-step-4);
  margin-bottom: var(--sn-step-6);
}
.te-schema-block {
  background: var(--sn-sys-surface);
  padding: var(--sn-step-5);
  border-radius: var(--sn-radius-md);
  font-family: var(--sn-font-mono);
  font-size: var(--sn-text-xs);
  overflow-x: auto;
  color: var(--sn-sys-on-surface);
  white-space: pre-wrap;
  border: 1px solid var(--sn-sys-outline);
}
te-tool-card sn-section-header {
  margin-bottom: var(--sn-step-3);
}
`;
ToolCard.rootStyles = cssShared + css;

ToolCard.reg('te-tool-card');
export default ToolCard;
