import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { journalOrLog, runCallerAction, withCallerAudit } from '../../src/node/server/caller-audit.js';
import { callerRefusal } from '../../src/node/server/principal.js';
import { touchesLimitState } from '../../src/node/server/state-write-guard.js';
const BODY_MARKER = 'BODY-MARKER-4242';
const SECRET = 'a-task-secret-for-the-test-only';

function agentSecretStore() {
  return {
    resolve: secret => (secret === SECRET
      ? { taskId: 'task-agent', admissionId: null, serverAssignedSlug: 'implementer', scope: null }
      : null),
  };
}

function fakeStateGraph({ failCommit = false } = {}) {
  let rows = [];
  return {
    rows,
    get: () => undefined,
    commit: (ops) => {
      if (failCommit) throw new Error('journal unavailable');
      for (let op of ops) rows.push(op.value);
    },
    records() {
      return rows.filter(event => event.eventType === 'caller.action').map(event => event.sideEffects[0]);
    },
  };
}

function fakeRes() {
  let res = {
    statusCode: undefined,
    writes: 0,
    body: '',
    setHeader() {},
    writeHead(status) {
      res.statusCode = status;
      res.writes++;
    },
    end(body = '') {
      res.body = body;
    },
  };
  return res;
}

function anonymousReq(body = {}) {
  return { headers: {}, body: JSON.stringify({ ...body, marker: BODY_MARKER }) };
}

describe('runCallerAction records the final outcome once', () => {
  it('journals a handler answer of 400 as one failed row carrying only the status', async () => {
    let sg = fakeStateGraph();
    let res = fakeRes();
    await runCallerAction({ stateGraph: sg, req: anonymousReq(), res, action: 'settings.write', target: 't' }, () => {
      res.writeHead(400);
      res.end(JSON.stringify({ error: `bad ${BODY_MARKER}` }));
    });
    let records = sg.records();
    assert.equal(records.length, 1);
    assert.equal(records[0].result, 'failed');
    assert.equal(records[0].reason, 'HTTP 400');
    assert.ok(!JSON.stringify(sg.rows).includes(BODY_MARKER));
  });

  it('journals an unidentified 403 from the handler as one refused row and no accepted row', async () => {
    let sg = fakeStateGraph();
    let res = fakeRes();
    await runCallerAction({ stateGraph: sg, req: anonymousReq(), res, action: 'process.replace', target: 'desktop.start' }, () => {
      res.writeHead(403);
      res.end('{}');
    });
    let records = sg.records();
    assert.deepEqual(records.map(item => item.result), ['refused']);
    assert.equal(records[0].target, 'desktop.start');
  });

  it('journals a successful handler as one accepted row, written after the handler answered', async () => {
    let sg = fakeStateGraph();
    let res = fakeRes();
    let order = [];
    let committed = sg.commit.bind(sg);
    sg.commit = (ops, source, opts) => {
      order.push('row');
      return committed(ops, source, opts);
    };
    await runCallerAction({ stateGraph: sg, req: anonymousReq(), res, action: 'settings.write', target: 't' }, () => {
      order.push('work');
      res.writeHead(200);
    });
    assert.deepEqual(order, ['work', 'row']);
    assert.deepEqual(sg.records().map(item => item.result), ['accepted']);
    assert.equal(res.writes, 1);
  });

  it('journals a throwing handler as failed and rethrows the error', async () => {
    let sg = fakeStateGraph();
    let res = fakeRes();
    await assert.rejects(
      runCallerAction({ stateGraph: sg, req: anonymousReq(), res, action: 'settings.write', target: 't' }, () => {
        throw new Error(`boom ${BODY_MARKER}`);
      }),
      /boom/,
    );
    assert.deepEqual(sg.records().map(item => [item.result, item.reason]), [['failed', 'exception']]);
    assert.ok(!JSON.stringify(sg.rows).includes(BODY_MARKER));
  });

  it('refuses an identified agent before the handler runs, with one refused row and no secret', async () => {
    let sg = fakeStateGraph();
    let res = fakeRes();
    let ran = false;
    await runCallerAction({
      stateGraph: sg,
      req: { headers: { 'x-agent-portal-task-secret': SECRET }, body: BODY_MARKER },
      res,
      action: 'state.reset',
      target: 'state.reset',
      deps: { store: agentSecretStore() },
    }, () => {
      ran = true;
    });
    assert.equal(ran, false);
    assert.equal(res.statusCode, 403);
    assert.deepEqual(sg.records().map(item => item.result), ['refused']);
    assert.ok(!JSON.stringify(sg.rows).includes(SECRET));
  });

  it('keeps the response when the journal fails after the handler answered', async () => {
    let sg = fakeStateGraph({ failCommit: true });
    let res = fakeRes();
    let originalError = console.error;
    console.error = () => {};
    try {
      await runCallerAction({ stateGraph: sg, req: anonymousReq(), res, action: 'settings.write', target: 't' }, () => {
        res.writeHead(200);
      });
    } finally {
      console.error = originalError;
    }
    assert.equal(res.writes, 1);
    assert.equal(res.statusCode, 200);
  });
});

describe('withCallerAudit wraps only the listed routes', () => {
  it('leaves an unlisted route untouched and wraps a listed one', async () => {
    let sg = fakeStateGraph();
    let calls = [];
    let routes = {
      'GET /api/x': () => calls.push('get'),
      'POST /api/y': (req, res) => {
        calls.push('post');
        res.writeHead(200);
      },
    };
    let wrapped = withCallerAudit(routes, { 'POST /api/y': { action: 'settings.write', target: 'y' } }, () => sg);
    assert.equal(wrapped['GET /api/x'], routes['GET /api/x']);
    let res = fakeRes();
    await wrapped['POST /api/y'](anonymousReq(), res);
    assert.deepEqual(calls, ['post']);
    assert.deepEqual(sg.records().map(item => item.target), ['y']);
  });
});

describe('caller rules for the limit, reset and process actions', () => {
  it('refuses every identified agent run, MAIN included, for limits and reset', () => {
    let main = { type: 'agent_run', name: 'orchestrator', main: true };
    let agent = { type: 'agent_run', name: 'implementer', main: false };
    for (let action of ['settings.limits', 'state.reset']) {
      assert.ok(callerRefusal(main, action), action);
      assert.ok(callerRefusal(agent, action), action);
      assert.equal(callerRefusal({ type: 'owner_page', name: 'owner', main: false }, action), null, action);
      assert.equal(callerRefusal({ type: 'unidentified', name: 'unidentified', main: false }, action), null, action);
    }
  });

  it('treats any workflow root, the limit settings and the orchestrator identity as limit state', () => {
    assert.equal(touchesLimitState([{ path: 'workflowLeases/c1' }]), true);
    assert.equal(touchesLimitState([{ path: 'workflowQueueEntries/q1' }]), true);
    assert.equal(touchesLimitState([{ path: 'workflowTransitions/j1' }]), true);
    assert.equal(touchesLimitState([{ path: 'settings/agentPortal/activeResourceGroup' }]), true);
    assert.equal(touchesLimitState([{ path: 'settings' }]), true);
    assert.equal(touchesLimitState([{ path: 'orchestrationMain/x' }]), true);
    assert.equal(touchesLimitState([{ path: 'projectOrchestrators/p' }]), true);
    assert.equal(touchesLimitState([{ path: 'ui/layouts/main' }]), false);
    assert.equal(touchesLimitState([{ path: 'chats/c1' }]), false);
    assert.equal(touchesLimitState([{ path: 'ui/layouts/main' }, { path: 'workflowCards/c1' }]), true);
  });

  it('treats task records and the limit fields of a chat as limit state, and the rest of a chat as not', () => {
    assert.equal(touchesLimitState([{ op: 'merge', path: 'tasks/t1', value: { approvalMode: 'yolo' } }]), true);
    assert.equal(touchesLimitState([{ op: 'set', path: 'tasks' }]), true);
    assert.equal(touchesLimitState([{ op: 'set', path: 'chats/c1/approval_mode', value: 'yolo' }]), true);
    assert.equal(touchesLimitState([{ op: 'delete', path: 'chats/c1/resource_group' }]), true);
    assert.equal(touchesLimitState([{ op: 'set', path: 'chats/c1/pendingTaskId', value: 't1' }]), true);
    assert.equal(touchesLimitState([{ op: 'set', path: 'chats/c1', value: {} }]), true);
    assert.equal(touchesLimitState([{ op: 'set', path: 'chats', value: {} }]), true);
    assert.equal(touchesLimitState([{ op: 'delete', path: 'chats' }]), true);
    assert.equal(touchesLimitState([{ op: 'merge', path: 'chats/c1', value: { resource_group: 'maximum' } }]), true);
    assert.equal(touchesLimitState([{ op: 'merge', path: 'chats', value: { c1: { approval_mode: 'yolo' } } }]), true);
    assert.equal(touchesLimitState([{ op: 'merge', path: 'chats/c1', value: { name: 'renamed' } }]), false);
    assert.equal(touchesLimitState([{ op: 'merge', path: 'chats', value: { c1: { name: 'renamed' } } }]), false);
    assert.equal(touchesLimitState([{ op: 'set', path: 'chats/c1/name', value: 'renamed' }]), false);
    assert.equal(touchesLimitState([{ op: 'delete', path: 'chats/c1/name' }]), false);
  });
});

it('a failed journal write after a completed change is logged and does not throw', () => {
  let failing = { get() { throw new Error('journal unavailable'); }, set() { throw new Error('journal unavailable'); } };
  let errors = [];
  let original = console.error;
  console.error = (...args) => errors.push(args.join(' '));
  try {
    assert.doesNotThrow(() => journalOrLog(failing, {
      caller: { type: 'owner_page', name: 'owner', taskId: null, runId: null },
      action: 'settings.limits',
      target: 'state.ws',
      result: 'accepted',
      reason: null,
    }));
  } finally {
    console.error = original;
  }
  assert.equal(errors.length, 1);
  assert.match(errors[0], /could not journal settings\.limits on state\.ws/);
});
