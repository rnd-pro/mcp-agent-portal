import { fencedSource } from '../tracker-queue/tracker-continuity.js';
import { ownerFields } from '../tracker-queue/tracker-claim.js';
import { createTaskSource } from '../tracker-queue/task-sources.js';
import '../tracker-queue/google-sheets-source.js';
import { COMMIT_ID_COLUMN, DEFAULT_FIELDS, TASK_NUMBER_COLUMN } from '../tracker-queue/tracker-rows.js';

// The owner answers here, whatever the queue's configuration calls the column.
const OWNER_COLUMN = 'input context';
const WRITTEN_FIELDS = [
  'id',
  'status',
  'title',
  'description',
  'startedAt',
  'finishedAt',
  'commitId',
  'notification',
  'output',
  'progress',
  'stage',
  'lastUpdate',
];
// The queue may also use these for its claim or as task context. A mirror row is never claimed or read as a task.
const SHARED_FIELDS = [
  'notification',
  'stage',
  'output',
];
const REQUIRED_FIELDS = [
  'id',
  'status',
  'title',
];

/** Why no tracker row can be written, with a stable code: the card shows its own text for it. */
export class RowsUnavailable extends Error {
  /**
   * @param {string} code
   * @param {string} message
   */
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/** @typedef {{waiting: string, idle: string, running: string, done: string, failed: string}} RowStatuses */

/**
 * The columns a mirror row may use: the queue's written ones, never the assignee, a column the owner fills in, or a
 * claim or session column of its own.
 * @param {Record<string, any>} config the tracker queue's plugin config
 * @returns {Record<string, string>} column name per role, '' when unused
 */
function rowColumns(config) {
  let fields = {
    ...DEFAULT_FIELDS,
    commitId: COMMIT_ID_COLUMN,
    ...config.fields,
  };
  let names = list => list.filter(Boolean).map(name => name.toLowerCase());
  let shared = new Set(names(SHARED_FIELDS.map(role => fields[role])));
  let owned = new Set([
    ...names([
      ...ownerFields({
        ...config,
        inputFields: [],
      }),
      fields.claim,
      fields.session,
    ]).filter(name => !shared.has(name)),
    ...names([fields.assignee]),
    OWNER_COLUMN,
  ]);
  let columns = Object.fromEntries(WRITTEN_FIELDS.map((role) => {
    let name = fields[role] ?? '';
    return [role, owned.has(name.toLowerCase()) ? '' : name];
  }));
  let missing = REQUIRED_FIELDS.filter(role => !columns[role]);
  if (missing.length) {
    throw new RowsUnavailable('fields_unusable', `The tracker fields ${missing.join(', ')} are not mapped to columns the Portal may write.`);
  }
  return {
    ...columns,
    assignee: fields.assignee,
  };
}

/**
 * Where the rows of the improvement proposals go: the tracker the queue is configured for, also when the queue itself
 * is off. Throws `RowsUnavailable` when something is missing.
 * @param {object} options
 * @param {Record<string, any>|undefined} options.config `plugins["tracker-queue"]` of the portal config
 * @param {Partial<RowStatuses>} [options.statuses]
 * @param {{get: (name: string) => any}} options.services
 * @param {import('../tracker-queue/tracker-continuity.js').RuntimeFence|null} options.fence
 */
export function rowTarget({ config, statuses = {}, services, fence }) {
  if (!config?.source) throw new RowsUnavailable('tracker_missing', 'No tracker is configured.');
  let { type, access = 'rest' } = config.source;
  if (type !== 'google-sheets' || access !== 'rest') {
    throw new RowsUnavailable('source_unsupported', 'Rows are added to a Google Sheets tracker with access "rest" only.');
  }
  let workspace = services.get('googleWorkspace');
  if (!workspace) throw new RowsUnavailable('workspace_missing', 'The Google Workspace integration is off.');
  if (workspace.permissions.queue.sheets !== 'write') {
    throw new RowsUnavailable('write_permission_missing', 'The task queue has no write permission for Google Sheets.');
  }
  let account = workspace.status();
  // A sign-in without recorded scopes (taken over from an earlier version) is judged by Google's answer.
  let refused = account.scopes.length > 0 && account.missingScopes.includes('queue:sheets');
  if (account.method === 'oauth' && (!account.signedIn || refused)) {
    throw new RowsUnavailable('sign_in_required', 'Google Sheets needs a sign-in that allows writing.');
  }
  let columns = rowColumns(config);
  let configured = patch => config[patch]?.[columns.status];
  let done = configured('donePatch') ?? 'Done';
  return {
    source: fencedSource(createTaskSource(config.source, { services }), fence),
    columns,
    identity: {
      id: columns.id,
      number: config.cardFields?.taskNumber ?? TASK_NUMBER_COLUMN,
    },
    dateFormat: config.dateFormat ?? 'iso',
    settleMs: config.settleMs ?? 15_000,
    /** @type {RowStatuses} */
    statuses: {
      waiting: configured('waitingPatch') ?? 'Waiting for user',
      // Nothing waits for the owner. Paused and Draft belong to the owner, so the row does not use them.
      idle: done,
      running: configured('claimedPatch') ?? 'In progress',
      done,
      failed: 'Rejected',
      ...statuses,
    },
  };
}
