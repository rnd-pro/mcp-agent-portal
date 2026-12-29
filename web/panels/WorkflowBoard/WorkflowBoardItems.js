import { Symbiote, html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';
import { localizeWorkflowEnum } from './workflow-card-presentation.js';

const COLUMN_TRIGGERS = ['manual', 'on_enter', 'lease_required'];
const COLUMN_ACTIONS = ['', 'await_human', 'classify', 'scope', 'orchestrate', 'execute', 'audit', 'publish', 'close'];
const COLUMN_MODES = ['manual', 'gated', 'auto'];
const COLUMN_APPROVAL_MODES = ['', 'plan', 'auto_edit', 'yolo'];

function renderOptionsHtml(values, labelFn = (value) => localizeWorkflowEnum(value || 'default')) {
  return values.map((value) => `<option value="${value}">${labelFn(value)}</option>`).join('');
}

export class WbChip extends Symbiote {
  init$ = {
    label: '',
    kind: '',
    icon: '',
    title: '',
    '+noIcon': () => !this.$.icon,
  };

  renderCallback() {
    this.sub('kind', (value) => {
      if (value) this.dataset.kind = value;
      else delete this.dataset.kind;
    });
    this.sub('title', (value) => {
      this.title = value || '';
    });
  }
}

WbChip.template = html`
  <span class="material-symbols-outlined" aria-hidden="true" ${{ textContent: 'icon', '@hidden': '+noIcon' }}></span>
  <span ${{ textContent: 'label' }}></span>
`;
WbChip.reg('pg-wb-chip');

export class WbHistoryRow extends Symbiote {
  init$ = {
    title: '',
    meta: '',
    empty: '',
    '+hasEmpty': () => Boolean(this.$.empty),
    '+noEmpty': () => !this.$.empty,
  };
}

WbHistoryRow.template = html`
  <strong ${{ textContent: 'title', '@hidden': '+hasEmpty' }}></strong>
  <span ${{ textContent: 'meta', '@hidden': '+hasEmpty' }}></span>
  <span ${{ textContent: 'empty', '@hidden': '+noEmpty' }}></span>
`;
WbHistoryRow.reg('pg-wb-history-row');

export class WbColumnHeader extends Symbiote {
  init$ = {
    columnId: '',
    title: '',
    description: '',
    count: '0',
    policyLabel: '',
    policyKind: '',
    policyIcon: '',
    policyTitle: '',
    trigger: 'manual',
    action: '',
    mode: 'manual',
    approvalMode: '',
    agents: '',
    parallelLimit: '',
    coordinator: 'project',
    executionTarget: '',
    executionTargets: [],
    advance: 'auto',
    resourceGroup: '',
    consultation: '',
    escalation: '',
    showCoordinator: false,
    showExecutionTarget: false,
    showParallelStage: false,
    settingsLabel: tPortal('workflow.column.settings'),
    '+noDescription': () => !this.$.description,
    '+noPolicyIcon': () => !this.$.policyIcon,
    '+hideCoordinator': () => !this.$.showCoordinator,
    '+hideExecutionTarget': () => !this.$.showExecutionTarget,
    '+hideParallelStage': () => !this.$.showParallelStage,
    onSettingsToggle: (event) => {
      let open = Boolean(/** @type {HTMLDetailsElement} */ (event?.target)?.open);
      this.dispatchEvent(new CustomEvent('wb-column-settings-toggle', {
        bubbles: true,
        detail: { columnId: this.$.columnId, open },
      }));
    },
    onAddParallelStage: () => {
      let stageId = this.ref.parallelStageInput?.value?.trim() || '';
      this.dispatchEvent(new CustomEvent('wb-add-parallel-stage', {
        bubbles: true,
        detail: {
          columnId: this.$.columnId,
          stageId,
          control: this.ref.addRouteBtn,
        },
      }));
    },
  };

  renderCallback() {
    this.sub('policyKind', (value) => {
      if (!this.ref.policyChip) return;
      if (value) this.ref.policyChip.dataset.kind = value;
      else delete this.ref.policyChip.dataset.kind;
    });
    this.sub('executionTargets', (targets) => {
      let select = this.ref.executionTargetSelect;
      if (!select) return;
      select.options.length = 0;
      select.add(new Option(localizeWorkflowEnum('default'), ''));
      for (let item of Array.isArray(targets) ? targets : []) {
        select.add(new Option(item.title, item.id));
      }
      select.value = this.$.executionTarget || '';
    });
    this.sub('executionTarget', (value) => {
      if (this.ref.executionTargetSelect) this.ref.executionTargetSelect.value = value || '';
    });
    for (let [key, refName] of [
      ['trigger', 'triggerSelect'],
      ['action', 'actionSelect'],
      ['mode', 'modeSelect'],
      ['approvalMode', 'approvalSelect'],
      ['coordinator', 'coordinatorSelect'],
      ['advance', 'advanceSelect'],
      ['agents', 'agentsInput'],
      ['parallelLimit', 'parallelLimitInput'],
      ['resourceGroup', 'resourceGroupInput'],
      ['consultation', 'consultationInput'],
      ['escalation', 'escalationInput'],
    ]) {
      this.sub(key, (value) => {
        if (this.ref[refName]) this.ref[refName].value = value ?? '';
      });
    }
  }
}

WbColumnHeader.template = html`
  <div class="wb-column-copy">
    <div class="sn-kanban-column-title" ${{ textContent: 'title' }}></div>
    <div class="sn-kanban-column-description" ${{ textContent: 'description', '@hidden': '+noDescription' }}></div>
    <div class="wb-column-policy">
      <span class="wb-chip" ref="policyChip" ${{ '@title': 'policyTitle' }}>
        <span class="material-symbols-outlined" aria-hidden="true" ${{ textContent: 'policyIcon', '@hidden': '+noPolicyIcon' }}></span>
        <span ${{ textContent: 'policyLabel' }}></span>
      </span>
    </div>
  </div>
  <div class="wb-column-tools">
    <span class="sn-kanban-column-count" ${{ textContent: 'count' }}></span>
  </div>
  <details
    class="wb-column-settings"
    ${{ '@data-column-settings-panel': 'columnId', ontoggle: 'onSettingsToggle' }}>
    <summary class="wb-column-settings-summary" ${{ '@title': 'settingsLabel', '@aria-label': 'settingsLabel' }}>
      <span class="material-symbols-outlined" aria-hidden="true">settings</span>
    </summary>
    <div class="wb-settings-form" ${{ '@data-column-settings-form': 'columnId' }}>
      <label class="wb-setting-field">
        <span>${tPortal('workflow.column.trigger')}</span>
        <select class="wb-setting-control" ref="triggerSelect" data-column-field="trigger">
          ${renderOptionsHtml(COLUMN_TRIGGERS)}
        </select>
      </label>
      <label class="wb-setting-field">
        <span>${tPortal('workflow.column.action')}</span>
        <select class="wb-setting-control" ref="actionSelect" data-column-field="action">
          ${renderOptionsHtml(COLUMN_ACTIONS)}
        </select>
      </label>
      <label class="wb-setting-field">
        <span>${tPortal('workflow.column.mode')}</span>
        <select class="wb-setting-control" ref="modeSelect" data-column-field="mode">
          ${renderOptionsHtml(COLUMN_MODES)}
        </select>
      </label>
      <label class="wb-setting-field">
        <span>${tPortal('workflow.column.approval')}</span>
        <select class="wb-setting-control" ref="approvalSelect" data-column-field="approvalMode">
          ${renderOptionsHtml(COLUMN_APPROVAL_MODES)}
        </select>
      </label>
      <label class="wb-setting-field">
        <span>${tPortal('workflow.column.agentPool')}</span>
        <input class="wb-setting-control" ref="agentsInput" data-column-field="agents" placeholder="orchestrator, reviewer" />
      </label>
      <label class="wb-setting-field">
        <span>${tPortal('workflow.column.parallelLimit')}</span>
        <input class="wb-setting-control" ref="parallelLimitInput" data-column-field="parallelLimit" type="number" min="1" placeholder="${tPortal('workflow.settings.parallelLimitAuto')}" />
      </label>
      <label class="wb-setting-field" ${{ '@hidden': '+hideCoordinator' }}>
        <span>${tPortal('workflow.column.coordinator')}</span>
        <select class="wb-setting-control" ref="coordinatorSelect" data-column-field="coordinator">
          <option value="project">${tPortal('inspector.orchestrator')}</option>
          <option value="tracker_main">${tPortal('workflow.enum.tracker_main')}</option>
          <option value="main">${tPortal('workflow.enum.main')}</option>
        </select>
      </label>
      <label class="wb-setting-field" ${{ '@hidden': '+hideExecutionTarget' }}>
        <span>${tPortal('workflow.column.executionTarget')}</span>
        <select class="wb-setting-control" ref="executionTargetSelect" data-column-field="executionTarget"></select>
      </label>
      <label class="wb-setting-field">
        <span>${tPortal('workflow.column.advance')}</span>
        <select class="wb-setting-control" ref="advanceSelect" data-column-field="advance">
          ${renderOptionsHtml(['auto', 'manual'])}
        </select>
      </label>
      <label class="wb-setting-field">
        <span>${tPortal('workflow.column.resourceGroup')}</span>
        <input class="wb-setting-control" ref="resourceGroupInput" data-column-field="resourceGroup" />
      </label>
      <label class="wb-setting-field">
        <span>${tPortal('workflow.column.consultation')}</span>
        <input class="wb-setting-control" ref="consultationInput" data-column-field="consultation" />
      </label>
      <label class="wb-setting-field">
        <span>${tPortal('workflow.column.escalation')}</span>
        <input class="wb-setting-control" ref="escalationInput" data-column-field="escalation" />
      </label>
      <label class="wb-setting-field" ${{ '@hidden': '+hideParallelStage' }}>
        <span>${tPortal('workflow.column.routeId')}</span>
        <input class="wb-setting-control" ref="parallelStageInput" data-column-field="parallelStage" placeholder="execute-api" />
      </label>
      <sn-button
        ref="addRouteBtn"
        process-inner-html="false"
        ${{ '@hidden': '+hideParallelStage', onclick: 'onAddParallelStage' }}>
        <span class="material-symbols-outlined" aria-hidden="true">add</span>
        ${tPortal('workflow.column.addRoute')}
      </sn-button>
    </div>
    <div class="wb-action-row">
      <sn-button
        variant="primary"
        process-inner-html="false"
        ${{ '@data-column-settings-save': 'columnId' }}>
        <span class="material-symbols-outlined" aria-hidden="true">save</span>
        ${tPortal('workflow.column.save')}
      </sn-button>
    </div>
  </details>
`;
WbColumnHeader.reg('pg-wb-column-header');
