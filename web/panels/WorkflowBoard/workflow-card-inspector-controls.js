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

function element(tag, className = '', textContent = '') {
  let node = document.createElement(tag);
  if (className) node.className = className;
  if (textContent) node.textContent = textContent;
  return node;
}

function field(label, control) {
  let wrap = element('label', 'wci-section-label', label);
  wrap.append(control);
  return wrap;
}

function select(choices, current) {
  let node = element('select', 'wci-decision-text');
  for (let choice of choices) {
    let option = element('option', '', choice);
    option.value = choice;
    option.selected = choice === current;
    node.append(option);
  }
  return node;
}

function input(value = '') {
  let node = element('input', 'wci-decision-text');
  node.value = value;
  return node;
}

function textarea(value = '') {
  let node = element('textarea', 'wci-decision-text');
  node.rows = 2;
  node.value = value;
  return node;
}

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

function renderRows(host, rows) {
  host.replaceChildren(...rows.flatMap((row) => {
    let term = element('dt', '', row.label);
    let detail = element('dd');
    if (row.kind) detail.dataset.kind = row.kind;
    detail.append(element('span', '', row.value));
    return [
      term,
      detail,
    ];
  }));
}

/**
 * @param {HTMLElement} host the controls section body
 */
export function createInspectorControls(host) {
  let actions = element('div', 'wci-decision-options');
  // Actions the card does not allow now, folded with their reasons under the available ones.
  let unavailable = element('details', 'wci-unavailable');
  let unavailableSummary = element('summary');
  let reasons = element('dl', 'wci-facts');
  unavailable.append(unavailableSummary, reasons);
  let form = element('div');
  let previewFacts = element('dl', 'wci-facts');
  let buttons = element('div', 'wci-decision-actions');
  let previewBtn = element('button', 'wci-decision-btn', tPortal('controls.preview'));
  let applyBtn = element('button', 'wci-decision-btn wci-decision-send', tPortal('controls.apply'));
  let status = element('div', 'wci-decision-status');
  status.setAttribute('role', 'status');
  previewBtn.type = 'button';
  applyBtn.type = 'button';
  buttons.append(previewBtn, applyBtn);
  host.replaceChildren(actions, unavailable, form, previewFacts, buttons, status);

  let state = {
    cardId: '',
    version: null,
    list: null,
    action: '',
    readParams: () => ({}),
    preview: null,
  };

  function setStatus(message, kind = '') {
    status.textContent = message;
    status.dataset.kind = kind;
    status.hidden = !message;
  }

  function resetForm() {
    state.action = '';
    state.preview = null;
    form.replaceChildren();
    previewFacts.replaceChildren();
    buttons.hidden = true;
    applyBtn.disabled = true;
  }

  function openForm(item) {
    resetForm();
    state.action = item.action;
    let reason = textarea();
    let controls = [];
    let read = () => ({});
    if (item.action === 'change_priority' || item.action === 'handoff') {
      let choice = select(item.choices ?? [], item.current);
      controls.push(field(tPortal(`controls.field.${item.action === 'handoff' ? 'agent' : 'priority'}`), choice));
      read = () => (item.action === 'handoff' ? { agent: choice.value } : { priority: choice.value });
    } else if (item.action === 'cancel_descendants') {
      let boxes = (item.choices ?? []).map((cardId) => {
        let box = element('input');
        box.type = 'checkbox';
        box.value = cardId;
        box.checked = true;
        controls.push(field(cardId, box));
        return box;
      });
      read = () => ({ cardIds: boxes.filter(box => box.checked).map(box => box.value) });
    } else if (item.action === 'override_model') {
      let provider = input(item.current?.provider ?? '');
      let model = input(item.current?.model ?? '');
      controls.push(field(tPortal('controls.field.provider'), provider), field(tPortal('controls.field.model'), model));
      read = () => ({ provider: provider.value.trim() || null, model: model.value.trim() || null });
    } else if (item.action === 'amend_scope') {
      let title = input();
      let body = textarea();
      let acceptance = textarea();
      controls.push(
        field(tPortal('controls.field.title'), title),
        field(tPortal('controls.field.body'), body),
        field(tPortal('controls.field.acceptance'), acceptance),
      );
      read = () => ({
        ...(title.value.trim() ? { title: title.value.trim() } : {}),
        ...(body.value.trim() ? { body: body.value.trim() } : {}),
        ...(acceptance.value.trim() ? { acceptanceCriteria: acceptance.value.split('\n').map(line => line.trim()).filter(Boolean) } : {}),
      });
    } else if (!ACTIONS_WITHOUT_PARAMS.has(item.action)) {
      return;
    }
    controls.push(field(tPortal('controls.field.reason'), reason));
    form.replaceChildren(element('div', 'wci-section-label', tPortal(`controls.action.${item.action}`)), ...controls);
    state.readParams = () => read();
    state.readReason = () => reason.value.trim() || null;
    buttons.hidden = false;
  }

  function renderList(list) {
    state.list = list;
    actions.replaceChildren(...list.actions.filter(item => item.available).map((item) => {
      let button = element('button', 'wci-chat-btn', tPortal(`controls.action.${item.action}`));
      button.type = 'button';
      button.addEventListener('click', () => openForm(item));
      return button;
    }));
    let blocked = list.actions.filter(item => !item.available);
    unavailable.hidden = !blocked.length;
    unavailableSummary.textContent = tPortal('controls.unavailableList', { count: blocked.length });
    renderRows(reasons, blocked.map(item => ({
      label: tPortal(`controls.action.${item.action}`),
      value: reasonText(item.reason, item.detail),
    })));
  }

  function clearList() {
    state.list = null;
    actions.replaceChildren();
    unavailable.hidden = true;
    renderRows(reasons, []);
  }

  // Answers for a card no longer shown are dropped; the controls show the card selected now.
  async function refresh() {
    let cardId = state.cardId;
    let list = await fetchCardControls(cardId);
    if (cardId !== state.cardId || list.cardId !== state.cardId) return false;
    renderList(list);
    return true;
  }

  function busy(button, value) {
    button.disabled = value;
    if (value) {
      button.setAttribute('aria-busy', 'true');
    } else {
      button.removeAttribute('aria-busy');
    }
  }

  previewBtn.addEventListener('click', async () => {
    let { cardId, action } = state;
    busy(previewBtn, true);
    applyBtn.disabled = true;
    try {
      let preview = await previewCardControl({
        cardId,
        action,
        params: state.readParams(),
      });
      if (cardId !== state.cardId || action !== state.action) return;
      state.preview = preview;
      renderRows(previewFacts, controlPreviewRows(preview));
      applyBtn.disabled = !preview.available;
      setStatus('');
    } catch (error) {
      if (cardId !== state.cardId || action !== state.action) return;
      setStatus(error?.message || String(error), 'error');
    } finally {
      busy(previewBtn, false);
    }
  });

  applyBtn.addEventListener('click', async () => {
    let cardId = state.cardId;
    busy(applyBtn, true);
    previewBtn.disabled = true;
    setStatus(tPortal('controls.applying'), 'warning');
    try {
      let result = await applyCardControl({
        cardId,
        action: state.action,
        commandId: globalThis.crypto.randomUUID(),
        expectedVersion: state.list?.version,
        params: state.readParams(),
        reason: state.readReason(),
      });
      if (cardId !== state.cardId) return;
      let message = tPortal(`controls.status.${result.status}`);
      let current = result.current ? tPortal('controls.current', { version: result.current.version, column: result.current.columnId }) : '';
      setStatus([message, result.reason && result.status !== result.reason ? reasonText(result.reason, result.detail) : '', current].filter(Boolean).join(' · '), result.ok ? 'ok' : 'error');
      resetForm();
      await refresh();
    } catch (error) {
      if (cardId === state.cardId) setStatus(error?.message || String(error), 'error');
    } finally {
      applyBtn.removeAttribute('aria-busy');
      previewBtn.disabled = false;
    }
  });

  /**
   * Show the controls of a card; they are fetched again when the card or its version changes.
   * @param {object} card
   */
  function show(card) {
    let cardId = String(card?.id ?? '');
    let version = card?.raw?.version ?? card?.version ?? null;
    if (cardId === state.cardId && version === state.version) return;
    let sameCard = cardId === state.cardId;
    state.cardId = cardId;
    state.version = version;
    if (!sameCard) {
      // The previous card's actions go at once, so none of them can be pressed for this card.
      resetForm();
      clearList();
      setStatus(tPortal('controls.loading'));
    }
    refresh()
      .then((shown) => {
        if (shown && !sameCard && status.textContent === tPortal('controls.loading')) setStatus('');
      })
      .catch((error) => {
        if (cardId === state.cardId) setStatus(error?.message || String(error), 'error');
      });
  }

  resetForm();
  setStatus('');
  return {
    show,
  };
}
