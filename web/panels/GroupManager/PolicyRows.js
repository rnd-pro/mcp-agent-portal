import { Symbiote, html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';

export const POLICY_EDIT_EVENT = 'policy-edit';

/**
 * Replace the options of a native select from strings or `{ value, label }` pairs, selecting
 * `current` when provided (or preserving the previous value when still present).
 *
 * @param {HTMLSelectElement} select
 * @param {Array<string|{value: string, label: string}>} options
 * @param {string} [current]
 */
export function setSelectOptions(select, options, current) {
  let target = current !== undefined ? current : select.value;
  let normalized = options.map((item) => (typeof item === 'string'
    ? { value: item, label: item }
    : item));
  select.replaceChildren(
    ...normalized.map(({ value, label }) => new Option(label, value, false, value === target)),
  );
  if (current !== undefined) {
    select.value = current;
  } else if (normalized.some((option) => option.value === target)) {
    select.value = target;
  }
}

/**
 * Replace the options of a native select: an empty "inherit" option with the given label, then one
 * option per value (a value names itself unless it comes with a label), and select `current`.
 *
 * @param {HTMLSelectElement} select
 * @param {Array<string|{value: string, label: string}>} values
 * @param {string} current
 * @param {string} inheritLabel
 */
export function fillSelect(select, values, current, inheritLabel) {
  setSelectOptions(select, [{ value: '', label: inheritLabel }, ...values], current ?? '');
}

// Accessible names of the row controls (ref -> catalog key); the visible column heads are shared by every row.
const FIELD_NAME_KEYS = {
  tier: 'policyView.rowTier',
  modelInput: 'policyView.rowModel',
  approvalMode: 'policyView.rowCeiling',
  softInput: 'policyView.rowSoft',
  hardInput: 'policyView.rowHard',
};

function emitEdit(element, detail) {
  element.dispatchEvent(new CustomEvent(POLICY_EDIT_EVENT, {
    bubbles: true,
    detail,
  }));
}

// One stage or role of the edited layer: its tier, model pin, tool ceiling and limits. An empty field
// inherits the value shown as its placeholder.
export class PolicyRow extends Symbiote {
  init$ = {
    group: '',
    key: '',
    label: '',
    tier: '',
    tierPlaceholder: '',
    tierOptions: [],
    model: '',
    modelPlaceholder: '',
    approvalMode: '',
    modeOptions: [],
    showApprovalMode: false,
    showLimits: false,
    softSeconds: '',
    softPlaceholder: '',
    hardSeconds: '',
    hardPlaceholder: '',
  };

  renderCallback() {
    this.sub('label', (row) => {
      for (let [ref, key] of Object.entries(FIELD_NAME_KEYS)) {
        this.ref[ref].setAttribute('aria-label', tPortal(key, { row }));
      }
    });
    for (let key of ['tierOptions', 'tier', 'tierPlaceholder']) {
      this.sub(key, () => fillSelect(this.ref.tier, this.$.tierOptions, this.$.tier, `inherit (${this.$.tierPlaceholder || '-'})`));
    }
    for (let key of ['modeOptions', 'approvalMode']) {
      this.sub(key, () => fillSelect(this.ref.approvalMode, this.$.modeOptions, this.$.approvalMode, 'inherit'));
    }
  }

  onFieldChange(event) {
    let field = event.target.dataset.field;
    let value = event.target.value.trim();
    // Keep the row state in step with the input, so a layer switch that reuses this row resets it.
    this.$[field] = value;
    emitEdit(this, {
      group: this.$.group,
      key: this.$.key,
      field,
      value,
    });
  }
}

PolicyRow.template = html`
  <span class="pr-label" ${{ textContent: 'label' }}></span>
  <select data-field="tier" ${{ ref: 'tier', onchange: 'onFieldChange' }}></select>
  <input type="text" spellcheck="false" data-field="model" ${{ ref: 'modelInput', value: 'model', placeholder: 'modelPlaceholder', onchange: 'onFieldChange' }}>
  <select data-field="approvalMode" ${{ ref: 'approvalMode', onchange: 'onFieldChange', '@hidden': '!showApprovalMode' }}></select>
  <input type="number" min="60" step="60" data-field="softSeconds" ${{ ref: 'softInput', value: 'softSeconds', placeholder: 'softPlaceholder', onchange: 'onFieldChange', '@hidden': '!showLimits' }}>
  <input type="number" min="60" step="60" data-field="hardSeconds" ${{ ref: 'hardInput', value: 'hardSeconds', placeholder: 'hardPlaceholder', onchange: 'onFieldChange', '@hidden': '!showLimits' }}>
`;

PolicyRow.reg('pg-policy-row');

// The exact model of one provider tier (global layer).
export class PolicyModel extends Symbiote {
  init$ = {
    provider: '',
    tier: '',
    value: '',
    placeholder: '',
  };

  onChange(event) {
    this.$.value = event.target.value.trim();
    emitEdit(this, {
      group: 'models',
      key: this.$.provider,
      field: this.$.tier,
      value: this.$.value,
    });
  }
}

PolicyModel.template = html`
  <input type="text" spellcheck="false" ${{ value: 'value', placeholder: 'placeholder', title: 'tier', onchange: 'onChange' }}>
`;

PolicyModel.reg('pg-policy-model');

export class PolicyModelsRow extends Symbiote {
  init$ = {
    provider: '',
    models: [],
  };
}

PolicyModelsRow.template = html`
  <span class="pr-label" ${{ textContent: 'provider' }}></span>
  <div class="pr-models" ${{ itemize: 'models', 'item-tag': 'pg-policy-model' }}></div>
`;

PolicyModelsRow.reg('pg-policy-models');
