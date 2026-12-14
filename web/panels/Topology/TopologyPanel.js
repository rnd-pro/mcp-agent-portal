// @ctx TopologyPanel.ctx
import { Symbiote } from '@symbiotejs/symbiote';
import template from './TopologyPanel.tpl.js';
import cssLocal from './TopologyPanel.css.js';
import { createPanelPolling } from '../../common/panel-polling.js';
import { sharedUiStyles as cssShared } from 'symbiote-ui/ui/helpers';
import 'symbiote-ui/ui/display';
import 'symbiote-ui/ui/layout';
import { tPortal } from '../../common/localization.js';

function topologyColumns() {
  return [
    {
      key: 'name',
      label: tPortal('topology.nodeId'),
    },
    {
      key: 'type',
      label: tPortal('text.type'),
    },
    {
      key: 'location',
      label: tPortal('topology.location'),
    },
    {
      key: 'agents',
      label: tPortal('text.agents'),
      align: 'end',
    },
    {
      key: 'status',
      label: tPortal('text.status'),
    },
  ];
}

function normalizeMarkerToken(value) {
  let token = String(value ?? '').trim();
  return /^var\(--sn-[a-z0-9-]+\)$/i.test(token) ? token : 'var(--sn-sys-accent)';
}

export class TopologyPanel extends Symbiote {
  init$ = {
    instances: [],
  };

  // Refreshes while the panel is shown; a hidden or moved panel pauses.
  _polling = createPanelPolling([
    {
      everyMs: 2000,
      run: () => this.fetchTopology(),
    },
  ]);

  initCallback() {
    this.ref.dataTable.setColumns(topologyColumns());
    this.fetchTopology();
  }

  connectedCallback() {
    super.connectedCallback();
    this._polling.connect();
  }

  disconnectedCallback() {
    this._polling.disconnect();
    super.disconnectedCallback();
  }

  suspendLayout() {
    this._polling.suspend();
  }

  resumeLayout() {
    this._polling.resume();
  }

  _instances = [];

  // A failed poll keeps the last rows and marks every node as not answering instead of "Connected".
  async fetchTopology() {
    try {
      let res = await fetch('/api/instances');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      this._instances = await res.json();
      this.renderTable(this._instances);
    } catch {
      this.renderTable(this._instances, {
        answering: false,
      });
    }
  }

  /**
   * @param {any[]} instances
   * @param {{ answering?: boolean }} [options]
   */
  renderTable(instances, { answering = true } = {}) {
    let status = answering ? null : {
      label: tPortal('topology.noAnswer'),
      variant: 'warning',
    };
    let rows = [this.createTopologyRow({
      name: 'portal-master',
      color: 'var(--sn-sys-accent)',
      typeText: tPortal('topology.master'),
      typeClass: 'info',
      location: 'localhost',
      agentsText: '-',
      statusText: tPortal('text.active'),
      status,
    })];

    for (let inst of instances) {
      let isRemote = inst.command === 'remote-client';
      let location = isRemote ? inst.args?.[0] : 'localhost';
      rows.push(this.createTopologyRow({
        name: inst.name,
        color: inst.color,
        typeText: tPortal(isRemote ? 'topology.remote' : 'topology.local'),
        typeClass: isRemote ? 'info' : 'success',
        location,
        agentsText: inst.agents || 0,
        statusText: tPortal('topology.connected'),
        status,
      }));
    }

    this.ref.dataTable.setRows(rows);
  }

  createTopologyRow({ name, color, typeText, typeClass, location, agentsText, statusText, status }) {
    return {
      id: name,
      cells: {
        name: { text: name, marker: normalizeMarkerToken(color) },
        type: { badge: { label: typeText, variant: typeClass } },
        location: { text: location || 'localhost' },
        agents: { text: String(agentsText), align: 'end' },
        status: { badge: status || { label: statusText, variant: 'success' } },
      },
    };
  }
}

TopologyPanel.template = template;
TopologyPanel.rootStyles = cssShared + cssLocal;
TopologyPanel.reg('topology-panel');
