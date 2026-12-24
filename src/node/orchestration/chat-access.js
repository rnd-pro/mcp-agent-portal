// What the server knows of a chat's access and no agent may write (`chatAccess/<chatId>`):
// - `working`: whether the run that created the chat was one of a working role; the chat keeps that run's limits;
// - `ownerFiles`: the Google files the owner linked in messages of the chat, released to the cards its runs create.
import { callerRoute, isWorkingRoute } from '../google-workspace/agent-scope.js';
import { googleIdsIn } from '../google-workspace/google-links.js';
import { CALLER_TYPE } from '../server/principal.js';

const CHAT_ACCESS = 'chatAccess';
const MAX_OWNER_FILES = 200;

/**
 * @param {object} stateGraph
 * @param {string|null|undefined} chatId
 * @returns {{working?: boolean, ownerFiles?: string[]}|null}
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
 * Record the files the owner links in a message sent from the owner's page.
 * @param {object} stateGraph
 * @param {string} chatId
 * @param {string} text
 * @param {{type?: string}|null|undefined} caller
 * @returns {void}
 */
export function recordOwnerMessage(stateGraph, chatId, text, caller) {
  if (caller?.type !== CALLER_TYPE.OWNER_PAGE) return;
  let known = chatAccess(stateGraph, chatId)?.ownerFiles ?? [];
  let added = googleIdsIn(text).filter(id => !known.includes(id));
  if (!added.length) return;
  write(stateGraph, chatId, {
    ownerFiles: [...known, ...added].slice(-MAX_OWNER_FILES),
  });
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
