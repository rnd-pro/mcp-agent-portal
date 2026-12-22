import { Symbiote, html } from '@symbiotejs/symbiote';
import 'symbiote-ui/ui/control';
import { tPortal } from '../../common/localization.js';
import { projectName } from '../../common/project-name.js';
import { applyCardControl, fetchCardControls, previewCardControl } from '../../services/workflow-card-controls.js';

// The owner controls of the inspector (both board views): every action, with the reason one is not
// available; a form for its choices, a preview of what it changes, and the command. The server decides
// availability, permissions and revisions; this view only shows them. Reuses the inspector's styles.

const ACTIONS_WITHOUT_PARAMS = new Set([
  'pause_branch',
  'resume_branch',
  'request_audit',
]);

function reasonText(reason, detail) {
  let text = tPortal(`controls.reason.${reason}`);
  return detail ? `${text}: ${detail}` : text;
}

function valueText(value) {
  if (value === null || value === undefined || value === '') return '-';
  if (typeof value !== 'object') return String(value);
  return Object.entries(value)
    .map(([key, item]) => `${key} ${Array.isArray(item) ? item.join('; ') : item ?? '-'}`)
    .join(', ');
}

function populateSelect(select, choices, current) {
  if (!select) return;
  select.textContent = '';
  for (let choice of choices) {
    let option = new Option(choice, choice, false, choice === current);
    if (typeof select.add === 'function') select.add(option);
    else select.append(option);
  }
  select.value = choices.includes(current) ? current : (choices[0] ?? '');
}

/**
 * The preview as definition rows.
 * @param {object} preview
 * @returns {Array<{label: string, value: string, kind?: string}>}
 */
export function controlPreviewRows(preview) {
  let rows = [];
  if (!preview.available) {
    rows.push({
      label: tPortal('controls.unavailable'),
      value: reasonText(preview.reason, preview.detail),
      kind: 'warning',
    });
  }
  if (preview.affected?.length) {
    rows.push({
      label: tPortal('controls.affected'),
      value: preview.affected.map(item => `${item.title || item.cardId}${item.running ? ` (${tPortal(item.suspends ? 'controls.suspends' : 'controls.running')})` : ''}${item.keeps ? ` (${tPortal('controls.keeps')})` : ''}`).join('\n'),
    });
  }
  if (preview.source) {
    rows.push({
      label: tPortal('controls.sourceRow'),
      value: tPortal('controls.sourceRowValue', {
        source: preview.source.sourceId ?? '-',
        task: preview.source.taskId ?? '-',
        row: preview.source.rowKey ?? '-',
        revision: preview.source.revision ?? '-',
        next: preview.source.nextRevision ?? '-',
      }),
    });
  }
  if (preview.current !== undefined || preview.proposed !== undefined) {
    rows.push({
      label: tPortal('controls.change'),
      value: tPortal('controls.changeValue', {
        current: valueText(preview.current),
        proposed: valueText(preview.proposed),
      }),
    });
  }
  if (preview.effect) {
    rows.push({
      label: tPortal('controls.effectLabel'),
      value: tPortal(`controls.effect.${preview.effect}`),
    });
  }
  let dependencies = preview.dependencies;
  if (dependencies) {
    rows.push({
      label: tPortal('controls.dependencies'),
      value: tPortal('controls.dependenciesValue', {
        upstream: dependencies.upstream.map(item => item.title || item.cardId).join(', ') || '-',
        downstream: dependencies.downstream.map(item => item.title || item.cardId).join(', ') || '-',
        projects: dependencies.affectedProjects.map(projectName).join(', ') || '-',
      }),
    });
  }
  if (Number.isFinite(preview.extraRuns)) {
    rows.push({
      label: tPortal('controls.extraRuns'),
      value: String(preview.extraRuns),
    });
  }
  if (preview.refusal) {
    rows.push({
      label: tPortal('controls.refusal'),
      value: preview.refusal.message ?? preview.refusal.reason,
      kind: 'error',
    });
  }
  return rows;
}

export class WciControlAction extends Symbiote {
  init$ = {
    action: '',
    label: '',
    onSelect: () => {
      this.dispatchEvent(new CustomEvent('wci-control-action', {
        bubbles: true,
        detail: { action: this.$.action },
      }));
    },
  };
}

WciControlAction.template = html`
  <sn-button
    class="wci-chat-btn"
    size="sm"
    process-inner-html="false"
    ${{ onclick: 'onSelect' }}>
    <span ${{ textContent: 'label' }}></span>
  </sn-button>
`;
WciControlAction.reg('pg-wci-control-action');

export class WciControlFactRow extends Symbiote {
  init$ = {
    label: '',
    value: '',
    kind: '',
  };
}

WciControlFactRow.template = html`
  <dt ${{ textContent: 'label' }}></dt>
  <dd ${{ '@data-kind': 'kind' }}>
    <span ${{ textContent: 'value' }}></span>
  </dd>
`;
WciControlFactRow.reg('pg-wci-control-fact-row');

export class WciControlDescendant extends Symbiote {
  init$ = {
    cardId: '',
    checked: true,
    onToggle: (event) => {
      let checked = Boolean(event?.target?.checked);
      this.$.checked = checked;
      this.dispatchEvent(new CustomEvent('wci-control-descendant-toggle', {
        bubbles: true,
        detail: { cardId: this.$.cardId, checked },
      }));
    },
  };
}

WciControlDescendant.template = html`
  <label class="wci-section-label">
    <span ${{ textContent: 'cardId' }}></span>
    <input
      type="checkbox"
      ${{ '@value': 'cardId', '@checked': 'checked', onchange: 'onToggle' }} />
  </label>
`;
WciControlDescendant.reg('pg-wci-control-descendant');

export class WciControls extends Symbiote {
  init$ = {
    availableActions: [],
    unavailableRows: [],
    descendantItems: [],
    previewRows: [],
    onPreview: () => this.#handlePreview(),
    onApply: () => this.#handleApply(),
  };

  #cardId = '';
  #version = null;
  #list = null;
  #action = '';
  #actionItem = null;
  #descendantSelection = new Map();
  #preview = null;

  renderCallback() {
    this.addEventListener('wci-control-action', (event) => {
      let detail = /** @type {CustomEvent} */ (event).detail;
      let action = detail?.action;
      let item = this.#list?.actions?.find((entry) => entry.action === action && entry.available);
      if (item) this.#openForm(item);
    });
    this.addEventListener('wci-control-descendant-toggle', (event) => {
      let { cardId, checked } = /** @type {CustomEvent} */ (event).detail || {};
      if (cardId) this.#descendantSelection.set(cardId, Boolean(checked));
    });
    this.#resetForm();
    this.#setStatus('');
  }

  #setStatus(message, kind = '') {
    if (!this.ref?.status) return;
    this.ref.status.textContent = message;
    this.ref.status.dataset.kind = kind;
    this.ref.status.hidden = !message;
  }

  #setBusy(button, value) {
    if (!button) return;
    button.disabled = value;
    if (value) button.setAttribute('aria-busy', 'true');
    else button.removeAttribute('aria-busy');
  }

  #resetForm() {
    this.#action = '';
    this.#actionItem = null;
    this.#preview = null;
    this.#descendantSelection.clear();
    this.$.descendantItems = [];
    this.$.previewRows = [];
    if (this.ref?.form) this.ref.form.hidden = true;
    if (this.ref?.buttons) this.ref.buttons.hidden = true;
    if (this.ref?.previewBtn) {
      this.ref.previewBtn.disabled = false;
      this.ref.previewBtn.removeAttribute('aria-busy');
    }
    if (this.ref?.applyBtn) {
      this.ref.applyBtn.disabled = true;
      this.ref.applyBtn.removeAttribute('aria-busy');
    }
  }

  #openForm(item) {
    let known = item.action === 'change_priority'
      || item.action === 'handoff'
      || item.action === 'cancel_descendants'
      || item.action === 'override_model'
      || item.action === 'amend_scope'
      || ACTIONS_WITHOUT_PARAMS.has(item.action);
    this.#resetForm();
    if (!known) return;
    this.#action = item.action;
    this.#actionItem = item;
    this.ref.formTitle.textContent = tPortal(`controls.action.${item.action}`);
    let isChoice = item.action === 'change_priority' || item.action === 'handoff';
    this.ref.choiceField.hidden = !isChoice;
    if (isChoice) {
      this.ref.choiceLabel.textContent = tPortal(
        `controls.field.${item.action === 'handoff' ? 'agent' : 'priority'}`,
      );
      populateSelect(this.ref.choiceSelect, item.choices ?? [], item.current);
    }
    let isDescendants = item.action === 'cancel_descendants';
    this.ref.descendantsField.hidden = !isDescendants;
    if (isDescendants) {
      let choices = item.choices ?? [];
      this.#descendantSelection = new Map(choices.map((id) => [id, true]));
      this.$.descendantItems = choices.map((cardId) => ({ cardId, checked: true }));
    }
    let isModel = item.action === 'override_model';
    this.ref.modelField.hidden = !isModel;
    if (isModel) {
      this.ref.providerInput.value = item.current?.provider ?? '';
      this.ref.modelInput.value = item.current?.model ?? '';
    }
    let isScope = item.action === 'amend_scope';
    this.ref.scopeField.hidden = !isScope;
    if (isScope) {
      this.ref.titleInput.value = '';
      this.ref.bodyInput.value = '';
      this.ref.acceptanceInput.value = '';
    }
    this.ref.reasonInput.value = '';
    this.ref.form.hidden = false;
    this.ref.buttons.hidden = false;
  }

  #readParams() {
    let action = this.#action;
    if (action === 'change_priority') return { priority: this.ref.choiceSelect.value };
    if (action === 'handoff') return { agent: this.ref.choiceSelect.value };
    if (action === 'cancel_descendants') {
      let cardIds = [...this.#descendantSelection.entries()]
        .filter(([, checked]) => checked)
        .map(([cardId]) => cardId);
      return { cardIds };
    }
    if (action === 'override_model') {
      return {
        provider: this.ref.providerInput.value.trim() || null,
        model: this.ref.modelInput.value.trim() || null,
      };
    }
    if (action === 'amend_scope') {
      let title = this.ref.titleInput.value.trim();
      let body = this.ref.bodyInput.value.trim();
      let acceptance = this.ref.acceptanceInput.value.trim();
      return {
        ...(title ? { title } : {}),
        ...(body ? { body } : {}),
        ...(acceptance ? {
          acceptanceCriteria: acceptance.split('\n').map((line) => line.trim()).filter(Boolean),
        } : {}),
      };
    }
    return {};
  }

  #readReason() {
    return this.ref.reasonInput?.value?.trim() || null;
  }

  #renderList(list) {
    this.#list = list;
    this.$.availableActions = list.actions
      .filter((item) => item.available)
      .map((item) => ({
        action: item.action,
        label: tPortal(`controls.action.${item.action}`),
      }));
    let blocked = list.actions.filter((item) => !item.available);
    this.ref.unavailable.hidden = !blocked.length;
    this.ref.unavailableSummary.textContent = tPortal('controls.unavailableList', { count: blocked.length });
    this.$.unavailableRows = blocked.map((item) => ({
      label: tPortal(`controls.action.${item.action}`),
      value: reasonText(item.reason, item.detail),
      kind: '',
    }));
  }

  #clearList() {
    this.#list = null;
    this.$.availableActions = [];
    if (this.ref?.unavailable) this.ref.unavailable.hidden = true;
    this.$.unavailableRows = [];
  }

  // Answers for a card no longer shown are dropped; the controls show the card selected now.
  async #refresh() {
    let cardId = this.#cardId;
    let list = await fetchCardControls(cardId);
    if (cardId !== this.#cardId || list.cardId !== this.#cardId) return false;
    this.#renderList(list);
    return true;
  }

  async #handlePreview() {
    let cardId = this.#cardId;
    let action = this.#action;
    this.#setBusy(this.ref.previewBtn, true);
    this.ref.applyBtn.disabled = true;
    try {
      let preview = await previewCardControl({
        cardId,
        action,
        params: this.#readParams(),
      });
      if (cardId !== this.#cardId || action !== this.#action) return;
      this.#preview = preview;
      this.$.previewRows = controlPreviewRows(preview).map((row) => ({
        label: row.label || '',
        value: row.value || '',
        kind: row.kind || '',
      }));
      this.ref.applyBtn.disabled = !preview.available;
      this.#setStatus('');
    } catch (error) {
      if (cardId !== this.#cardId || action !== this.#action) return;
      this.#setStatus(error?.message || String(error), 'error');
    } finally {
      this.#setBusy(this.ref.previewBtn, false);
    }
  }

  async #handleApply() {
    let cardId = this.#cardId;
    this.#setBusy(this.ref.applyBtn, true);
    this.ref.previewBtn.disabled = true;
    this.#setStatus(tPortal('controls.applying'), 'warning');
    try {
      let result = await applyCardControl({
        cardId,
        action: this.#action,
        commandId: globalThis.crypto.randomUUID(),
        expectedVersion: this.#list?.version,
        params: this.#readParams(),
        reason: this.#readReason(),
      });
      if (cardId !== this.#cardId) return;
      let message = tPortal(`controls.status.${result.status}`);
      let current = result.current
        ? tPortal('controls.current', { version: result.current.version, column: result.current.columnId })
        : '';
      this.#setStatus([
        message,
        result.reason && result.status !== result.reason ? reasonText(result.reason, result.detail) : '',
        current,
      ].filter(Boolean).join(' · '), result.ok ? 'ok' : 'error');
      this.#resetForm();
      await this.#refresh();
    } catch (error) {
      if (cardId === this.#cardId) this.#setStatus(error?.message || String(error), 'error');
    } finally {
      this.ref.applyBtn?.removeAttribute('aria-busy');
      if (this.ref.previewBtn) this.ref.previewBtn.disabled = false;
    }
  }

  /**
   * Show the controls of a card; they are fetched again when the card or its version changes.
   * @param {object} card
   */
  show(card) {
    let cardId = String(card?.id ?? '');
    let version = card?.raw?.version ?? card?.version ?? null;
    if (cardId === this.#cardId && version === this.#version) return;
    let sameCard = cardId === this.#cardId;
    this.#cardId = cardId;
    this.#version = version;
    if (!sameCard) {
      // The previous card's actions go at once, so none of them can be pressed for this card.
      this.#resetForm();
      this.#clearList();
      this.#setStatus(tPortal('controls.loading'));
    }
    this.#refresh()
      .then((shown) => {
        if (shown && !sameCard && this.ref.status?.textContent === tPortal('controls.loading')) {
          this.#setStatus('');
        }
      })
      .catch((error) => {
        if (cardId === this.#cardId) this.#setStatus(error?.message || String(error), 'error');
      });
  }
}

WciControls.template = html`
  <div class="wci-decision-options" ref="actions" ${{ itemize: 'availableActions', 'item-tag': 'pg-wci-control-action' }}></div>
  <details class="wci-unavailable" ref="unavailable" hidden>
    <summary ref="unavailableSummary"></summary>
    <dl class="wci-facts" ${{ itemize: 'unavailableRows', 'item-tag': 'pg-wci-control-fact-row' }}></dl>
  </details>
  <div class="wci-controls-form" ref="form" hidden>
    <div class="wci-section-label" ref="formTitle"></div>
    <label class="wci-section-label" ref="choiceField" hidden>
      <span ref="choiceLabel"></span>
      <select class="wci-decision-text" ref="choiceSelect"></select>
    </label>
    <div class="wci-descendants-list" ref="descendantsField" hidden ${{ itemize: 'descendantItems', 'item-tag': 'pg-wci-control-descendant' }}></div>
    <div ref="modelField" hidden>
      <label class="wci-section-label">
        <span>${tPortal('controls.field.provider')}</span>
        <input class="wci-decision-text" ref="providerInput" />
      </label>
      <label class="wci-section-label">
        <span>${tPortal('controls.field.model')}</span>
        <input class="wci-decision-text" ref="modelInput" />
      </label>
    </div>
    <div ref="scopeField" hidden>
      <label class="wci-section-label">
        <span>${tPortal('controls.field.title')}</span>
        <input class="wci-decision-text" ref="titleInput" />
      </label>
      <label class="wci-section-label">
        <span>${tPortal('controls.field.body')}</span>
        <textarea class="wci-decision-text" ref="bodyInput" rows="2"></textarea>
      </label>
      <label class="wci-section-label">
        <span>${tPortal('controls.field.acceptance')}</span>
        <textarea class="wci-decision-text" ref="acceptanceInput" rows="2"></textarea>
      </label>
    </div>
    <label class="wci-section-label">
      <span>${tPortal('controls.field.reason')}</span>
      <textarea class="wci-decision-text" ref="reasonInput" rows="2"></textarea>
    </label>
  </div>
  <dl class="wci-facts" ref="previewFacts" ${{ itemize: 'previewRows', 'item-tag': 'pg-wci-control-fact-row' }}></dl>
  <div class="wci-decision-actions" ref="buttons" hidden>
    <sn-button
      class="wci-decision-btn"
      size="sm"
      ref="previewBtn"
      process-inner-html="false"
      ${{ onclick: 'onPreview' }}>
      <span>${tPortal('controls.preview')}</span>
    </sn-button>
    <sn-button
      class="wci-decision-btn wci-decision-send"
      variant="primary"
      size="sm"
      ref="applyBtn"
      disabled
      process-inner-html="false"
      ${{ onclick: 'onApply' }}>
      <span>${tPortal('controls.apply')}</span>
    </sn-button>
  </div>
  <div class="wci-decision-status" ref="status" role="status" hidden></div>
`;
WciControls.reg('pg-wci-controls');

/**
 * @param {HTMLElement} host the controls section body
 */
export function createInspectorControls(host) {
  let view = new WciControls();
  host.textContent = '';
  host.append(view);
  return {
    show: (card) => view.show(card),
  };
}
