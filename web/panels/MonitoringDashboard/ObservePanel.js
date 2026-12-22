import { Symbiote } from '@symbiotejs/symbiote';
import { state as dashboardState } from '../../dashboard-state.js';
import { fetchWorkflowBoard } from '../../services/workflow-board.js';
import { workflowTaskNumber } from '../../services/workflow-task-number.js';
import { observeText } from './observe-locales.js';
import { readObserve, writeObserve } from './observe-api.js';
import template, {
  projectItemTemplate,
  observationItemTemplate,
  outcomeItemTemplate,
} from './ObservePanel.tpl.js';
import css from './ObservePanel.css.js';

function checkedValues(root, selector) {
  if (!root) return [];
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

function fieldText(key, value) {
  return observeText(key) + ' · ' + (value ?? '—');
}

function durationText(value) {
  return value == null ? '—' : value + ' ms';
}

function formatCell(value) {
  return String(value ?? '—');
}

class ObserveProjectItem extends Symbiote {
  init$ = {
    id: '',
    label: '',
    checked: false,
  };
}
ObserveProjectItem.template = projectItemTemplate;
ObserveProjectItem.reg('pg-observe-project-item');

class ObserveItem extends Symbiote {
  init$ = {
    observationId: '',
    classificationLabel: '',
    summary: '',
    projectLine: '',
    taskNumberLine: '',
    hideTaskNumber: true,
    taskIdLine: '',
    cardIdLine: '',
    runIdLine: '',
    revisionLine: '',
    confidenceLine: '',
    evidenceItems: [],
    qualityLine: '',
    durationLine: '',
    costLine: '',
    hideReflection: true,
    hideReflectionUnavailable: true,
    hideReflectionDetails: true,
    reflectionPathLine: '',
    reflectionRevisionLine: '',
    reflectionText: '',
    hideReflectionText: true,
    hideSubmit: true,
    submitDisabled: false,
  };

  onSubmitClick() {
    let parent = /** @type {ObservePanel | null} */ (this.closest('pg-observe-panel'));
    parent?.submitObservation(this.$.observationId);
  }
}
ObserveItem.template = observationItemTemplate;
ObserveItem.reg('pg-observe-item');

class ObserveOutcomeItem extends Symbiote {
  init$ = {
    cardId: '',
    statusLine: '',
    rows: [],
  };
}
ObserveOutcomeItem.template = outcomeItemTemplate;
ObserveOutcomeItem.reg('pg-observe-outcome');

export class ObservePanel extends Symbiote {
  _state = { loaded: false, session: null, limits: null, observations: [], outcomes: [] };
  _choices = [];
  _taskNumbers = new Map();
  _selectedChoice = '';
  _selectedProjects = new Set();
  _busy = false;
  _disposed = false;
  _timer = null;

  init$ = {
    busy: false,
    refreshLabel: observeText('load'),
    hideStop: true,
    hideResume: true,
    resumeDisabled: true,
    statusText: observeText('notLoaded'),
    errorText: '',
    hideError: true,
    hideSetup: true,
    hasProjects: false,
    projectItems: [],
    costDisabled: true,
    hideIntake: true,
    startDisabled: true,
    hideInspection: true,
    signalsDisabled: true,
    inspectDisabled: true,
    hideResults: true,
    hasObservations: false,
    observationItems: [],
    hasOutcomes: false,
    outcomeItems: [],
    onProjectToggle: (event) => {
      let input = event?.target;
      if (!input?.value) return;
      if (input.checked) this._selectedProjects.add(input.value);
      else this._selectedProjects.delete(input.value);
      this._render();
    },
  };

  /** @returns {void} */
  initCallback() {
    this._renderChoices();
    this._render();
  }

  /** @returns {void} */
  destroyCallback() {
    this._disposed = true;
    clearInterval(this._timer);
  }

  _sessionStatus() {
    let session = this._state.session;
    if (!session) return 'off';
    if (session.status === 'active' && session.expiresAt <= Date.now()) return 'expired';
    return session.status;
  }

  _canInspect() {
    return this._sessionStatus() === 'active';
  }

  _showError(error) {
    this.$.hideError = !error;
    this.$.errorText = error ? observeText('error') + ' · ' + (error.message || String(error)) : '';
  }

  _renderChoices() {
    let { runSelect } = this.ref;
    if (!runSelect) return;
    runSelect.replaceChildren(
      new Option(observeText('chooseRun'), ''),
      ...this._choices.map(choice => new Option(choice.label, choiceKey(choice))),
    );
    if (this._selectedChoice && !this._choices.some(choice => choiceKey(choice) === this._selectedChoice)) {
      let stale = new Option(observeText('staleChoice'), this._selectedChoice);
      stale.disabled = true;
      runSelect.add(stale);
    }
    runSelect.value = this._selectedChoice;
  }

  _setSession(session) {
    let previous = this._state.session?.id;
    this._state.session = session;
    if (session?.status !== 'active') {
      this._choices = [];
      this._selectedChoice = '';
      this._renderChoices();
    }
    if (previous === session?.id) return;
    this._choices = [];
    this._selectedChoice = '';
    this._taskNumbers.clear();
    this._state.observations = [];
    this._state.outcomes = [];
    if (this.ref.projectSelect) {
      this.ref.projectSelect.replaceChildren(
        new Option(observeText('chooseProject'), ''),
        ...(session?.projectIds || []).map(id => new Option(projectName(id) + ' · ' + id, id)),
      );
    }
    this._renderChoices();
  }

  _applyRead(payload) {
    requireSuccess(payload);
    this._state.loaded = true;
    this._state.limits = payload.limits;
    this._setSession(payload.session || null);
    let previous = new Map(this._state.observations.map(item => [item.id, item.reflection]));
    this._state.observations = (payload.session?.observations || []).map(item => {
      let reflection = previous.get(item.id);
      return reflection?.text && reflection.path === item.reflection?.path
        && reflection.revision === item.reflection?.revision ? { ...item, reflection } : item;
    });
    this._state.outcomes = payload.outcomes || [];
  }

  _renderProjects() {
    let projects = availableProjects();
    let validIds = new Set(projects.map(project => project.id));
    for (let id of [...this._selectedProjects]) {
      if (!validIds.has(id)) this._selectedProjects.delete(id);
    }
    this.$.hasProjects = projects.length > 0;
    this.$.projectItems = projects.map(project => ({
      id: project.id,
      label: project.name || project.id,
      checked: this._selectedProjects.has(project.id),
    }));
  }

  _renderStatus() {
    let session = this._state.session;
    if (!session) {
      this.$.statusText = observeText(this._state.loaded ? 'off' : 'notLoaded');
      return;
    }
    let remaining = Math.max(0, Math.ceil((session.expiresAt - Date.now()) / 1000)) + ' s';
    this.$.statusText = [
      observeText(this._sessionStatus()),
      observeText('mode') + ' · ' + observeText(session.mode === 'improve' ? 'improveMode' : 'observe'),
      observeText('scope') + ' · ' + session.projectIds.map(projectName).join(', '),
      observeText('signals') + ' · ' + session.signals.map(observeText).join(', '),
      observeText('remaining') + ' · ' + remaining,
      observeText('balance') + ' · ' + (session.remainingUsd ?? '—'),
      observeText('tasks') + ' · ' + session.tasksCreated + ' / ' + session.maxTasks,
    ].join(' | ');
  }

  _canSubmit(item) {
    let session = this._state.session;
    let boundFinding = item.evidence?.some(entry => entry.source === 'independent_audit'
      && entry.status === 'changes_requested');
    let eligible = item.classification === 'review_finding' && boundFinding;
    return this._canInspect() && session.mode === 'improve' && session.tasksCreated < session.maxTasks
      && item.confidence === 'high' && item.verified !== false && eligible
      && !this._state.outcomes.some(outcome => outcome.observationId === item.id);
  }

  _renderResults() {
    this.$.hasObservations = this._state.observations.length > 0;
    this.$.observationItems = this._state.observations.map(item => {
      let number = this._taskNumbers.get(JSON.stringify([item.projectId, item.cardId, item.taskId]));
      let reflection = item.reflection;
      let canSubmit = this._canSubmit(item);
      return {
        observationId: item.id,
        classificationLabel: observeText(item.classification),
        summary: String(item.summary ?? '—'),
        projectLine: fieldText('project', item.projectId),
        taskNumberLine: number != null ? fieldText('taskNumber', '#' + number) : '',
        hideTaskNumber: number == null,
        taskIdLine: fieldText('taskId', item.taskId),
        cardIdLine: fieldText('cardId', item.cardId),
        runIdLine: fieldText('runId', item.runId),
        revisionLine: fieldText('revision', item.revision),
        confidenceLine: fieldText('confidence', item.confidence),
        evidenceItems: (item.evidence || []).map(entry => ({
          label: [entry.source, entry.id, entry.stage, entry.status].filter(Boolean).join(' · '),
          returnNote: entry.source === 'return' ? observeText('ordinaryReturn') : '',
          hideReturnNote: entry.source !== 'return',
          detail: entry.detail ? String(entry.detail) : '',
          hideDetail: !entry.detail,
        })),
        qualityLine: fieldText('quality', item.metrics?.review),
        durationLine: fieldText('durationResult', durationText(item.metrics?.durationMs)),
        costLine: fieldText('costResult', item.metrics?.costUsd),
        hideReflection: !reflection,
        hideReflectionUnavailable: !reflection?.unavailable,
        hideReflectionDetails: !reflection || Boolean(reflection.unavailable),
        reflectionPathLine: reflection && !reflection.unavailable ? fieldText('path', reflection.path) : '',
        reflectionRevisionLine: reflection && !reflection.unavailable ? fieldText('revision', reflection.revision) : '',
        reflectionText: reflection?.text ? String(reflection.text) : '',
        hideReflectionText: !reflection?.text,
        hideSubmit: !canSubmit,
        submitDisabled: this._busy,
      };
    });
    this.$.hasOutcomes = this._state.outcomes.length > 0;
    this.$.outcomeItems = this._state.outcomes.map(item => {
      let { baseline, outcome, delta } = item.comparison;
      return {
        cardId: String(item.cardId ?? '—'),
        statusLine: fieldText('status', item.status),
        rows: [
          { key: 'baseline', result: baseline },
          { key: 'result', result: outcome },
          { key: 'difference', result: delta },
        ].map(({ key, result }) => ({
          scope: observeText(key),
          runs: formatCell('runCount' in result ? result.runCount : null),
          quality: formatCell('review' in result ? result.review : null),
          duration: durationText(result.durationMs),
          cost: formatCell(result.costUsd),
        })),
      };
    });
  }

  _render() {
    if (this._disposed) return;
    let current = this._sessionStatus();
    let selectedProjects = [...this._selectedProjects];
    let signals = checkedValues(this.ref.setup, '[data-signals] input');
    let improveChecked = Boolean(this.ref.improve?.checked);
    let projectSelected = Boolean(this.ref.projectSelect?.value);
    this.$.busy = this._busy;
    this.$.refreshLabel = observeText(this._state.loaded ? 'refresh' : 'load');
    this.$.hideStop = current !== 'active';
    this.$.hideResume = current !== 'stopped';
    this.$.resumeDisabled = this._busy || !this._state.session || this._state.session.expiresAt <= Date.now();
    this.$.hideSetup = !this._state.loaded || current === 'active' || !this._state.limits;
    this.$.hideInspection = current !== 'active';
    this.$.startDisabled = this._busy || !selectedProjects.length || selectedProjects.length > 20
      || (!signals.includes('runs') && !signals.includes('returns'))
      || (improveChecked && !signals.includes('runs'));
    this.$.costDisabled = !improveChecked;
    this.$.hideIntake = !improveChecked;
    this.$.signalsDisabled = this._busy || !this._canInspect() || !projectSelected;
    this.$.inspectDisabled = this._busy || !this._canInspect()
      || !this._choices.some(choice => choiceKey(choice) === this._selectedChoice);
    this.$.hideResults = !this._state.session;
    this._renderStatus();
    this._renderResults();
  }

  async _perform(operation) {
    if (this._busy || this._disposed) return;
    this._busy = true;
    this._showError(null);
    this._render();
    try {
      await operation();
    } catch (error) {
      if (!this._disposed) this._showError(error);
    } finally {
      this._busy = false;
      this._render();
    }
  }

  submitObservation(observationId) {
    let item = this._state.observations.find(entry => entry.id === observationId);
    if (!item || !this._canSubmit(item) || !window.confirm(observeText('confirmFinding'))) return;
    this._perform(async () => {
      if (!this._canSubmit(item)) return;
      requireSuccess(await writeObserve('improve', {
        sessionId: this._state.session.id,
        observationId: item.id,
        confirmDefect: true,
      }));
      this._state.session = {
        ...this._state.session,
        status: 'exhausted',
        tasksCreated: this._state.session.maxTasks,
      };
      this._applyRead(await readObserve());
    });
  }

  onRefresh() {
    this._perform(async () => {
      this._applyRead(await readObserve());
      this._renderProjects();
      let { duration, cost } = this.ref;
      duration.max = String(Math.floor(this._state.limits.durationMs / 60000));
      if (Number(duration.value) > Number(duration.max)) duration.value = duration.max;
      cost.max = String(this._state.limits.costUsd);
    });
  }

  onStart() {
    this._perform(async () => {
      let projectIds = [...this._selectedProjects];
      let signals = checkedValues(this.ref.setup, '[data-signals] input');
      let { duration, cost, improve } = this.ref;
      let minutes = Number(duration.value);
      let usd = improve.checked ? Number(cost.value) : 0;
      if (!projectIds.length || projectIds.length > 20
        || (!signals.includes('runs') && !signals.includes('returns'))
        || !Number.isInteger(minutes) || minutes < 1 || minutes * 60000 > this._state.limits.durationMs
        || !Number.isFinite(usd) || usd < 0 || usd > this._state.limits.costUsd) {
        throw new Error(observeText('invalidLimits'));
      }
      /** @type {'improve'|'observe'} */
      let mode = improve.checked ? 'improve' : 'observe';
      if (improve.checked && (!cost.value || usd <= 0 || !this._state.limits.tasks || !signals.includes('runs'))) {
        throw new Error(observeText('improveLimit'));
      }
      let result = requireSuccess(await writeObserve('session', {
        mode,
        projectIds,
        signals,
        durationMs: minutes * 60000,
        costUsd: usd,
        maxTasks: improve.checked ? 1 : 0,
      }));
      this._setSession(result.session);
      improve.checked = false;
    });
  }

  onStop() {
    this._perform(async () => {
      if (!this._state.session) return;
      let result = requireSuccess(await writeObserve('stop', { sessionId: this._state.session.id }));
      this._setSession(result.session);
    });
  }

  onResume() {
    this._perform(async () => {
      if (!this._state.session) return;
      let result = requireSuccess(await writeObserve('resume', { sessionId: this._state.session.id }));
      this._setSession(result.session);
    });
  }

  onProjectSelectChange() {
    this._choices = [];
    this._selectedChoice = '';
    this._renderChoices();
    this._render();
  }

  onLoadSignals() {
    this._perform(async () => {
      let id = this.ref.projectSelect.value;
      if (!this._canInspect() || !this._state.session.projectIds.includes(id)) return;
      let board = await fetchWorkflowBoard({
        scope: 'project',
        projectId: id,
        view: 'workspace',
        cardView: 'full',
        includeCards: true,
        includeEvents: false,
      }, { signal: AbortSignal.timeout(10000) });
      if (!this._canInspect() || this.ref.projectSelect.value !== id) return;
      this._choices = board.projectId === id ? runChoices(board, id) : [];
      for (let choice of this._choices) {
        if (choice.number) this._taskNumbers.set(JSON.stringify([id, choice.cardId, choice.taskId]), choice.number);
      }
      this._renderChoices();
      if (!this._choices.length) this._showError(new Error(observeText('noRuns')));
    });
  }

  onRunSelectChange() {
    this._selectedChoice = this.ref.runSelect.value;
    this._render();
  }

  onInspect() {
    this._perform(async () => {
      let choice = this._choices.find(item => choiceKey(item) === this._selectedChoice);
      let projectId = this.ref.projectSelect.value;
      if (!this._canInspect() || !choice || !this._state.session.projectIds.includes(projectId)) return;
      let result = requireSuccess(await writeObserve('inspect', {
        sessionId: this._state.session.id,
        projectId,
        cardId: choice.cardId,
        runId: choice.runId,
        revision: choice.revision,
      }));
      this._state.observations = [
        ...this._state.observations.filter(item => item.id !== result.observation.id),
        result.observation,
      ];
    });
  }

  onSetupChange() {
    this._render();
  }

  onDetailsToggle() {
    clearInterval(this._timer);
    if (this.ref.details?.open) {
      this._timer = setInterval(() => {
        if (this._disposed) return;
        if (this._state.session && Date.now() >= this._state.session.expiresAt) {
          clearInterval(this._timer);
          this._render();
        } else {
          this._renderStatus();
        }
      }, 1000);
    }
  }
}

ObservePanel.template = template;
ObservePanel.rootStyles = css;
ObservePanel.reg('pg-observe-panel');
