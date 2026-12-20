import { LayoutTree } from 'symbiote-ui/layout';

export const WIDGET_ROUTES = {
  trends: '#runtime',
  subscription: '#workflow-board',
  agents: '#resource-groups',
  tasks: '#orchestration',
  processes: '#runtime',
  activity: '#monitor',
  issues: '#orchestration',
  approvals: '#workflow-board',
  workspace: '#runtime',
  projects: '#workflow-board',
  graph: '#live-orchestration',
};

/**
 * @param {Record<string, any>|null} [saved]
 * @returns {{order: string[], ratios: Record<string, number[]>}}
 */
export function dashboardLayout(saved = null) {
  let known = key => typeof key === 'string' && Object.hasOwn(WIDGET_ROUTES, key);
  let order = Array.isArray(saved?.order) ? [...new Set(saved.order.filter(known))] : [];
  if (!order.length) return { order: Object.keys(WIDGET_ROUTES).slice(0, 9), ratios: {} };
  return { order, ratios: saved.ratios || {} };
}

// The order is shared between viewport widths. Each column count retains its own splitter positions.
/**
 * @param {ReturnType<typeof dashboardLayout>} layout
 * @param {number} columns
 * @returns {Record<string, any>}
 */
export function dashboardTree({ order, ratios }, columns) {
  let saved = ratios[columns] || [];
  function split(nodes, direction) {
    if (nodes.length === 1) return nodes[0];
    let middle = Math.ceil(nodes.length / 2);
    let first = split(nodes.slice(0, middle), direction);
    let second = split(nodes.slice(middle), direction);
    return LayoutTree.createSplit(direction, first, second, middle / nodes.length);
  }
  let rows = [];
  for (let i = 0; i < order.length; i += columns) {
    let panels = order.slice(i, i + columns).map(key => LayoutTree.createPanel(key));
    rows.push(split(panels, 'horizontal'));
  }
  let tree = split(rows, 'vertical');
  splitters(tree).forEach((node, index) => {
    let ratio = saved[index];
    if (Number.isFinite(ratio) && ratio > 0 && ratio < 1) node.ratio = ratio;
  });
  return tree;
}

function splitters(tree) {
  if (tree.type !== 'split') return [];
  return [...splitters(tree.first), ...splitters(tree.second), tree];
}

/**
 * @param {Record<string, any>} tree
 * @returns {number[]}
 */
export function dashboardRatios(tree) {
  return splitters(tree).map(node => node.ratio);
}
