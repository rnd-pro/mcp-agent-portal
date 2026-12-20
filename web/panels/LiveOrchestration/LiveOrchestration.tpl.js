import { html } from '@symbiotejs/symbiote';
import { tPortal } from '../../common/localization.js';
import { graphText } from './locales.js';

export default html`
  <graph-explorer-shell process-inner-html="false">
    <div slot="toolbar" class="graph-explorer-toolbar live-toolbar">
      <select ref="project"
        aria-label="${tPortal('activeTasks.projectFilter')}"
        ${{ onchange: 'onFilter' }}></select>
      <select ref="mode" aria-label="${graphText('filter')}" ${{ onchange: 'onFilter' }}>
        <option value="recent">${graphText('recent')}</option>
        <option value="active">${graphText('active')}</option>
      </select>
      <sn-button class="graph-explorer-btn" title="${graphText('collapse')}"
        aria-label="${graphText('collapse')}"
        ${{ onclick: 'onCollapse', '@aria-pressed': 'collapsed' }}>
        <span class="material-symbols-outlined" aria-hidden="true">unfold_less</span>
      </sn-button>
      <sn-button class="graph-explorer-btn" title="${graphText('follow')}"
        aria-label="${graphText('follow')}"
        ${{ onclick: 'onFollow', '@aria-pressed': 'following' }}>
        <span class="material-symbols-outlined" aria-hidden="true">my_location</span>
      </sn-button>
      <sn-button class="graph-explorer-btn" title="${graphText('zoomOut')}"
        aria-label="${graphText('zoomOut')}"
        ${{ onclick: 'onZoomOut' }}>
        <span class="material-symbols-outlined" aria-hidden="true">zoom_out</span>
      </sn-button>
      <sn-button class="graph-explorer-btn" title="${graphText('zoomIn')}"
        aria-label="${graphText('zoomIn')}"
        ${{ onclick: 'onZoomIn' }}>
        <span class="material-symbols-outlined" aria-hidden="true">zoom_in</span>
      </sn-button>
      <sn-button class="graph-explorer-btn" title="${tPortal('text.fitView')}"
        aria-label="${tPortal('text.fitView')}"
        ${{ onclick: 'onFit' }}>
        <span class="material-symbols-outlined" aria-hidden="true">fit_screen</span>
      </sn-button>
      <sn-button class="graph-explorer-btn" title="${graphText('fullscreen')}"
        aria-label="${graphText('fullscreen')}"
        ${{ onclick: 'onFullscreen' }}>
        <span class="material-symbols-outlined" aria-hidden="true">fullscreen</span>
      </sn-button>
    </div>
    <canvas-graph ref="canvas" slot="canvas"></canvas-graph>
  </graph-explorer-shell>
  <section class="live-inspector" aria-label="${graphText('select')}">
    <div class="live-actions">
      <select ref="node" aria-label="${graphText('select')}" ${{ onchange: 'onSelect' }}></select>
      <sn-button ${{ onclick: 'onChat', hidden: 'hideChat' }}>${tPortal('inspector.openChat')}</sn-button>
      <sn-button ${{ onclick: 'onCard', hidden: 'hideCard' }}>${tPortal('text.cardInspector')}</sn-button>
      <sn-button ${{ onclick: 'onTask', hidden: 'hideTask' }}>${graphText('task')}</sn-button>
      <sn-button ${{ onclick: 'onProcess', hidden: 'hideProcess' }}>${tPortal('text.runtime')}</sn-button>
      <sn-button ${{ onclick: 'onDiagnostics', hidden: 'hideDiagnostics' }}>${graphText('diagnostics')}</sn-button>
      <sn-button ${{ onclick: 'onCloseDiagnostics', hidden: 'hideDiagnosticText' }}>${graphText('closeDiagnostics')}</sn-button>
    </div>
    <div role="status" ${{ textContent: 'notice' }}></div>
    <div class="live-details" ${{ textContent: 'details' }}></div>
    <div class="live-diagnostics" ${{ hidden: 'hideDiagnosticText', textContent: 'diagnosticText' }}></div>
  </section>
`;
