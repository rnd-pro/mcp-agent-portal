// @ctx .context/web/panels/health-panel.ctx
import Symbiote from '@symbiotejs/symbiote';
import { api, state, events } from '../../explorer-context.js';
import { tPortal } from '../../common/localization.js';
import template from './HealthPanel.tpl.js';
import css from './HealthPanel.css.js';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/surface';
import 'symbiote-ui/ui/layout';

const GRADE_KEYS = {
  good: 'health.grade.healthy',
  warning: 'health.grade.needsWork',
  critical: 'health.grade.critical',
};

export class HealthPanel extends Symbiote {
  init$ = {
    loaded: false,
  };

  _teardown = new AbortController();

  initCallback() {
    events.addEventListener('skeleton-loaded', () => this._loadHealth(), { signal: this._teardown.signal });
    this._firstLoadTimer = setTimeout(() => this._loadHealth(), 500);
  }

  destroyCallback() {
    this._teardown.abort();
    clearTimeout(this._firstLoadTimer);
  }

  async _loadHealth() {
    if (!this.$.loaded) {
      this._renderEmpty(tPortal('health.analyzing'), 'pg-pulse');

      try {
        const data = await api('/api/analysis-summary');
        this.$.loaded = true;

        const score = data.healthScore ?? data.score ?? '?';
        const scoreClass = score >= 80 ? 'good' : score >= 50 ? 'warning' : 'critical';
        const grade = data.grade || tPortal(GRADE_KEYS[scoreClass]);
        const skeletonStats = state.skeleton?.s || {};
        const files = skeletonStats.files || Object.keys(state.skeleton?.X || {}).length || '—';
        const functions = skeletonStats.functions || 0;
        const classes = skeletonStats.classes || 0;
        const exportsCount = Object.values(state.skeleton?.X || {}).reduce((sum, exports) => sum + exports.length, 0);

        let grid = document.createElement('div');
        grid.className = 'pg-health-grid';
        grid.replaceChildren(
          this._scoreCard(score, scoreClass, grade),
          this._metricCard('code', tPortal('text.code'), [
            this._metric(tPortal('health.sourceFiles'), files),
            this._metric(tPortal('health.functions'), functions),
            this._metric(tPortal('health.classes'), classes),
            this._metric(tPortal('graph.info.exports'), exportsCount),
          ]),
          this._metricCard('bug_report', tPortal('paneHeader.issues'), [
            this._metric(tPortal('health.complexity'), data.complexity || 0, data.complexity > 200),
            this._metric(tPortal('health.jsdocIssues'), data.jsdocIssues || 0, data.jsdocIssues > 10),
            this._metric(tPortal('health.undocumented'), data.undocumented || 0, data.undocumented > 5),
          ]),
          this._metricCard('speed', tPortal('paneHeader.cachePerformance'), [
            this._metric(tPortal('health.cacheHits'), data.cache?.hits ?? '—'),
            this._metric(tPortal('health.cacheMisses'), data.cache?.misses ?? '—'),
            this._metric(tPortal('health.hitRate'), data.cache ? `${Math.round(data.cache.hits / (data.cache.hits + data.cache.misses) * 100)}%` : '—'),
          ]),
        );

        let children = /** @type {HTMLElement[]} */ ([grid]);
        if (data.note) children.push(this._note(data.note));
        this.ref.content.replaceChildren(...children);
      } catch (err) {
        this._renderEmpty(tPortal('text.errorWithMessage', { message: err.message }), 'pg-health-error');
      }
    }
  }

  _metric(label, value, isWarning = false) {
    let metric = document.createElement('sn-metric');
    if (isWarning) metric.setAttribute('status', 'warning');
    let labelEl = document.createElement('span');
    labelEl.slot = 'label';
    labelEl.textContent = label;
    let valueEl = document.createElement('span');
    valueEl.slot = 'value';
    valueEl.textContent = String(value);
    metric.replaceChildren(labelEl, valueEl);
    return metric;
  }

  _renderEmpty(message, className = '') {
    let empty = document.createElement('sn-empty-state');
    empty.textContent = message;
    if (className) empty.className = className;
    this.ref.content.replaceChildren(empty);
  }

  _scoreCard(score, scoreClass, grade) {
    let card = document.createElement('sn-card');
    card.className = 'pg-health-score-card';
    let scoreEl = document.createElement('div');
    scoreEl.className = `pg-health-score ${scoreClass}`;
    scoreEl.textContent = String(score);
    let label = document.createElement('div');
    label.className = 'pg-health-score-label';
    label.textContent = tPortal('health.score', { grade });
    card.replaceChildren(scoreEl, label);
    return card;
  }

  _metricCard(iconName, title, metrics) {
    let card = document.createElement('sn-card');
    let header = document.createElement('sn-section-header');
    header.setAttribute('icon', iconName);
    header.setAttribute('heading', title);
    card.replaceChildren(header, ...metrics);
    return card;
  }

  _note(text) {
    let note = document.createElement('sn-banner');
    note.setAttribute('variant', 'info');
    let icon = document.createElement('span');
    icon.className = 'material-symbols-outlined';
    icon.textContent = 'info';
    note.replaceChildren(icon, document.createTextNode(text));
    return note;
  }
}

HealthPanel.template = template;
HealthPanel.rootStyles = css;
HealthPanel.reg('pg-health-panel');
