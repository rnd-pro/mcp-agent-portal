import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';

let { window, document, HTMLElement, customElements, Node } = parseHTML('<!doctype html><html><body></body></html>');
Object.assign(globalThis, {
  window,
  document,
  HTMLElement,
  customElements,
  Node,
  location: new URL('http://127.0.0.1/#resource-groups'),
  requestAnimationFrame: (callback) => setTimeout(callback, 0),
});
globalThis.CSSStyleSheet ??= class {
  replaceSync() {}
};

const { GroupManager } = await import('../../web/panels/GroupManager/GroupManager.js');
const { ResourcePolicy } = await import('../../web/panels/GroupManager/ResourcePolicy.js');
const { tPortal } = await import('../../web/common/localization.js');

const realFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = realFetch;
});

const tick = () => new Promise((resolve) => setImmediate(resolve));

/** Agent Pool calls the test settles one by one. */
function createPool() {
  let calls = [];
  let mcpCall = (tool, args) => new Promise((resolve, reject) => {
    calls.push({
      tool,
      args,
      resolve,
      reject,
    });
  });
  return {
    calls,
    mcpCall,
  };
}

/** The group editing logic without rendering: groups, the pool call and the status line are stand-ins. */
function createManager(groups, mcpCall) {
  let statuses = [];
  let manager = {
    $: {
      groups,
    },
    _saveQueues: new Map(),
    _editRevisions: new Map(),
    _dragProfile: null,
    renderBoard() {},
    _flashStatus: (message, kind = '') => statuses.push({
      message,
      kind,
    }),
    _mcpCall: mcpCall,
  };
  for (let name of [
    '_moveProfile',
    '_commitEdit',
    '_saveGroup',
    '_groupPayload',
    '_normalProfiles',
    '_findGroup',
  ]) {
    manager[name] = GroupManager.prototype[name];
  }
  return {
    manager,
    statuses,
  };
}

describe('Resource groups edits (I2, I3)', () => {
  it('returns a dragged profile to its group and shows the error when the save fails', async () => {
    let pool = createPool();
    let alpha = {
      name: 'alpha',
      profiles: [
        { provider: 'claude', model: 'one' },
        { provider: 'claude', model: 'two' },
      ],
    };
    let beta = {
      name: 'beta',
      profiles: [
        { provider: 'codex', model: 'three' },
      ],
    };
    let { manager, statuses } = createManager([alpha, beta], pool.mcpCall);
    manager._dragProfile = {
      groupName: 'alpha',
      index: 0,
    };

    let moving = manager._moveProfile('beta', 0);
    await tick();
    assert.deepEqual(beta.profiles.map(profile => profile.model), ['one', 'three'], 'the move shows at once');
    for (let call of pool.calls) call.reject(new Error('pool unreachable'));
    await moving;

    assert.deepEqual(alpha.profiles.map(profile => profile.model), ['one', 'two']);
    assert.deepEqual(beta.profiles.map(profile => profile.model), ['three']);
    assert.equal(statuses.at(-1).kind, 'error');
    assert.match(statuses.at(-1).message, /pool unreachable/);
  });

  it('saves a role column edit as an edit of its group', async () => {
    let pool = createPool();
    let group = {
      name: 'alpha',
      profiles: [
        { provider: 'claude', model: 'one' },
      ],
    };
    let role = {
      name: 'audit',
      profiles: [
        { provider: 'codex', model: 'two' },
      ],
      _parentGroup: group,
    };
    group.roles = {
      audit: role,
    };
    let { manager } = createManager([group], pool.mcpCall);
    manager._activeGroupName = 'alpha';

    assert.equal(manager._findGroup('audit'), role);
    assert.equal(manager._findGroup('alpha'), group);

    let saving = manager._commitEdit([manager._findGroup('audit')], () => {});
    await tick();
    assert.equal(pool.calls[0].args.name, 'alpha');
    assert.equal(pool.calls[0].args.roles.audit.model, 'two');
    pool.calls[0].resolve({});
    await saving;
  });

  it('saves rapid edits of one group in order and keeps a later edit when an earlier save fails', async () => {
    let pool = createPool();
    let group = {
      name: 'alpha',
      max_agents: 1,
      profiles: [
        { provider: 'claude', model: 'one' },
      ],
    };
    let { manager, statuses } = createManager([group], pool.mcpCall);

    group.max_agents = 2;
    let first = manager._commitEdit([group], () => {
      group.max_agents = 1;
    });
    group.max_agents = 3;
    let second = manager._commitEdit([group], () => {
      group.max_agents = 2;
    });
    await tick();
    assert.equal(pool.calls.length, 1, 'the second save waits for the first');
    assert.equal(pool.calls[0].args.max_agents, 2);

    pool.calls[0].reject(new Error('pool busy'));
    await tick();
    assert.equal(pool.calls.length, 2);
    assert.equal(pool.calls[1].args.max_agents, 3);
    pool.calls[1].resolve({});
    await Promise.all([
      first,
      second,
    ]);

    assert.equal(group.max_agents, 3, 'a superseded failure does not roll back the later edit');
    assert.ok(statuses.some(status => status.kind === 'error' && /pool busy/.test(status.message)));
    assert.equal(statuses.at(-1).kind, '');
  });
});

/** A policy server whose answers the test releases by hand; aborted requests reject like fetch does. */
function createPolicyServer() {
  let requests = [];
  globalThis.fetch = (url, init = {}) => new Promise((resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    requests.push({
      url,
      body: JSON.parse(init.body || '{}'),
      answer(status, body) {
        resolve({
          ok: status < 400,
          status,
          json: async () => body,
        });
      },
    });
  });
  return {
    requests,
    async next(count) {
      for (let attempt = 0; attempt < 100 && requests.length < count; attempt += 1) await tick();
      return requests[count - 1];
    },
  };
}

/** The policy's save and preview logic without rendering: its state is a plain object. */
function createPolicy() {
  let policy = new ResourcePolicy();
  let shown = [];
  let state = {
    dirty: false,
    saving: false,
    statusText: '',
    statusKind: 'muted',
  };
  Object.defineProperty(policy, '$', {
    value: state,
  });
  policy.set$ = (patch) => Object.assign(state, patch);
  policy._draft = {
    providers: null,
    modelRouting: {},
  };
  policy._revision = 'r1';
  policy.schedulePreview = () => {};
  policy.previewContext = () => ({});
  policy.showPreview = (data) => shown.push(data);
  return {
    policy,
    shown,
  };
}

describe('Resource policy save and preview (I8, I9)', () => {
  it('sends one save for a double press and keeps an edit made during the save unsaved', async () => {
    let server = createPolicyServer();
    let { policy } = createPolicy();
    policy.markDirty();

    let first = policy.onSave();
    let second = policy.onSave();
    let post = await server.next(1);
    assert.equal(policy.$.saving, true);
    policy.markDirty();
    post.answer(200, {
      revision: 'r2',
    });
    await Promise.all([
      first,
      second,
    ]);

    assert.equal(server.requests.length, 1);
    assert.equal(post.body.baseRevision, 'r1');
    assert.equal(policy._revision, 'r2');
    assert.equal(policy.$.saving, false);
    assert.equal(policy.$.dirty, true);
    assert.equal(policy.$.statusText, tPortal('policy.savedWithLaterEdits'));
  });

  it('shows only the newest preview and clears an earlier preview failure on success', async () => {
    let server = createPolicyServer();
    let { policy, shown } = createPolicy();

    let older = policy.preview();
    let failing = policy.preview();
    (await server.next(2)).answer(500, {
      error: 'preview engine down',
    });
    await Promise.all([
      older,
      failing,
    ]);
    assert.match(policy.$.statusText, /preview engine down/);

    let latest = policy.preview();
    (await server.next(3)).answer(200, {
      policy: {},
      rows: [],
    });
    await latest;

    assert.equal(shown.length, 1);
    assert.equal(policy.$.statusText, '');
    assert.equal(policy.$.statusKind, 'muted');
  });
});
