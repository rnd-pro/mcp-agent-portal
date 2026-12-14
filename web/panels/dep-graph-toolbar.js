import { resolveToolbarAction } from 'symbiote-ui/canvas';

/**
 * The graph panel members a toolbar action uses.
 * @typedef {object} ToolbarPanel
 * @property {any} _pgCanvasGraph the flat-mode canvas-graph
 * @property {string} _viewMode
 * @property {string} _routePrefix
 * @property {Map<string, string>} [_idToPath]
 * @property {Map<string, { name?: string, file?: string }>} [_symbolMap]
 * @property {(nodeId: string) => void} _exploreFromNode
 * @property {(file: string, symbolName?: string) => void} _openInExplorer
 */

/**
 * @typedef {object} ToolbarApp
 * @property {{ activeFile: string | null }} state
 * @property {(name: string, detail: object) => void} emit
 */

/** @type {Record<string, (panel: ToolbarPanel, effect: any, nodeId: string, app: ToolbarApp) => void>} */
const TOOLBAR_EFFECTS = {
  'fly-to-node': (panel, effect) => panel._pgCanvasGraph?.flyToNode(effect.nodeId),
  'explore-node': (panel, effect) => panel._exploreFromNode(effect.nodeId),
  'open-file': (panel, effect, nodeId, app) => {
    let symbolName = panel._symbolMap?.get(nodeId)?.name;
    if (panel._routePrefix !== 'follow') {
      panel._openInExplorer(effect.file, symbolName);
      return;
    }
    app.state.activeFile = effect.file;
    app.emit('file-selected', {
      path: effect.file,
      source: 'canvas',
      ...(symbolName ? { symbol: symbolName } : {}),
    });
  },
  // Enters the group the way the canvas's own Enter Group item does; setPath also reports path-changed.
  'drill-node': (panel, effect) => panel._pgCanvasGraph?.setPath(effect.nodeId),
};

/**
 * Carries out a canvas toolbar action (explore, view code, enter a group) on the graph panel.
 * @param {ToolbarPanel} panel
 * @param {{ action: string, nodeId: string }} detail
 * @param {ToolbarApp} app
 */
export function runToolbarAction(panel, { action, nodeId }, app) {
  let effect = resolveToolbarAction({
    action,
    nodeId,
    viewMode: panel._viewMode,
    path: panel._idToPath?.get(nodeId),
    symbol: panel._symbolMap?.get(nodeId),
  });
  if (effect) TOOLBAR_EFFECTS[effect.type]?.(panel, effect, nodeId, app);
}
