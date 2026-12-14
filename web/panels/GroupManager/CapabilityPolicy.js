import { Symbiote } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';
import { getJson, isAbortError, postJson } from '../../common/http.js';
import { createLatest } from '../../common/request-scope.js';
import { fillSelect } from './PolicyRows.js';
import {
  ALL_CAPABILITIES,
  GLOBAL_LAYER,
  addStepLayer,
  applyEntryEdit,
  choiceRows,
  entryOf,
  layerOptions,
  layerProjectId,
  overrideWith,
  pinOf,
  resourceColumns,
  resourceTableRows,
  resourcesFor,
  routeColumns,
  routeTableRows,
} from './capability-draft.js';
import { GRANT_EDIT_EVENT } from './CapabilityGrants.js';
import { grantContext } from './grant-draft.js';
import template from './CapabilityPolicy.tpl.js';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/surface';
import 'symbiote-ui/ui/layout';

const ENDPOINT = '/api/settings/capabilities';
const PREVIEW_DELAY_MS = 250;
const TEXT_KEYS = [
  'title',
  'note',
  'resources',
  'route',
  'preview',
  'layer',
  'capability',
  'addStep',
  'addStepPlaceholder',
  'addStepAction',
  'costCeiling',
  'resource',
  'pin',
  'overrideBy',
  'overrideReason',
  'maxCost',
  'quality',
  'roles',
  'rolesPlaceholder',
  'fallback',
  'fallbackOnPin',
  'allow',
  'effects',
  'listNote',
  'reload',
  'save',
];

/**
 * @param {string} operation
 * @returns {import('../../common/request-scope.js').RequestScope}
 */
function capabilityScope(operation) {
  return {
    project: 'global',
    tab: 'resource-groups',
    panel: 'capability-policy',
    operation,
  };
}

/**
 * @param {HTMLSelectElement} select
 * @param {Array<{value: string, label: string}>} options
 * @param {string} current
 */
function setOptions(select, options, current) {
  select.replaceChildren(...options.map(({ value, label }) => {
    let option = document.createElement('option');
    option.value = value;
    option.textContent = label;
    return option;
  }));
  select.value = current;
}

// The workflow capabilities card of the resource editor: the configured resources with their availability, the
// selection, pin, fallback and ceilings of one capability at one layer (global, project, workflow or step), and the
// preview of every route for the unsaved draft with the layer each value came from and the reason each candidate
// was rejected. Its grants section (CapabilityGrants.js) edits the role grants and shows what each role would be
// granted at the selected layer, the requests agents proposed and the latest invocations. It edits
// `agentPortal.capabilities` and saves it on its own, with the revision it loaded.
export class CapabilityPolicy extends Symbiote {
  init$ = {
    ...Object.fromEntries(TEXT_KEYS.map(key => [`${key}Text`, tPortal(`capabilities.${key}`)])),
    isGlobal: true,
    dirty: false,
    saving: false,
    statusText: '',
    statusKind: 'muted',
    errorsText: '',
    fallbackRows: [],
    allowRows: [],
    effectRows: [],
    onListToggle: event => this.onListToggle(event.target),
  };

  _draft = {};
  _catalog = null;
  _preview = null;
  _projects = [];
  _revision = null;
  _layer = GLOBAL_LAYER;
  _capability = ALL_CAPABILITIES;
  _editRevision = 0;
  _previewTimer = null;
  _loads = createLatest();
  _previews = createLatest();
  _saves = createLatest();

  renderCallback() {
    this.ref.resourceTable.setColumns(resourceColumns(tPortal));
    this.ref.routeTable.setColumns(routeColumns(tPortal));
    this.addEventListener(GRANT_EDIT_EVENT, () => this.markDirty());
  }

  destroyCallback() {
    clearTimeout(this._previewTimer);
    this._loads.dispose();
    this._previews.dispose();
    this._saves.dispose();
  }

  /**
   * Load the saved policy; unsaved edits stay unless `discard` is set.
   * @param {{discard?: boolean}} [options]
   */
  async load({ discard = false } = {}) {
    if (this.$.dirty && !discard) return;
    let ticket = this._loads.begin(capabilityScope('load'));
    try {
      let data = await getJson(ENDPOINT, { signal: ticket.signal });
      if (!ticket.isCurrent()) return;
      this._revision = data.revision;
      this._draft = structuredClone(data.document ?? {});
      this._catalog = data.catalog;
      this._projects = data.projects ?? [];
      this.$.dirty = false;
      this.showPreview(data.preview);
      this.renderLayer();
      this.setStatus('', 'muted');
    } catch (error) {
      if (isAbortError(error) || !ticket.isCurrent()) return;
      this.setStatus(tPortal('capabilities.loadFailed', { message: error.message }), 'error');
    }
  }

  setStatus(text, kind) {
    this.set$({
      statusText: text,
      statusKind: kind,
    });
  }

  renderLayer() {
    let layers = layerOptions(this._draft, this._projects, tPortal);
    if (!layers.some(option => option.value === this._layer)) this._layer = GLOBAL_LAYER;
    setOptions(this.ref.layer, layers, this._layer);
    setOptions(this.ref.capability, [
      {
        value: ALL_CAPABILITIES,
        label: tPortal('capabilities.allCapabilities'),
      },
      ...this._catalog.capabilities.map(({ name }) => ({
        value: name,
        label: name,
      })),
    ], this._capability);
    this.ref.grants.setDraft({
      draft: this._draft,
      capabilities: this._catalog.capabilities.map(({ name }) => name),
    });
    this.renderEntry();
  }

  renderEntry() {
    let inherit = tPortal('capabilities.inherit');
    let entry = entryOf(this._draft, this._layer, this._capability);
    let resources = resourcesFor(this._preview?.resources ?? [], this._capability);
    let ids = resources.map(resource => resource.id);
    let pins = resources.map(resource => pinOf(resource));
    if (entry.pin && !pins.includes(entry.pin)) pins.push(entry.pin);
    let isGlobal = this._layer === GLOBAL_LAYER;
    fillSelect(this.ref.costCeiling, this._catalog.costClasses, this._draft.costCeiling ?? '', `${inherit} (${this._preview?.costCeiling ?? '-'})`);
    fillSelect(this.ref.resource, ids, entry.resource ?? '', inherit);
    fillSelect(this.ref.pin, pins, entry.pin ?? '', inherit);
    fillSelect(this.ref.maxCost, this._catalog.costClasses, entry.maxCost ?? '', inherit);
    fillSelect(this.ref.quality, this._catalog.qualityLevels, entry.quality ?? '', inherit);
    this.ref.overrideBy.value = entry.override?.approvedBy ?? '';
    this.ref.overrideReason.value = entry.override?.reason ?? '';
    this.ref.roles.value = (entry.roles ?? []).join(', ');
    this.ref.fallbackOnPin.checked = entry.fallbackOnPin === true;
    this.set$({
      isGlobal,
      fallbackRows: choiceRows('fallback', ids, entry.fallback),
      allowRows: choiceRows('allow', ids, entry.allow),
      effectRows: choiceRows('effects', this._catalog.effects, entry.effects),
    });
  }

  onLayerChange() {
    let layerChanged = this.ref.layer.value !== this._layer;
    this._layer = this.ref.layer.value;
    this._capability = this.ref.capability.value;
    this.renderEntry();
    if (layerChanged) this.schedulePreview();
  }

  edit(field, value) {
    applyEntryEdit(this._draft, this._layer, this._capability, field, value);
    this.markDirty();
  }

  markDirty() {
    this._editRevision += 1;
    this.$.dirty = true;
    this.setStatus(tPortal('capabilities.unsaved'), 'muted');
    this.schedulePreview();
  }

  onField(event) {
    let input = event.target;
    let field = input.dataset.field;
    if (input.type === 'checkbox') this.edit(field, input.checked || null);
    else if (field === 'roles') this.edit(field, input.value.split(',').map(role => role.trim()).filter(Boolean));
    else this.edit(field, input.value);
  }

  onOverride(event) {
    let entry = entryOf(this._draft, this._layer, this._capability);
    this.edit('override', overrideWith(entry, event.target.dataset.field, event.target.value));
  }

  onCostCeiling() {
    if (this.ref.costCeiling.value) this._draft.costCeiling = this.ref.costCeiling.value;
    else delete this._draft.costCeiling;
    this.markDirty();
  }

  onListToggle(input) {
    let field = input.dataset.field;
    let rows = this.$[`${field === 'effects' ? 'effect' : field}Rows`];
    let selected = new Set(entryOf(this._draft, this._layer, this._capability)[field] ?? []);
    if (input.checked) selected.add(input.value);
    else selected.delete(input.value);
    this.edit(field, rows.map(row => row.id).filter(id => selected.has(id)));
  }

  onAddStep() {
    let key = addStepLayer(this._draft, this.ref.stepName.value);
    if (!key) {
      this.setStatus(tPortal('capabilities.addStepInvalid'), 'error');
      return;
    }
    this.ref.stepName.value = '';
    this._layer = key;
    this.renderLayer();
    this.markDirty();
  }

  schedulePreview() {
    clearTimeout(this._previewTimer);
    this._previewTimer = setTimeout(() => this.preview(), PREVIEW_DELAY_MS);
  }

  async preview() {
    let ticket = this._previews.begin(capabilityScope('preview'));
    try {
      let data = await postJson(`${ENDPOINT}/preview`, {
        context: {
          projectId: layerProjectId(this._layer),
          grant: grantContext(this._layer),
        },
        document: this._draft,
      }, { signal: ticket.signal });
      if (!ticket.isCurrent()) return;
      this.showPreview(data);
    } catch (error) {
      if (isAbortError(error) || !ticket.isCurrent()) return;
      this.setStatus(tPortal('capabilities.previewFailed', { message: error.message }), 'error');
    }
  }

  showPreview(preview) {
    this._preview = preview;
    this.ref.resourceTable.setData({
      rows: resourceTableRows(preview.resources ?? [], tPortal),
      emptyText: tPortal('capabilities.noResources'),
    });
    this.ref.routeTable.setData({
      rows: routeTableRows(preview.rows ?? [], tPortal),
      emptyText: tPortal('capabilities.noRoutes'),
    });
    this.ref.grants.setPreview(preview.grants);
    this.$.errorsText = preview.errors?.length ? tPortal('capabilities.invalid', { errors: preview.errors.join('; ') }) : '';
  }

  // One save at a time; an edit made while it runs stays unsaved and keeps Save available.
  onSave() {
    if (!this.$.dirty) return null;
    return this._saves.run(capabilityScope('save'), async () => {
      let revision = this._editRevision;
      this.$.saving = true;
      this.setStatus(tPortal('capabilities.saving'), 'muted');
      try {
        let saved = await postJson(ENDPOINT, {
          document: this._draft,
          baseRevision: this._revision,
        });
        this._revision = saved.revision;
        let editedMeanwhile = this._editRevision !== revision;
        this.$.dirty = editedMeanwhile;
        this.setStatus(tPortal(editedMeanwhile ? 'capabilities.unsaved' : 'capabilities.saved'), editedMeanwhile ? 'muted' : 'success');
      } catch (error) {
        let message = error.status === 409 ? tPortal('capabilities.stale') : error.message;
        this.setStatus(tPortal('capabilities.notSaved', { message }), 'error');
      } finally {
        this.$.saving = false;
      }
    });
  }

  onReload() {
    this.load({ discard: true });
  }
}

CapabilityPolicy.template = template;

CapabilityPolicy.rootStyles = `
pg-capability-policy {
  display: block;

  .cp-actions {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: flex-end;
    gap: var(--sn-space-sm);
  }

  sn-section-header {
    margin-top: var(--sn-space-md);
  }

  .rp-grid > sn-button {
    justify-self: start;
  }

  .rp-note[data-status="error"] {
    color: var(--sn-sys-danger);
  }
}
`;

CapabilityPolicy.reg('pg-capability-policy');

export default CapabilityPolicy;
