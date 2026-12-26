// The static demo has no server: its own answers must say that no interface theme is installed and accept no action.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { answerDemoRequest } from '../../demo/demo-routes.js';
import { CALLER_ACTIONS } from '../../src/node/server/caller-actions.js';

const API = '/api/interface-themes';
const ACTIONS = Object.keys(CALLER_ACTIONS)
  .filter(route => route.startsWith(`POST ${API}/`))
  .map(route => route.slice('POST '.length));

describe('interface themes in the static demo', () => {
  let ask = (method, pathname) => answerDemoRequest(method, new URL(pathname, 'http://demo.test'), {});

  it('lists no theme and selects none', async () => {
    let { status, data } = await ask('GET', API);
    assert.equal(status, 200);
    assert.deepEqual(data.themes, []);
    assert.deepEqual(data.selection, { selected: null, selectedStatus: null, attempt: null, notice: null });
  });

  it('refuses every action but the way back, which has nothing to clear', async (t) => {
    let unanswered = t.mock.method(console, 'error', () => {});
    for (let pathname of ACTIONS) {
      let { status, data } = await ask('POST', pathname);
      if (pathname === `${API}/standard`) assert.deepEqual(data, { ok: true, clearedAttemptThemeId: null });
      else assert.deepEqual([status, data.ok], [404, undefined], pathname);
    }
    assert.equal(unanswered.mock.callCount(), 0, 'each action has its own demo answer');
  });
});
