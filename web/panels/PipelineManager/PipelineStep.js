import { Symbiote, html } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/surface';
import 'symbiote-ui/ui/layout';

export class PipelineStep extends Symbiote {
  init$ = {
    name: '',
    prompt: '',
    triggerText: '',
    skillText: '',
    timeoutText: '',
    maxBouncesText: '',
  };
}

PipelineStep.template = html`
<sn-card process-inner-html="false">
  <sn-section-header slot="title" process-inner-html="false" ${{ '@heading': 'name' }}>
    <sn-badge variant="warning" ${{ textContent: 'triggerText', hidden: '!triggerText' }}></sn-badge>
  </sn-section-header>
  <div class="pm-step-prompt" ${{ textContent: 'prompt' }}></div>
  <div class="pm-step-badges">
    <sn-badge variant="info" ${{ textContent: 'skillText', hidden: '!skillText' }}></sn-badge>
    <sn-badge ${{ textContent: 'timeoutText', hidden: '!timeoutText' }}></sn-badge>
    <sn-badge ${{ textContent: 'maxBouncesText', hidden: '!maxBouncesText' }}></sn-badge>
  </div>
</sn-card>
`;

PipelineStep.rootStyles = `
:host,
pm-pipeline-step {
  display: block;
}

pm-pipeline-step sn-section-header {
  margin-block-end: var(--sn-step-4);
}

.pm-step-prompt {
  margin-block-end: var(--sn-step-6);
  color: var(--sn-sys-on-surface);
  font-family: var(--sn-font-mono);
  white-space: pre-wrap;
}

.pm-step-badges {
  display: flex;
  gap: var(--sn-step-4);
  flex-wrap: wrap;
}
`;

PipelineStep.reg('pm-pipeline-step');

export default PipelineStep;
