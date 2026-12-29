import { CALLER_TYPE } from '../server/principal.js';
import {
  MAIN_RIGHT_ACTION,
  RightRefusal,
  fieldsOf,
  rightsView,
} from '../main-rights/rights.js';
import { OWNER_SUBJECTS } from '../main-rights/prepare.js';
import {
  applyPreview,
  journalRight,
  prepareChange,
  previewRight,
  rightsHistory,
  undoRecord,
} from '../main-rights/main-rights-service.js';

export const MAIN_RIGHTS_TOOL = {
  name: 'main_rights',
  description: 'Named rights of the verified MAIN run: list the rights and their history, preview a change, apply the previewed change, or undo an applied change. prepare stores a change only the owner may make as an improvement proposal. Rights: restart, update, settings, roles_skills, workflow. Only the verified MAIN run may call it; every other caller is refused and recorded.',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: Object.values(MAIN_RIGHT_ACTION), description: 'The step to run.' },
      right: { type: 'string', description: 'preview: the right, e.g. settings. Send only the fields of that right; list names them.' },
      key: { type: 'string', description: 'settings: the setting key, e.g. reconcileMinutes.' },
      value: { type: 'number', description: 'settings: the new value.' },
      cardId: { type: 'string', description: 'roles_skills: the card. update: the done release card whose audit and tests cover the commit to install. restart: the card that asks for it, if any.' },
      publishIfMissing: { type: 'boolean', description: 'update preview only. Default false installs an offered candidate only. Set true only for an authorized public Development prerelease if the audited commit is missing.' },
      columnId: { type: 'string', description: 'roles_skills with items, and workflow: the stage column.' },
      items: { type: 'array', items: { type: 'string' }, description: 'roles_skills: the skills of the stage, each "name: reason"; an empty list clears them.' },
      agent: { type: 'string', description: 'roles_skills without columnId and items: the new executor role.' },
      reason: { type: 'string', description: 'roles_skills: why this executor role. prepare: why the change is needed.' },
      boardId: { type: 'string', description: 'workflow: the board; the default board when left out.' },
      title: { type: 'string', description: 'workflow: the new column title.' },
      description: { type: 'string', description: 'workflow: the new column description.' },
      subject: { type: 'string', enum: Object.keys(OWNER_SUBJECTS), description: 'prepare: what the owner would change.' },
      change: { type: 'string', description: 'prepare: the exact change, without secrets.' },
      previewId: { type: 'string', description: 'apply: the id a preview returned. It works once.' },
      recordId: { type: 'string', description: 'undo: the id an apply returned.' },
    },
    required: ['action'],
  },
};

const ACTION_HANDLERS = Object.freeze({
  [MAIN_RIGHT_ACTION.LIST]: async deps => ({ ok: true, rights: rightsView(), history: rightsHistory(deps) }),
  [MAIN_RIGHT_ACTION.PREVIEW]: previewRight,
  [MAIN_RIGHT_ACTION.PREPARE]: prepareChange,
  [MAIN_RIGHT_ACTION.APPLY]: applyPreview,
  [MAIN_RIGHT_ACTION.UNDO]: undoRecord,
});

const UNIDENTIFIED = Object.freeze({ type: CALLER_TYPE.UNIDENTIFIED, name: 'unidentified', taskId: null, runId: null, main: false });

/**
 * The caller of this call, resolved again from the task secret, never from the five-second cache.
 * @param {{caller?: object, freshCaller?: () => object}} context
 * @returns {any}
 */
export function freshCallerOf(context) {
  if (typeof context?.freshCaller === 'function') return context.freshCaller();
  return context?.caller ?? UNIDENTIFIED;
}

function toolResult(payload) {
  return { content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }], isError: payload.ok !== true };
}

function assertMain(context) {
  let caller = freshCallerOf(context);
  if (caller.type !== CALLER_TYPE.AGENT_RUN || caller.main !== true || !caller.taskId) {
    throw new RightRefusal('not_main', 'Only the verified MAIN run may use the named rights');
  }
}

function assertFields(action, args) {
  let allowed = fieldsOf(action, args.right);
  let unknown = Object.keys(args).filter(field => !allowed.includes(field));
  if (unknown.length > 0) throw new RightRefusal('field_not_allowed', `Fields not allowed here: ${unknown.join(', ')}`);
}

/**
 * Handle one main_rights call. Order: caller, then action, then exact fields, then the right's own rule.
 * @param {any} sg state graph
 * @param {any} args
 * @param {any} context verified tool context (caller, freshCaller)
 * @param {any} [runtime] server functions the rights use; tests replace them
 * @returns {Promise<object>} MCP tool result
 */
export async function handleMainRightsTool(sg, args, context = {}, runtime = {}) {
  let { action, ...input } = args ?? {};
  let caller = freshCallerOf(context);
  let handler = typeof action === 'string' && Object.hasOwn(ACTION_HANDLERS, action) ? ACTION_HANDLERS[action] : null;
  try {
    assertMain(context);
    if (!handler) throw new RightRefusal('unknown_action', `Unknown action. Actions: ${Object.keys(ACTION_HANDLERS).join(', ')}`);
    assertFields(action, input);
  } catch (error) {
    if (!(error instanceof RightRefusal)) throw error;
    journalRight(sg, caller, {
      action: handler ? action : 'invalid',
      target: 'main_rights',
      result: 'refused',
      reason: error.code,
    });
    return toolResult({ ok: false, error: error.message });
  }
  return toolResult(await handler({
    sg,
    caller,
    context,
    runtime,
    assertMain: () => assertMain(context),
  }, input));
}
