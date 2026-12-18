import { tPortal } from '../../common/localization.js';

export default `
  <graph-explorer-shell process-inner-html="false">
    <div slot="toolbar" class="graph-explorer-toolbar apg-toolbar">
      <sn-button class="graph-explorer-btn" data-action="fit" title="${tPortal('text.fitView')}">
        <span class="material-symbols-outlined">fit_screen</span>
        FIT
      </sn-button>
      <sn-button class="graph-explorer-btn" data-action="refresh" title="${tPortal('text.refresh')}">
        <span class="material-symbols-outlined">refresh</span>
        LIVE
      </sn-button>
      <div class="graph-explorer-toolbar-sep"></div>
      <select data-field="level" aria-label="Graph scope">
        <option value="auto">Current chat</option>
        <option value="dashboard">Dashboard</option>
        <option value="global">Global</option>
        <option value="project">Project</option>
        <option value="task">Task</option>
        <option value="archive">Archive</option>
      </select>
      <select data-field="presentation" aria-label="Presentation" hidden>
        <option value="steps">Stages</option>
        <option value="map">Map</option>
      </select>
      <select data-field="card" aria-label="Task" hidden></select>
      <input data-field="from" type="datetime-local" aria-label="From" hidden>
      <input data-field="to" type="datetime-local" aria-label="Until" hidden>
      <label class="apg-layout-picker" title="History window">
        <span>History</span>
        <select ref="timeWindow" data-field="time-window" aria-label="History window">
          <option value="live">Live</option>
          <option value="5m">5 min</option>
          <option value="30m">30 min</option>
          <option value="1h">1 hour</option>
          <option value="all">Whole task</option>
          <option value="custom">Custom period</option>
        </select>
      </label>
      <sn-button class="graph-explorer-btn" data-action="follow" title="Follow the selected task or agent" aria-pressed="false">
        <span class="material-symbols-outlined">my_location</span>
        FOLLOW
      </sn-button>
      <sn-button class="graph-explorer-btn" data-action="replay" title="Replay the history">
        <span class="material-symbols-outlined">play_arrow</span>
        REPLAY
      </sn-button>
      <input type="range" min="0" max="1000" value="1000" data-field="replay-position" aria-label="Replay position" hidden>
      <select data-field="replay-speed" aria-label="Replay speed" hidden>
        <option value="1">1×</option>
        <option value="4">4×</option>
        <option value="16">16×</option>
      </select>
      <div class="graph-explorer-toolbar-sep"></div>
      <label class="apg-layout-picker" title="${tPortal('text.graphLayoutAlgorithm')}">
        <span>${tPortal('text.layout')}</span>
        <select ref="layoutAlgorithm" data-field="layout-algorithm" aria-label="${tPortal('text.graphLayoutAlgorithm')}">
          <option value="organic">${tPortal('text.graphLayoutOrganic')}</option>
          <option value="oil-cloud">${tPortal('text.graphLayoutOilCloud')}</option>
          <option value="spring">${tPortal('text.graphLayoutSpring')}</option>
        </select>
      </label>
    </div>
    <canvas-graph slot="canvas"></canvas-graph>
    <section slot="overlay" class="apg-steps" hidden></section>
    <div slot="overlay" class="apg-empty" data-empty>
      <span class="material-symbols-outlined">account_tree</span>
      <span ref="emptyText"></span>
    </div>
    <div slot="overlay" class="apg-map-summary" ref="developmentMapSummary" data-development-map-summary hidden></div>
    <div slot="stats" class="graph-explorer-stats apg-stats" ref="stats"></div>
  </graph-explorer-shell>
`;
