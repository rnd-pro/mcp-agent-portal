import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { createLatest, loadInto, scopeKey } from '../../web/common/request-scope.js';
import { getJson, isAbortError, isTimeoutError, postJson, RequestError } from '../../web/common/http.js';
import { mcpCall } from '../../web/common/mcp-call.js';

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

/**
 * @param {Partial<import('../../web/common/request-scope.js').RequestScope>} [parts]
 */
function scope(parts = {}) {
  return {
    project: 'alpha',
    tab: 'explorer',
    panel: 'files',
    operation: 'list',
    ...parts,
  };
}

/** A promise the test settles by hand; it rejects with the signal's reason on abort. */
function deferred(signal) {
  let resolve;
  let reject;
  let promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  signal?.addEventListener('abort', () => reject(signal.reason));
  return {
    promise,
    resolve,
    reject,
  };
}

/** Records the patches loadInto writes, like the attributes of an sn-async-state element. */
function regionSink() {
  let patches = [];
  let region = (patch) => patches.push(patch);
  return {
    region,
    patches,
    get state() {
      return patches.filter((patch) => patch.state).at(-1)?.state;
    },
    get last() {
      return patches.at(-1);
    },
  };
}

/**
 * @param {number} status
 * @param {unknown} body
 */
function jsonResponse(status, body) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json',
    },
  });
}

/** A fetch stub that answers after `delayMs` unless the request's signal aborts first. */
function delayedFetch(delayMs, response) {
  return (url, init = {}) => new Promise((resolve, reject) => {
    let timer = setTimeout(() => resolve(response()), delayMs);
    init.signal?.addEventListener('abort', () => {
      clearTimeout(timer);
      reject(init.signal.reason);
    });
  });
}

describe('request scope key', () => {
  it('requires project, tab, panel and operation', () => {
    assert.equal(typeof scopeKey(scope()), 'string');
    for (let part of ['project', 'tab', 'panel', 'operation']) {
      assert.throws(() => scopeKey(scope({ [part]: '' })), new RegExp(part));
    }
    assert.notEqual(scopeKey(scope({ project: 'a|b' })), scopeKey(scope({ project: 'a', tab: 'b|explorer' })));
  });
});

describe('createLatest', () => {
  it('a second begin aborts the first and makes it stale', () => {
    let guard = createLatest();
    let first = guard.begin(scope());
    let second = guard.begin(scope({ project: 'beta' }));

    assert.equal(first.signal.aborted, true);
    assert.equal(first.isCurrent(), false);
    assert.equal(second.isCurrent(), true);
  });

  it('keeps the first request stale after A, B, A', () => {
    let guard = createLatest();
    let firstA = guard.begin(scope());
    guard.begin(scope({ project: 'beta' }));
    let secondA = guard.begin(scope());

    assert.equal(firstA.key, secondA.key);
    assert.equal(firstA.isCurrent(), false);
    assert.equal(secondA.isCurrent(), true);
  });

  it('is not current after dispose and aborts the pending request', () => {
    let guard = createLatest();
    let ticket = guard.begin(scope());
    guard.dispose();

    assert.equal(ticket.isCurrent(), false);
    assert.equal(ticket.signal.aborted, true);
    assert.equal(guard.begin(scope()).signal.aborted, true);
  });

  it('run is single-flight per scope', async () => {
    let guard = createLatest();
    let calls = 0;
    let gate = deferred();
    let save = () => guard.run(scope({ operation: 'save' }), async () => {
      calls++;
      await gate.promise;
      return 'saved';
    });

    let first = save();
    let second = save();
    let other = guard.run(scope({ operation: 'delete' }), async () => {
      calls++;
      return 'deleted';
    });
    assert.equal(first, second);
    gate.resolve();

    assert.equal(await first, 'saved');
    assert.equal(await other, 'deleted');
    assert.equal(calls, 2);
    await save();
    assert.equal(calls, 3, 'a new call starts after the first settled');
  });
});

describe('http helpers', () => {
  it('reject with the HTTP status and the server error text', async () => {
    globalThis.fetch = async () => jsonResponse(400, { error: 'x' });

    await assert.rejects(getJson('/api/thing'), (error) => {
      assert.ok(error instanceof RequestError);
      assert.equal(error.message, 'x');
      assert.equal(error.status, 400);
      return true;
    });
  });

  it('use a plain text body and fall back to the status', async () => {
    globalThis.fetch = async () => new Response('Missing serverName or method', { status: 400 });
    await assert.rejects(postJson('/api/mcp-call', {}), { message: 'Missing serverName or method', status: 400 });

    globalThis.fetch = async () => new Response('', { status: 503 });
    await assert.rejects(getJson('/api/thing'), { message: 'HTTP 503', status: 503 });
  });

  it('reject a slow answer with a timeout error', async () => {
    globalThis.fetch = delayedFetch(200, () => jsonResponse(200, { ok: true }));

    await assert.rejects(getJson('/api/slow', { timeoutMs: 20 }), (error) => {
      assert.equal(isTimeoutError(error), true);
      assert.equal(isAbortError(error), false);
      return true;
    });
  });

  it('report a caller abort as an abort, not as a failure', async () => {
    globalThis.fetch = delayedFetch(200, () => jsonResponse(200, { ok: true }));
    let controller = new AbortController();
    let pending = getJson('/api/slow', { signal: controller.signal, timeoutMs: 1000 });
    controller.abort();

    await assert.rejects(pending, (error) => isAbortError(error));
  });
});

describe('mcpCall', () => {
  it('keeps the old call shape and result parsing', async () => {
    let seen;
    globalThis.fetch = async (url, init) => {
      seen = { url, body: JSON.parse(init.body), signal: init.signal };
      return jsonResponse(200, { content: [{ type: 'text', text: '{"groups":[]}' }] });
    };

    assert.deepEqual(await mcpCall('agent-pool', 'list_groups', { json: true }), { groups: [] });
    assert.equal(seen.url, '/api/mcp-call');
    assert.deepEqual(seen.body, {
      serverName: 'agent-pool',
      method: 'tools/call',
      params: {
        name: 'list_groups',
        arguments: { json: true },
      },
    });
    assert.equal(seen.signal, undefined, 'no options means no client timeout');
  });

  it('rejects with the server text and status on HTTP failure', async () => {
    globalThis.fetch = async () => jsonResponse(500, { error: 'Timeout' });
    await assert.rejects(mcpCall('project-graph', 'get_skeleton'), { message: 'Timeout', status: 500 });
  });

  it('treats tool isError and JSON-RPC errors as failures with their text', async () => {
    globalThis.fetch = async () => jsonResponse(200, { isError: true, content: [{ type: 'text', text: 'No such group' }] });
    await assert.rejects(mcpCall('agent-pool', 'delete_group'), { message: 'No such group', kind: 'tool' });

    globalThis.fetch = async () => jsonResponse(200, { jsonrpc: '2.0', id: 4, error: { code: -32601, message: 'Unknown tool' } });
    await assert.rejects(mcpCall('agent-pool', 'nope'), { message: 'Unknown tool' });
  });

  it('passes the signal and timeout through', async () => {
    globalThis.fetch = delayedFetch(200, () => jsonResponse(200, { content: [{ text: '1' }] }));
    await assert.rejects(mcpCall('agent-pool', 'list_tasks', {}, { timeoutMs: 20 }), (error) => isTimeoutError(error));
  });
});

describe('loadInto', () => {
  it('loads a new scope through loading to ready, empty or partial', async () => {
    let guard = createLatest();
    let sink = regionSink();
    let cleared = 0;
    let shown;
    let options = {
      clear: () => cleared++,
      apply: (data) => {
        shown = data;
      },
      isEmpty: (data) => data.length === 0,
      isPartial: (data) => data.includes('partial'),
    };

    let result = await loadInto(sink.region, guard, scope(), async () => ['a'], options);
    assert.equal(result.status, 'ready');
    assert.deepEqual(sink.patches.map((patch) => patch.state), ['loading', 'ready']);
    assert.equal(cleared, 1);
    assert.deepEqual(shown, ['a']);

    await loadInto(sink.region, guard, scope({ operation: 'other' }), async () => [], options);
    assert.equal(sink.state, 'empty');
    await loadInto(sink.region, guard, scope({ operation: 'third' }), async () => ['partial'], options);
    assert.equal(sink.state, 'partial');
  });

  it('refreshes the same scope without clearing it', async () => {
    let guard = createLatest();
    let sink = regionSink();
    let cleared = 0;
    let options = {
      clear: () => cleared++,
    };
    await loadInto(sink.region, guard, scope(), async () => ['a'], options);
    await loadInto(sink.region, guard, scope(), async () => ['b'], options);

    assert.deepEqual(sink.patches.map((patch) => patch.state), ['loading', 'ready', 'refreshing', 'ready']);
    assert.equal(cleared, 1, 'same-scope content is kept on refresh');
  });

  it('keeps same-scope data when a refresh fails and announces the failure', async () => {
    let guard = createLatest();
    let sink = regionSink();
    let shown;
    let options = {
      apply: (data) => {
        shown = data;
      },
    };
    await loadInto(sink.region, guard, scope(), async () => ['a'], options);
    let result = await loadInto(sink.region, guard, scope(), async () => {
      throw new RequestError('disk full', { status: 500 });
    }, options);

    assert.equal(result.status, 'failed');
    assert.deepEqual(shown, ['a']);
    assert.deepEqual(sink.last, {
      state: 'ready',
      errorText: 'disk full',
      statusText: 'disk full',
    });
  });

  it('clears to loading on a scope change and fails without data', async () => {
    let guard = createLatest();
    let sink = regionSink();
    let cleared = 0;
    let options = {
      clear: () => cleared++,
    };
    await loadInto(sink.region, guard, scope(), async () => ['a'], options);
    let result = await loadInto(sink.region, guard, scope({ project: 'beta' }), async () => {
      throw new RequestError('Server not running', { status: 500 });
    }, options);

    assert.equal(result.status, 'failed');
    assert.equal(cleared, 2, 'the other project is cleared before loading');
    assert.deepEqual(sink.patches.slice(-2).map((patch) => patch.state), ['loading', 'failed']);
    assert.equal(sink.last.errorText, 'Server not running');
  });

  it('shows a timeout as a failure with the host text, and a retry loads again', async () => {
    let guard = createLatest();
    let sink = regionSink();
    globalThis.fetch = delayedFetch(200, () => jsonResponse(200, ['late']));
    let options = {
      describeError: (error) => (isTimeoutError(error) ? 'host timeout text' : error.message),
    };

    let result = await loadInto(sink.region, guard, scope(), ({ signal }) => getJson('/api/list', { signal, timeoutMs: 20 }), options);
    assert.equal(result.status, 'failed');
    assert.equal(sink.state, 'failed');
    assert.equal(sink.last.errorText, 'host timeout text');

    globalThis.fetch = async () => jsonResponse(200, ['fresh']);
    let retry = await loadInto(sink.region, guard, scope(), ({ signal }) => getJson('/api/list', { signal }), options);
    assert.equal(retry.status, 'ready');
    assert.deepEqual(sink.patches.slice(-2).map((patch) => patch.state), ['loading', 'ready']);
  });

  it('ignores the late answer of the first A after A, B, A', async () => {
    let guard = createLatest();
    let sink = regionSink();
    let shown = [];
    let answers = [];
    let fetcher = ({ signal }) => {
      let answer = deferred();
      answers.push({ answer, signal });
      return answer.promise;
    };
    let options = {
      apply: (data) => shown.push(data),
    };

    let firstA = loadInto(sink.region, guard, scope(), fetcher, options);
    let b = loadInto(sink.region, guard, scope({ project: 'beta' }), fetcher, options);
    let secondA = loadInto(sink.region, guard, scope(), fetcher, options);

    assert.equal(answers[0].signal.aborted, true, 'the first A request is cancelled');
    answers[0].answer.resolve('A1 late');
    answers[1].answer.resolve('B late');
    assert.equal((await firstA).status, 'stale');
    assert.equal((await b).status, 'stale');
    assert.deepEqual(shown, [], 'no late answer is shown');

    answers[2].answer.resolve('A2');
    assert.equal((await secondA).status, 'ready');
    assert.deepEqual(shown, ['A2']);
    assert.equal(sink.state, 'ready');
  });

  it('writes the states as attributes of an sn-async-state element', async () => {
    let attributes = new Map();
    let element = {
      setAttribute: (name, value) => attributes.set(name, value),
      removeAttribute: (name) => attributes.delete(name),
    };
    let guard = createLatest();
    await loadInto(element, guard, scope(), async () => {
      throw new RequestError('boom', { status: 500 });
    });

    assert.equal(attributes.get('state'), 'failed');
    assert.equal(attributes.get('error-text'), 'boom');
    assert.equal(attributes.get('status-text'), 'boom');

    await loadInto(element, guard, scope(), async () => ['a'], {
      announce: (data) => `${data.length} loaded`,
    });
    assert.equal(attributes.get('state'), 'ready');
    assert.equal(attributes.has('error-text'), false);
    assert.equal(attributes.get('status-text'), '1 loaded');
  });

  it('does nothing for an aborted request', async () => {
    let guard = createLatest();
    let sink = regionSink();
    let pending = loadInto(sink.region, guard, scope(), ({ signal }) => deferred(signal).promise);
    guard.dispose();

    assert.equal((await pending).status, 'stale');
    assert.deepEqual(sink.patches.map((patch) => patch.state), ['loading']);
  });
});
