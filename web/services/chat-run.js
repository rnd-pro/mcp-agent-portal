import { followRun, runCommand } from './portal-client.js';

/**
 * A subscription outlives its socket, but never submits a prompt. Subscribe
 * before posting so an immediate answer can be matched to its HTTP receipt.
 * @param {Record<string, any>} client
 * @param {string} chatId
 * @param {{taskId?: string, prompt?: string, params?: Record<string, any>, restart?: boolean, onAccepted?: () => void}} options
 * @returns {Promise<string>}
 */
export function trackChatRun(client, chatId, { taskId, prompt = '', params = {}, restart = false, onAccepted }) {
  let active = prompt ? null : taskId;
  let ended = false;
  let early = [];
  let stop;
  let release = client._follow(chatId, () => active ?? '');
  let resolve;
  let reject;
  let accepted = false;
  let done = new Promise((complete, fail) => {
    resolve = complete;
    reject = fail;
  });
  let notify = (name, ...args) => client._notifyView(chatId, name, ...args);

  function close() {
    if (ended) return;
    ended = true;
    stop?.();
    release();
    client._liveListenerReleases.delete(abandon);
    client._chatCounts.delete(chatId);
  }

  function abandon() {
    close();
    if (accepted || !prompt) resolve('');
    else reject(Object.assign(new Error('The connection closed before the run was accepted'), { reason: 'connection' }));
  }

  function finish(error = '', reason = 'run') {
    if (ended) return;
    close();
    client._endView(chatId);
    if (error) notify('onError', error, { chatId, taskId: active, reason });
    notify('onDone', { chatId, taskId: active });
    resolve(error);
  }

  function receive({ method, params: detail }) {
    if (ended || detail?.chatId !== chatId) return;
    if (!active) {
      if (method !== 'chat.meta') early.push({ method, params: detail });
      return;
    }
    if (method === 'chat.control') {
      let outcome = detail.control?.settled?.[active];
      if (outcome) {
        finish(['error', 'failed', 'lost'].includes(outcome) ? outcome : '');
      } else if (detail.taskId === active && detail.control?.status === 'unknown-provider-down') {
        notify('onMeta', { phase: 'waiting', thinkingStatus: 'Awaiting provider status' });
      }
      return;
    }
    if (detail.taskId !== active) return;
    if (method === 'chat.meta') client._applyMeta(chatId, detail, active);
    if (method === 'chat.projectTransaction') notify('onProjectTransaction', detail);
    if (method === 'chat.done') finish();
    if (method === 'chat.error') finish(detail.error || detail.text || 'Run failed');
  }

  client._liveListenerReleases.add(abandon);
  notify('onBackgroundToggle', true);
  notify('onMeta', { phase: 'thinking', messageCount: 0, lastToolName: null, thinkingStatus: '' });
  stop = followRun(chatId, receive, error => finish(error.message, 'connection'), status => {
    client._setStatus(status);
  });
  if (prompt) {
    runCommand(restart ? 'restart' : 'send', { ...params, prompt, chatId, taskId }).then(result => {
      if (ended) return;
      if (!result.ok || !result.taskId) return finish(result.error || 'Missing run receipt');
      active = result.taskId;
      accepted = true;
      notify('onTaskStarted', { chatId, taskId: active });
      for (let event of early) receive(event);
      early = [];
      if (result.settled && !ended) {
        receive({ method: 'chat.control', params: { chatId, control: { settled: { [active]: result.settled } } } });
      }
      onAccepted?.();
    }).catch(error => finish(error.message, 'connection'));
  }
  return done;
}
