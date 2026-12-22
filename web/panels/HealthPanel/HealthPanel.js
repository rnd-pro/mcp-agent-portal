// @ctx .context/web/panels/health-panel.ctx
import Symbiote from '@symbiotejs/symbiote';
import { api, state, events } from '../../explorer-context.js';
import { tPortal } from '../../common/localization.js';
import './HealthPanelItems.js';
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

function makeMetric(label, value, isWarning = false) {
  return {
    label,
    value: String(value),
    status: isWarning ? 'warning' : '',
  };
}

export class HealthPanel extends Symbiote {
  init$ = {
    loaded: false,
    showEmpty: true,
    emptyMessage: tPortal('health.analyzing'),
    emptyClass: 'pg-pulse',
    scoreText: '',
    scoreClassName: 'pg-health-score',
    gradeLabel: '',
    metricCards: [],
    noteText: '',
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
    if (this.$.loaded) return;
    this.set$({
      showEmpty: true,
      emptyMessage: tPortal('health.analyzing'),
      emptyClass: 'pg-pulse',
      noteText: '',
    });

    try {
      let data = await api('/api/analysis-summary');
      this.$.loaded = true;

      let score = data.healthScore ?? data.score ?? '?';
      let scoreClass = score >= 80 ? 'good' : score >= 50 ? 'warning' : 'critical';
      let grade = data.grade || tPortal(GRADE_KEYS[scoreClass]);
      let skeletonStats = state.skeleton?.s || {};
      let files = skeletonStats.files || Object.keys(state.skeleton?.X || {}).length || '—';
      let functions = skeletonStats.functions || 0;
      let classes = skeletonStats.classes || 0;
      let exportsCount = Object.values(state.skeleton?.X || {}).reduce((sum, exports) => sum + exports.length, 0);

      let hitRate = data.cache
        ? `${Math.round(data.cache.hits / (data.cache.hits + data.cache.misses) * 100)}%`
        : '—';

      this.set$({
        showEmpty: false,
        emptyMessage: '',
        emptyClass: '',
        scoreText: String(score),
        scoreClassName: `pg-health-score ${scoreClass}`,
        gradeLabel: tPortal('health.score', { grade }),
        metricCards: [
          {
            icon: 'code',
            title: tPortal('text.code'),
            metrics: [
              makeMetric(tPortal('health.sourceFiles'), files),
              makeMetric(tPortal('health.functions'), functions),
              makeMetric(tPortal('health.classes'), classes),
              makeMetric(tPortal('graph.info.exports'), exportsCount),
            ],
          },
          {
            icon: 'bug_report',
            title: tPortal('paneHeader.issues'),
            metrics: [
              makeMetric(tPortal('health.complexity'), data.complexity || 0, data.complexity > 200),
              makeMetric(tPortal('health.jsdocIssues'), data.jsdocIssues || 0, data.jsdocIssues > 10),
              makeMetric(tPortal('health.undocumented'), data.undocumented || 0, data.undocumented > 5),
            ],
          },
          {
            icon: 'speed',
            title: tPortal('paneHeader.cachePerformance'),
            metrics: [
              makeMetric(tPortal('health.cacheHits'), data.cache?.hits ?? '—'),
              makeMetric(tPortal('health.cacheMisses'), data.cache?.misses ?? '—'),
              makeMetric(tPortal('health.hitRate'), hitRate),
            ],
          },
        ],
        noteText: data.note || '',
      });
    } catch (err) {
      this.set$({
        showEmpty: true,
        emptyMessage: tPortal('text.errorWithMessage', { message: err.message }),
        emptyClass: 'pg-health-error',
        noteText: '',
      });
    }
  }
}

HealthPanel.template = template;
HealthPanel.rootStyles = css;
HealthPanel.reg('pg-health-panel');
