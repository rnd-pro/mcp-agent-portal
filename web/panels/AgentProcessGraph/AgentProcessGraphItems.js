import { Symbiote, html } from '@symbiotejs/symbiote';

export class ApgStatItem extends Symbiote {
  init$ = {
    label: '',
    value: '',
  };
}

ApgStatItem.template = html`
  <span class="graph-explorer-stat">
    <span class="graph-explorer-stat-val" ${{ textContent: 'value' }}></span>
    <span> </span>
    <span ${{ textContent: 'label' }}></span>
  </span>
`;
ApgStatItem.reg('apg-stat-item');

export class ApgMapMetric extends Symbiote {
  init$ = {
    label: '',
    value: '0',
  };
}

ApgMapMetric.template = html`
  <span class="apg-map-summary-metric">
    <strong ${{ textContent: 'value' }}></strong>
    <span ${{ textContent: 'label' }}></span>
  </span>
`;
ApgMapMetric.reg('apg-map-metric');

export class ApgMapToolRow extends Symbiote {
  init$ = {
    text: '',
  };
}

ApgMapToolRow.template = html`
  <div class="apg-map-summary-row" ${{ textContent: 'text' }}></div>
`;
ApgMapToolRow.reg('apg-map-tool-row');

export class ApgMapSubagent extends Symbiote {
  init$ = {
    title: '',
    toolText: '',
  };
}

ApgMapSubagent.template = html`
  <div class="apg-map-summary-subagent">
    <span class="apg-map-summary-subagent-title" ${{ textContent: 'title' }}></span>
    <span class="apg-map-summary-subagent-tool" ${{ '@hidden': '!toolText', textContent: 'toolText' }}></span>
  </div>
`;
ApgMapSubagent.reg('apg-map-subagent');

export class ApgMapHint extends Symbiote {
  init$ = {
    title: '',
    promptPreview: '',
  };
}

ApgMapHint.template = html`
  <div class="apg-map-summary-hint">
    <span class="apg-map-summary-hint-title" ${{ textContent: 'title' }}></span>
    <span class="apg-map-summary-hint-prompt" ${{ '@hidden': '!promptPreview', textContent: 'promptPreview' }}></span>
  </div>
`;
ApgMapHint.reg('apg-map-hint');

export class ApgStepEvent extends Symbiote {
  init$ = {
    text: '',
  };
}

ApgStepEvent.template = html`
  <div ${{ textContent: 'text' }}></div>
`;
ApgStepEvent.reg('apg-step-event');

export class ApgStepItem extends Symbiote {
  init$ = {
    id: '',
    title: '',
    status: '',
    description: '',
    usageText: '',
    isOpen: false,
    hasEvents: false,
    events: [],
  };
}

ApgStepItem.template = html`
  <li ${{ '@data-status': 'status' }}>
    <details ${{ '@data-id': 'id', '@open': 'isOpen' }}>
      <summary ${{ '@data-empty': '!hasEvents' }}>
        <span ${{ textContent: 'title' }}></span>
        <b ${{ textContent: 'status' }}></b>
        <small ${{ textContent: 'description' }}></small>
        <small ${{ '@hidden': '!usageText', textContent: 'usageText' }}></small>
      </summary>
      <div ${{ '@hidden': '!hasEvents', itemize: 'events', 'item-tag': 'apg-step-event' }}></div>
    </details>
  </li>
`;
ApgStepItem.reg('apg-step-item');
