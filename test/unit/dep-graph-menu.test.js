import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

const { createGraphMenuActions, parseGraphMenuAction } = await import('../../web/panels/dep-graph-menu.js');

describe('graph panel menu actions', () => {
  it('groups the structured controls and marks the current state', () => {
    let actions = createGraphMenuActions({
      mode: 'structured',
      labelMode: 'hover',
      layers: {
        zones: true,
        vias: false,
        edges: true,
      },
    });
    assert.deepEqual(actions.map((action) => action.id), [
      'graph-labels:always',
      'graph-labels:hover',
      'graph-labels:focus',
      'graph-layer:zones',
      'graph-layer:vias',
      'graph-layer:edges',
      'graph-data:metadata',
    ]);
    assert.deepEqual(actions.filter((action) => action.active).map((action) => action.id), [
      'graph-labels:hover',
      'graph-layer:zones',
      'graph-layer:edges',
    ]);
    assert.equal(new Set(actions.map((action) => action.group)).size, 3);
    assert.ok(actions.every((action) => action.label && action.title && action.groupLabel));
  });

  it('keeps only the metadata action in flat mode and parses action ids', () => {
    let actions = createGraphMenuActions({
      mode: 'flat',
      labelMode: 'always',
      layers: {
        zones: true,
        vias: true,
        edges: false,
      },
    });
    assert.deepEqual(actions.map((action) => action.id), ['graph-data:metadata']);
    assert.deepEqual(parseGraphMenuAction('graph-layer:vias'), {
      kind: 'layer',
      value: 'vias',
    });
    assert.equal(parseGraphMenuAction('graph-layer:unknown'), null);
    assert.equal(parseGraphMenuAction('flow:run'), null);
  });
});
