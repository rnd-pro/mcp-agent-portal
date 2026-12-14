import { Symbiote } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';
import { isAbortError } from '../../common/http.js';
import { createLatest, loadInto } from '../../common/request-scope.js';
import { POLICY_EDIT_EVENT, fillSelect } from './PolicyRows.js';
import { applyConsultationEdit, consultationPreviewText } from './consultation-draft.js';
import './ConsultationPolicy.js';
import './HostProfiles.js';
import './CapabilityPolicy.js';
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
import template from './ResourcePolicy.tpl.js';
import styles from './ResourcePolicy.css.js';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/surface';

const ENDPOINT = '/api/settings/resource-policy';
const PREVIEW_DELAY_MS = 250;
const COMPLEXITIES = ['normal', 'low', 'high'];

/**
 * @param {string} operation
 * @returns {import('../../common/request-scope.js').RequestScope}
 */
function policyScope(operation) {
  return {
    project: 'global',
    tab: 'resource-groups',
    panel: 'resource-policy',
    operation,
  };
}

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

function postJson(url, body, options = {}) {
  return requestJson(url, {
    ...options,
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
    saving: false,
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
  _loads = createLatest();
  _previews = createLatest();
  _saves = createLatest();
  // Counts edits, so a save knows whether the draft changed while it was on its way.
  _editRevision = 0;
  _previewFailed = false;

  renderCallback() {
    this.ref.region.setAttribute('retry-text', tPortal('text.retry'));
    this.ref.region.addEventListener('async-state-retry', () => this.load());
    this.ref.table.setColumns(PREVIEW_COLUMNS);
    this.ref.delegationTable.setColumns(DELEGATION_COLUMNS);
    this.ref.limitTable.setColumns(RUN_LIMIT_COLUMNS);
    this.addEventListener(POLICY_EDIT_EVENT, event => this.onRowEdit(event.detail));
    fillSelect(this.ref.complexity, COMPLEXITIES.slice(1), '', COMPLEXITIES[0]);
  }

  destroyCallback() {
    clearTimeout(this._previewTimer);
    this._loads.dispose();
    this._previews.dispose();
    this._saves.dispose();
  }

  /**
   * @param {{projectId?: string|null}} [options] open on this project's layer
   */
  async load({ projectId = null } = {}) {
    this.ref.capabilities.load();
    if (projectId) this._layer = layerOf(projectId);
    // Unsaved edits stay; a link to a project's layer then only selects that layer.
    if (this.$.dirty) {
      if ([...this.ref.layer.options].some(option => option.value === this._layer)) this.ref.layer.value = this._layer;
      this.onLayerChange();
      return;
    }
    // The first load shows a placeholder or a failure with Retry; a reload keeps the policy on screen.
    let region = this.ref.region;
    region.setAttribute('failed-text', tPortal(this._draft ? 'policy.refreshFailed' : 'policy.loadFailed'));
    let result = await loadInto(region, this._loads, policyScope('load'), ({ signal }) => requestJson(ENDPOINT, { signal }), {
      apply: (data) => {
        this._catalog = data.catalog;
        this._revision = data.revision;
        this._draft = structuredClone(data.document);
        this._effective = data.preview.policy;
        this._providers = data.preview.providers;
        this.fillLayers(data.projects ?? []);
        this.$.dirty = false;
        this.renderLayer();
        this.setStatus('', 'muted');
      },
    });
    if (result.status !== 'ready') return;
    // The loaded preview is the global one; a project layer previews its own scope.
    if (this._layer === 'global') this.showPreview(result.data.preview);
    else await this.preview();
  }

  setStatus(text, kind) {
    this._previewFailed = false;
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
    global.textContent = tPortal('policyView.global');
    select.append(global);
    for (let id of [...projectIds].sort()) {
      let option = document.createElement('option');
      option.value = layerOf(id);
      option.textContent = tPortal('policyView.project', { name: projects.find(project => project.id === id)?.name ?? id });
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
    this._editRevision += 1;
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

  // Only the newest preview is shown; a success clears the failure of an earlier one.
  async preview() {
    let ticket = this._previews.begin(policyScope('preview'));
    try {
      let data = await postJson(`${ENDPOINT}/preview`, {
        context: this.previewContext(),
        document: this._draft,
      }, { signal: ticket.signal });
      if (!ticket.isCurrent()) return;
      this._effective = data.policy;
      this.showPreview(data);
      if (this._previewFailed) this.setStatus(this.$.dirty ? 'Unsaved changes' : '', 'muted');
    } catch (error) {
      if (isAbortError(error) || !ticket.isCurrent()) return;
      this.setStatus(`Preview failed: ${error.message}`, 'error');
      this._previewFailed = true;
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

  // One save at a time; an edit made while it runs stays unsaved and keeps Save available.
  onSave() {
    if (!this.$.dirty) return null;
    return this._saves.run(policyScope('save'), async () => {
      let revision = this._editRevision;
      this.$.saving = true;
      this.setStatus('Saving...', 'muted');
      try {
        let saved = await postJson(ENDPOINT, {
          providers: this._draft.providers,
          modelRouting: this._draft.modelRouting,
          baseRevision: this._revision,
        });
        this._revision = saved.revision;
        let editedMeanwhile = this._editRevision !== revision;
        this.$.dirty = editedMeanwhile;
        if (editedMeanwhile) {
          this.setStatus(tPortal('policy.savedWithLaterEdits'), 'muted');
        } else {
          this.setStatus('Saved. The next eligible run uses this policy.', 'success');
        }
      } catch (error) {
        let hint = error.status === 409 ? ' Reload to see the current policy.' : '';
        this.setStatus(`Not saved: ${error.message}${hint}`, 'error');
      } finally {
        this.$.saving = false;
      }
    });
  }

  onReload() {
    this.load();
  }
}

ResourcePolicy.template = template;

ResourcePolicy.rootStyles = styles;

ResourcePolicy.reg('pg-resource-policy');

export default ResourcePolicy;
