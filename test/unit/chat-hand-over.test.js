import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chooseDraft,
  composerAcceptsSend,
  createDraftStore,
  createDispatchSet,
  createHandOverRegister,
  createRunningAtParkSet,
  mergeDrafts,
  ownsCreatedChat,
  parkedComposerDraft,
  showsSendFailure,
  takeNewChatDraft,
} from '../../web/services/chat-hand-over.js';

const draft = (inputVal, attachedContext = []) => ({ inputVal, attachedContext });

test('a draft is taken once and then gone, including the new-chat draft (null chat)', () => {
  let store = createDraftStore();
  store.put('p1', null, draft('new chat text', [{ type: 'file', path: 'a.md' }]));
  store.put('p1', 'c1', draft('chat text'));
  assert.deepEqual(store.take('p1', null), draft('new chat text', [{ type: 'file', path: 'a.md' }]));
  assert.equal(store.take('p1', null), null);
  assert.deepEqual(store.take('p1', 'c1'), draft('chat text'));
  assert.equal(store.size(), 0);
});

test('drafts are keyed by project and chat, so another project never receives them', () => {
  let store = createDraftStore();
  store.put('p1', 'c1', draft('for p1'));
  assert.equal(store.take('p2', 'c1'), null);
  assert.deepEqual(store.take('p1', 'c1'), draft('for p1'));
});

test('an empty draft replaces nothing and drop removes one entry', () => {
  let store = createDraftStore();
  store.put('p1', 'c1', draft('kept'));
  store.put('p1', 'c1', draft('', []));
  assert.deepEqual(store.take('p1', 'c1'), draft('kept'));
  store.put('p1', 'c2', draft('gone'));
  store.drop('p1', 'c2');
  assert.equal(store.take('p1', 'c2'), null);
});

test('dropChat removes a deleted chat draft in every project', () => {
  let store = createDraftStore();
  store.put('p1', 'c1', draft('a'));
  store.put('p2', 'c1', draft('b'));
  store.put('p1', 'c2', draft('c'));
  store.dropChat('c1');
  assert.equal(store.take('p1', 'c1'), null);
  assert.equal(store.take('p2', 'c1'), null);
  assert.deepEqual(store.take('p1', 'c2'), draft('c'));
});

test('a queued goal message is dispatched once while its dispatch is in progress', () => {
  let dispatches = createDispatchSet();
  assert.equal(dispatches.begin('m-1'), true);
  assert.equal(dispatches.begin('m-1'), false, 'a second chat must not dispatch the same message');
  assert.equal(dispatches.has('m-1'), true);
  dispatches.end('m-1');
  assert.equal(dispatches.begin('m-1'), true, 'after the dispatch ended the id is free again');
});

test('an empty message id is never dispatched', () => {
  assert.equal(createDispatchSet().begin(''), false);
});

test('a draft kept in both places is returned once, the panel own draft wins, and a second take returns nothing', () => {
  let store = createDraftStore();
  store.put('p1', 'c1', draft('stored text'));
  let stored = store.take('p1', 'c1');
  assert.deepEqual(chooseDraft(draft('own text'), stored), draft('own text'));
  assert.equal(store.take('p1', 'c1'), null);
  assert.deepEqual(chooseDraft(null, null), null);
});

test('a parked panel keeps nothing while its composer still shows the captured send, and keeps new text typed after the send cleared it', () => {
  let attachedContext = [{ type: 'file', path: 'a.md' }];
  let capture = { inputVal: 'sent text', attachedContext };
  assert.equal(parkedComposerDraft({ inputVal: 'sent text', attachedContext }, capture), null);
  assert.deepEqual(parkedComposerDraft({ inputVal: 'typed later', attachedContext: [] }, capture), draft('typed later', []));
  assert.deepEqual(parkedComposerDraft(draft('no send'), null), draft('no send'));
});

test('a failed parked send returns its text in front of text typed after it', () => {
  let merged = mergeDrafts(draft('sent text'), draft('typed later'));
  assert.deepEqual(merged, draft('sent text\ntyped later'));
  assert.deepEqual(mergeDrafts(draft('only'), null), draft('only'));
});

test('the new-chat draft is taken once and does not overwrite text already in the composer', () => {
  let store = createDraftStore();
  store.put('p1', null, draft('new chat text'));
  assert.equal(takeNewChatDraft(store, 'p1', false), null);
  assert.deepEqual(store.take('p1', null), draft('new chat text'));
  assert.deepEqual(takeNewChatDraft(store, 'p1', true), null);
  store.put('p1', null, draft('again'));
  assert.deepEqual(takeNewChatDraft(store, 'p1', true), draft('again'));
  assert.equal(store.take('p1', null), null);
});

const notice = { key: 'chat.runFailed', error: new Error('run failed'), retry: true };

test('a handed-over send is registered under its project and chat, and re-keyed when its chat is created', () => {
  let register = createHandOverRegister();
  let ticket = register.begin('p1', null);
  assert.equal(register.isActive('p1', null), true);
  register.rekey(ticket, 'c1');
  assert.equal(register.isActive('p1', null), false);
  assert.equal(register.isActive('p1', 'c1'), true);
  assert.equal(register.isActive('p2', 'c1'), false);
});

test('an accepted send is settled once, and its outcome is taken by one consumer only', () => {
  let register = createHandOverRegister();
  let ticket = register.begin('p1', 'c1');
  register.settle(ticket, { type: 'accepted' });
  register.settle(ticket, { type: 'failed', saved: false, inputVal: 'late', attachedContext: [], notice });
  assert.equal(register.isActive('p1', 'c1'), false);
  assert.deepEqual(register.takeOutcomes('p1', 'c1'), [{ type: 'accepted' }]);
  assert.deepEqual(register.takeOutcomes('p1', 'c1'), []);
});

test('a send that failed before its message was saved carries its text, one that failed after carries none', () => {
  let register = createHandOverRegister();
  let before = register.begin('p1', 'c1');
  register.settle(before, { type: 'failed', saved: false, inputVal: 'typed', attachedContext: [], notice });
  let after = register.begin('p1', 'c1');
  register.settle(after, { type: 'failed', saved: true, notice });
  let outcomes = register.takeOutcomes('p1', 'c1');
  assert.equal(outcomes.length, 2);
  assert.equal(outcomes[0].inputVal, 'typed');
  assert.equal(outcomes[1].inputVal, undefined);
  assert.equal(outcomes[1].saved, true);
});

test('settling notifies a listener for the settled key only once per settle', () => {
  let register = createHandOverRegister();
  let seen = [];
  let controller = new AbortController();
  register.onSettled((event) => seen.push(event.detail), { signal: controller.signal });
  let ticket = register.begin('p1', 'c1');
  register.settle(ticket, { type: 'accepted' });
  controller.abort();
  register.settle(register.begin('p1', 'c1'), { type: 'accepted' });
  assert.deepEqual(seen, [{ projectId: 'p1', chatId: 'c1', reload: true }]);
});

test('a settle tells the chat to reload for an accepted send or a failed saved one, not for an unsaved failure', () => {
  let register = createHandOverRegister();
  let seen = [];
  register.onSettled((event) => seen.push(event.detail.reload));
  register.settle(register.begin('p1', 'c1'), { type: 'accepted' });
  register.settle(register.begin('p1', 'c1'), { type: 'failed', saved: true, notice });
  register.settle(register.begin('p1', 'c1'), { type: 'failed', saved: false, inputVal: 'x', attachedContext: [], notice });
  assert.deepEqual(seen, [true, true, false]);
});

test('an outcome selector takes only the outcomes it picks and keeps the others for a later take', () => {
  let register = createHandOverRegister();
  register.settle(register.begin('p1', 'c1'), { type: 'accepted' });
  register.settle(register.begin('p1', 'c1'), { type: 'failed', saved: false, inputVal: 'x', attachedContext: [], notice });
  let unsaved = (outcome) => outcome.type === 'failed' && !outcome.saved;
  assert.deepEqual(register.takeOutcomes('p1', 'c1', unsaved).map(outcome => outcome.inputVal), ['x']);
  assert.deepEqual(register.takeOutcomes('p1', 'c1'), [{ type: 'accepted' }]);
});

test('a failure of a saved send with a lost socket shows no Retry when the server runs or answered it', () => {
  let lost = { reason: 'connection', running: true, answered: false };
  assert.equal(showsSendFailure(lost), false);
  assert.equal(showsSendFailure({ reason: 'timeout', running: false, answered: true }), false);
  assert.equal(showsSendFailure({ reason: 'connection', running: false, answered: false }), true);
  assert.equal(showsSendFailure({ reason: 'connection', running: true, answered: true }), false);
});

test('a run error always shows its notice, whatever the server state', () => {
  assert.equal(showsSendFailure({ reason: 'run', running: true, answered: true }), true);
  assert.equal(showsSendFailure({ reason: '', running: true, answered: false }), true);
});

test('running-at-park ids are taken once, and an unknown chat takes nothing', () => {
  let running = createRunningAtParkSet();
  running.mark('c1');
  running.mark(null);
  assert.equal(running.take('c2'), false);
  assert.equal(running.take('c1'), true);
  assert.equal(running.take('c1'), false);
});

const created = (overrides = {}) => ({
  parked: false,
  torn: false,
  projectSame: true,
  openedChatId: 'new-chat',
  createdChatId: 'new-chat',
  ...overrides,
});

test('a send owns the chat it created when that chat is the one open early', () => {
  assert.equal(ownsCreatedChat(created()), true);
});

test('a send does not own the created chat when the user moved to another chat', () => {
  assert.equal(ownsCreatedChat(created({ openedChatId: 'other-chat' })), false);
  assert.equal(ownsCreatedChat(created({ openedChatId: null })), false);
});

test('a send does not own the created chat when the project changed or the panel was torn down', () => {
  assert.equal(ownsCreatedChat(created({ projectSame: false })), false);
  assert.equal(ownsCreatedChat(created({ torn: true })), false);
});

test('a parked send keeps its ownership and a create without an id is not owned', () => {
  assert.equal(ownsCreatedChat(created({ parked: true, openedChatId: 'other-chat' })), true);
  assert.equal(ownsCreatedChat(created({ createdChatId: '' })), false);
});

test('the composer takes the sent text back only when it is empty', () => {
  assert.equal(composerAcceptsSend({ inputVal: '', attachedContext: [] }), true);
  assert.equal(composerAcceptsSend({ inputVal: 'typed', attachedContext: [] }), false);
  assert.equal(composerAcceptsSend({ inputVal: '', attachedContext: [{ path: 'a.md' }] }), false);
});
