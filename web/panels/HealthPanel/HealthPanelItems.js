import { Symbiote, html } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/surface';
import 'symbiote-ui/ui/layout';

export class HealthMetricItem extends Symbiote {
  init$ = {
    label: '',
    value: '—',
    status: '',
  };
}

HealthMetricItem.template = html`
  <sn-metric process-inner-html="false" ${{ '@status': 'status' }}>
    <span slot="label" ${{ textContent: 'label' }}></span>
    <span slot="value" ${{ textContent: 'value' }}></span>
  </sn-metric>
`;
HealthMetricItem.reg('pg-health-metric-item');

export class HealthMetricCard extends Symbiote {
  init$ = {
    icon: '',
    title: '',
    metrics: [],
  };
}

HealthMetricCard.template = html`
  <sn-card process-inner-html="false">
    <sn-section-header ${{ '@icon': 'icon', '@heading': 'title' }}></sn-section-header>
    <div class="pg-health-metrics" ${{ itemize: 'metrics', 'item-tag': 'pg-health-metric-item' }}></div>
  </sn-card>
`;
HealthMetricCard.reg('pg-health-metric-card');
