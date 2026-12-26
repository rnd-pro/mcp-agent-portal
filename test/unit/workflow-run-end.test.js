import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { stopRequestEnd } from '../../src/node/workflow-run-end.js';

let emptyTable = { rows: new Map() };
let none = () => false;

describe('stopRequestEnd', () => {
  it('reports alive while a recorded process with its identity still runs', () => {
    let table = { rows: new Map([[501, { pid: 501, startedAt: 1000, name: 'node' }]]) };
    let stop = { processes: [{ pid: 501, startedAt: 1000, name: 'node', state: 'alive' }] };
    assert.equal(stopRequestEnd(stop, [], { table, groupAlive: none }), 'alive');
  });

  it('reports ended when the recorded process is gone and its group is empty', () => {
    let stop = { processes: [{ pid: 502, startedAt: 1000, name: 'node' }] };
    assert.equal(stopRequestEnd(stop, [], { table: emptyTable, groupAlive: none }), 'ended');
  });

  it('reports ended for a reused pid without a living group, and alive for a living group', () => {
    let table = { rows: new Map([[503, { pid: 503, startedAt: 9_000_000, name: 'other' }]]) };
    let stop = { processes: [{ pid: 503, startedAt: 1000, name: 'node' }] };
    assert.equal(stopRequestEnd(stop, [], { table, groupAlive: none }), 'ended');
    assert.equal(stopRequestEnd(stop, [], { table, groupAlive: () => true }), 'alive');
  });

  it('reports unknown for a pid without identity whose existence cannot be decided', () => {
    let task = { pid: 504 };
    assert.equal(stopRequestEnd({ processes: [] }, [task], { table: emptyTable, processExists: () => true, groupAlive: none }), 'unknown');
  });

  it('reports unknown when no target is recorded', () => {
    assert.equal(stopRequestEnd({ processes: [] }, [], { table: emptyTable }), 'unknown');
  });
});
