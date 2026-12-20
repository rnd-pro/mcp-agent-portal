import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';

// The view-state module shares this state-sync instance through ui-state.js.
const { __stateSyncTest } = await import('../../web/state-sync.js');
const {
  applyScroll,
  captureScroll,
  persistGlobalCollapsed,
  persistWorkspaceScroll,
  readGlobalCollapsed,
  readWorkspaceScroll,
  restoreScroll,
} = await import('../../web/components/PgWorkspace/workspace-view-state.js');

let posted = [];
let originalFetch = globalThis.fetch;

beforeEach(() => {
  posted = [];
  globalThis.fetch = async (url, options) => {
    posted.push({ url, body: JSON.parse(options.body) });
    return { ok: true, json: async () => ({ ok: true }) };
  };
  __stateSyncTest.applySnapshot({ v: 1, state: { ui: {} } });
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

// A workspace subtree whose elements keep the scroll offsets assigned to them.
function workspaceTree() {
  let { document } = parseHTML(`<!doctype html><html><body><div id="root">
    <section><div class="columns"><div class="list"></div><div class="list"></div></div></section>
    <aside><div class="chat-list"></div></aside>
  </div></body></html>`);
  let root = document.getElementById('root');
  for (let element of root.querySelectorAll('*')) {
    let offsets = {
      top: 0,
      left: 0,
    };
    Object.defineProperty(element, 'scrollTop', {
      get: () => offsets.top,
      set: (value) => { offsets.top = value; },
    });
    Object.defineProperty(element, 'scrollLeft', {
      get: () => offsets.left,
      set: (value) => { offsets.left = value; },
    });
  }
  return root;
}

describe('workspace view state', () => {
  it('persists the Global group collapse in the UI state and reads it back after a restart', () => {
    assert.equal(readGlobalCollapsed(), false);
    persistGlobalCollapsed(true);
    assert.deepEqual(posted.map((item) => item.body), [{ path: 'ui/sidebar/globalCollapsed', value: true }]);

    // A restarted page gets the saved value from the server snapshot.
    __stateSyncTest.applySnapshot({ v: 2, state: { ui: { sidebar: { globalCollapsed: true } } } });
    assert.equal(readGlobalCollapsed(), true);
  });

  it('keeps the scroll offsets of a project section and restores them on the same elements', () => {
    let before = workspaceTree();
    before.querySelector('.columns').scrollLeft = 300;
    before.querySelectorAll('.list')[1].scrollTop = 240;
    let positions = captureScroll(before);
    assert.deepEqual(positions.map(({ top, left }) => [top, left]), [[0, 300], [240, 0]]);

    let hash = '#workflow-board?project=project-a&card=card-7';
    persistWorkspaceScroll('project-a', 'workflow-board', { hash, positions });
    assert.equal(posted[0].body.path, 'ui/workspaces/project-a/scroll/workflow-board');
    __stateSyncTest.applySnapshot({ v: 3, state: { ui: { workspaces: { 'project-a': { scroll: { 'workflow-board': { hash, positions } } } } } } });
    let saved = readWorkspaceScroll('project-a', 'workflow-board');
    assert.equal(saved.hash, hash);
    assert.equal(readWorkspaceScroll('project-a', 'explorer'), null);
    assert.equal(readWorkspaceScroll('project-b', 'workflow-board'), null);

    let after = workspaceTree();
    assert.deepEqual(applyScroll(after, saved.positions), []);
    assert.equal(after.querySelector('.columns').scrollLeft, 300);
    assert.equal(after.querySelectorAll('.list')[1].scrollTop, 240);
    assert.equal(after.querySelectorAll('.list')[0].scrollTop, 0);
  });

  it('retries while the layout settles and stops when the owner scrolls', async () => {
    let root = workspaceTree();
    let pending = applyScroll(root, [{ path: 'aside:0/div:1', top: 90, left: 0 }]);
    assert.equal(pending.length, 1);

    let chatList = root.querySelector('.chat-list');
    let cancel = restoreScroll(root, [{ path: 'aside:0/div:0', top: 120, left: 0 }]);
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(chatList.scrollTop, 120);
    // A layout pass resets the offset after the first attempt; the next attempt restores it again.
    chatList.scrollTop = 0;
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(chatList.scrollTop, 120);
    cancel();

    chatList.scrollTop = 0;
    restoreScroll(root, [{ path: 'aside:0/div:0', top: 80, left: 0 }]);
    root.dispatchEvent(new root.ownerDocument.defaultView.Event('wheel'));
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(chatList.scrollTop, 0);
  });
});
