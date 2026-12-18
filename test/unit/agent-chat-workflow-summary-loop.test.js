// The goal workflow summary is refreshed for a scope once. An empty summary (a goal without cards) must not
// look like an unloaded one: every status sync used to start another fetch instead of showing no summary.
import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHTML } from 'linkedom';

let { window, document, HTMLElement, customElements, Node } = parseHTML('<!doctype html><html><body></body></html>');
Object.assign(globalThis, {
  window,
  document,
  HTMLElement,
  customElements,
  Node,
  location: new URL('http://127.0.0.1/#dashboard'),
  requestAnimationFrame: (callback) => setTimeout(callback, 0),
  cancelAnimationFrame: (handle) => clearTimeout(handle),
});
globalThis.CSSStyleSheet ??= class {
  replaceSync() {}
};
document.adoptedStyleSheets = [];
for (let tag of ['chat-sidebar', 'chat-workspace']) {
  customElements.define(tag, class extends HTMLElement {});
}

const { AgentChat } = await import('../../web/panels/AgentChat/AgentChat.js');

let originalFetch = globalThis.fetch;
let wait = (ms = 20) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The smallest owner of the summary path: the panel methods over a goal header and a scope.
 * @param {{ id: string, projectId: string }} goal
 */
function createChat(goal) {
  let chat = Object.create(AgentChat.prototype);
  chat._workflowGoalSummaryKey = '';
  chat._workflowGoalSummaryText = '';
  Object.defineProperty(chat, '$', {
    value: {
      activeGoal: goal,
      chatParams: { projectId: goal.projectId },
    },
    configurable: true,
  });
  Object.defineProperty(chat, 'ref', {
    value: {
      goalWorkflowMeta: document.createElement('p'),
      goalWorkflowButton: document.createElement('button'),
    },
    configurable: true,
  });
  chat._loadedChatId = 'chat-1';
  chat._goalWorkflowFilters = (current = null) => ({
    projectId: current?.projectId || '',
    goalId: current?.id || '',
    chatId: chat._loadedChatId,
  });
  chat._syncGoalStatusDom = () => chat._syncGoalWorkflowDom(chat.$.activeGoal);
  return chat;
}

/**
 * @param {(url: string) => unknown} answer
 */
function serveSummary(answer) {
  let requests = [];
  globalThis.fetch = async (url) => {
    requests.push(String(url));
    return {
      ok: true,
      status: 200,
      json: async () => answer(String(url)),
    };
  };
  return requests;
}

function emptyBoard() {
  return { projection: { board: { columns: [{ id: 'ready', title: 'Ready' }], cards: [] } } };
}

function boardWithGoalCard(goalId = 'goal-1', chatId = 'chat-1') {
  return {
    projection: {
      board: {
        columns: [{ id: 'ready', title: 'Ready' }],
        cards: [{
          id: 'card-1',
          title: 'Ready card',
          columnId: 'ready',
          entityRefs: { goalId, chatId },
        }],
      },
    },
  };
}

test.afterEach(() => {
  globalThis.fetch = originalFetch;
});

test('a goal without workflow cards requests its summary once and shows none', async () => {
  let goal = { id: 'goal-1', projectId: 'project-1' };
  let chat = createChat(goal);
  let requests = serveSummary(emptyBoard);

  chat._syncGoalWorkflowDom(goal);
  await wait(20);
  assert.equal(requests.length, 1);
  assert.equal(chat.ref.goalWorkflowMeta.hidden, true);
  assert.equal(chat.ref.goalWorkflowMeta.textContent, '');

  for (let sync = 0; sync < 5; sync += 1) chat._syncGoalStatusDom();
  await wait(20);
  assert.equal(requests.length, 1);
  assert.equal(chat.ref.goalWorkflowMeta.hidden, true);
  assert.equal(chat.ref.goalWorkflowMeta.textContent, '');
});

test('a summary with cards is shown once and a newer scope still loads its own', async () => {
  let goal = { id: 'goal-1', projectId: 'project-1' };
  let chat = createChat(goal);
  let requests = serveSummary((url) => (url.includes('goalId=goal-1') ? boardWithGoalCard() : emptyBoard()));

  chat._syncGoalWorkflowDom(goal);
  await wait(20);
  assert.equal(requests.length, 1);
  assert.equal(chat.ref.goalWorkflowMeta.hidden, false);
  assert.match(chat.ref.goalWorkflowMeta.textContent, /1/);
  chat._syncGoalStatusDom();
  assert.equal(requests.length, 1);

  goal = { id: 'goal-2', projectId: 'project-1' };
  chat.$.activeGoal = goal;
  chat._syncGoalWorkflowDom(goal);
  await wait(20);
  assert.equal(requests.length, 2);
  assert.equal(chat.ref.goalWorkflowMeta.hidden, true);
  assert.equal(chat.ref.goalWorkflowMeta.textContent, '');
});

test('status syncs while the summary request is in flight do not start another request', async () => {
  let goal = { id: 'goal-1', projectId: 'project-1' };
  let chat = createChat(goal);
  let release;
  let pending = new Promise((resolve) => {
    release = resolve;
  });
  let requests = serveSummary(() => pending.then(boardWithGoalCard));

  chat._syncGoalWorkflowDom(goal);
  chat._syncGoalStatusDom();
  chat._syncGoalStatusDom();
  release();
  await wait(20);
  assert.equal(requests.length, 1);
  assert.equal(chat.ref.goalWorkflowMeta.hidden, false);
});
