import { state as dashboardState } from '../../dashboard-state.js';
import { fetchWorkflowBoard } from '../../services/workflow-board.js';
import { workflowTaskNumber } from '../../services/workflow-task-number.js';
import { observeText } from './observe-locales.js';
import { readObserve, writeObserve } from './observe-api.js';
import {
  observeMarkup, localizeObserve, textElement, renderObservation, renderOutcome,
} from './observe-view.js';

function checkedValues(root, selector) {
  return [...root.querySelectorAll(selector + ':checked')].map(input => input.value);
}

function projectName(id) {
  return dashboardState.projectHistory.find(project => project.id === id)?.name || id;
}

function availableProjects() {
  return dashboardState.projectHistory.filter(project => typeof project.id === 'string' && project.id);
}

function runChoices(board, projectId) {
  let choices = [];
  for (let card of board.cards) {
    if (card.projectId !== projectId || card.id.startsWith('observe-')
      || card.metadata?.observation?.id || card.metadata?.rootCardId?.startsWith('observe-')) continue;
    let revision = card.metadata?.tracker?.workRevision ?? card.metadata?.tracker?.revision ?? card.version;
    if (!Number.isSafeInteger(revision) || revision < 0) continue;
    for (let run of card.runs) {
      let taskId = run.taskIds[0];
      if (!run.id || !taskId || run.cardId !== card.id
        || (run.raw?.inputRevision != null && run.raw.inputRevision !== revision)) continue;
      let number = workflowTaskNumber(card);
      let label = [
        number ? '#' + number : card.title,
        observeText('taskId') + ' · ' + taskId,
        observeText('runId') + ' · ' + run.id,
        observeText('revision') + ' · ' + revision,
      ].join(' | ');
      choices.push({ cardId: card.id, runId: run.id, taskId, number, revision, label });
    }
  }
  return choices;
}

function choiceKey(choice) {
  return choice ? JSON.stringify([choice.cardId, choice.runId, choice.revision]) : '';
}

function requireSuccess(payload) {
  if (!payload?.ok) throw new Error(payload?.error || observeText('error'));
  return payload;
}

/**
 * Mount the operator-controlled diagnostic panel.
 * @param {HTMLElement} host
 * @returns {() => void}
 */
export function mountObserve(host) {
  host.innerHTML = observeMarkup;
  localizeObserve(host);
  let find = selector => host.querySelector(selector);
  let action = name => find('[data-action="' + name + '"]');
  let setup = find('[data-setup]');
  let inspection = find('[data-inspection]');
  let projectSelect = find('[data-project]');
  let runSelect = find('[data-run]');
  let status = find('[data-status]');
  let errorBox = find('[data-error]');
  let duration = find('[data-duration]');
  let cost = find('[data-cost]');
  let improve = find('[data-improve]');
  let state = { loaded: false, session: null, limits: null, observations: [], outcomes: [] };
  let choices = [];
  let taskNumbers = new Map();
  let selectedChoice = '';
  let busy = false;
  let disposed = false;
  let timer;

  function sessionStatus() {
    let session = state.session;
    if (!session) return 'off';
    if (session.status === 'active' && session.expiresAt <= Date.now()) return 'expired';
    return session.status;
  }

  function canInspect() {
    return sessionStatus() === 'active';
  }

  function showError(error) {
    errorBox.hidden = !error;
    errorBox.textContent = error ? observeText('error') + ' · ' + (error.message || String(error)) : '';
  }

  function renderChoices() {
    runSelect.replaceChildren(new Option(observeText('chooseRun'), ''),
      ...choices.map(choice => new Option(choice.label, choiceKey(choice))));
    if (selectedChoice && !choices.some(choice => choiceKey(choice) === selectedChoice)) {
      let stale = new Option(observeText('staleChoice'), selectedChoice);
      stale.disabled = true;
      runSelect.add(stale);
    }
    runSelect.value = selectedChoice;
  }

  function setSession(session) {
    let previous = state.session?.id;
    state.session = session;
    if (session?.status !== 'active') {
      choices = [];
      selectedChoice = '';
      renderChoices();
    }
    if (previous === session?.id) return;
    choices = [];
    selectedChoice = '';
    taskNumbers.clear();
    state.observations = [];
    state.outcomes = [];
    projectSelect.replaceChildren(new Option(observeText('chooseProject'), ''),
      ...(session?.projectIds || []).map(id => new Option(projectName(id) + ' · ' + id, id)));
    renderChoices();
  }

  function applyRead(payload) {
    requireSuccess(payload);
    state.loaded = true;
    state.limits = payload.limits;
    setSession(payload.session || null);
    let previous = new Map(state.observations.map(item => [item.id, item.reflection]));
    state.observations = (payload.session?.observations || []).map(item => {
      let reflection = previous.get(item.id);
      return reflection?.text && reflection.path === item.reflection?.path
        && reflection.revision === item.reflection?.revision ? { ...item, reflection } : item;
    });
    state.outcomes = payload.outcomes || [];
  }

  function renderProjects() {
    let container = find('[data-projects]');
    let selected = checkedValues(container, 'input');
    let projects = availableProjects();
    container.replaceChildren();
    if (!projects.length) container.append(textElement('p', observeText('noProjects')));
    for (let project of projects) {
      let label = document.createElement('label');
      let input = document.createElement('input');
      input.type = 'checkbox';
      input.value = project.id;
      input.checked = selected.includes(project.id);
      label.append(input, document.createTextNode(' ' + (project.name || project.id)));
      container.append(label);
    }
  }

  function renderStatus() {
    let session = state.session;
    if (!session) {
      status.textContent = observeText(state.loaded ? 'off' : 'notLoaded');
      return;
    }
    let remaining = Math.max(0, Math.ceil((session.expiresAt - Date.now()) / 1000)) + ' s';
    status.textContent = [
      observeText(sessionStatus()), observeText('mode') + ' · ' + observeText(session.mode === 'improve' ? 'improveMode' : 'observe'),
      observeText('scope') + ' · ' + session.projectIds.map(projectName).join(', '),
      observeText('signals') + ' · ' + session.signals.map(observeText).join(', '),
      observeText('remaining') + ' · ' + remaining,
      observeText('balance') + ' · ' + (session.remainingUsd ?? '—'),
      observeText('tasks') + ' · ' + session.tasksCreated + ' / ' + session.maxTasks,
    ].join(' | ');
  }

  function canSubmit(item) {
    let session = state.session;
    let boundFinding = item.evidence?.some(entry => entry.source === 'independent_audit'
      && entry.status === 'changes_requested');
    let eligible = item.classification === 'review_finding' && boundFinding;
    return canInspect() && session.mode === 'improve' && session.tasksCreated < session.maxTasks
      && item.confidence === 'high' && item.verified !== false && eligible
      && !state.outcomes.some(outcome => outcome.observationId === item.id);
  }

  function renderResults() {
    let observations = find('[data-observations]');
    let outcomes = find('[data-outcomes]');
    observations.replaceChildren();
    outcomes.replaceChildren();
    if (!state.observations.length) observations.append(textElement('p', observeText('empty')));
    for (let item of state.observations) {
      let number = taskNumbers.get(JSON.stringify([item.projectId, item.cardId, item.taskId]));
      observations.append(renderObservation(item, canSubmit(item), () => {
        if (!canSubmit(item) || !window.confirm(observeText('confirmFinding'))) return;
        perform(async () => {
          if (!canSubmit(item)) return;
          requireSuccess(await writeObserve('improve', {
            sessionId: state.session.id, observationId: item.id, confirmDefect: true,
          }));
          state.session = { ...state.session, status: 'exhausted', tasksCreated: state.session.maxTasks };
          applyRead(await readObserve());
        });
      }, number));
    }
    if (!state.outcomes.length) outcomes.append(textElement('p', observeText('noOutcomes')));
    for (let item of state.outcomes) outcomes.append(renderOutcome(item));
  }

  function render() {
    if (disposed) return;
    let current = sessionStatus();
    let selectedProjects = checkedValues(find('[data-projects]'), 'input');
    let signals = checkedValues(setup, '[data-signals] input');
    action('refresh').textContent = observeText(state.loaded ? 'refresh' : 'load');
    action('refresh').disabled = busy;
    action('stop').hidden = current !== 'active';
    action('resume').hidden = current !== 'stopped';
    action('stop').disabled = busy;
    action('resume').disabled = busy || !state.session || state.session.expiresAt <= Date.now();
    setup.hidden = !state.loaded || current === 'active' || !state.limits;
    setup.disabled = busy;
    inspection.hidden = current !== 'active';
    inspection.disabled = busy;
    action('start').disabled = busy || !selectedProjects.length || selectedProjects.length > 20
      || (!signals.includes('runs') && !signals.includes('returns'))
      || (improve.checked && !signals.includes('runs'));
    cost.disabled = !improve.checked;
    find('[data-intake]').hidden = !improve.checked;
    action('signals').disabled = busy || !canInspect() || !projectSelect.value;
    action('inspect').disabled = busy || !canInspect()
      || !choices.some(choice => choiceKey(choice) === selectedChoice);
    find('[data-results]').hidden = !state.session;
    renderStatus();
    renderResults();
    for (let button of find('[data-observations]').querySelectorAll('button')) button.disabled = busy;
  }

  async function perform(operation) {
    if (busy || disposed) return;
    busy = true;
    showError(null);
    render();
    try {
      await operation();
    } catch (error) {
      if (!disposed) showError(error);
    } finally {
      busy = false;
      render();
    }
  }

  action('refresh').onclick = () => perform(async () => {
    applyRead(await readObserve());
    renderProjects();
    duration.max = String(Math.floor(state.limits.durationMs / 60000));
    if (Number(duration.value) > Number(duration.max)) duration.value = duration.max;
    cost.max = String(state.limits.costUsd);
  });

  action('start').onclick = () => perform(async () => {
    let projectIds = checkedValues(find('[data-projects]'), 'input');
    let signals = checkedValues(setup, '[data-signals] input');
    let minutes = Number(duration.value);
    let usd = improve.checked ? Number(cost.value) : 0;
    if (!projectIds.length || projectIds.length > 20
      || (!signals.includes('runs') && !signals.includes('returns'))
      || !Number.isInteger(minutes) || minutes < 1 || minutes * 60000 > state.limits.durationMs
      || !Number.isFinite(usd) || usd < 0 || usd > state.limits.costUsd) {
      throw new Error(observeText('invalidLimits'));
    }
    /** @type {'improve'|'observe'} */
    let mode = improve.checked ? 'improve' : 'observe';
    if (improve.checked && (!cost.value || usd <= 0 || !state.limits.tasks || !signals.includes('runs'))) {
      throw new Error(observeText('improveLimit'));
    }
    let result = requireSuccess(await writeObserve('session', {
      mode, projectIds, signals, durationMs: minutes * 60000, costUsd: usd,
      maxTasks: improve.checked ? 1 : 0,
    }));
    setSession(result.session);
    improve.checked = false;
  });

  /** @type {('stop'|'resume')[]} */
  let sessionActions = ['stop', 'resume'];
  for (let name of sessionActions) {
    action(name).onclick = () => perform(async () => {
      if (!state.session) return;
      let result = requireSuccess(await writeObserve(name, { sessionId: state.session.id }));
      setSession(result.session);
    });
  }

  projectSelect.onchange = () => {
    choices = [];
    selectedChoice = '';
    renderChoices();
    render();
  };
  action('signals').onclick = () => perform(async () => {
    let id = projectSelect.value;
    if (!canInspect() || !state.session.projectIds.includes(id)) return;
    let board = await fetchWorkflowBoard({
      scope: 'project', projectId: id, view: 'workspace', cardView: 'full', includeCards: true,
      includeEvents: false,
    }, { signal: AbortSignal.timeout(10000) });
    if (!canInspect() || projectSelect.value !== id) return;
    choices = board.projectId === id ? runChoices(board, id) : [];
    for (let choice of choices) {
      if (choice.number) taskNumbers.set(JSON.stringify([id, choice.cardId, choice.taskId]), choice.number);
    }
    renderChoices();
    if (!choices.length) showError(new Error(observeText('noRuns')));
  });
  runSelect.onchange = () => {
    selectedChoice = runSelect.value;
    render();
  };
  action('inspect').onclick = () => perform(async () => {
    let choice = choices.find(item => choiceKey(item) === selectedChoice);
    if (!canInspect() || !choice || !state.session.projectIds.includes(projectSelect.value)) return;
    let result = requireSuccess(await writeObserve('inspect', {
      sessionId: state.session.id, projectId: projectSelect.value,
      cardId: choice.cardId, runId: choice.runId, revision: choice.revision,
    }));
    state.observations = [...state.observations.filter(item => item.id !== result.observation.id),
      result.observation];
  });
  setup.onchange = render;

  let details = find('details');
  details.ontoggle = () => {
    clearInterval(timer);
    if (details.open) timer = setInterval(() => {
      if (disposed) return;
      if (state.session && Date.now() >= state.session.expiresAt) {
        clearInterval(timer);
        render();
      } else renderStatus();
    }, 1000);
  };
  render();
  return () => {
    disposed = true;
    clearInterval(timer);
    host.replaceChildren();
  };
}
