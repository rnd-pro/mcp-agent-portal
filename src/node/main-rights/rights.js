export const MAIN_RIGHT = Object.freeze({
  RESTART: 'restart',
  UPDATE: 'update',
  SETTINGS: 'settings',
  ROLES_SKILLS: 'roles_skills',
  WORKFLOW: 'workflow',
});

export const MAIN_RIGHT_ACTION = Object.freeze({
  LIST: 'list',
  PREVIEW: 'preview',
  PREPARE: 'prepare',
  APPLY: 'apply',
  UNDO: 'undo',
});

const UNDO = Object.freeze({
  SUPPORTED: 'supported',
  NONE: 'none',
});

/**
 * Fixed table of the named rights. Only the server reads it; no setting, state path or tool argument can add or
 * change an entry. `fields` are the only preview arguments a right accepts besides its name.
 */
export const MAIN_RIGHTS = Object.freeze({
  [MAIN_RIGHT.RESTART]: Object.freeze({
    label: 'Restart the Portal backend',
    fields: Object.freeze(['cardId']),
    undo: UNDO.NONE,
    undoNote: 'A restart has no undo: the process is replaced, and nothing can be restored afterwards.',
  }),
  [MAIN_RIGHT.UPDATE]: Object.freeze({
    label: 'Install a signed Development candidate. Only an authorized release request may set publishIfMissing to publish a missing prerelease first.',
    fields: Object.freeze(['cardId', 'publishIfMissing']),
    undo: UNDO.NONE,
    undoNote: 'A failed start rolls back by itself; there is no undo after a successful update. A published prerelease stays public.',
  }),
  [MAIN_RIGHT.SETTINGS]: Object.freeze({
    label: 'Change one workspace lifecycle setting',
    fields: Object.freeze(['key', 'value']),
    undo: UNDO.SUPPORTED,
    undoNote: 'Undo restores the exact previous value, and is refused when the value has changed since.',
  }),
  [MAIN_RIGHT.ROLES_SKILLS]: Object.freeze({
    label: 'Change the skills of one stage of a card, or its executor role',
    fields: Object.freeze(['cardId', 'columnId', 'items', 'agent', 'reason']),
    undo: UNDO.SUPPORTED,
    undoNote: 'Undo restores the previous skills or role, and is refused when that field has changed since.',
  }),
  [MAIN_RIGHT.WORKFLOW]: Object.freeze({
    label: 'Change the title or description of a workflow column',
    fields: Object.freeze(['boardId', 'columnId', 'title', 'description']),
    undo: UNDO.SUPPORTED,
    undoNote: 'Undo restores the previous texts, and is refused when they have changed since.',
  }),
});

/**
 * Settings MAIN may change under the settings right. Every other key is owner-only: roots and overrides, and
 * retentionDays, because a lower value deletes quarantined work that no undo brings back. diskLimitBytes only marks
 * the usage view as over the limit; nothing is deleted or blocked by it.
 */
export const MAIN_SETTING_KEYS = Object.freeze({
  reconcileMinutes: Object.freeze({ min: 1, max: 1440 }),
  diskLimitBytes: Object.freeze({ min: 0, max: Number.MAX_SAFE_INTEGER }),
});

const ACTION_FIELDS = Object.freeze({
  [MAIN_RIGHT_ACTION.LIST]: Object.freeze([]),
  [MAIN_RIGHT_ACTION.PREPARE]: Object.freeze(['subject', 'change', 'reason']),
  [MAIN_RIGHT_ACTION.APPLY]: Object.freeze(['previewId']),
  [MAIN_RIGHT_ACTION.UNDO]: Object.freeze(['recordId']),
});

/** A refusal with a stable code. The journal gets the code only; the message goes to the caller. */
export class RightRefusal extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * @param {unknown} right
 * @returns {{label: string, fields: readonly string[], undo: string, undoNote: string}|null}
 */
export function rightSpecOf(right) {
  return typeof right === 'string' && Object.hasOwn(MAIN_RIGHTS, right) ? MAIN_RIGHTS[right] : null;
}

/**
 * The fields a call may carry for its action. A field outside the list refuses the whole call.
 * @param {string} action
 * @param {unknown} right the right a preview names
 * @returns {readonly string[]}
 */
export function fieldsOf(action, right) {
  if (action !== MAIN_RIGHT_ACTION.PREVIEW) return Object.hasOwn(ACTION_FIELDS, action) ? ACTION_FIELDS[action] : [];
  let spec = rightSpecOf(right);
  if (!spec) throw new RightRefusal('unknown_right', `Unknown right. Rights: ${Object.keys(MAIN_RIGHTS).join(', ')}`);
  return ['right', ...spec.fields];
}

/**
 * Rights as they are presented to MAIN, from the table only.
 * @returns {Array<{right: string, label: string, fields: readonly string[], undo: string, undoNote: string}>}
 */
export function rightsView() {
  return Object.entries(MAIN_RIGHTS).map(([right, spec]) => ({ right, ...spec }));
}

/**
 * A stored record by an id from a caller, or null. Prototype names and paths are no ids.
 * @param {any} sg state graph
 * @param {string} collection
 * @param {unknown} id
 * @returns {any}
 */
export function storedRecord(sg, collection, id) {
  let records = sg.get(collection) ?? {};
  return typeof id === 'string' && Object.hasOwn(records, id) ? records[id] : null;
}
