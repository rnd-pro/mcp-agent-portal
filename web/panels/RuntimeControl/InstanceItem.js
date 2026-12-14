import { Symbiote, html } from '@symbiotejs/symbiote';
import { sharedUiStyles as cssShared } from 'symbiote-ui/ui/helpers';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/surface';
import { tPortal } from '../../common/localization.js';
import css from './RuntimeControl.css.js';

export class InstanceItem extends Symbiote {
  init$ = {
    name: 'unknown',
    status: 'Active',
    pid: '-',
    port: '-',
    agents: '0',
    uptime: '-',
    project: '-',
    command: '-',
    prefix: '-',
    location: '-',
  };
}

InstanceItem.template = html`
<sn-card process-inner-html="false" class="rtc-instance">
  <div class="rtc-instance-head">
    <div class="rtc-instance-name" ${{ textContent: 'name', title: 'name' }}></div>
    <div class="rtc-status"><span class="rtc-status-dot"></span><span ${{ textContent: 'status' }}></span></div>
  </div>
  <div class="rtc-metrics">
    <sn-metric process-inner-html="false" variant="stacked"><span slot="label">${tPortal('runtime.pid')}</span><span slot="value" ${{ textContent: 'pid', title: 'pid' }}></span></sn-metric>
    <sn-metric process-inner-html="false" variant="stacked"><span slot="label">${tPortal('text.port')}</span><span slot="value" ${{ textContent: 'port', title: 'port' }}></span></sn-metric>
    <sn-metric process-inner-html="false" variant="stacked"><span slot="label">${tPortal('text.agents')}</span><span slot="value" ${{ textContent: 'agents', title: 'agents' }}></span></sn-metric>
    <sn-metric process-inner-html="false" variant="stacked"><span slot="label">${tPortal('text.uptime')}</span><span slot="value" ${{ textContent: 'uptime', title: 'uptime' }}></span></sn-metric>
    <sn-metric process-inner-html="false" variant="stacked"><span slot="label">${tPortal('text.project')}</span><span slot="value" ${{ textContent: 'project', title: 'project' }}></span></sn-metric>
    <sn-metric process-inner-html="false" variant="stacked"><span slot="label">${tPortal('runtime.command')}</span><span slot="value" ${{ textContent: 'command', title: 'command' }}></span></sn-metric>
    <sn-metric process-inner-html="false" variant="stacked"><span slot="label">${tPortal('runtime.prefix')}</span><span slot="value" ${{ textContent: 'prefix', title: 'prefix' }}></span></sn-metric>
    <sn-metric process-inner-html="false" variant="stacked"><span slot="label">${tPortal('runtime.location')}</span><span slot="value" ${{ textContent: 'location', title: 'location' }}></span></sn-metric>
  </div>
</sn-card>
`;

InstanceItem.rootStyles = cssShared + css;
InstanceItem.reg('rc-instance-item');

export default InstanceItem;
