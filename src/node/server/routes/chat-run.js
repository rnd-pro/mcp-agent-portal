import { createHash } from 'node:crypto';
import { isRecord, validKey } from '../../../iso/portal-view.js';
import { getStateGraph } from '../../state-graph.js';
import { json, parseBody } from './http.js';
import { journalChatRunGate, localOwnerPage } from '../caller-audit.js';
import { verifiedRequestContext } from '../agent-identity-resolver.js';

const WINDOW_MS = 24 * 60 * 60 * 1000;
const MAX_RECEIPTS = 4096;

function fingerprint(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/**
 * Fence an uncertain send before invoking the pool. A pending receipt after
 * restart is a reason to reconcile, never authority to execute the same turn.
 * @param {Record<string, any>} proxy
 * @param {Function} identityFor
 * @param {ReturnType<typeof getStateGraph>} [graph]
 * @returns {(req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => Promise<void>}
 */
export function createChatRunRoute(proxy, identityFor, graph = getStateGraph()) {
  let ongoing = new Map();
  return async (req, res) => {
    try {
      let { requestId, action, params, lookup } = await parseBody(req);
      let principal = identityFor(req);
      if (!principal) return json(res, { error: 'Access expired' }, 403);
      if (!isRecord(params) || !validKey(params.chatId) || !Object.hasOwn(graph.get('chats') ?? {}, params.chatId)
        || !['send', 'cancel', 'restart'].includes(action)
        || !validKey(requestId) || !/^\d{13}-[\w-]{8,96}$/.test(requestId)) {
        return json(res, { error: 'Invalid chat request' }, 400);
      }
      let now = Date.now();
      let issued = Number(requestId.slice(0, 13));
      if (issued > now + 60000 || issued < now - WINDOW_MS) {
        return json(res, { error: 'Request expired. Check the chat before starting a new turn.' }, 409);
      }
      let id = fingerprint([principal, requestId]);
      let digest = fingerprint([action, params]);
      let receipts = graph.get('chatRunReceipts') ?? {};
      let receipt = receipts[id];
      if (receipt && receipt.digest !== digest) return json(res, { error: 'Request ID conflict' }, 409);
      if (!receipt && lookup) return json(res, { error: 'No receipt. Check the chat before retrying.' }, 409);
      if (!receipt) {
        let expired = Object.keys(receipts).filter(key => receipts[key].issued < now - WINDOW_MS);
        if (Object.keys(receipts).length - expired.length >= MAX_RECEIPTS) {
          return json(res, { error: 'Run command receipt limit reached' }, 429);
        }
        let chat = graph.getChat(params.chatId);
        if (!chat || (params.taskId && chat.pendingTaskId !== params.taskId)
          || (action === 'send' && chat.pendingTaskId) || (action !== 'send' && (!chat.pendingTaskId || params.taskId !== chat.pendingTaskId))) {
          return json(res, { error: 'Chat activity changed. Refresh before acting.' }, 409);
        }
        if (action !== 'cancel' && (typeof params.prompt !== 'string' || !params.prompt.trim())) {
          return json(res, { error: 'A message is required' }, 400);
        }
        let path = 'chatRunReceipts/' + id;
        let pending = { issued, digest, chatId: params.chatId };
        if (Object.values(receipts).some(item => !item.result && item.chatId === params.chatId && item.issued >= now - WINDOW_MS)) {
          return json(res, { error: 'Previous command not confirmed. Reconcile the chat.' }, 409);
        }
        if (action !== 'cancel') graph.reservePoolRun(params.chatId, params.clientRequestId, principal);
        graph.commit([
          ...expired.map(key => ({ op: 'delete', path: 'chatRunReceipts/' + key })),
          { op: 'set', path, value: pending },
        ], 'chat-command', { durable: true });
        let execution = proxy.chatWsServer.runCommand(action, { ...params, sessionId: null, taskId: chat.pendingTaskId }, verifiedRequestContext(req, { ownPage: localOwnerPage }))
          .then(result => {
            graph.commit([{ op: 'set', path, value: { ...pending, result } }], 'chat-command', { durable: true });
            return result;
          }).finally(() => ongoing.delete(id));
        ongoing.set(id, execution);
      }
      let result = receipt?.result ?? await ongoing.get(id);
      if (!result) return json(res, { error: 'Command outcome unconfirmed. Reconcile the chat.' }, 409);
      if (identityFor(req) !== principal) return json(res, { error: 'Access expired' }, 403);
      json(res, result);
    } catch (error) {
      if (error.status === 403) journalChatRunGate(graph, req);
      json(res, { error: error.message }, error.status ?? 400);
    }
  };
}
