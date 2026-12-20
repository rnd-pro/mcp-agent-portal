import { tPortal } from '../common/localization.js';

const GRAPH_INFO_TYPES = ['data', 'action', 'output', 'config', 'external', 'style', 'docs', 'asset', 'group'];

/** Labels of the flat graph info panel (the `infoText` state of canvas-graph). */
export function getGraphInfoText() {
  let types = {};
  for (let type of GRAPH_INFO_TYPES) {
    types[type] = tPortal(`graph.info.types.${type}`);
  }
  return {
    type: tPortal('graph.info.type'),
    types,
    connections: tPortal('graph.info.connections'),
    children: tPortal('graph.info.children'),
    exports: tPortal('graph.info.exports'),
    lines: tPortal('graph.info.lines'),
  };
}

const GRAPH_STAT_KEYS = ['files', 'fn', 'cls', 'visible', 'edges', 'vias'];

/** Labels of the graph stats: project totals and what the current view shows. */
export function getGraphStatLabels() {
  let labels = {};
  for (let key of GRAPH_STAT_KEYS) {
    labels[key] = tPortal(`graph.stats.${key}`);
  }
  return labels;
}
