// What the server knows of a chat's access and no agent may write (`chatAccess/<chatId>`):
// - `working`: whether the run that created the chat was one of a working role; the chat keeps that run's limits;
// - `ownerLinks`: the Google files linked in the text the owner typed in the chat, released to the cards that a run the
//   owner started there creates (`ownerChatId` of its task). An older `ownerFiles` also held links of goals: it is ignored;
// - `personAt`: when something other than an agent run last wrote in the chat. Its conversation is then never removed by age.
import { callerRoute, isWorkingRoute } from '../google-workspace/agent-scope.js';
import { googleIdsIn } from '../google-workspace/google-links.js';
import { CALLER_TYPE } from '../server/principal.js';

const CHAT_ACCESS = 'chatAccess';
const MAX_OWNER_LINKS = 200;

/**
 * @param {object} stateGraph
 * @param {string|null|undefined} chatId
 * @returns {{working?: boolean, ownerLinks?: string[], personAt?: number}|null}
 */
export function chatAccess(stateGraph, chatId) {
  return chatId ? stateGraph.get(`${CHAT_ACCESS}/${chatId}`) ?? null : null;
}

/**
 * Whether the runs of a chat are held as those of a working role. A chat with a parent and without a record (created
 * before the record existed, or by an unverified caller) is, unless MAIN created it.
 * @param {object} stateGraph
 * @param {string|null|undefined} chatId
 * @param {{parentChatId?: string|null}|null|undefined} chat
 * @returns {boolean}
 */
export function isWorkingChat(stateGraph, chatId, chat) {
  let record = chatAccess(stateGraph, chatId);
  if (typeof record?.working === 'boolean') return record.working;
  let parentChatId = chat?.parentChatId ?? null;
  return Boolean(parentChatId) && parentChatId !== stateGraph.get('orchestrationMain')?.chatId;
}

/**
 * Record what a new chat inherits from the run that creates it. An unverified caller leaves no record.
 * @param {object} stateGraph
 * @param {string} chatId
 * @param {{caller?: {type?: string}, verifiedSlug?: string, verifiedTaskId?: string, verifiedScope?: object}|null|undefined} context
 *   verified context of the call that created it
 * @returns {void}
 */
export function recordCreatedChat(stateGraph, chatId, context) {
  if (![CALLER_TYPE.AGENT_RUN, CALLER_TYPE.OWNER_PAGE].includes(context?.caller?.type)) return;
  write(stateGraph, chatId, {
    working: isWorkingRoute(callerRoute(context, stateGraph)),
  });
}

/**
 * Record the files the owner links in the text typed on the owner's page. An older page does not send that text apart from
 * the prompt: nothing is recorded then.
 * @param {object} stateGraph
 * @param {string} chatId
 * @param {unknown} ownerText
 * @param {{type?: string}|null|undefined} caller
 * @returns {void}
 */
export function recordOwnerMessage(stateGraph, chatId, ownerText, caller) {
  if (caller?.type !== CALLER_TYPE.OWNER_PAGE || typeof ownerText !== 'string') return;
  let known = chatAccess(stateGraph, chatId)?.ownerLinks ?? [];
  let added = googleIdsIn(ownerText).filter(id => !known.includes(id));
  if (!added.length) return;
  write(stateGraph, chatId, {
    ownerLinks: [...known, ...added].slice(-MAX_OWNER_LINKS),
  });
}

/**
 * Record that a person wrote in a chat. A caller nobody could identify counts as one.
 * @param {object} stateGraph
 * @param {string} chatId
 * @param {{type?: string}|null|undefined} caller
 * @returns {void}
 */
export function recordPersonMessage(stateGraph, chatId, caller) {
  if (caller?.type === CALLER_TYPE.AGENT_RUN) return;
  write(stateGraph, chatId, {
    personAt: Date.now(),
  });
}

/**
 * Record on a task that the owner started it in a chat. Agents cannot write `tasks`.
 * @param {object} stateGraph
 * @param {string} chatId
 * @param {string} taskId
 * @param {{type?: string}|null|undefined} caller
 * @returns {void}
 */
export function recordOwnerRun(stateGraph, chatId, taskId, caller) {
  if (caller?.type !== CALLER_TYPE.OWNER_PAGE) return;
  stateGraph.merge(`tasks/${taskId}`, {
    ownerChatId: chatId,
  }, 'chat-access');
}

function write(stateGraph, chatId, fields) {
  stateGraph.commit([
    {
      op: 'set',
      path: `${CHAT_ACCESS}/${chatId}`,
      value: {
        ...chatAccess(stateGraph, chatId),
        ...fields,
      },
    },
  ], 'chat-access');
}
