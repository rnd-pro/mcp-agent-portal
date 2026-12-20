import { observeText } from './observe-locales.js';

export let observeMarkup = `
<details class="md-observe">
  <summary data-text="title"></summary>
  <p data-text="intro"></p>
  <div class="observe-actions">
    <button type="button" data-action="refresh" data-text="load"></button>
    <button type="button" data-action="stop" data-text="stop" hidden></button>
    <button type="button" data-action="resume" data-text="resume" hidden></button>
  </div>
  <p data-status role="status"></p>
  <p data-text="sessionNote"></p>
  <p data-error role="alert" hidden></p>
  <fieldset data-setup hidden>
    <legend data-text="observe"></legend>
    <fieldset>
      <legend data-text="projects"></legend>
      <div data-projects></div>
    </fieldset>
    <fieldset data-signals>
      <legend data-text="signals"></legend>
      <label><input type="checkbox" value="runs" checked> <span data-text="runs"></span></label>
      <label><input type="checkbox" value="returns" checked> <span data-text="returns"></span></label>
      <label><input type="checkbox" value="reflections"> <span data-text="reflections"></span></label>
    </fieldset>
    <label><span data-text="duration"></span> <input data-duration type="number" min="1" max="15" value="5"></label>
    <label><input data-improve type="checkbox"> <span data-text="improve"></span></label>
    <label><span data-text="cost"></span> <input data-cost type="number" min="0" max="5" step="0.01" value="0"></label>
    <p data-intake data-text="intake" hidden></p>
    <button type="button" data-action="start" data-text="start"></button>
  </fieldset>
  <fieldset data-inspection hidden>
    <legend data-text="signals"></legend>
    <label><span data-text="project"></span> <select data-project></select></label>
    <button type="button" data-action="signals" data-text="loadSignals"></button>
    <label><span data-text="run"></span> <select data-run></select></label>
    <button type="button" data-action="inspect" data-text="inspect"></button>
  </fieldset>
  <section data-results hidden>
    <h3 data-text="observations"></h3>
    <div data-observations></div>
    <h3 data-text="outcomes"></h3>
    <div data-outcomes></div>
  </section>
</details>`;

/** @param {HTMLElement} root @returns {void} */
export function localizeObserve(root) {
  for (let node of root.querySelectorAll('[data-text]')) {
    node.textContent = observeText(node.getAttribute('data-text') ?? '');
  }
}

/** @param {string} tag @param {unknown} value @returns {HTMLElement} */
export function textElement(tag, value) {
  let node = document.createElement(tag);
  node.textContent = String(value ?? '—');
  return node;
}

function fieldLine(parent, key, value) {
  parent.append(textElement('div', observeText(key) + ' · ' + (value ?? '—')));
}

function durationText(value) {
  return value == null ? null : value + ' ms';
}

/**
 * @param {import('./observe-api.js').ObserveObservation} item
 * @param {boolean} canSubmit
 * @param {() => void} submit
 * @param {string|number|undefined} taskNumber
 * @returns {HTMLElement}
 */
export function renderObservation(item, canSubmit, submit, taskNumber) {
  let card = document.createElement('article');
  card.append(textElement('h4', observeText(item.classification)), textElement('p', item.summary));
  fieldLine(card, 'project', item.projectId);
  if (taskNumber != null) fieldLine(card, 'taskNumber', '#' + taskNumber);
  fieldLine(card, 'taskId', item.taskId);
  fieldLine(card, 'cardId', item.cardId);
  fieldLine(card, 'runId', item.runId);
  fieldLine(card, 'revision', item.revision);
  fieldLine(card, 'confidence', item.confidence);
  let evidence = document.createElement('ul');
  for (let entry of item.evidence || []) {
    let label = [entry.source, entry.id, entry.stage, entry.status].filter(Boolean).join(' · ');
    let line = textElement('li', label);
    if (entry.source === 'return') line.append(textElement('p', observeText('ordinaryReturn')));
    if (entry.detail) line.append(textElement('p', entry.detail));
    evidence.append(line);
  }
  card.append(textElement('strong', observeText('evidence')), evidence);
  fieldLine(card, 'quality', item.metrics?.review);
  fieldLine(card, 'durationResult', durationText(item.metrics?.durationMs));
  fieldLine(card, 'costResult', item.metrics?.costUsd);
  if (item.reflection) {
    let reflection = item.reflection;
    card.append(textElement('strong', observeText('reflection')));
    if (reflection.unavailable) card.append(textElement('p', observeText('unavailable')));
    else {
      fieldLine(card, 'path', reflection.path);
      fieldLine(card, 'revision', reflection.revision);
      if (reflection.text) card.append(textElement('p', reflection.text));
    }
  }
  if (canSubmit) {
    let button = document.createElement('button');
    button.textContent = observeText('submit');
    button.type = 'button';
    button.onclick = submit;
    card.append(button);
  }
  return card;
}

/**
 * @param {import('./observe-api.js').ObserveOutcome} item
 * @returns {HTMLElement}
 */
export function renderOutcome(item) {
  let card = document.createElement('article');
  card.append(textElement('h4', item.cardId));
  fieldLine(card, 'status', item.status);
  let table = document.createElement('table');
  let head = document.createElement('tr');
  for (let key of ['scope', 'runs', 'quality', 'durationResult', 'costResult']) {
    let cell = textElement('th', observeText(key));
    cell.setAttribute('scope', 'col');
    head.append(cell);
  }
  let header = document.createElement('thead');
  header.append(head);
  let body = document.createElement('tbody');
  let { baseline, outcome, delta } = item.comparison;
  for (let { key, result } of [
    { key: 'baseline', result: baseline },
    { key: 'result', result: outcome },
    { key: 'difference', result: delta },
  ]) {
    let row = document.createElement('tr');
    row.append(textElement('th', observeText(key)));
    row.append(textElement('td', 'runCount' in result ? result.runCount : null),
      textElement('td', 'review' in result ? result.review : null));
    row.append(textElement('td', durationText(result.durationMs)), textElement('td', result.costUsd));
    body.append(row);
  }
  table.append(header, body);
  card.append(table, textElement('p', observeText('comparisonNote')));
  return card;
}
