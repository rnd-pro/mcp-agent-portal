import { Symbiote, html } from '@symbiotejs/symbiote';
import { sharedUiStyles as cssShared } from 'symbiote-ui/ui/helpers';
import 'symbiote-ui/ui/surface';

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
    <div class="te-schema-title">Input Schema</div>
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
  font-size: 14px;
  color: var(--sn-sys-accent);
  font-family: var(--sn-font-mono);
}
.te-tool-desc {
  font-size: 12px;
  opacity: 0.8;
  line-height: 1.5;
  margin-top: 8px;
  margin-bottom: 12px;
}
.te-schema-block {
  background: var(--sn-sys-surface);
  padding: 10px;
  border-radius: 6px;
  font-family: var(--sn-font-mono);
  font-size: 11px;
  overflow-x: auto;
  color: var(--sn-sys-on-surface);
  white-space: pre-wrap;
  border: 1px solid var(--sn-sys-outline);
}
.te-schema-title {
  font-size: 11px;
  text-transform: uppercase;
  color: var(--sn-sys-on-surface-dim);
  margin-bottom: 6px;
}
`;
ToolCard.rootStyles = cssShared + css;

ToolCard.reg('te-tool-card');
export default ToolCard;
