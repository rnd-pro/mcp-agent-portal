import { Symbiote, html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';
import { POLICY_EDIT_EVENT, fillSelect } from './PolicyRows.js';
import {
  CONSULTATION_MODES,
  CONSULTATION_RESOURCES,
  consultationEntry,
  consultationScopes,
  parseConsultationScope,
} from './consultation-draft.js';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/surface';

const ENABLED_VALUES = ['on', 'off'];
const SCOPE_LABEL_KEYS = {
  stages: 'policy.consultations.scopeStage',
  roles: 'policy.consultations.scopeRole',
};

function choiceRows(known, own, inherited) {
  let selected = own ?? inherited;
  return known.map(id => ({
    id,
    checked: selected.includes(id),
    disabled: own === null,
  }));
}

// The consultation settings of the edited layer: on or off, the default mode, the modes and the resources
// a consultation may use, for the layer itself or one of its stage and role entries. Every edit is sent
// to the resource editor as a policy edit; the routes table previews the result per stage.
export class ConsultationPolicy extends Symbiote {
  init$ = {
    title: tPortal('policy.consultations.title'),
    scopeLabel: tPortal('policy.consultations.scope'),
    enabledLabel: tPortal('policy.consultations.enabled'),
    modeLabel: tPortal('policy.consultations.mode'),
    modesLabel: tPortal('policy.consultations.modes'),
    resourcesLabel: tPortal('policy.consultations.resources'),
    inheritLabel: tPortal('policy.consultations.inheritList'),
    note: tPortal('policy.consultations.note'),
    modesInherited: true,
    resourcesInherited: true,
    modeRows: [],
    resourceRows: [],
    onModeToggle: event => this.onListToggle('modes', CONSULTATION_MODES, event.target),
    onResourceToggle: event => this.onListToggle('resources', CONSULTATION_RESOURCES, event.target),
  };

  _modelRouting = null;
  _layer = 'global';
  _scope = '';
  _entry = null;

  /**
   * @param {object} modelRouting the editor's draft `modelRouting`
   * @param {string} layer
   * @param {string[]} stages
   * @param {string[]} roles
   */
  show(modelRouting, layer, stages, roles) {
    let layerChanged = layer !== this._layer;
    this._modelRouting = modelRouting;
    this._layer = layer;
    let scopes = consultationScopes(modelRouting, layer, stages, roles);
    if (layerChanged || !scopes.includes(this._scope)) this._scope = '';
    fillSelect(this.ref.scope, scopes.slice(1).map(scope => {
      let { group, name } = parseConsultationScope(scope);
      return {
        value: scope,
        label: tPortal(SCOPE_LABEL_KEYS[group], { name }),
      };
    }), this._scope, tPortal('policy.consultations.scopeLayer'));
    this.renderEntry();
  }

  renderEntry() {
    let entry = consultationEntry(this._modelRouting, this._layer, this._scope);
    this._entry = entry;
    let { own, inherited } = entry;
    let onOff = value => tPortal(value ? 'policy.consultations.on' : 'policy.consultations.off');
    fillSelect(this.ref.enabled, ENABLED_VALUES.map(value => ({
      value,
      label: onOff(value === 'on'),
    })), own.enabled === null ? '' : own.enabled ? 'on' : 'off', tPortal('policy.consultations.inherit', {
      value: onOff(inherited.enabled),
    }));
    fillSelect(this.ref.mode, own.modes ?? inherited.modes, own.mode, tPortal('policy.consultations.inherit', {
      value: inherited.mode ?? '-',
    }));
    this.set$({
      modesInherited: own.modes === null,
      resourcesInherited: own.resources === null,
    });
    this.$.modeRows = choiceRows(CONSULTATION_MODES, own.modes, inherited.modes);
    this.$.resourceRows = choiceRows(CONSULTATION_RESOURCES, own.resources, inherited.resources);
  }

  emit(field, value) {
    this.dispatchEvent(new CustomEvent(POLICY_EDIT_EVENT, {
      bubbles: true,
      detail: {
        group: 'consultation',
        key: this._scope,
        field,
        value,
      },
    }));
    this.renderEntry();
  }

  onScopeChange() {
    this._scope = this.ref.scope.value;
    this.renderEntry();
  }

  onSelectChange(event) {
    this.emit(event.target.dataset.field, event.target.value);
  }

  // Inherit on: the entry drops its own list. Inherit off: it starts its own list from the inherited one.
  onInheritToggle(event) {
    let field = event.target.dataset.field;
    this.emit(field, event.target.checked ? null : [...this._entry.inherited[field]]);
  }

  onListToggle(field, known, input) {
    let selected = new Set(this._entry.own[field] ?? this._entry.inherited[field]);
    if (input.checked) selected.add(input.value);
    else selected.delete(input.value);
    this.emit(field, known.filter(id => selected.has(id)));
  }
}

ConsultationPolicy.template = html`
  <sn-card process-inner-html="false">
    <span slot="title" ${{ textContent: 'title' }}></span>
    <div class="rp-grid">
      <sn-field process-inner-html="false" variant="compact">
        <span slot="label" ${{ textContent: 'scopeLabel' }}></span>
        <select ${{ ref: 'scope', onchange: 'onScopeChange' }}></select>
      </sn-field>
      <sn-field process-inner-html="false" variant="compact">
        <span slot="label" ${{ textContent: 'enabledLabel' }}></span>
        <select data-field="enabled" ${{ ref: 'enabled', onchange: 'onSelectChange' }}></select>
      </sn-field>
      <sn-field process-inner-html="false" variant="compact">
        <span slot="label" ${{ textContent: 'modeLabel' }}></span>
        <select data-field="mode" ${{ ref: 'mode', onchange: 'onSelectChange' }}></select>
      </sn-field>
    </div>
    <div class="rp-choices">
      <span class="rp-choices-label" ${{ textContent: 'modesLabel' }}></span>
      <label class="rp-check">
        <input type="checkbox" data-field="modes" ${{ checked: 'modesInherited', onchange: 'onInheritToggle' }}>
        <span ${{ textContent: 'inheritLabel' }}></span>
      </label>
      <div class="rp-providers" ${{ itemize: 'modeRows' }}>
        <template>
          <label class="rp-check">
            <input type="checkbox" ${{ checked: 'checked', disabled: 'disabled', value: 'id', onchange: '^onModeToggle' }}>
            <span>{{id}}</span>
          </label>
        </template>
      </div>
    </div>
    <div class="rp-choices">
      <span class="rp-choices-label" ${{ textContent: 'resourcesLabel' }}></span>
      <label class="rp-check">
        <input type="checkbox" data-field="resources" ${{ checked: 'resourcesInherited', onchange: 'onInheritToggle' }}>
        <span ${{ textContent: 'inheritLabel' }}></span>
      </label>
      <div class="rp-providers" ${{ itemize: 'resourceRows' }}>
        <template>
          <label class="rp-check">
            <input type="checkbox" ${{ checked: 'checked', disabled: 'disabled', value: 'id', onchange: '^onResourceToggle' }}>
            <span>{{id}}</span>
          </label>
        </template>
      </div>
    </div>
    <div class="rp-note" ${{ textContent: 'note' }}></div>
  </sn-card>
`;

ConsultationPolicy.reg('pg-policy-consultations');

export default ConsultationPolicy;
