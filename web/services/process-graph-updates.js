const PRESENTATION = ['label', 'state', 'params', 'metadata', 'description', 'color', 'design', 'exports', 'icon'];

function ordered(items = []) {
  return items.map(item => JSON.stringify(item)).sort();
}

function topology(model) {
  let nodes = model.nodes.map(({ id, kind, type, w, h, parentId, isGroup, children, group }) =>
    [id, kind, type, w, h, parentId, isGroup, children, group]);
  return JSON.stringify([ordered(nodes), ordered(model.edges), ordered(model.rootNodes)]);
}

// Presentation updates retain the active graph and its layout worker. Reordered telemetry
// carries the same topology and does not require a new camera or a new selection.
/**
 * @param {Record<string, any>} canvas
 * @param {Record<string, any>|null} previous
 * @param {Record<string, any>} model
 * @param {() => void} [beforeReplace]
 * @returns {boolean}
 */
export function updateProcessGraph(canvas, previous, model, beforeReplace = () => {}) {
  if (!canvas) return false;
  if (previous && topology(previous) === topology(model)) {
    let before = new Map(previous.nodes.map(node => [node.id, node]));
    let changes = [];
    for (let node of model.nodes) {
      let prior = before.get(node.id);
      let patch = {};
      for (let field of PRESENTATION) {
        if (JSON.stringify(node[field]) !== JSON.stringify(prior[field])) patch[field] = node[field];
      }
      if (Object.keys(patch).length) changes.push({ id: node.id, ...patch });
    }
    if (!changes.length || canvas.patchGraphNodes(changes)) return false;
  }
  if (previous) canvas.setLayoutSnapshot?.(null);
  else beforeReplace();
  canvas.setGraphModel(model, { reuseNodes: Boolean(previous) });
  return true;
}
