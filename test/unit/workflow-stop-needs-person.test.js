import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { stopNeedsPerson } from '../../src/node/workflow-run-end.js';

const MIN = 60_000;

describe('a stop whose end is not proven needs a person', () => {
  let lost = (calls, lastCallAt) => ({ stopRequest: { state: 'unconfirmed', action: 'lost', calls, lastCallAt, at: 0 } });
  let cancel = at => ({ stopRequest: { state: 'unconfirmed', action: 'cancel', calls: 0, lastCallAt: null, at } });

  it('asks for a lost run only after its end calls are used up and one interval has passed', () => {
    assert.equal(stopNeedsPerson(lost(2, 0), 10 * MIN), false, 'calls are not used up');
    assert.equal(stopNeedsPerson(lost(3, 0), 10 * MIN), true);
    assert.equal(stopNeedsPerson(lost(3, 10 * MIN - 1), 10 * MIN), false, 'the last call is too recent');
  });

  it('asks for any other stop 15 minutes after its request', () => {
    assert.equal(stopNeedsPerson(cancel(0), 14 * MIN), false);
    assert.equal(stopNeedsPerson(cancel(0), 15 * MIN), true);
  });

  it('keeps a hold due when a failed cancel restarts the stop clock inside 15 minutes', () => {
    let held = { stopRequest: { state: 'unconfirmed', action: 'cancel', calls: 0, lastCallAt: null, at: 14 * MIN, personDueAt: 0 } };
    assert.equal(stopNeedsPerson(held, 14 * MIN + 1), true);
    let released = { stopRequest: { ...held.stopRequest, released: 14 * MIN + 2 } };
    assert.equal(stopNeedsPerson(released, 14 * MIN + 2), false, 'released');
  });

  it('asks nothing for a run whose stop is confirmed or was never requested', () => {
    assert.equal(stopNeedsPerson({ stopRequest: null }, 99 * MIN), false);
    assert.equal(stopNeedsPerson({ stopRequest: { state: 'confirmed', action: 'cancel', at: 0 } }, 99 * MIN), false);
  });
});
