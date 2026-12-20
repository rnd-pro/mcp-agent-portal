import { Symbiote } from '@symbiotejs/symbiote';
import { sharedUiStyles as cssShared } from 'symbiote-ui/ui/helpers';
import 'symbiote-ui/ui/control';
import 'symbiote-ui/ui/layout';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/surface';
import { stateSync } from '../../state-sync.js';
import { tPortal } from '../../common/localization.js';
import { readLayout, persistLayout, persistUiValue, readUiValue } from '../../common/ui-state.js';
import { WIDGET_ROUTES, dashboardLayout, dashboardTree, dashboardRatios } from './dashboard-layout.js';
import './MonitoringWidget.js';
import template from './MonitoringDashboard.tpl.js';
import css from './MonitoringDashboard.css.js';
import observeCss from './observe.css.js';
import { mountObserve } from './observe-panel.js';
import cssMonitor from '../RuntimeControl/host-monitor.css.js';

const LAYOUT_KEY = 'pg-monitoring-v1';
const LANDING_PATH = 'ui/preferences/monitoringLanding';
const LANDING_CACHE = 'pg-monitoring-landing';

export class MonitoringDashboard extends Symbiote {
  init$ = {
    landing: readUiValue(LANDING_PATH, LANDING_CACHE, false) === true,
  };

  _layout = dashboardLayout(readLayout(LAYOUT_KEY));
  _columns = 0;

  /** @returns {void} */
  initCallback() {
    this._unmountObserve = mountObserve(this.ref.observe);
    let { widgets, landing, picker, add, remove, before, after, reset } = this.ref;
    for (let key of Object.keys(WIDGET_ROUTES)) {
      let title = tPortal('monitor.' + key);
      widgets.registerPanelType(key, { title, component: 'pg-monitor-widget', properties: { widgetId: key } });
      picker.add(new Option(title, key));
    }
    picker.onchange = () => this._controls();
    add.onclick = () => this._edit('add');
    remove.onclick = () => this._edit('remove');
    before.onclick = () => this._edit('before');
    after.onclick = () => this._edit('after');
    reset.onclick = () => this._edit('reset');
    landing.addEventListener('sn-control-change', event => {
      this.$.landing = Boolean(event.detail?.checked);
      persistUiValue(LANDING_PATH, this.$.landing, LANDING_CACHE);
    });
    widgets.addEventListener('layout-change', event => {
      event.stopPropagation();
      let tree = widgets.$.layoutTree;
      if (!tree || this._building || !this._columns) return;
      let ratios = dashboardRatios(tree);
      if (JSON.stringify(ratios) === JSON.stringify(this._layout.ratios[this._columns])) return;
      this._layout = {
        ...this._layout,
        ratios: { ...this._layout.ratios, [this._columns]: ratios },
      };
      persistLayout(LAYOUT_KEY, this._layout);
    });
    this._unsubStatus = stateSync.onStatus(status => { this.ref.offline.hidden = status === 'open'; });
    this._unsubUi = stateSync.on('ui', () => {
      this.$.landing = readUiValue(LANDING_PATH, LANDING_CACHE, false) === true;
    });
    this._unsubLayout = stateSync.on('layouts', () => {
      let saved = readLayout(LAYOUT_KEY);
      if (!saved || JSON.stringify(saved) === JSON.stringify(this._layout)) return;
      this._layout = dashboardLayout(saved);
      this._rebuild();
    });
    this._resize = new ResizeObserver(([entry]) => {
      let width = entry.contentRect.width;
      if (!width) return;
      let columns = width >= 960 ? 3 : width >= 620 ? 2 : 1;
      if (columns === this._columns) return;
      cancelAnimationFrame(this._frame);
      this._frame = requestAnimationFrame(() => {
        this._columns = columns;
        this._rebuild();
      });
    });
    this._resize.observe(this.ref.viewport);
  }

  /** @returns {void} */
  destroyCallback() {
    this._unmountObserve?.();
    this._unsubLayout?.();
    this._unsubUi?.();
    this._unsubStatus?.();
    cancelAnimationFrame(this._frame);
    this._resize?.disconnect();
  }

  _controls() {
    let { picker, add, remove, before, after } = this.ref;
    let { order } = this._layout;
    let index = order.indexOf(picker.value);
    add.toggleAttribute('disabled', index !== -1);
    remove.toggleAttribute('disabled', index < 0 || order.length === 1);
    before.toggleAttribute('disabled', index <= 0);
    after.toggleAttribute('disabled', index < 0 || index === order.length - 1);
  }

  _edit(action) {
    let key = this.ref.picker.value;
    let order = [...this._layout.order];
    let index = order.indexOf(key);
    if (action === 'reset') {
      this._layout = dashboardLayout();
    } else if (action === 'add' && index === -1) {
      this._layout = { order: [...order, key], ratios: {} };
    } else if (action === 'remove' && index >= 0 && order.length > 1) {
      order.splice(index, 1);
      this._layout = { order, ratios: {} };
    } else {
      let next = index + (action === 'before' ? -1 : 1);
      if (index < 0 || !order[next]) return;
      [order[next], order[index]] = [order[index], order[next]];
      this._layout = { ...this._layout, order };
    }
    this._rebuild();
    persistLayout(LAYOUT_KEY, this._layout);
    if (action !== 'remove' && action !== 'reset') {
      this.ref.widgets.querySelector(`[data-widget="${key}"]`)?.scrollIntoView({ block: 'nearest' });
    }
  }

  _rebuild() {
    if (!this._columns) return;
    this._controls();
    let rows = Math.ceil(this._layout.order.length / this._columns);
    this.ref.widgets.style.setProperty('--md-rows', String(rows));
    this._building = true;
    try {
      this.ref.widgets.setLayout(dashboardTree(this._layout, this._columns));
    } finally {
      this._building = false;
    }
  }
}

MonitoringDashboard.template = template;
MonitoringDashboard.rootStyles = cssShared + css + cssMonitor + observeCss;
MonitoringDashboard.reg('pg-monitoring-dashboard');
