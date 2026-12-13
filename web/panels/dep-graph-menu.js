import { tPortal } from '../common/localization.js';

/**
 * Secondary graph controls in the panel actions menu. The toolbar keeps Fit, the view mode
 * and the flat legend; search and the minimap stay on the canvas. Each group has its own
 * order, so later groups (for example a review group) can sit next to these.
 */
const LABEL_MODES = {
  always: {
    label: 'graph.menu.labelsAlways',
    title: 'text.alwaysShowLabels',
    icon: 'label',
  },
  hover: {
    label: 'graph.menu.labelsHover',
    title: 'text.hoverLabels',
    icon: 'ads_click',
  },
  focus: {
    label: 'graph.menu.labelsFocus',
    title: 'text.focusLabels',
    icon: 'center_focus_strong',
  },
};
const LAYERS = {
  zones: {
    label: 'graph.menu.zones',
    title: 'text.toggleDirectoryZones',
    icon: 'select_all',
  },
  vias: {
    label: 'graph.menu.vias',
    title: 'text.toggleViaMarkers',
    icon: 'adjust',
  },
  edges: {
    label: 'graph.menu.selectionLinks',
    title: 'text.showSelectionEdgesOnly',
    icon: 'share',
  },
};

/**
 * @typedef {object} GraphMenuState
 * @property {'structured'|'flat'} mode
 * @property {string} labelMode
 * @property {{zones: boolean, vias: boolean, edges: boolean}} layers - `edges`: only the links of the selection
 */

/**
 * @param {GraphMenuState} state
 * @returns {Array<object>} panel menu actions
 */
export function createGraphMenuActions({ mode, labelMode, layers }) {
  let actions = [];
  if (mode !== 'flat') {
    let labels = {
      group: 'graph-labels',
      groupLabel: tPortal('graph.menu.labels'),
      groupOrder: 20,
    };
    for (let [labelModeId, text] of Object.entries(LABEL_MODES)) {
      actions.push({
        id: `graph-labels:${labelModeId}`,
        label: tPortal(text.label),
        title: tPortal(text.title),
        icon: text.icon,
        active: labelMode === labelModeId,
        ...labels,
      });
    }
    let layerGroup = {
      group: 'graph-layers',
      groupLabel: tPortal('graph.menu.layers'),
      groupOrder: 30,
    };
    for (let [layer, text] of Object.entries(LAYERS)) {
      actions.push({
        id: `graph-layer:${layer}`,
        label: tPortal(text.label),
        title: tPortal(text.title),
        icon: text.icon,
        active: Boolean(layers[layer]),
        ...layerGroup,
      });
    }
  }
  actions.push({
    id: 'graph-data:metadata',
    label: tPortal('graph.menu.metadata'),
    title: tPortal('text.editGraphMetadata'),
    icon: 'edit_note',
    group: 'graph-data',
    groupLabel: tPortal('graph.menu.data'),
    groupOrder: 40,
  });
  return actions;
}

/**
 * @param {string} actionId
 * @returns {{kind: 'labels'|'layer'|'metadata', value: string}|null}
 */
export function parseGraphMenuAction(actionId) {
  let [prefix, value = ''] = String(actionId || '').split(':');
  if (prefix === 'graph-labels' && value in LABEL_MODES) {
    return {
      kind: 'labels',
      value,
    };
  }
  if (prefix === 'graph-layer' && value in LAYERS) {
    return {
      kind: 'layer',
      value,
    };
  }
  if (prefix === 'graph-data' && value === 'metadata') {
    return {
      kind: 'metadata',
      value,
    };
  }
  return null;
}
