import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';

import { startWorkspaceReconciler } from '../../src/node/workspace-lifecycle/runtime.js';
import { normalizeLifecycleSettings } from '../../src/node/workspace-lifecycle/settings.js';

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));

describe('workspace lifecycle reconcile trigger', () => {
  it('reconciles at startup and shortly after a card is committed into Done, but not for other changes', async () => {
    let passes = 0;
    let lifecycle = { reconcile: async () => { passes += 1; return {}; } };
    let stateGraph = new EventEmitter();
    let stop = startWorkspaceReconciler(lifecycle, () => normalizeLifecycleSettings({}), stateGraph, { completionDebounceMs: 5 });

    await wait(20);
    assert.equal(passes, 1, 'startup pass');

    stateGraph.emit('commit', { ops: [{ op: 'merge', path: 'workflowCards/c1', value: { columnId: 'in-progress' } }] });
    await wait(30);
    assert.equal(passes, 1, 'an in-progress change does not trigger a pass');

    stateGraph.emit('commit', { ops: [{ op: 'set', path: 'workflowCards/c1', value: { columnId: 'done' } }] });
    await wait(30);
    assert.equal(passes, 2, 'a card committed into done triggers one pass');

    stop();
    stateGraph.emit('commit', { ops: [{ op: 'set', path: 'workflowCards/c2', value: { columnId: 'done' } }] });
    await wait(30);
    assert.equal(passes, 2, 'a stopped reconciler ignores later commits');
  });
});
