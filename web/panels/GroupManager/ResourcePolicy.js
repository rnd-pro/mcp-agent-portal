import { Symbiote, html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';
import { POLICY_EDIT_EVENT, fillSelect } from './PolicyRows.js';
import { applyConsultationEdit, consultationPreviewText } from './consultation-draft.js';
import './ConsultationPolicy.js';
import {
  applyLayerEdit,
  applyModelEdit,
  applyRowEdit,
  delegationTableRows,
  layerFields,
  layerOf,
  layerProjectId,
  modelRows,
  previewTableRows,
  roleRows,
  runLimitTableRows,
  stageRows,
} from './resource-policy-draft.js';
import { COUNTS_FROM_LABELS, DELEGATION_COLUMNS, DELEGATION_INPUTS, LAUNCH_PATH_LABELS, PREVIEW_COLUMNS, RUN_LIMIT_COLUMNS } from './policy-columns.js';
import styles from './ResourcePolicy.css.js';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/surface';

const ENDPOINT = '/api/settings/resource-policy';
const PREVIEW_DELAY_MS = 250;
const COMPLEXITIES = ['normal', 'low', 'high'];
async function requestJson(url, options) {
  let response = await fetch(url, options);
  let data = await response.json().catch(() => ({}));
  if (!response.ok) {
    let error = new Error(data.errors?.join(' ') || data.error || `HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return data;
}

function postJson(url, body) {
  return requestJson(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
    },
    body: JSON.stringify(body),
  });
}

// The resource editor's policy section: enabled providers, the exact model of each tier, and per layer
// (global or one project) the tier ceilings, tool ceilings, stage and role assignments, run limits,
// escalation, consultations and the observed-model action. The preview shows the effective route of
// every stage, the layer each value comes from and Agent Pool's launch verdict for the unsaved draft.
export class ResourcePolicy extends Symbiote {
  init$ = {
    isGlobal: true,
    layerNote: '',
    dirty: false,
    statusText: '',
    statusKind: 'muted',
    authText: '',
    subagentText: '',
    providerRows: [],
    stageRows: [],
    roleRows: [],
    modelRows: [],
    tierNames: [],
    onProviderToggle: (event) => this.toggleProvider(event.target.dataset.provider, event.target.checked),
  };

  _catalog = null;
  _revision = null;
  _draft = null;
  _effective = null;
  _providers = null;
  _layer = 'global';
  _previewTimer = null;

  renderCallback() {
    this.ref.table.setColumns(PREVIEW_COLUMNS);
    this.ref.delegationTable.setColumns(DELEGATION_COLUMNS);
    this.ref.limitTable.setColumns(RUN_LIMIT_COLUMNS);
    this.addEventListener(POLICY_EDIT_EVENT, event => this.onRowEdit(event.detail));
    fillSelect(this.ref.complexity, COMPLEXITIES.slice(1), '', COMPLEXITIES[0]);
  }

  /**
   * @param {{projectId?: string|null}} [options] open on this project's layer
   */
  async load({ projectId = null } = {}) {
    if (projectId) this._layer = layerOf(projectId);
    // Unsaved edits stay; a link to a project's layer then only selects that layer.
    if (this.$.dirty) {
      if ([...this.ref.layer.options].some(option => option.value === this._layer)) this.ref.layer.value = this._layer;
      this.onLayerChange();
      return;
    }
    this.setStatus('Loading the resource policy...', 'muted');
    try {
      let data = await requestJson(ENDPOINT);
      this._catalog = data.catalog;
      this._revision = data.revision;
      this._draft = structuredClone(data.document);
      this._effective = data.preview.policy;
      this._providers = data.preview.providers;
      this.fillLayers(data.projects ?? []);
      this.$.dirty = false;
      this.renderLayer();
      this.setStatus('', 'muted');
      // The loaded preview is the global one; a project layer previews its own scope.
      if (this._layer === 'global') this.showPreview(data.preview);
      else await this.preview();
    } catch (error) {
      this.setStatus(`Resource policy unavailable: ${error.message}`, 'error');
    }
  }

  setStatus(text, kind) {
    this.set$({
      statusText: text,
      statusKind: kind,
    });
  }

  fillLayers(projects) {
    let projectIds = new Set([
      ...projects.map(project => project.id),
      ...Object.keys(this._draft.modelRouting?.projects ?? {}),
    ]);
    let select = this.ref.layer;
    select.replaceChildren();
    let global = document.createElement('option');
    global.value = 'global';
    global.textContent = 'Global';
    select.append(global);
    for (let id of [...projectIds].sort()) {
      let option = document.createElement('option');
      option.value = layerOf(id);
      option.textContent = `Project: ${projects.find(project => project.id === id)?.name ?? id}`;
      select.append(option);
    }
    if (![...select.options].some(option => option.value === this._layer)) this._layer = 'global';
    select.value = this._layer;
  }

  onLayerChange() {
    this._layer = this.ref.layer.value;
    this.renderLayer();
    this.schedulePreview();
  }

  renderLayer() {
    let layer = this._layer;
    let catalog = this._catalog;
    let modelRouting = this._draft.modelRouting;
    let isGlobal = layer === 'global';
    let withOptions = row => ({
      ...row,
      tierOptions: catalog.tiers,
      modeOptions: catalog.approvalModes,
    });
    let enabled = new Set(this._draft.providers?.enabled ?? this._providers?.enabled ?? []);
    let roles = roleRows(modelRouting, this._effective, layer);
    this.set$({
      isGlobal,
      layerNote: isGlobal
        ? 'Global layer: every project inherits these values unless its own layer sets them. An empty field shows the built-in default.'
        : 'Project layer: an empty field inherits the value shown in it from the global layer; a value set here applies to this project only. The routes table marks the values this layer sets.',
      providerRows: catalog.providers.map(id => ({
        id,
        enabled: enabled.has(id),
      })),
      stageRows: stageRows(modelRouting, this._effective, layer, this.modelStages()).map(withOptions),
      roleRows: roles.map(withOptions),
      modelRows: isGlobal ? modelRows(modelRouting, this._effective, catalog.tiers) : [],
      tierNames: catalog.tiers.map(name => ({
        name,
      })),
    });
    let fields = layerFields(modelRouting, this._effective, layer);
    fillSelect(this.ref.maxTier, catalog.tiers.filter(tier => tier !== 'premium'), fields.maxTier, `inherit (${fields.maxTierPlaceholder})`);
    fillSelect(this.ref.approvalMode, catalog.approvalModes, fields.approvalMode, `inherit (${fields.approvalModePlaceholder})`);
    fillSelect(this.ref.onMismatch, catalog.observedModelActions, fields.onMismatch, `inherit (${fields.onMismatchPlaceholder})`);
    fillSelect(this.ref.defaultProvider, [...enabled], this._draft.providers?.default ?? '', `inherit (${this._providers?.default ?? '-'})`);
    fillSelect(this.ref.projectProvider, [...enabled], fields.provider, 'inherit (global default)');
    this.ref.softSeconds.value = fields.softSeconds;
    this.ref.softSeconds.placeholder = fields.softPlaceholder;
    this.ref.hardSeconds.value = fields.hardSeconds;
    this.ref.hardSeconds.placeholder = fields.hardPlaceholder;
    this.ref.contextBudget.value = fields.contextBudget;
    this.ref.contextBudget.placeholder = fields.contextBudgetPlaceholder;
    this.ref.maxSteps.value = fields.maxSteps;
    this.ref.maxSteps.placeholder = fields.maxStepsPlaceholder;
    this.ref.allowPremium.checked = fields.allowPremium;
    this.ref.consultations.show(modelRouting, layer, this.modelStages(), roles.map(row => row.key));
    for (let key of DELEGATION_INPUTS) {
      this.ref[key].value = fields.delegation[key] ?? '';
    }
    let claudeAuth = this._effective.auth?.claude;
    this.$.authText = claudeAuth
      ? `Claude Code: ${claudeAuth.mode} login only; paid overage ${claudeAuth.allowOverage ? 'allowed' : 'refused'}. API key or paid-credit runs are stopped and refused.`
      : '';
  }

  modelStages() {
    return Object.keys(this._effective.stages ?? {});
  }

  markDirty() {
    this.$.dirty = true;
    this.setStatus('Unsaved changes', 'muted');
    this.schedulePreview();
  }

  onRowEdit(edit) {
    if (edit.group === 'models') applyModelEdit(this._draft.modelRouting, edit.key, edit.field, edit.value);
    else if (edit.group === 'consultation') applyConsultationEdit(this._draft.modelRouting, this._layer, edit);
    else applyRowEdit(this._draft.modelRouting, this._layer, edit);
    this.markDirty();
  }

  onLayerField(event) {
    let field = event.target.dataset.field;
    let value = event.target.type === 'checkbox' ? event.target.checked : event.target.value.trim();
    applyLayerEdit(this._draft.modelRouting, this._layer, field, value);
    this.markDirty();
  }

  ensureProviders() {
    if (!this._draft.providers) {
      this._draft.providers = {
        enabled: [...(this._providers?.enabled ?? [])],
        default: this._providers?.default ?? null,
      };
    }
    return this._draft.providers;
  }

  toggleProvider(id, checked) {
    let providers = this.ensureProviders();
    let enabled = new Set(providers.enabled);
    if (checked) enabled.add(id);
    else enabled.delete(id);
    providers.enabled = this._catalog.providers.filter(provider => enabled.has(provider));
    if (providers.default && !enabled.has(providers.default)) providers.default = providers.enabled[0] ?? null;
    fillSelect(this.ref.defaultProvider, providers.enabled, providers.default ?? '', 'inherit');
    this.markDirty();
  }

  onDefaultProvider() {
    this.ensureProviders().default = this.ref.defaultProvider.value || null;
    this.markDirty();
  }

  previewContext() {
    return {
      projectId: layerProjectId(this._layer),
      role: this.ref.role.value.trim() || null,
      complexity: this.ref.complexity.value || null,
    };
  }

  schedulePreview() {
    clearTimeout(this._previewTimer);
    this._previewTimer = setTimeout(() => this.preview(), PREVIEW_DELAY_MS);
  }

  async preview() {
    try {
      let data = await postJson(`${ENDPOINT}/preview`, {
        context: this.previewContext(),
        document: this._draft,
      });
      this._effective = data.policy;
      this.showPreview(data);
    } catch (error) {
      this.setStatus(`Preview failed: ${error.message}`, 'error');
    }
  }

  showPreview(preview) {
    this.ref.table.setData({
      rows: previewTableRows(preview.rows ?? [], consultation => consultationPreviewText(consultation, tPortal)),
    });
    this.ref.limitTable.setData({
      rows: runLimitTableRows(preview.runLimits ?? [], {
        paths: LAUNCH_PATH_LABELS,
        countsFrom: COUNTS_FROM_LABELS,
      }),
    });
    let delegation = preview.delegation ?? [];
    this.ref.delegationTable.setData({
      rows: delegationTableRows(delegation),
    });
    for (let key of DELEGATION_INPUTS) {
      let effective = delegation.find(row => row.key === `delegation.${key}`)?.value;
      this.ref[key].placeholder = effective === null || effective === undefined ? 'none' : String(effective);
    }
    let subagents = preview.subagents;
    this.$.subagentText = subagents?.model
      ? `Native sub-agents of a Claude Code run: ${subagents.model} (${subagents.tier}), at most ${subagents.maxConcurrent} at once.`
      : '';
  }

  async onSave() {
    if (!this.$.dirty) return;
    this.setStatus('Saving...', 'muted');
    try {
      let saved = await postJson(ENDPOINT, {
        providers: this._draft.providers,
        modelRouting: this._draft.modelRouting,
        baseRevision: this._revision,
      });
      this._revision = saved.revision;
      this.$.dirty = false;
      this.setStatus('Saved. The next eligible run uses this policy.', 'success');
    } catch (error) {
      let hint = error.status === 409 ? ' Reload to see the current policy.' : '';
      this.setStatus(`Not saved: ${error.message}${hint}`, 'error');
    }
  }

  onReload() {
    this.load();
  }
}

ResourcePolicy.template = html`
  <div class="rp-toolbar">
    <sn-field process-inner-html="false" variant="compact">
      <span slot="label">Layer</span>
      <select ${{ ref: 'layer', onchange: 'onLayerChange' }}></select>
    </sn-field>
    <sn-field process-inner-html="false" variant="compact">
      <span slot="label">Preview role</span>
      <input type="text" spellcheck="false" placeholder="any role" ${{ ref: 'role', onchange: 'schedulePreview' }}>
    </sn-field>
    <sn-field process-inner-html="false" variant="compact">
      <span slot="label">Preview complexity</span>
      <select ${{ ref: 'complexity', onchange: 'schedulePreview' }}></select>
    </sn-field>
    <span class="rp-status" ${{ '@data-status': 'statusKind', textContent: 'statusText' }}></span>
    <sn-button ${{ onclick: 'onReload' }}><span class="material-symbols-outlined">refresh</span>Reload</sn-button>
    <sn-button variant="primary" ${{ onclick: 'onSave', '@disabled': '!dirty' }}><span class="material-symbols-outlined">save</span>Save</sn-button>
  </div>
  <div class="rp-body">
    <div class="rp-note" ${{ textContent: 'layerNote' }}></div>
    <sn-card process-inner-html="false">
      <span slot="title">Effective routes</span>
      <sn-data-table ${{ ref: 'table' }}></sn-data-table>
      <div class="rp-note">Each stage runs the exact model of its tier on its provider. "Set by a layer below global" names the project, role or card that changed a value; anything else comes from the global layer. The launch check is Agent Pool's verdict for the unsaved draft before any run starts: allowed, or the reason it would refuse the launch.</div>
      <div class="rp-note" ${{ textContent: 'subagentText' }}></div>
    </sn-card>
    <sn-card process-inner-html="false">
      <span slot="title">Ceilings and limits</span>
      <div class="rp-grid">
        <sn-field process-inner-html="false" variant="compact" ${{ '@hidden': 'isGlobal' }}>
          <span slot="label">Project provider</span>
          <select data-field="provider" ${{ ref: 'projectProvider', onchange: 'onLayerField' }}></select>
        </sn-field>
        <sn-field process-inner-html="false" variant="compact">
          <span slot="label" title="A stage routed above this tier is refused before launch, unless the premium tier is authorized below">Highest tier without authorization</span>
          <select data-field="maxTier" ${{ ref: 'maxTier', onchange: 'onLayerField' }}></select>
        </sn-field>
        <sn-field process-inner-html="false" variant="compact">
          <span slot="label" title="The most permissive tool mode a run of this layer may use">Tool ceiling</span>
          <select data-field="approvalMode" ${{ ref: 'approvalMode', onchange: 'onLayerField' }}></select>
        </sn-field>
        <sn-field process-inner-html="false" variant="compact">
          <span slot="label" title="After this long without output a run returns its partial answer and goes on; queue waits are not counted">Soft limit, seconds</span>
          <input type="number" min="60" step="60" data-field="softSeconds" ${{ ref: 'softSeconds', onchange: 'onLayerField' }}>
        </sn-field>
        <sn-field process-inner-html="false" variant="compact">
          <span slot="label" title="A run is stopped after this long from its process start; queue waits are not counted">Hard limit, seconds</span>
          <input type="number" min="60" step="60" data-field="hardSeconds" ${{ ref: 'hardSeconds', onchange: 'onLayerField' }}>
        </sn-field>
        <sn-field process-inner-html="false" variant="compact">
          <span slot="label" title="How many tokens the assembled context of a MAIN or project orchestrator turn may take before it is compacted">Orchestrator context budget, tokens</span>
          <input type="number" min="1000" step="1000" data-field="contextBudget" ${{ ref: 'contextBudget', onchange: 'onLayerField' }}>
        </sn-field>
      </div>
      <div class="rp-grid" ${{ '@hidden': '!isGlobal' }}>
        <sn-field process-inner-html="false" variant="compact">
          <span slot="label">Escalation steps per run</span>
          <input type="number" min="0" step="1" data-field="maxSteps" ${{ ref: 'maxSteps', onchange: 'onLayerField' }}>
        </sn-field>
        <sn-field process-inner-html="false" variant="compact">
          <span slot="label">Observed model mismatch</span>
          <select data-field="onMismatch" ${{ ref: 'onMismatch', onchange: 'onLayerField' }}></select>
        </sn-field>
        <label class="rp-check">
          <input type="checkbox" data-field="allowPremium" ${{ ref: 'allowPremium', onchange: 'onLayerField' }}>
          Premium tier with an owner authorization
        </label>
      </div>
      <div class="rp-note" ${{ textContent: 'authText', '@hidden': '!isGlobal' }}></div>
    </sn-card>
    <sn-card process-inner-html="false">
      <span slot="title">Run limits by launch path</span>
      <sn-data-table ${{ ref: 'limitTable' }}></sn-data-table>
      <div class="rp-note">Edit a stage's limits in the Stages section; the default applies to a stage without its own. A soft limit returns the partial answer after that long without output and the run goes on; the hard limit stops the run.</div>
    </sn-card>
    <sn-card process-inner-html="false">
      <span slot="title">Delegation limits</span>
      <div class="rp-grid">
        <sn-field process-inner-html="false" variant="compact">
          <span slot="label" title="How many levels of child cards a root card may delegate">Depth below the root</span>
          <input type="number" min="1" step="1" data-field="delegation.maxDepth" ${{ ref: 'maxDepth', onchange: 'onLayerField' }}>
        </sn-field>
        <sn-field process-inner-html="false" variant="compact">
          <span slot="label" title="How many child cards one card may create">Children per parent</span>
          <input type="number" min="1" step="1" data-field="delegation.maxChildren" ${{ ref: 'maxChildren', onchange: 'onLayerField' }}>
        </sn-field>
        <sn-field process-inner-html="false" variant="compact">
          <span slot="label" title="All runs of a root card and its tree together">Runs under one root card</span>
          <input type="number" min="1" step="1" data-field="delegation.maxRuns" ${{ ref: 'maxRuns', onchange: 'onLayerField' }}>
        </sn-field>
        <sn-field process-inner-html="false" variant="compact">
          <span slot="label">Retries of a failed run</span>
          <input type="number" min="0" step="1" data-field="delegation.maxRetries" ${{ ref: 'maxRetries', onchange: 'onLayerField' }}>
        </sn-field>
        <sn-field process-inner-html="false" variant="compact">
          <span slot="label">Consultations per run</span>
          <input type="number" min="1" step="1" data-field="delegation.maxConsultations" ${{ ref: 'maxConsultations', onchange: 'onLayerField' }}>
        </sn-field>
        <sn-field process-inner-html="false" variant="compact">
          <span slot="label" title="The API-equivalent estimate its runs report for a root card and its tree together; an estimate at API prices, not a charge">API-equivalent estimate limit under one root, USD</span>
          <input type="number" min="0.01" step="0.5" data-field="delegation.maxSpendUsd" ${{ ref: 'maxSpendUsd', onchange: 'onLayerField' }}>
        </sn-field>
      </div>
      <sn-data-table ${{ ref: 'delegationTable' }}></sn-data-table>
    </sn-card>
    <pg-policy-consultations ${{ ref: 'consultations' }}></pg-policy-consultations>
    <sn-card process-inner-html="false" ${{ '@hidden': '!isGlobal' }}>
      <span slot="title">Providers</span>
      <div class="rp-providers" ${{ itemize: 'providerRows' }}>
        <template>
          <label class="rp-check">
            <input type="checkbox" ${{ checked: 'enabled', '@data-provider': 'id', onchange: '^onProviderToggle' }}>
            <span>{{id}}</span>
          </label>
        </template>
      </div>
      <sn-field process-inner-html="false" variant="compact">
        <span slot="label">Default provider</span>
        <select ${{ ref: 'defaultProvider', onchange: 'onDefaultProvider' }}></select>
      </sn-field>
    </sn-card>
    <sn-card process-inner-html="false">
      <span slot="title">Stages</span>
      <div class="rp-head rp-stage-head">
        <span>Stage</span><span>Tier</span><span>Model pin</span><span ${{ '@hidden': '!isGlobal' }}>Tool ceiling</span><span>Soft, s</span><span>Hard, s</span>
      </div>
      <div class="rp-rows" ${{ itemize: 'stageRows', 'item-tag': 'pg-policy-row' }}></div>
    </sn-card>
    <sn-card process-inner-html="false">
      <span slot="title">Roles</span>
      <div class="rp-head rp-role-head">
        <span>Role</span><span>Tier</span><span>Model pin</span>
      </div>
      <div class="rp-rows" ${{ itemize: 'roleRows', 'item-tag': 'pg-policy-row' }}></div>
    </sn-card>
    <sn-card process-inner-html="false" ${{ '@hidden': '!isGlobal' }}>
      <span slot="title">Exact model of each tier</span>
      <div class="rp-head rp-model-head">
        <span>Provider</span>
        <div class="pr-models" ${{ itemize: 'tierNames' }}>
          <template><span>{{name}}</span></template>
        </div>
      </div>
      <div class="rp-rows" ${{ itemize: 'modelRows', 'item-tag': 'pg-policy-models' }}></div>
    </sn-card>
  </div>
`;

ResourcePolicy.rootStyles = styles;

ResourcePolicy.reg('pg-resource-policy');

export default ResourcePolicy;
