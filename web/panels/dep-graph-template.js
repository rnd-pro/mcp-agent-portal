import { tPortal } from '../common/localization.js';
import 'symbiote-ui/ui/layout';

export default `
  <graph-explorer-shell>
  <div slot="toolbar" class="graph-explorer-toolbar">
    <sn-button class="graph-explorer-btn" data-action="fit" title="${tPortal('text.fitView')}">
      <span class="material-symbols-outlined">fit_screen</span>
      FIT
    </sn-button>
    <div class="graph-explorer-toolbar-sep"></div>
    <sn-button class="graph-explorer-btn" data-action="view-mode" title="${tPortal('text.toggleGraphView')}">
      <span class="material-symbols-outlined">account_tree</span>
      FLAT
    </sn-button>
    <sn-button class="graph-explorer-btn graph-explorer-structured-only" data-action="path-style" title="${tPortal('text.toggleGraphLines')}">
      <span class="material-symbols-outlined">route</span>
      PCB
    </sn-button>
    <sn-button class="graph-explorer-btn graph-explorer-flat-only" data-action="cluster-legend" title="${tPortal('text.showSemanticColorLegend')}" hidden>
      <span class="material-symbols-outlined">palette</span>
      COLORS
    </sn-button>
  </div>
  <div slot="legend" class="pcb-clusters" aria-label="${tPortal('text.semanticColorLegend')}" hidden></div>
  <dialog slot="overlay" class="pcb-metadata-dialog" aria-label="${tPortal('text.graphMetadata')}">
    <form method="dialog">
      <sn-section-header level="pane" heading="${tPortal('text.graphMetadata')}">
        <sn-button slot="actions" class="pcb-icon-btn" variant="icon" data-action="close-graph-metadata" title="${tPortal('text.close')}" aria-label="${tPortal('text.close')}">
          <span class="material-symbols-outlined" aria-hidden="true">close</span>
        </sn-button>
      </sn-section-header>
      <textarea spellcheck="false" aria-label="${tPortal('text.graphMetadataJson')}" autocomplete="off"></textarea>
      <footer>
        <span class="pcb-metadata-status" role="status" aria-live="polite"></span>
        <sn-button class="graph-explorer-btn" data-action="close-graph-metadata">
          ${tPortal('text.cancel')}
        </sn-button>
        <sn-button
          class="graph-explorer-btn"
          data-action="save-graph-metadata"
          aria-label="${tPortal('text.saveGraphMetadata')}"
        >
          <span class="material-symbols-outlined">save</span>
          ${tPortal('text.save')}
        </sn-button>
      </footer>
    </form>
  </dialog>
  <sn-loading-overlay slot="overlay" ref="loader"></sn-loading-overlay>
  <sn-async-state slot="overlay" class="pcb-load-state"></sn-async-state>
  <node-canvas slot="canvas" connection-engine="canvas" label-min-px="11.5" dependency-focus></node-canvas>
  <canvas-graph slot="canvas"></canvas-graph>
  <div slot="stats" class="graph-explorer-stats pcb-stats"></div>
  </graph-explorer-shell>
`;
