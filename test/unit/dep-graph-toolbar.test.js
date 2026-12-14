import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const { runToolbarAction } = await import('../../web/panels/dep-graph-toolbar.js');

/** A graph panel stub that records what the toolbar actions ask of it. */
function createPanel({ viewMode = 'flat', routePrefix = 'graph' } = {}) {
  let calls = [];
  let panel = {
    _viewMode: viewMode,
    _routePrefix: routePrefix,
    _idToPath: new Map([['node-1', 'src/app.js']]),
    _symbolMap: new Map([['node-1', { name: 'start', file: 'src/app.js' }]]),
    _pgCanvasGraph: {
      setPath: (path) => calls.push(['setPath', path]),
      flyToNode: (id) => calls.push(['flyToNode', id]),
    },
    _exploreFromNode: (id) => calls.push(['explore', id]),
    _openInExplorer: (file, symbol) => calls.push(['openInExplorer', file, symbol]),
  };
  let app = {
    state: {
      activeFile: null,
    },
    emit: (name, detail) => calls.push(['emit', name, detail]),
  };
  return {
    panel,
    app,
    calls,
  };
}

describe('graph toolbar actions', () => {
  // The branch called a CanvasGraph `drill` method that does not exist.
  it('enters a group in flat mode through the canvas path', () => {
    let { panel, app, calls } = createPanel();
    runToolbarAction(panel, { action: 'enter', nodeId: 'src/components' }, app);
    assert.deepEqual(calls, [['setPath', 'src/components']]);
  });

  it('keeps explore, view code and unknown actions as before', () => {
    let flat = createPanel();
    runToolbarAction(flat.panel, { action: 'explore', nodeId: 'src/app.js' }, flat.app);
    assert.deepEqual(flat.calls, [['flyToNode', 'src/app.js']]);

    let structured = createPanel({ viewMode: 'structured' });
    runToolbarAction(structured.panel, { action: 'explore', nodeId: 'node-1' }, structured.app);
    runToolbarAction(structured.panel, { action: 'view-code', nodeId: 'node-1' }, structured.app);
    runToolbarAction(structured.panel, { action: 'enter', nodeId: 'node-1' }, structured.app);
    runToolbarAction(structured.panel, { action: 'unknown', nodeId: 'node-1' }, structured.app);
    assert.deepEqual(structured.calls, [
      ['explore', 'node-1'],
      ['openInExplorer', 'src/app.js', 'start'],
    ]);

    let follow = createPanel({ viewMode: 'structured', routePrefix: 'follow' });
    runToolbarAction(follow.panel, { action: 'view-code', nodeId: 'node-1' }, follow.app);
    assert.equal(follow.app.state.activeFile, 'src/app.js');
    assert.deepEqual(follow.calls, [['emit', 'file-selected', { path: 'src/app.js', source: 'canvas', symbol: 'start' }]]);
  });
});
